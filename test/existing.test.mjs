import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { settleFixture } from './settle.mjs';

const cli = resolve('dist/cli.js');

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'wt live 樹 '));
  const env = {...process.env, TEMP:dir,TMP:dir,TMPDIR:dir,HOME:dir,USERPROFILE:dir,
    GIT_CONFIG_GLOBAL:join(dir,'empty'),GIT_CONFIG_NOSYSTEM:'1'};
  const git = (...args) => execFileSync('git', ['-c','core.autocrlf=false','-c','user.name=Fixture',
    '-c','user.email=test@example.invalid',...args],{env,cwd:dir,encoding:'utf8',stdio:'pipe'}).trim();
  const put = (name,value) => writeFileSync(join(dir,name),value);
  const calls = [];
  const servers = [];
  t.after(async()=>{
    for (const s of servers) {
      s.closeAllConnections();
      await new Promise(done=>s.close(done));
    }
    rmSync(dir,{recursive:true,force:true,maxRetries:4});
  });
  const config = {services:{}, checks:{
    default:{services:['api'], existing:{intervalMs:5}, command:['node','trap.mjs']},
    pair:{services:['api','web'], existing:{intervalMs:5}},
  }};
  const handlers = {};
  let revision;
  const save = ()=>put('wrongtree.json', JSON.stringify(config));
  for (const service of ['api','web']) {
    let count=0;
    const server=createServer((req,res)=>{
      calls.push([service,req.method,req.url,req.headers['x-wrongtree-request']]);
      const data={service,revision,build:'artifact-v1',instance:'private-instance',requests:['order-123'],extra:'private-value'};
      const body=handlers[service] ? handlers[service](data,++count) : data;
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify(body));
    });
    server.listen(0,'127.0.0.1');await once(server,'listening');servers.push(server);
    config.services[service]={port:server.address().port,entry:'trap.mjs',identity:{path:'/version',build:'artifact-v1'}};
  }
  put('trap.mjs',`import {writeFileSync} from 'node:fs';writeFileSync('ran','unexpected');`);
  put('logic.js','original');save();
  git('init','-q','--template=');git('add','.');git('commit','-qm','base');revision=git('rev-parse','HEAD');
  function commit(){save();git('add','wrongtree.json');git('commit','-qm','config');revision=git('rev-parse','HEAD');}
  async function run(exit,...args) {
    if (exit!==2) settleFixture();
    const child=spawn(process.execPath,[cli,'check',...args],{cwd:dir,env,timeout:30000});
    let out='',err='';
    child.stdout.on('data',chunk=>out+=chunk);
    child.stderr.on('data',chunk=>err+=chunk);
    const [status]=await once(child,'close');
    assert.equal(status,exit,out+err);
    for (const value of [dir,revision,'private-instance','artifact-v1','order-123','private-value']) {
      assert.ok(!(out+err).includes(value),'Unexpected raw identifier in output');
    }
    assert.equal(existsSync(join(dir,'ran')),false);
    assert.ok(servers.every(s=>s.listening));
    if (exit===2) assert.equal(out,''); else assert.equal(err,'');
    return args.includes('--json') ? JSON.parse(out||err) : out||err;
  }
  return {dir,put,config,save,commit,handlers,calls,run};
}

test('named and default checks only read selected markers, leave Git and services intact and never execute project code',async t=>{
  const {dir,calls,run}=await fixture(t);
  const before=readdirSync(dir);
  const index=readFileSync(join(dir,'.git','index'));
  const r=await run(0,'--json');
  assert.equal(r.mode,'existing');assert.equal(r.test,'NOT_RUN');assert.equal(r.verdict,'MATCH');
  assert.equal(r.services[0].participation,'NOT_REQUESTED');
  assert.deepEqual(calls,[['api','GET','/version',undefined],['api','GET','/version',undefined]]);
  assert.match(await run(0),/Tests: NOT_RUN/);
  const pair=await run(0,'pair','--request','order-123','--json');
  assert.deepEqual(pair.services.map(s=>[s.service,s.participation]),[['api','REPORTED'],['web','REPORTED']]);
  const rendered=await run(0,'pair','--request','order-123');
  assert.match(rendered,/web: MATCH/);assert.match(rendered,/Request: REPORTED/);
  assert.equal(calls.length,12);
  assert.deepEqual(readdirSync(dir),before);
  assert.deepEqual(readFileSync(join(dir,'.git','index')),index);
});

