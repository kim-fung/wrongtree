// Synthetic timestamps only: these tests say nothing about what Windows does.
// Synthetic timestamps cannot attribute a metadata change on a live host.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { agentEvidence } from '../dist/agent.js';
import { buildRecord } from '../dist/artifact.js';
import { assessBrowser } from '../dist/browser-verdict.js';
import { checkExisting } from '../dist/existing.js';
import { compareSnapshots, snapshot } from '../dist/freshness.js';
import { readModuleEvidence } from '../dist/modules.js';
import { readPythonModules } from '../dist/python-modules.js';
import { readStored } from '../dist/receipt-store.js';
import { receiptReport, startReceipt } from '../dist/receipts.js';
import { trackSources } from '../dist/source.js';
import { assess } from '../dist/verdict.js';

const requestId='867684a7-50aa-423e-ab12-56a4d918906c';
const denied=()=>Object.assign(new Error('synthetic denial'),{code:'EACCES'});
const sha=text=>createHash('sha256').update(text).digest('hex');

// Real bytes, invented timestamps. Host metadata updates cannot reach the
// comparison, so a ctime-only difference is exactly what the test asked for.
function fixture(t) {
  const dir=realpathSync.native(mkdtempSync(join(tmpdir(),'wt-integrity-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:4}));
  const stamps=new Map(), unavailable=new Set(), opened=new Map();
  const state={notify:undefined,watchable:true,onRead:undefined};
  const real={stat:fs.statSync,lstat:fs.lstatSync,fstat:fs.fstatSync,open:fs.openSync,read:fs.readSync,readFile:fs.readFileSync};
  const stamped=(path,stat,options)=>options?.bigint && stamps.has(path)
    ? Object.assign(Object.create(Object.getPrototypeOf(stat)),stat,stamps.get(path)) : stat;
  const guard=path=>{if (unavailable.has(path)) throw denied();};
  t.mock.method(fs,'statSync',(path,options)=>{guard(path);return stamped(path,real.stat(path,options),options);});
  t.mock.method(fs,'lstatSync',(path,options)=>{guard(path);return stamped(path,real.lstat(path,options),options);});
  t.mock.method(fs,'fstatSync',(fd,options)=>stamped(opened.get(fd),real.fstat(fd,options),options));
  t.mock.method(fs,'readFileSync',(path,options)=>{guard(path);return real.readFile(path,options);});
  t.mock.method(fs,'openSync',(path,...rest)=>{const fd=real.open(path,...rest);opened.set(fd,path);return fd;});
  t.mock.method(fs,'readSync',(fd,...rest)=>{state.onRead?.(opened.get(fd));return real.read(fd,...rest);});
  t.mock.method(fs,'watch',(_path,_options,listener)=>{
    if (!state.watchable) throw denied();
    state.notify=listener;
    return Object.assign(new EventEmitter(),{close(){}});
  });
  syncBuiltinESMExports();
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports();});
  const put=(name,text)=>{
    const path=join(dir,name);
    writeFileSync(path,text);
    stamps.set(path,{dev:7n,ino:BigInt(100+stamps.size),mtimeNs:1000n,ctimeNs:1000n});
    return path;
  };
  const touch=(path,fields={ctimeNs:2000n})=>stamps.set(path,{...stamps.get(path),...fields});
  return {dir,put,touch,stamps,unavailable,state};
}

const project={name:'checkout',selected:[{service:'api',root:'/feature',actual:'/feature'}],routes:[]};
const hits=[`request-${requestId}`,`api.${requestId}.hit`];
const loaded=[{service:'api',status:'MATCH',count:1,changed:false}];
const managed=(source,{files=hits,modules=loaded,passed=true}={})=>
  assess(project,new Set(files),passed,source,modules,new Set());
const service={service:'api',status:'MATCH',identity:'MATCH',revision:'MATCH',build:'MATCH',source:'CLEAN',scope:'files',
  instance:'STABLE',markerChanged:false,issues:[],advice:[],participation:'NOT_REQUESTED'};
const existing=(inputs,verdict,exitCode)=>({schemaVersion:1,mode:'existing',check:'checkout',test:'NOT_RUN',verdict,
  requestChecked:false,inputs,services:[service],advice:[],exitCode});
const claim=(mode,report)=>agentEvidence(mode,'checkout',['api'],report).claim;

test('a single metadata field moving with identical bytes is reported as a change',async t=>{
  for (const [name,fields] of [['ctime',{ctimeNs:1001n}],['mtime',{mtimeNs:999n}],['file ID',{ino:9n}],['device',{dev:8n}]]) {
    await t.test(name,async t=>{
      const {put,touch}=fixture(t);
      const file=put('entry.mjs','same');
      const tracker=trackSources([file]);
      touch(file,fields);
      assert.deepEqual(await tracker.finish(),{status:'CHANGED',count:1});
      const [detail,...rest]=tracker.diagnostics();
      assert.deepEqual(rest,[]);
      assert.ok(detail.startsWith(`Only metadata (${name}) differed`),detail);
      assert.match(detail,/restored edits cannot be excluded/);
    });
  }
});

test('unmoved synthetic timestamps are stable, so the change cases are not vacuous',async t=>{
  const {put}=fixture(t);
  const tracker=trackSources([put('entry.mjs','same'),put('client.mjs','same')]);
  assert.deepEqual(await tracker.finish(),{status:'STABLE',count:2});
  assert.deepEqual(tracker.diagnostics(),[]);
});

test('a change delivered after restoration counts even when timestamps never advance', async t=>{
  for (const count of [1, 2]) {
    await t.test(`${count} inputs`, async t=>{
      const {put,state}=fixture(t);
      const files=[put('entry.mjs','initial')];
      if (count===2) files.push(put('other.mjs','initial'));
      const tracker=trackSources(files);
      const file=files.at(-1);
      writeFileSync(file,'changed');
      writeFileSync(file,'initial');
      state.notify('change',count===1?'entry.mjs':'other.mjs');
      assert.deepEqual(await tracker.finish(),{status:'CHANGED',count});
      assert.match(tracker.diagnostics().join(' '),/^File activity was observed for 1 input,/);
    });
  }
});

test('a ctime movement seen by the watcher survives restoration before the final read',async t=>{
  const {put,touch,state}=fixture(t);
  const file=put('entry.mjs','same');
  const tracker=trackSources([file]);
  touch(file);
  state.notify('change','entry.mjs');
  touch(file,{ctimeNs:1000n});
  assert.equal((await tracker.finish()).status,'CHANGED');
  assert.match(tracker.diagnostics().join(' '),/restored edits cannot be excluded/);
});

test('unavailable evidence is never stable and never erases a ctime change',async t=>{
  const cases={
    'final read denied':{act:({unavailable,file})=>unavailable.add(file),want:{status:'UNKNOWN',count:2}},
    'watch denied':{watchable:false,act(){},want:{status:'UNKNOWN',count:2}},
    'closed early':{act:({tracker})=>tracker.close(),want:{status:'UNKNOWN',count:2}},
    'watch denied with ctime change':{watchable:false,act:({touch,file})=>touch(file),want:{status:'CHANGED',count:2,incomplete:true}},
    'closed early with ctime change':{act:({touch,file,tracker})=>{touch(file);tracker.close();},want:{status:'CHANGED',count:2,incomplete:true}},
    'sibling denied with ctime change':{act:({touch,file,other,unavailable})=>{touch(file);unavailable.add(other);},
      want:{status:'CHANGED',count:2,incomplete:true}},
  };
  for (const [name,{act,want,watchable=true}] of Object.entries(cases)) {
    await t.test(name,async t=>{
      const f=fixture(t);
      f.state.watchable=watchable;
      const file=f.put('entry.mjs','same'), other=f.put('client.mjs','same');
      const tracker=trackSources([file,other]);
      act({...f,file,other,tracker});
      assert.deepEqual(await tracker.finish(),want);
    });
  }
});

test('run: ctime-only and unavailable sources withhold success without hiding other findings',async t=>{
  const {put,touch,unavailable}=fixture(t);
  const file=put('entry.mjs','same');
  const moved=trackSources([file]);
  touch(file);
  const changed=await moved.finish();
  const lost=trackSources([file]);
  unavailable.add(file);
  const unknown=await lost.finish();
  assert.equal(claim('run',managed({status:'STABLE',count:1})),'OBSERVED_RUN');
  for (const [source,exit] of [[changed,21],[unknown,22]]) {
    const report=managed(source);
    assert.equal(report.exitCode,exit);
    assert.equal(report.test,'PASS');
    assert.equal(report.runtime,'MATCH');
    assert.equal(claim('run',report),'NONE');
    assert.equal(claim('run',{...report,exitCode:0}),'NONE');
    const wrong=managed(source,{modules:[{...loaded[0],status:'DIFFERENT'}]});
    assert.equal(wrong.exitCode,20);
    const failed=managed(source,{passed:false});
    assert.equal(failed.exitCode,1);
    for (const r of [wrong,failed]) assert.equal(r.source.status,source.status);
  }
  const missing=managed(changed,{files:[]});
  assert.equal(missing.exitCode,21);
  assert.equal(missing.runtime,'UNKNOWN');
});

test('check: a ctime-only or unavailable input withholds the identity claim',async t=>{
  for (const [name,exit,verdict] of [['ctime',21,'CHANGED'],['unavailable',22,'UNKNOWN']]) {
    await t.test(name,async t=>{
      const {put,touch,unavailable}=fixture(t);
      const file=put('wrongtree.json','{}');
      // No definitions: this isolates input tracking from HTTP and Git.
      const report=await checkExisting({name:'checkout',definitions:[],inputs:[file],intervalMs:1,timeoutMs:1,
        assertCurrent(){if (name==='ctime') touch(file); else unavailable.add(file);}},new AbortController().signal);
      assert.equal(report.exitCode,exit);
      assert.equal(report.verdict,verdict);
      assert.equal(claim('check',existing({status:'STABLE',count:1},'MATCH',0)),'REPORTED_IDENTITY');
      assert.equal(claim('check',existing(report.inputs,'MATCH',0)),'NONE');
    });
  }
});

test('browser: missing evidence fails closed and no source stability is reported',()=>{
  const marker=requests=>({ok:true,value:{service:'api',revision:'r',build:'b',instance:'i',requests}});
  const seen={status:'OBSERVED',build:'b'};
  const input={test:'PASS',webBuild:'b',apiBuild:'b',service:'api',revision:'r',requestId,incomplete:false,
    document:seen,script:seen,api:seen,before:marker([]),after:marker([requestId])};
  const complete=assessBrowser(input);
  assert.equal(complete.exitCode,0);
  assert.ok(!('source' in complete) && !('inputs' in complete));
  const result=agentEvidence('browser','checkout',['api'],{...complete,check:'checkout'});
  assert.equal(result.claim,'BROWSER_ASSERTION');
  assert.doesNotMatch(result.scope,/source|input|stable/i);
  for (const gap of [{after:{ok:false,reason:'timeout'}},{script:{status:'UNKNOWN'}},{incomplete:true},{requestId:undefined}]) {
    const report=assessBrowser({...input,...gap});
    assert.equal(report.exitCode,22);
    assert.equal(claim('browser',{...report,check:'checkout'}),'NONE');
  }
});

test('Node modules compare ctime; Python modules compare bytes and rely on declared inputs',async t=>{
  const {dir,put,touch,stamps,unavailable}=fixture(t);
  mkdirSync(join(dir,'.git'));
  writeFileSync(join(dir,'.git','HEAD'),'ref: refs/heads/main\n');
  const node=put('api.mjs','same'), python=put('api.py','same');
  const {dev,ino,mtimeNs,ctimeNs}=stamps.get(node);
  writeFileSync(join(dir,'api.modules'),JSON.stringify({file:node,owner:'match',entry:true,
    print:[dev,ino,mtimeNs,ctimeNs,sha('same')].join(':')})+'\n');
  writeFileSync(join(dir,'api.python-modules'),JSON.stringify({file:python,print:sha('same')})+'\n');
  const readNode=()=>readModuleEvidence(dir,'api');
  const readPython=()=>readPythonModules(dir,'api',dir,python);
  const match=changed=>({status:'MATCH',count:1,changed});
  assert.deepEqual([readNode(),readPython()],[match(false),match(false)]);

  const tracker=trackSources([python]);
  touch(node);touch(python);
  assert.deepEqual(readNode(),match(true));
  assert.equal(managed({status:'STABLE',count:1},{modules:[{service:'api',...readNode()}]}).exitCode,21);
  assert.deepEqual(readPython(),match(false));
  assert.equal(managed(await tracker.finish(),{modules:[{service:'api',...readPython()}]}).exitCode,21);

  unavailable.add(node);unavailable.add(python);
  for (const evidence of [readNode(),readPython()]) {
    assert.equal(evidence.status,'UNKNOWN');
    assert.equal(managed({status:'STABLE',count:1},{modules:[{service:'api',...evidence}]}).exitCode,22);
  }
});

test('build records refuse a file whose ctime moves while it is being read',t=>{
  const {dir,put,touch,state}=fixture(t);
  const entry=put('server.mjs','built');
  put('source.ts','source');
  const selection={entry:'server.mjs',inputs:['source.ts']};
  assert.match(buildRecord(selection,dir).digest,/^[a-f0-9]{64}$/);
  state.onRead=path=>{if (path===entry) touch(entry);};
  assert.throws(()=>buildRecord(selection,dir),/Cannot record this build/);
});

function repository(t) {
  const f=fixture(t);
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)));
  Object.assign(env,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(f.dir,'.git','absent')});
  const git=(...args)=>execFileSync('git',['-c','core.autocrlf=false','-c','user.name=Fixture',
    '-c','user.email=test@example.invalid',...args],{cwd:f.dir,env,stdio:'pipe'});
  const inputs=[f.put('wrongtree.json','{}'),f.put('api.mjs','same')];
  git('init','-q','--template=');git('add','.');git('commit','-qm','fixture');
  return {...f,inputs};
}

