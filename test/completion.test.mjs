import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { agentEvidence } from '../dist/agent.js';
import { loadProject } from '../dist/config.js';
import { startReceipt } from '../dist/receipts.js';
import { readStored,saveStored } from '../dist/receipt-store.js';
import { settleFixture } from './settle.mjs';

const cli=fileURLToPath(new URL('../dist/cli.js',import.meta.url));
const revision='a'.repeat(40);
const browser={web:'web',api:'api',page:'/',script:'/app.js',request:'/price',webBuild:'web-1',revision,
  click:'load',result:'price',text:'80'};

function fixture(t,edit=()=>{},parent=tmpdir()) {
  // Mock the physical cwd seen by the CLI, not a temp directory alias.
  const cwd=realpathSync.native(mkdtempSync(join(parent,'wt completion ')));
  t.after(()=>rmSync(cwd,{recursive:true,force:true,maxRetries:4}));
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/i.test(k)));
  Object.assign(env,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(cwd,'empty')});
  const git=(...args)=>execFileSync('git',['-c','core.autocrlf=false','-c','user.name=Fixture',
    '-c','user.email=test@example.invalid',...args],{cwd,env,encoding:'utf8'});
  const put=(path,text)=>writeFileSync(join(cwd,path),text);
  const identity={path:'/private-path',build:'private-build'};
  const config={services:{api:{port:18581,entry:'server.mjs',identity},web:{port:18582,entry:'server.mjs'}},checks:{
    managed:{services:['api'],inputs:['logic.txt'],command:['node','client.mjs','private-arg']},
    existing:{services:['api'],existing:{intervalMs:1}},
    page:{browser},
  }};
  edit(config);
  put('wrongtree.json',JSON.stringify(config));
  // Executing either file would leave a trace.
  for (const file of ['server.mjs','client.mjs']) put(file,`import {writeFileSync} from 'node:fs';writeFileSync('executed','');`);
  put('logic.txt','private-content');
  git('init','-q','--template=');git('add','.');
  // Detached maintenance can remove its lock during the no-write comparison.
  git('-c','maintenance.auto=false','commit','-qm','fixture');
  settleFixture(cwd);
  function call(exit,...args) {
    const r=spawnSync(process.execPath,[cli,'completion',...args],{cwd,env,encoding:'utf8',timeout:60000});
    const output=r.stdout+r.stderr;
    assert.equal(r.status,exit,output);
    assert.equal(exit===2 && !r.stdout?r.stdout:r.stderr,'');
    assert.doesNotMatch(output,/private-|logic\.txt|client\.mjs|server\.mjs|[a-f\d]{40}/);
    assert(!output.includes(cwd) && !output.includes(JSON.stringify(cwd).slice(1,-1)));
    assert.equal(existsSync(join(cwd,'executed')),false);
    return args.includes('--json')?JSON.parse(output):output;
  }
  function save(change={},undeclared=false) {
    t.mock.method(process,'cwd',()=>cwd);
    try {
      const record=startReceipt(loadProject('managed'));
      if (undeclared) record.observed.add(join(cwd,'private-helper.js'));
      return record.save({check:'managed',test:'PASS',runtime:'MATCH',source:{status:'STABLE',count:3},requests:1,
        participants:[{service:'api',status:'MATCH',missingRequests:0}],
        modules:[{service:'api',count:1,status:'MATCH',changed:false}],coverage:{unobservedLoopback:0,blockedRedirects:0},
        rerun:'wrongtree run managed',exitCode:0,...change});
    } finally { t.mock.restoreAll(); }
  }
  return {cwd,call,put,save};
}

