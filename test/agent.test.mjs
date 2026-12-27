import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { agentEvidence } from '../dist/agent.js';

const cli=resolve('dist/cli.js');
const base={schemaVersion:1,check:'checkout',exitCode:0,test:'PASS'};
const source={status:'STABLE',count:3};
const participant={service:'api',status:'MATCH',missingRequests:0};
const modules={service:'api',status:'MATCH',changed:false,count:1};
const managed={...base,source,runtime:'MATCH',rerun:'wrongtree run checkout',requests:1,
  participants:[participant],modules:[modules],coverage:{blockedRedirects:0,unobservedLoopback:0}};
const existing={...base,test:'NOT_RUN',mode:'existing',inputs:source,verdict:'MATCH',requestChecked:false,
  services:[{service:'api',status:'MATCH',identity:'MATCH',revision:'MATCH',build:'MATCH',source:'CLEAN',instance:'STABLE',
    markerChanged:false,issues:[],participation:'NOT_REQUESTED'}]};
const browser={...base,mode:'browser',verdict:'MATCH',document:'MATCH',script:'MATCH',api:'MATCH',identity:'MATCH',instance:'STABLE',participation:'REPORTED'};
const claim=(mode,r)=>agentEvidence(mode,'checkout',['api'],r).claim;

test('only fresh matching outcomes support their own limited claim',()=>{
  for (const [mode,r,expected] of [['run',managed,'OBSERVED_RUN'],['check',existing,'REPORTED_IDENTITY'],['browser',browser,'BROWSER_ASSERTION']]) {
    assert.equal(claim(mode,r),expected);
    for (const bad of [{schemaVersion:2},{check:'other'},{historical:true},{exitCode:20},{test:'FAIL'}]) {
      assert.equal(claim(mode,{...r,...bad}),'NONE');
    }
    assert.equal(agentEvidence(mode,'checkout',['api'],r,true).claim,'NONE');
  }
  assert.equal(claim('run',browser),'NONE');assert.equal(claim('browser',existing),'NONE');
});

test('omitted or duplicate services and contradictory traffic cannot pass',()=>{
  for (const bad of [{requests:0},{rerun:null},{source:{...source,incomplete:true}},{runtime:'UNKNOWN'},
    {participants:[]},{participants:[participant,participant]},{participants:[{...participant,missingRequests:1}]},
    {modules:[{...modules,service:'other'}]},{modules:[{...modules,changed:true}]},{modules:[{...modules,count:0}]},
    {coverage:{...managed.coverage,unobservedLoopback:1}},{coverage:{...managed.coverage,blockedRedirects:1}}]) {
    assert.equal(claim('run',{...managed,...bad}),'NONE');
  }
  assert.equal(agentEvidence('run','checkout',['api','web'],managed).claim,'NONE');
  assert.equal(claim('check',{...existing,requestChecked:true}),'NONE');
  assert.equal(claim('check',{...existing,services:[]}), 'NONE');
  for(const key of ['document','script','api','identity','instance','participation']) assert.equal(claim('browser',{...browser,[key]:'UNKNOWN'}),'NONE');
});

test('CLI refuses overrides, unnamed checks, history upgrades and write switches outside setup',()=>{
  for (const args of [['run'],['run','checkout','--','node','-v'],['history'],['demo'],['doctor'],['list'],['discover'],['init'],['browser','a','--agent']]) {
    const child=spawnSync(process.execPath,[cli,'--agent',...args],{encoding:'utf8'});
    assert.equal(child.status,2);assert.equal(child.stdout,'');assert.equal(JSON.parse(child.stderr).error,'Invalid arguments');
  }
  for (const args of [['mcp','--write'],['agent','claude','--write','--write'],['run','--write']]) {
    const child=spawnSync(process.execPath,[cli,...args],{encoding:'utf8'});
    assert.equal(child.status,2);assert.equal(child.stdout,'');
  }
});

test('CLI stages five manual project integrations only on explicit request',t=>{
  const dir=mkdtempSync(join(tmpdir(),'wrongtree-hosts-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:4}));
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/i.test(k)));
  for(const client of ['claude','codex','opencode','cursor','copilot']) {
    const cwd=mkdtempSync(join(dir,client));
    execFileSync('git',['init','-q','--template='],{cwd,env});
    const setup=(...flags)=>JSON.parse(execFileSync(process.execPath,[cli,'agent',client,'--json',...flags],{cwd,env,encoding:'utf8'}));
    const preview=setup();assert.equal(preview.status,'preview');
    assert(preview.files.every(file=>!existsSync(join(cwd,file))));
    assert.equal(setup('--write').status,'installed');
    assert.equal(setup('--write').status,'unchanged');
    const content=readFileSync(join(cwd,preview.files.at(-1)),'utf8');
    assert.match(content,/--agent/);assert.match(content,/wrongtree_recheck/);
    if (client==='cursor') {assert.match(content,/alwaysApply: false/);assert.doesNotMatch(content,/^(description|globs):/m);}
    else assert.match(content,/disable-model-invocation: true/);
    if (client==='codex') assert.match(readFileSync(join(cwd,preview.files[0]),'utf8'),/allow_implicit_invocation: false/);
  }
});
