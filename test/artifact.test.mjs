import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { buildRecord } from 'wrongtree/artifact';
import { loadProject } from '../dist/config.js';
import { settleFixture } from './settle.mjs';

const cli=resolve('dist/cli.js');
const selection={entry:'compiled.mjs',inputs:['src/price.ts','src/units.ts']};
async function fixture(t) {
  const cwd=mkdtempSync(join(tmpdir(),'wt-artifact-'));
  t.after(()=>rmSync(cwd,{recursive:true,force:true,maxRetries:4}));
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)));
  Object.assign(env,{GIT_CONFIG_GLOBAL:join(cwd,'empty'),GIT_CONFIG_NOSYSTEM:'1'});
  const git=(...args)=>execFileSync('git',['-c','core.autocrlf=false','-c','user.name=Fixture','-c','user.email=test@example.invalid',...args],{cwd,env,stdio:'pipe'});
  git('init','-q','--template=');
  const server=createServer().listen(0,'127.0.0.1');await once(server,'listening');
  const port=server.address().port;await new Promise(done=>server.close(done));
  const put=(name,text)=>writeFileSync(join(cwd,name),text);
  mkdirSync(join(cwd,'src'));
  put('src/price.ts','const price: number = 80;');put('src/units.ts','const unit = 1;');
  put('compiled.mjs',`import {createServer} from 'node:http';import {writeFileSync} from 'node:fs';
    writeFileSync('started','1');createServer((_,r)=>r.end('80')).listen(+process.env.PORT,'127.0.0.1');`);
  put('client.mjs',`import {readFileSync,writeFileSync,utimesSync} from 'node:fs';
    if(await (await fetch('http://127.0.0.1:${port}/price')).text()!=='80')throw Error();
    const file=process.argv[2];
    if(file){const previous=readFileSync(file);writeFileSync(file,'changed');writeFileSync(file,previous);
      utimesSync(file,new Date(0),new Date(0));}`);
  const record=buildRecord(selection,cwd);
  put('artifact.json',JSON.stringify(record));
  const check=(...args)=>({services:['api'],command:['node','client.mjs',...args]});
  put('wrongtree.json',JSON.stringify({services:{api:{entry:selection.entry,port,artifact:{record:'artifact.json',inputs:selection.inputs}}},
    checks:{default:check(),source:check('src/price.ts'),record:check('artifact.json')}}));
  function run(exit,name='default',args=['run',name,'--agent']) {
    const r=spawnSync(process.execPath,[cli,...args],{cwd,env,timeout:25000,encoding:'utf8'});
    assert.ifError(r.error);assert.equal(r.status,exit,r.stdout+r.stderr);
    assert.doesNotMatch(r.stdout+r.stderr,/compiled\.mjs|price\.ts|wt-artifact-|[0-9a-f]{64}/);
    return JSON.parse(r.stdout||r.stderr);
  }
  return {cwd,run,put,record,git};
}

test('a build record is order independent and binds the entry and named source bytes',async t=>{
  const {cwd,put,run,record}=await fixture(t);
  assert.deepEqual(buildRecord({...selection,inputs:[...selection.inputs].reverse()},cwd),record);
  const path=join(cwd,'src/price.ts'),time=statSync(path).mtime;
  put('src/price.ts','const price: number = 99;');utimesSync(path,time,time);
  assert.match(run(2).error,/build record/);
  put('src/price.ts','const price: number = 80;');put('compiled.mjs','// stale bundle');
  assert.match(run(2).error,/build record/);
  assert.equal(existsSync(join(cwd,'started')),false);
});

test('invalid records and linked, duplicate, external or oversized source paths are refused',async t=>{
  const {cwd,put,run}=await fixture(t);
  for (const body of ['{}','private-data','z'.repeat(1025)]) {
    put('artifact.json',body);assert.match(run(2).error,/build record/);
  }
  rmSync(join(cwd,'artifact.json'));assert.match(run(2).error,/build record/);
  symlinkSync(join(cwd,'src'),join(cwd,'alias'),'junction');
  for (const inputs of [[],['../secret'],['alias/price.ts'],['src'],['src/price.ts','src/price.ts'],['compiled.mjs']]) {
    assert.throws(()=>buildRecord({...selection,inputs},cwd),/Cannot record/);
  }
  linkSync(join(cwd,'src/price.ts'),join(cwd,'second.ts'));
  assert.throws(()=>buildRecord(selection,cwd));
  truncateSync(join(cwd,'src/units.ts'),8*1024*1024+1);
  assert.throws(()=>buildRecord({...selection,inputs:['src/units.ts']},cwd));
});

test('replacement of matching output and record after load is rejected before launch',async t=>{
  const {cwd,put}=await fixture(t);
  t.mock.method(process,'cwd',()=>cwd);
  const project=loadProject('default');
  project.assertCurrent();
  put('compiled.mjs','// replaced');put('artifact.json',JSON.stringify(buildRecord(selection,cwd)));
  assert.throws(()=>project.assertCurrent(),/Build evidence changed/);
});

test('managed service monitors both build record and source inputs through the test',async t=>{
  const {cwd,run}=await fixture(t);
  for (const file of ['artifact.json','src/price.ts']) utimesSync(join(cwd,file),new Date(0),new Date(0));
  settleFixture(cwd);
  const r=run(0);
  assert.equal(r.agent.claim,'OBSERVED_RUN');assert.equal(r.source.count,5);
  for(const [name,path] of [['source','src/price.ts'],['record','artifact.json']]) {
    const file=join(cwd,path),before=readFileSync(file);
    const changed=run(21,name);
    assert.equal(changed.test,'PASS');assert.equal(changed.source.status,'CHANGED');assert.equal(changed.agent.claim,'NONE');
    assert.deepEqual(readFileSync(file),before);assert.equal(statSync(file).mtimeMs,0);
  }
});

test('an opted-in build cannot borrow identity for an unlisted first-party chunk',async t=>{
  const {cwd,put,run}=await fixture(t);
  put('compiled.mjs',`import {createServer} from 'node:http';import {price} from './chunk.mjs';
    createServer((_,r)=>r.end(price)).listen(+process.env.PORT,'127.0.0.1');`);
  put('chunk.mjs',`export const price='80';`);
  put('artifact.json',JSON.stringify(buildRecord(selection,cwd)));
  settleFixture(cwd);
  const result=run(22);
  assert.equal(result.test,'PASS');assert.equal(result.modules[0].status,'UNKNOWN');
  assert.equal(result.agent.claim,'NONE');assert.match(result.advice.join(' '),/artifact.inputs/);
  assert.match(run(2,'default',['check','--json']).error,/managed/);
});

test('recheck preserves known build drift without starting the service again',async t=>{
  const {cwd,put,run,git}=await fixture(t);
  put('.gitignore','started');git('add','.');git('commit','-qm','built');settleFixture(cwd);
  const {receipt}=run(0,'default',['run','default','--agent','--save']);
  rmSync(join(cwd,'started'));
  put('src/price.ts','const price: number = 99;');
  assert.equal(run(21,'default',['recheck',receipt.id,'--json']).freshness,'STALE');
  assert.equal(existsSync(join(cwd,'started')),false);
});