test('guidance covers every configured mode without executing, writing or claiming',t=>{
  const {cwd,call}=fixture(t);
  const before=readdirSync(cwd,{recursive:true}).sort();
  const r=call(22,'--json');
  assert.deepEqual([r.verified,r.claim,r.executed,r.exitCode],[false,'NONE',false,22]);
  assert.deepEqual(r.checks.map(c=>[c.name,c.mode,c.verify]),[
    ['existing','check',['wrongtree','check','existing','--agent']],
    ['managed','run',['wrongtree','run','managed','--agent']],
    ['page','browser',['wrongtree','browser','page','--agent']],
  ]);
  for (const c of r.checks) {
    assert.equal(c.requiresApproval,true);assert.equal(c.setup,'VALID');
    assert.equal(c.requirements.length,3);
    assert.deepEqual(c.evidence,{status:'MISSING',receipt:null});
    assert.equal(c.remediation.at(-1).code,'FRESH_CHECK_REQUIRED');
    assert.deepEqual(c.preflight,['wrongtree','doctor',c.name,'--json']);
    assert.deepEqual(c.remediation.at(-1).argv,c.verify);assert.ok(c.possibleClaim.limit);
    for (const arg of c.verify) assert.match(arg,/^[a-z-]+$/);
  }
  assert.equal(r.summary.missing,3);
  assert.deepEqual(readdirSync(cwd,{recursive:true}).sort(),before);
  assert.match(call(22,'managed'),/After approval: wrongtree run managed --agent/);
});

test('saved evidence never exits 0 and stale source fails closed',t=>{
  // Exercise a temp directory alias like /var -> /private/var on macOS.
  const base=mkdtempSync(join(tmpdir(),'wt alias '));
  t.after(()=>rmSync(base,{recursive:true,force:true,maxRetries:4}));
  const target=mkdtempSync(join(base,'physical ')),alias=join(base,'alias');
  symlinkSync(target,alias,'junction');
  const {call,put,save}=fixture(t,undefined,alias);
  const {id}=save();
  const current=call(22,'managed','--json');
  assert.equal(current.checks[0].evidence.status,'UNCHANGED');
  assert.equal(current.checks[0].evidence.receipt.id,id);
  assert.equal(current.claim,'NONE');
  put('logic.txt','private-edit');
  const stale=call(21,'--json');
  const managed=stale.checks.find(c=>c.name==='managed');
  assert.equal(managed.evidence.status,'STALE');
  assert.deepEqual(managed.remediation.map(r=>r.code),['EVIDENCE_STALE','FRESH_CHECK_REQUIRED']);
  assert.deepEqual(managed.remediation[0].argv,['wrongtree','recheck',id,'--json']);
  assert.equal(stale.summary.stale,1);
});

test('the newest result is used even when an earlier one passed',async t=>{
  const {call,save}=fixture(t);
  save();
  await new Promise(done=>setTimeout(done,20));
  const {id}=save({test:'FAIL',exitCode:1,rerun:null});
  const [check]=call(22,'managed','--json').checks;
  assert.equal(check.evidence.receipt.id,id);
  assert.equal(check.evidence.receipt.override,true);
  assert.deepEqual(check.remediation.map(r=>r.code),['LAST_RESULT_NOT_MATCHING','OVERRIDE_USED','FRESH_CHECK_REQUIRED']);
});

test('damaged history is unreadable, not absent',t=>{
  const {cwd,call}=fixture(t);
  saveStored(cwd,{version:1,mode:'private-mode'});
  const [check]=call(22,'managed','--json').checks;
  assert.equal(check.evidence.status,'UNREADABLE');
  assert.equal(check.remediation[0].code,'HISTORY_UNREADABLE');
});

test('unknown freshness and later invalid setup both withhold approval',t=>{
  const {call,save,cwd}=fixture(t);
  save({},true);
  const detail=call(22,'managed','--json');
  assert.equal(detail.claim,'NONE');assert.equal(detail.checks[0].evidence.status,'UNKNOWN');
  assert.equal(detail.checks[0].remediation[0].code,'FRESHNESS_UNKNOWN');
  rmSync(join(cwd,'logic.txt'));
  const invalid=call(2,'managed','--json');
  assert.equal(invalid.claim,'NONE');assert.equal(invalid.checks[0].verify,null);
  assert.equal(invalid.checks[0].evidence.status,'NOT_CHECKED');
});

test('a named request can inspect a saved result beyond the comparison cap',t=>{
  const {call,save,cwd}=fixture(t,config=>{
    for(let i=0;i<16;i++) config.checks[`batch-${i}`]=config.checks.managed;
  });
  const receipt=readStored(cwd,save().id);
  for(let i=0;i<16;i++) saveStored(cwd,{...receipt.data,check:`batch-${i}`});
  const all=call(22,'--json');
  const managed=all.checks.find(c=>c.name==='managed');
  assert.equal(managed.evidence.status,'NOT_CHECKED');
  assert.equal(managed.remediation[0].code,'FRESHNESS_NOT_CHECKED');
  assert.equal(all.claim,'NONE');
  assert.equal(call(22,'managed','--json').checks[0].evidence.status,'UNCHANGED');
});

