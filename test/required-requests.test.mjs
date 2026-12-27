import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import test from 'node:test';
import { settleFixture } from './settle.mjs';
import { assess } from '../dist/verdict.js';

const cli=resolve('dist/cli.js');
const python=process.platform==='win32'?'python':'python3';
const hasPython=spawnSync(python,['-I','-B','-c','import sys;sys.exit(sys.version_info<(3,10))']).status===0;

async function fixture(t) {
  const cwd=mkdtempSync(join(tmpdir(),'wt-required-'));
  t.after(()=>rmSync(cwd,{recursive:true,force:true,maxRetries:4}));
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)));
  Object.assign(env,{GIT_CONFIG_GLOBAL:join(cwd,'empty'),GIT_CONFIG_NOSYSTEM:'1'});
  execFileSync('git',['init','-q','--template='],{cwd,env});
  const probe=createServer().listen(0,'127.0.0.1');await once(probe,'listening');
  const port=probe.address().port;await new Promise(done=>probe.close(done));
  const second=createServer().listen(0,'127.0.0.1');await once(second,'listening');
  const web=second.address().port;await new Promise(done=>second.close(done));
  const put=(file,text)=>writeFileSync(join(cwd,file),text);
  put('api.mjs',`import {createServer} from 'node:http';
    createServer((req,res)=>{
      if(req.url==='/redirect') res.writeHead(302,{location:'/private-checkout'});
      if(req.url==='/error') res.writeHead(500);
      if(req.url==='/cached') res.setHeader('Age','42');
      if(req.url==='/partial') res.writeHead(206);
      res.end('80');
    }).listen(+process.env.PORT,'127.0.0.1');`);
  put('client.mjs',`for (const spec of process.argv.slice(2)) {
    const [method,path]=spec.split(':');
    const response=await fetch('http://127.0.0.1:${port}'+path,{method});
    if(await response.text()!=='80') throw Error();
  }`);
  put('web.mjs',`import {createServer} from 'node:http';createServer(async (_,res)=>{
    res.end(await (await fetch('http://127.0.0.1:${port}/private-checkout')).text());
  }).listen(+process.env.PORT,'127.0.0.1');`);
  put('web-client.mjs',`if(await (await fetch('http://127.0.0.1:${web}/private-checkout')).text()!=='80')throw Error()`);
  put('api.py',`def app(e,start):\n    start('200 OK',[('Content-Type','text/plain')])\n    return [b'80']`);
  put('client.py',`import sys,wrongtree\nassert wrongtree.get('http://127.0.0.1:${port}'+sys.argv[1])==b'80'`);
  const endpoint=path=>({service:'api',path});
  const check=(args,paths=['/private-checkout'])=>({services:['api'],command:['node','client.mjs',...args],requiredRequests:paths.map(endpoint)});
  const checks={health:check(['GET:/health']),correct:check(['GET:/health','GET:/private-checkout?order=1']),
    method:check(['POST:/private-checkout']),redirect:check(['GET:/redirect']),
    error:check(['GET:/error'],['/error']),cached:check(['GET:/cached'],['/cached']),partial:check(['GET:/partial'],['/partial']),
    multiple:check(['GET:/health','GET:/health'],['/health','/private-checkout']),
    invalid:check([],['/x','/x']),badpath:check([],['/private-checkout?secret']),
    python:check([]),pyhealth:check([]),downstream:{services:['web','api'],command:['node','web-client.mjs'],
      requiredRequests:[endpoint('/private-checkout')]}};
  for(const key of ['python','pyhealth']) {
    checks[key].command=[python,'client.py',key==='python'?'/private-checkout':'/health'];
    checks[key].services=['py']; checks[key].requiredRequests[0].service='py';
  }
  put('wrongtree.json',JSON.stringify({services:{api:{port,entry:'api.mjs'},web:{port:web,entry:'web.mjs'},py:{port,entry:'api.py',python:{interface:'wsgi'}}},checks}));
  settleFixture(cwd);
  return (code,...args)=>{
    const r=spawnSync(process.execPath,[cli,...args],{cwd,env,encoding:'utf8',timeout:35000});
    assert.ifError(r.error);
    assert.equal(r.status,code,r.stdout+r.stderr);
    assert.doesNotMatch(r.stdout+r.stderr,/private-checkout|order=1|wt-required-/);
    return JSON.parse(r.stdout||r.stderr);
  };
}

test('explicit managed requests distinguish health checks from checkout, including receipts',async t=>{
  const run=await fixture(t);
  const good=run(0,'run','correct','--agent','--save');
  assert.equal(good.requests,2);assert.equal(good.agent.claim,'OBSERVED_RUN');
  assert.deepEqual(good.requiredRequests,{total:1,missing:0});
  const missed=run(22,'run','health','--agent','--save');
  assert.equal(missed.test,'PASS');assert.equal(missed.participants[0].status,'MATCH');
  assert.equal(missed.agent.claim,'NONE');assert.deepEqual(missed.requiredRequests,{total:1,missing:1});
  const receipt=run(0,'inspect',missed.receipt.id,'--json').receipt;
  assert.equal(receipt.facts.missingRequiredRequests,1);assert.equal(receipt.exitCode,22);
  const multiple=run(22,'run','multiple','--agent');
  assert.deepEqual(multiple.requiredRequests,{total:2,missing:1});
  const forwarded=run(22,'run','downstream','--agent');
  assert.deepEqual(forwarded.participants.map(p=>p.status),['MATCH','MATCH']);
  assert.equal(forwarded.requiredRequests.missing,1);
});

test('wrong verb, redirect, cached, partial and error responses do not satisfy an endpoint',async t=>{
  const run=await fixture(t);
  for (const name of ['method','redirect','cached','partial','error']) {
    const r=run(22,'run',name,'--agent');
    assert.equal(r.test,'PASS');assert.equal(r.requiredRequests.missing,1);assert.equal(r.agent.claim,'NONE');
  }
  for (const name of ['invalid','badpath']) assert.ok(run(2,'doctor',name,'--json').error);
});

test('Python test helpers enforce the same direct GET expectations',{skip:!hasPython},async t=>{
  const run=await fixture(t);
  assert.equal(run(0,'run','python','--agent').requiredRequests.missing,0);
  assert.equal(run(22,'run','pyhealth','--agent').requiredRequests.missing,1);
});

test('a required request needs a correlated hit on the declared target; failure precedence survives',()=>{
  const selected=['web','api'].map(service=>({service,root:'here',actual:'here'}));
  const project={name:'orders',selected,routes:[],requiredRequests:[{service:'api',port:3000,path:'/private',method:'GET'}]};
  const modules=selected.map(({service})=>({service,status:'MATCH',changed:false,count:1}));
  const id='a'.repeat(36),other='b'.repeat(36);
  const files=new Set([`request-${id}`,`web.${id}.hit`,`api.${id}.hit`,`required-${other}-0`]);
  const evaluate=(passed=true)=>assess(project,files,passed,{status:'STABLE',count:2},modules,new Set());
  assert.equal(evaluate().exitCode,22);
  assert.equal(evaluate(false).exitCode,1);
  selected[0].actual='elsewhere';assert.equal(evaluate().exitCode,20);
  selected[0].actual='here';files.add(`required-${id}-0`);assert.equal(evaluate().exitCode,0);
  files.delete(`api.${id}.hit`);assert.equal(evaluate().requiredRequests.missing,1);
});
