import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { express } from '../dist/adapters.js';

const cli=resolve('dist/cli.js');
const revision='a'.repeat(40);

function fixture(t) {
  const cwd=mkdtempSync(join(tmpdir(),'wt-browser-'));
  t.after(()=>rmSync(cwd,{recursive:true,force:true,maxRetries:4}));
  const browser={web:'web',api:'api',page:'/',script:'/app.js',request:'/checkout',webBuild:'private-ui',revision,
    click:'click',result:'result',text:'private-result',timeoutMs:100};
  const api={port:43211,identity:{path:'/marker',build:'private-api'}};
  const save=()=>writeFileSync(join(cwd,'wrongtree.json'),JSON.stringify({services:{api,web:{port:43210}},checks:{default:{browser}}}));
  function stub(code) {
    const folder=join(cwd,'node_modules','playwright');
    mkdirSync(folder,{recursive:true});
    writeFileSync(join(folder,'index.js'),`const record=s=>require('node:fs').appendFileSync('trace',s); record('loaded ');${code}`);
  }
  function call(args,options={}) {
    save();
    const env={...process.env,DEBUG:'',PWDEBUG:'',PLAYWRIGHT_DEBUG_LOG:'',...options};
    const r=spawnSync(process.execPath,[cli,'--json',...args],{cwd,env,encoding:'utf8',timeout:12000});
    assert.ifError(r.error);
    assert.doesNotMatch(r.stdout+r.stderr,/private-|127\.0\.0\.1|wt-browser-|a{40}/);
    assert.equal(r.status,2,r.stdout+r.stderr);
    assert.equal(r.stdout,'');
    return JSON.parse(r.stderr).error;
  }
  return {browser,api,call,stub,trace:()=>existsSync(join(cwd,'trace'))?readFileSync(join(cwd,'trace'),'utf8'):''};
}

test('invalid browser settings fail before loading any project tool',t=>{
  const {browser,api,call,stub,trace}=fixture(t);
  stub('throw Error("private-code")');
  for (const [key,value] of Object.entries({script:'//remote/app.js',request:'/marker',page:'https://example.invalid',
    web:'absent',api:'web',revision:'short',timeoutMs:-1,channel:'personal',click:'',text:'',webBuild:'no spaces'})) {
    const original=browser[key]; browser[key]=value;
    assert.ok(call(['browser'])); browser[key]=original;
  }
  api.port=43210;
  assert.match(call(['browser']),/distinct/);
  assert.equal(trace(),'');
});

test('browser checks reject command overrides, unknown targets and debug logs',t=>{
  const {call,stub,trace}=fixture(t);
  stub('throw Error("private-code")');
  assert.ok(call(['browser','--','node','anything']));
  assert.match(call(['browser','absent']),/Unknown/);
  assert.ok(call(['browser','--request','id']));
  assert.match(call(['browser'],{DEBUG:'pw:*'}),/Disable/);
  assert.equal(trace(),'');
});

test('Playwright loading errors are private and do not trigger automatic downloads',t=>{
  const {call,stub,trace}=fixture(t);
  stub('throw Error("private-error")');
  assert.match(call(['browser']),/Playwright/);
  assert.equal(trace(),'loaded ');
});

test('browser setup failure closes the fresh context and browser without exposing the error',t=>{
  const {call,stub,trace}=fixture(t);
  stub(`exports.chromium={launch:async()=>({newContext:async opts=>{
    if(opts.serviceWorkers!=='block'||opts.acceptDownloads!==false) throw Error();
    return {on(){},setDefaultTimeout(){},route:async()=>{},routeWebSocket:async()=>{},
      newPage:async()=>{throw Error('private-page')},close:async()=>record('context ')};
  },close:async()=>record('browser')})}`);
  assert.match(call(['browser']),/Could not complete/);
  assert.equal(trace(),'loaded context browser');
});

test('explicit request reporting distinguishes empty history from missing history',()=>{
  const options={service:'api',revision,build:'api-1',reportRequests:true};
  const marker=express(options);
  let value;
  const sample=()=>{
    marker({method:'GET',url:'/__build.json',headers:{host:'localhost'},socket:{remoteAddress:'127.0.0.1'}},
      {writeHead(){},end(body){value=JSON.parse(body);}},()=>assert.fail());
    return value.requests;
  };
  assert.deepEqual(sample(),[]);
  marker.report('r1');
  assert.deepEqual(sample(),['r1']);
  assert.throws(()=>express({...options,reportRequests:'yes'}),TypeError);
});