test('invalid setup offers no verify command',t=>{
  const {call}=fixture(t,config=>{config.services.api.entry='private-missing.mjs';});
  const [check]=call(2,'managed','--json').checks;
  assert.equal(check.setup,'INVALID');assert.equal(check.verify,null);assert.equal(check.remediation.at(-1).argv,undefined);
  assert.equal(check.remediation[0].code,'SETUP_INVALID');
});

test('arguments and check counts are bounded without echoing input',t=>{
  const {call}=fixture(t,config=>{
    for (let i=0;i<64;i++) config.checks[`extra-${i}`]={services:['api'],command:['node']};
  });
  for (const args of [['a','b'],['--save'],['--agent','managed'],['--'],['']]) {
    assert.equal(call(2,...args,'--json').error,'Invalid arguments');
    assert.match(call(2,...args),/^Usage: wrongtree completion/);
  }
  assert.ok(call(2,'managed','--json','--json').error);
  const failure=call(2,'private-name','--json');
  assert.match(failure.error,/Unknown check/);
  assert.equal(failure.verified,false);assert.equal(failure.executed,false);assert.equal(failure.claim,'NONE');
  assert.match(call(2,'--json').error,/More than 64 checks/);
  assert.equal(call(22,'extra-1','--json').checks.length,1);
});

test('agent remediation is structured, fixed text and never accompanies a claim',()=>{
  const base={schemaVersion:1,check:'managed',exitCode:0,test:'PASS'};
  const run={...base,source:{status:'STABLE',count:3},runtime:'MATCH',rerun:'wrongtree run managed',requests:1,
    participants:[{service:'api',status:'MATCH',missingRequests:0}],modules:[{service:'api',status:'MATCH',changed:false,count:1}],
    coverage:{blockedRedirects:0,unobservedLoopback:0},advice:['private-advice']};
  const existing={...base,test:'NOT_RUN',mode:'existing',inputs:{status:'STABLE',count:1},verdict:'MATCH',requestChecked:false,
    services:[{service:'api',status:'MATCH',identity:'MATCH',revision:'MATCH',build:'MATCH',source:'CLEAN',instance:'STABLE',
      markerChanged:false,issues:[],participation:'NOT_REQUESTED'}]};
  const page={...base,mode:'browser',verdict:'MATCH',document:'MATCH',script:'MATCH',api:'MATCH',identity:'MATCH',
    instance:'STABLE',participation:'REPORTED'};
  const evidence=(mode,r,failed)=>agentEvidence(mode,'managed',['api'],r,failed);
  const codes=(...args)=>evidence(...args).remediation.map(r=>r.code);
  for (const [mode,r] of [['run',run],['check',existing],['browser',page]]) {
    assert.deepEqual(codes(mode,r),[]);
    assert.deepEqual(codes(mode,r,true),['SAVE_FAILED']);
    assert.deepEqual(codes(mode,{...r,exitCode:22}),['EVIDENCE_INCOMPLETE']);
  }
  const wrong=evidence('run',{...run,exitCode:20,runtime:'DIFFERENT',participants:[{service:'api',status:'DIFFERENT',missingRequests:1}]});
  assert.deepEqual(wrong.remediation.map(r=>[r.code,r.services]),[['WRONG_TARGET',['api']],['REQUESTS_MISSING',['api']]]);
  assert.doesNotMatch(JSON.stringify(wrong),/private-/);
  assert.deepEqual(codes('run',{...run,exitCode:22,coverage:{blockedRedirects:1,unobservedLoopback:1}}),['TRAFFIC_UNOBSERVED','REDIRECT_BLOCKED']);
  assert.deepEqual(codes('check',{...existing,exitCode:21,services:[{...existing.services[0],source:'DIRTY'}]}),['SOURCE_CHANGED']);
  assert.deepEqual(codes('browser',{...page,exitCode:22,participation:'UNKNOWN'}),['PARTICIPATION_UNKNOWN']);
});
