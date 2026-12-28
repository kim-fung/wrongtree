import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { readStored, saveStored } from '../dist/receipt-store.js';
import { evidenceTools } from '../dist/agent.js';
import { startReceipt } from '../dist/receipts.js';
import { settleFixture } from './settle.mjs';

const cli=resolve('dist/cli.js');
async function fixture(t) {
  const cwd=mkdtempSync(join(tmpdir(),'wt receipt '));
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/i.test(k)));
  Object.assign(env,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(cwd,'empty')});
  const git=(...args)=>execFileSync('git',['-c','core.autocrlf=false','-c','user.name=Fixture',
    '-c','user.email=test@example.invalid',...args],{cwd,env,encoding:'utf8'}).trim();
  const put=(path,text)=>writeFileSync(join(cwd,path),text);
  let requests=0;
  const server=createServer((req,res)=>{
    requests++;
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({service:'api',revision,instance:'private-instance',build:'private-build',requests:['private-id']}));
  }).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async()=>{
    if (server.listening) await new Promise(done=>server.close(done));
    rmSync(cwd,{recursive:true,force:true,maxRetries:4});
  });
  const port=server.address().port;
  git('init','-q','--template=');
  const config={services:{api:{port,entry:'server.mjs',identity:{path:'/private-path',build:'private-build'}}},
    checks:{default:{services:['api'],existing:{intervalMs:1},inputs:['logic.txt'],command:['node','client.mjs','private-arg']}}};
  put('wrongtree.json',JSON.stringify(config));
  put('server.mjs',`import {createServer} from 'node:http';createServer((_,res)=>res.end('ok')).listen(+process.env.PORT,'127.0.0.1');`);
  put('client.mjs',`if (await (await fetch('http://127.0.0.1:${port}/')).text()!=='ok') throw Error();`);
  put('logic.txt','private-content');
  git('add','.');git('commit','-qm','fixture');
  const revision=git('rev-parse','HEAD');
  async function call(exit,args,json=true,dir=cwd) {
    const result=await promisify(execFile)(process.execPath,[cli,...(json?['--json']:[]),...args],
      {cwd:dir,env,timeout:30000}).catch(error=>error);
    const output=result.stdout||result.stderr;
    const status=result instanceof Error?result.code:0;
    const diagnostic=JSON.stringify({command:args[0],status,signal:result.signal,killed:result.killed,outputBytes:output?.length??0});
    assert.equal(status,exit,diagnostic);
    if (json||args[0]==='export') assert(output?.trim(),diagnostic);
    assert.doesNotMatch(output,/private-|logic\.txt|127\.0\.0\.1:|[a-f\d]{64}/);
    if (args[0]!=='run') assert.doesNotMatch(output,/127\.0\.0\.1/);
    assert(!output.includes(revision));assert(!output.includes(cwd));
    return json||args[0]==='export'?JSON.parse(output):output;
  }
  settleFixture(cwd);
  return {cwd,call,put,server,git,config,hits:()=>requests};
}