test('snapshots compare content across time but refuse ctime movement during a read',t=>{
  const {dir,inputs,touch,state}=repository(t);
  const before=snapshot(dir,inputs);
  assert.equal(before.cleanliness,'CLEAN');
  touch(inputs[1]);
  assert.equal(compareSnapshots(before,snapshot(dir,inputs)),'UNCHANGED');
  let tick=3000n;
  state.onRead=path=>{if (path===inputs[1]) touch(path,{ctimeNs:tick++});};
  const during=snapshot(dir,inputs);
  assert.equal(during.digest,null);
  assert.equal(compareSnapshots(before,during),'UNKNOWN');
});

test('receipts keep ctime-only and unavailable outcomes even when content snapshots match',t=>{
  const {dir,inputs}=repository(t);
  t.mock.method(process,'cwd',()=>dir);
  const selected=[{service:'api',root:dir,actual:dir}];
  const common={directory:dir,inputs,assertCurrent(){}};
  const run=source=>({...managed(source),check:'checkout'});
  const cases=[
    ['run',{...common,selected},source=>run(source)],
    ['check',{...common,definitions:[{directory:dir}]},source=>existing(source,source.status,source.status==='CHANGED'?21:22)],
  ];
  for (const [mode,subject,result] of cases) {
    for (const [status,window,exit] of [['CHANGED','STALE',21],['UNKNOWN','UNKNOWN',22]]) {
      const outcome=result({status,count:2});
      const {id}=startReceipt(subject).save(outcome);
      const {data}=readStored(dir,id);
      assert.equal(compareSnapshots(data.before,data.after),'UNCHANGED');
      const inspected=receiptReport('inspect',[id]).data;
      assert.equal(inspected.verified,false);
      assert.equal(inspected.receipt.mode,mode);
      assert.equal(inspected.receipt.exitCode,exit);
      assert.equal(inspected.receipt.sourceWindow,window);
      const recheck=receiptReport('recheck',[id]);
      assert.equal(recheck.data.freshness,window);
      assert.equal(recheck.exitCode,exit);
      assert.throws(()=>startReceipt(subject).save({...outcome,exitCode:0}),/Invalid or unsupported receipt/);
    }
  }
});
