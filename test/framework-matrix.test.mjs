import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { express, vite } from '../dist/adapters.js';
import { matrixReporter } from '../scripts/framework-cases.mjs';
import { settleFixture } from './settle.mjs';

test('a failed compatibility case remains visible and never suppresses later results',async()=>{
  const output=[];
  const {record,failures}=matrixReporter(line=>output.push(line));
  await record('Vite',async()=>{throw Error('private stack trace');});
  await record('Next App',async()=>{assert.fail('private assertion');});
  await record('Next Pages',async()=>{});
  assert.equal(failures(),2);
  assert.deepEqual(output,['FAIL Vite: setup or execution','FAIL Next App: assertion','PASS Next Pages']);
});

test('two running services preserve a restart and a Vite watcher error in one check',async t=>{
  const cwd=mkdtempSync(join(tmpdir(),'wt-matrix-'));
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)));
  Object.assign(env,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(cwd,'empty')});
  const git=(...args)=>execFileSync('git',['-c','user.name=Test','-c','user.email=t@example.invalid',...args],{cwd,env,encoding:'utf8'}).trim();
  const servers=[];
  t.after(async()=>{
    for (const server of servers) {
      server.closeAllConnections();await new Promise(done=>server.close(done));
    }
    rmSync(cwd,{recursive:true,force:true,maxRetries:4});
  });
  const service=async handler=>{
    const server=createServer(handler).listen(0,'127.0.0.1');
    servers.push(server);await once(server,'listening');
    return {port:server.address().port,identity:{path:'/__build.json',build:'test'}};
  };
  let api,web,opts;
  const watcher=new EventEmitter();
  const services={
    api:await service((req,res)=>{
      res.once('finish',()=>{api=express(opts);});
      api(req,res,()=>res.writeHead(404).end());
    }),
    web:await service((req,res)=>{
      res.once('finish',()=>watcher.emit('error',Error('private directory')));
      web(req,res,()=>res.writeHead(404).end());
    }),
  };
  git('init','-q','--template=');
  writeFileSync(join(cwd,'wrongtree.json'),JSON.stringify({services,checks:{default:{services:['api','web']}}}));
  git('add','.');git('commit','-qm','fixture');
  opts={service:'api',revision:git('rev-parse','HEAD'),build:'test'};
  api=express(opts);
  vite({...opts,service:'web'}).configureServer({watcher,config:{server:{}},middlewares:{use(handler){web=handler;}}});
  settleFixture(cwd);
  const result=await promisify(execFile)(process.execPath,[resolve('dist/cli.js'),'check','default','--agent'],
    {cwd,env,timeout:35000}).catch(error=>error);
  assert.equal(result.code,21,result.stdout);
  assert.doesNotMatch(result.stdout,/private directory|wt-matrix-/);
  const report=JSON.parse(result.stdout);
  assert.equal(report.agent.claim,'NONE');assert.equal(report.test,'NOT_RUN');
  assert.equal(report.services[0].instance,'CHANGED');
  assert.equal(report.services[1].status,'UNKNOWN');
  assert.deepEqual(report.services[1].issues,['vite-watch-error']);
  assert.match(report.services[1].advice.join(' '),/watcher failed/);
  assert(servers.every(s=>s.listening));
});