test('explicit existing receipts preserve outcomes and recheck source without any HTTP calls',async t=>{
  const {call,put,hits,git,cwd}=await fixture(t);
  assert.equal((await call(0,['check'])).receipt,undefined);
  assert.deepEqual((await call(0,['history'])).receipts,[]);
  const first=await call(0,['check','default','--agent','--request','private-id','--save']);
  const second=await call(22,['check','default','--agent','--save','--request','private-missing']);
  assert.equal(first.agent.claim,'REPORTED_IDENTITY');assert.equal(first.test,'NOT_RUN');
  assert.equal(second.agent.claim,'NONE');
  assert.equal(first.receipt.saved,true);assert.equal(second.exitCode,22);
  const a=first.receipt.id,b=second.receipt.id;
  const calls=hits();
  assert.equal(calls,6);
  assert.equal(git('status','--porcelain'),'');
  mkdirSync(join(cwd,'nested'));
  const list=await call(0,['history'],true,join(cwd,'nested'));
  assert.deepEqual(list.receipts.map(r=>r.id),[b,a]);
  assert.equal(list.verified,false);
  assert.match(await call(0,['history'],false),/historical/i);
  assert.match(await call(0,['inspect',a],false),/api.participation: REPORTED/);
  const inspected=await call(0,['inspect',b]);
  assert.equal(inspected.receipt.exitCode,22);
  assert.equal(inspected.receipt.test,'NOT_RUN');
  assert.equal(inspected.receipt.agent,undefined);
  assert.deepEqual(await call(0,['export',b],false),inspected);
  const compared=await call(0,['compare',a,b]);
  assert(compared.changes.some(c=>c.field==='api.participation'&&c.from==='REPORTED'&&c.to==='UNKNOWN'));
  assert.match(await call(0,['compare',a,b],false),/exitCode: 0 → 22/);
  const current=await call(0,['recheck',b]);
  assert.equal(current.freshness,'UNCHANGED');assert.equal(current.verified,false);
  put('logic.txt','new contents');
  assert.equal((await call(21,['recheck',a])).freshness,'STALE');
  assert.match(await call(21,['recheck',a],false),/No test/);
  assert.equal(hits(),calls);
});

test('managed failed test and override survive history without command text',async t=>{
  const {call,server}=await fixture(t);
  await new Promise(done=>server.close(done));
  const failed=await call(1,['run','--save','--','node','-e',`throw Error('private-override')`]);
  const entry=(await call(0,['inspect',failed.receipt.id])).receipt;
  assert.equal(entry.mode,'run');assert.equal(entry.test,'FAIL');
  assert.equal(entry.exitCode,1);assert.equal(entry.facts.override,true);
  assert.equal(entry.facts.requests,0);
  assert.equal((await call(0,['history'])).receipts.length,1);
});

test('invalid requests and setup errors never produce a historical pass',async t=>{
  const {call,cwd,hits}=await fixture(t);
  for (const args of [['history','--save'],['doctor','--save'],['check','--save','--save'],['run','absent','--save'],
    ['compare','one'],['export','../foreign'],['inspect'],['recheck','bad'],['history','extra'],['history','--','node']]) {
    assert.ok((await call(2,args)).error);
  }
  assert.equal(hits(),0);
  assert.equal((await call(0,['history'])).receipts.length,0);
  const invalid=saveStored(cwd,{version:1,mode:'private-mode'});
  assert.ok((await call(2,['export',invalid.id])).error);
  assert.ok((await call(2,['history'])).error);
});

test('a well-formed storage envelope cannot promote an inconsistent outcome through CLI or MCP',async t=>{
  const {call,cwd}=await fixture(t);
  const result=await call(22,['check','--request','private-missing','--save']);
  const saved=readStored(cwd,result.receipt.id);
  const inconsistent=saveStored(cwd,{...saved.data,exitCode:0,verdict:'MATCH'});
  for(const args of [['inspect',inconsistent.id],['export',inconsistent.id],['history'],['compare',saved.id,inconsistent.id],['recheck',inconsistent.id]]) {
    assert.match((await call(2,args)).error,/Invalid or unsupported receipt/);
  }
  t.mock.method(process,'cwd',()=>cwd);
  const tools=evidenceTools();
  assert.equal(tools('inspect',[saved.id]).verified,false);
  assert.throws(()=>tools('inspect',[inconsistent.id]),/Invalid or unsupported receipt/);
});

test('non-Git persistence failure is explicit and preserves the failed existing check',async t=>{
  const {call,cwd}=await fixture(t);
  rmSync(join(cwd,'.git'),{recursive:true,force:true});
  const r=await call(22,['check','--save']);
  assert.equal(r.receipt.saved,false);assert.equal(r.verificationExitCode,22);
});