test('request evidence is required from each service in both samples when requested',async t=>{
  const {handlers,run}=await fixture(t);
  handlers.web=(m,i)=>i===1?m:{...m,requests:[]};
  const missing=await run(22,'pair','--request','order-123','--json');
  assert.equal(missing.services[0].participation,'REPORTED');
  assert.equal(missing.services[1].participation,'UNKNOWN');
  handlers.web=m=>({...m,requests:undefined});
  assert.match(await run(22,'pair','--request','other'),/Request: UNKNOWN/);
  handlers.web=m=>({...m,requests:['order-123','order-123']});
  assert.equal((await run(22,'pair','--request','order-123','--json')).services[1].participation,'UNKNOWN');
  handlers.web=m=>({...m,service:'api'});
  const swapped=await run(20,'pair','--request','order-123','--json');
  assert.equal(swapped.services[1].revision,'MATCH');
  assert.equal(swapped.services[1].identity,'DIFFERENT');
  assert.equal(swapped.services[1].participation,'UNKNOWN');
});

test('mismatch, dirty source and missing evidence retain independent findings',async t=>{
  const {handlers,run,put}=await fixture(t);
  handlers.api=m=>({...m,service:'other',revision:'f'.repeat(40),build:'different'});
  handlers.web=m=>({...m,revision:'short'});
  put('logic.js','changed');
  const r=await run(20,'pair','--json');
  assert.equal(r.verdict,'DIFFERENT');
  const [api,web]=r.services;
  assert.deepEqual([api.identity,api.revision,api.build,api.source],['DIFFERENT','DIFFERENT','DIFFERENT','DIRTY']);
  assert.equal(web.revision,'UNKNOWN');assert.deepEqual(web.issues,['invalid']);
  handlers.api=m=>m;
  assert.match(await run(21),/Git \(worktree\): DIRTY/);
});

test('detects restarts, changing builds and edits during sampling',async t=>{
  const {handlers,put,run}=await fixture(t);
  handlers.api=(m,i)=>({...m,instance:`process-${i}`});
  const restarted=await run(21,'--request','order-123','--json');
  assert.equal(restarted.services[0].instance,'CHANGED');
  assert.equal(restarted.services[0].participation,'UNKNOWN');
  handlers.api=(m,i)=>i===4?{...m,build:'updated'}:m;
  const changed=await run(20,'--json');
  assert.equal(changed.services[0].markerChanged,true);
  assert.equal(changed.services[0].build,'DIFFERENT');
  handlers.api=m=>{put('logic.js','edited');return m;};
  assert.equal((await run(21,'--json')).services[0].source,'DIRTY');
});

test('no implicit probes or build assumptions; invalid config and overrides fail before contact',async t=>{
  const {config,calls,run,commit,save}=await fixture(t);
  delete config.services.api.identity;commit();
  const missing=await run(22,'--json');
  assert.deepEqual(missing.services[0].issues,['unconfigured']);
  assert.equal(calls.length,0);
  await run(2,'--','node','trap.mjs');await run(2,'--request','bad id');await run(2,'--request');
  config.services.api.identity={path:'https://invalid.example'};save();
  await run(2,'--json');
  assert.equal(calls.length,0);
  config.services.api.identity={path:'/version'};commit();
  assert.equal((await run(22,'--json')).services[0].build,'UNKNOWN');
  assert.equal(calls.length,2);
});

test('configuration mutation during a read prevents the next sample',async t=>{
  const {handlers,put,run,calls}=await fixture(t);
  handlers.api=m=>{put('wrongtree.json','{}');return m;};
  assert.match((await run(2,'--json')).error,/Configuration changed/);
  assert.equal(calls.length,1);
});

test('narrow source scope still checks pre-existing edits to the entry and check inputs',async t=>{
  const {config,put,commit,run}=await fixture(t);
  put('shared.js','before');
  config.services.api.identity.inputs=['logic.js'];
  config.checks.default.inputs=['shared.js'];
  commit();
  const untracked=await run(21,'--json');
  assert.equal(untracked.inputs.status,'STABLE');
  assert.equal(untracked.services[0].source,'DIRTY');
  delete config.checks.default.inputs;commit();
  assert.equal((await run(0,'--json')).services[0].source,'CLEAN');
  put('trap.mjs','// edited before sampling');
  assert.equal((await run(21,'--json')).services[0].source,'DIRTY');
});