test('failed storage cannot silently turn a successful command into an unsaved pass',async t=>{
  const {call,put}=await fixture(t);
  put('.git/wrongtree','occupied');
  const result=await call(2,['check','default','--agent','--save']);
  assert.equal(result.agent.claim,'NONE');
  assert.equal(result.receipt.saved,false);
  assert.equal(result.verificationExitCode,0);
  assert.equal(result.verdict,'MATCH');
  assert.equal(result.exitCode,2);
});

test('an external service root cannot inherit the configuration checkout freshness',async t=>{
  const {call,config,git,put,cwd}=await fixture(t);
  const other=mkdtempSync(join(tmpdir(),'wt other '));
  t.after(()=>rmSync(other,{recursive:true,force:true,maxRetries:4}));
  git('worktree','add','-q','--detach',other);
  delete config.services.api.entry;
  config.services.api.root=other;
  config.checks.default.inputs=[];
  put('wrongtree.json',JSON.stringify(config));
  git('commit','-qam','select external');
  settleFixture(cwd);
  const saved=await call(0,['check','--save']);
  writeFileSync(join(other,'logic.txt'),'different');
  assert.equal((await call(22,['recheck',saved.receipt.id])).freshness,'UNKNOWN');
});

test('untracked loaded build output cannot be rechecked as unchanged',async t=>{
  const {call,put,server,git,cwd}=await fixture(t);
  await new Promise(done=>server.close(done));
  put('.gitignore','generated.mjs');put('generated.mjs',`export const value='ok'`);
  put('server.mjs',`import {value} from './generated.mjs';import {createServer} from 'node:http';createServer((_,r)=>r.end(value)).listen(+process.env.PORT,'127.0.0.1');`);
  git('add','.');git('commit','-qm','import generated output');
  settleFixture(cwd);
  const saved=await call(0,['run','--save']);
  assert.equal(saved.modules[0].count,2);
  put('generated.mjs',`export const value='changed'`);
  assert.equal(git('status','--porcelain'),'');
  const comparison=await call(22,['recheck',saved.receipt.id]);
  assert.equal(comparison.freshness,'UNKNOWN');
  assert.match(comparison.hint,/saved result.*undeclared inputs/);
  assert.doesNotMatch(comparison.hint,/generated\.mjs/);
});

test('an uncovered module independently prevents a clean snapshot from renewing evidence',async t=>{
  const {call,cwd}=await fixture(t);
  const record=startReceipt({directory:cwd,inputs:[join(cwd,'wrongtree.json'),join(cwd,'server.mjs')],
    selected:[{root:cwd,actual:cwd}],assertCurrent(){}});
  record.observed.add(join(cwd,'server.mjs'));
  record.observed.add(join(cwd,'private-helper.mjs'));
  const {id}=record.save({check:'default',test:'PASS',runtime:'MATCH',source:{status:'STABLE',count:2},
    requests:1,participants:[{service:'api',status:'MATCH',missingRequests:0}],
    modules:[{service:'api',count:2,status:'MATCH',changed:false}],coverage:{unobservedLoopback:0,blockedRedirects:0},
    rerun:'wrongtree run default',exitCode:0});
  const {receipt}=await call(0,['inspect',id]);
  assert.equal(receipt.exitCode,0);
  assert.equal(receipt.sourceWindow,'UNKNOWN');
  assert.equal((await call(22,['recheck',id])).freshness,'UNKNOWN');
});

test('dirty local inputs preserve exit 21 in history, inspect and terminal output',async t=>{
  const {call,put}=await fixture(t);
  put('logic.txt','edited');
  const human=await call(21,['check','--save'],false);
  const id=human.match(/Receipt: ([a-f0-9-]{36})/)[1];
  assert.equal((await call(0,['history'])).receipts[0].exitCode,21);
  const {receipt}=await call(0,['inspect',id]);
  assert.equal(receipt.exitCode,21);
  assert.equal(receipt.facts['api.source'],'DIRTY');
  assert.equal((await call(22,['recheck',id])).freshness,'UNKNOWN');
});
