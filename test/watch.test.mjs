import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { settleFixture } from './settle.mjs';

// WT_TEST_DIST selects a private build without touching shared output.
const module = pathToFileURL(resolve(process.env.WT_TEST_DIST ?? 'dist','watch.js')).href;
const driver = `import {watchCommand} from ${JSON.stringify(module)};
  const controller=new AbortController();
  process.stdin.on('data',()=>controller.abort(130));
  process.exitCode=await watchCommand(process.argv.slice(1),controller);
  process.stdin.destroy();`;
const service = `import {createServer} from 'node:http';
  setTimeout(()=>process.exit(93),30000).unref();
  createServer((req,res)=>res.end('80')).listen(Number(process.env.PORT),'127.0.0.1');`;
const client = `import {appendFileSync,existsSync,writeFileSync} from 'node:fs';
  appendFileSync('runs.log','run\\n');
  if(existsSync('self-edit')) writeFileSync('logic.js','edit '+Date.now()+Math.random());
  const r=await fetch('http://127.0.0.1:'+process.argv[2]);
  if(await r.text()!=='80') process.exit(1);
  if(existsSync('hang')) setTimeout(()=>process.exit(91),20000);`;

async function freePort() {
  const server = createServer().listen(0,'127.0.0.1');
  await once(server,'listening');
  const {port} = server.address();
  await new Promise(done=>server.close(done));
  return port;
}

async function fixture(t) {
  const base = mkdtempSync(join(tmpdir(),'wt watch '));
  const dir = join(base,'project');
  mkdirSync(dir);
  const env = {...Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key))),TEMP:base,TMP:base,TMPDIR:base,HOME:base,USERPROFILE:base,
    GIT_CONFIG_GLOBAL:join(base,'empty'),GIT_CONFIG_NOSYSTEM:'1'};
  const children = [], servers = [];
  t.after(async()=>{
    for (const {child,done} of children) {
      if (child.exitCode===null) { child.stdin.write('stop'); await done; }
    }
    for (const s of servers) { s.closeAllConnections(); await new Promise(done=>s.close(done)); }
    rmSync(base,{recursive:true,force:true,maxRetries:6,retryDelay:100});
  });
  const git = (...args)=>execFileSync('git',['-c','core.autocrlf=false','-c','user.name=Fixture',
    '-c','user.email=test@example.invalid',...args],{cwd:dir,env,encoding:'utf8',stdio:'pipe'}).trim();
  const put = (name,value)=>writeFileSync(join(dir,name),value);
  const port = await freePort();
  const marker = {service:'web',build:'secret-build',instance:'secret-instance-1'};
  let calls = 0;
  const server = createServer((req,res)=>{
    calls++;
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify(marker));
  }).listen(0,'127.0.0.1');
  await once(server,'listening');
  servers.push(server);
  const config = {services:{
    api:{port,entry:'service.mjs'},
    web:{port:server.address().port,identity:{path:'/version',build:'secret-build'}},
  },checks:{
    default:{services:['api'],command:['node','client.mjs',String(port)],inputs:['logic.js','client.mjs']},
    live:{services:['web'],existing:{intervalMs:5},inputs:['logic.js']},
  }};
  put('service.mjs',service);
  put('client.mjs',client);
  put('logic.js','original');
  put('.gitignore','runs.log\nself-edit\nhang\n');
  put('wrongtree.json',JSON.stringify(config));
  git('init','-q','--template=');
  git('add','.');
  git('commit','-qm','base');
  marker.revision = git('rev-parse','HEAD');

  function start(...args) {
    const child = spawn(process.execPath,['--input-type=module','-e',driver,'--',...args],{cwd:dir,env,windowsHide:true});
    let out = '', err = '';
    const waiting = new Set();
    child.stdout.on('data',chunk=>{ out += chunk; for (const wake of waiting) wake(); });
    child.stderr.on('data',chunk=>{ err += chunk; });
    const done = once(child,'close').then(([exit])=>{
      for (const wake of waiting) wake(true);
      for (const secret of [base,marker.revision,'secret-','logic.js','client.mjs','service.mjs']) {
        assert.ok(!(out+err).includes(secret),`Private value in output: ${secret}`);
      }
      return {exit,out,err,events:args.includes('--json')?events():[]};
    });
    children.push({child,done});
    const events = ()=>out.split('\n').slice(0,-1).map(line=>JSON.parse(line));
    async function until(match,count = 1) {
      let wake, timer;
      try {
        return await new Promise((found,reject)=>{
          wake = ended=>{
            const hits = events().filter(match);
            if (hits.length>=count) found(hits[count-1]);
            else if (ended) reject(new Error(`Watch ended early: ${out}${err}`));
          };
          timer = setTimeout(()=>reject(new Error(`No expected event: ${out}${err}`)),20000);
          waiting.add(wake);
          wake();
        });
      } finally { clearTimeout(timer); waiting.delete(wake); }
    }
    return {done,until,events,stop:()=>{ child.stdin.write('stop'); return done; }};
  }
  const runs = ()=>existsSync(join(dir,'runs.log'))?readFileSync(join(dir,'runs.log'),'utf8').trim().split('\n').length:0;
  const clean = async()=>{
    assert.deepEqual(readdirSync(base).filter(f=>f.startsWith('wrongtree-run-')),[]);
    const probe = createServer().listen(port,'127.0.0.1');
    await once(probe,'listening');
    await new Promise(done=>probe.close(done));
  };
  return {dir,put,git,config,marker,start,runs,clean,calls:()=>calls};
}
const is = (event,fields={})=>e=>e.event===event && Object.entries(fields).every(([k,v])=>e[k]===v);
const fast = ['--json','--interval','100','--debounce','150'];

test('invalid arguments and unknown checks fail without output on stdout or execution',async t=>{
  const {start,runs} = await fixture(t);
  for (const args of [['--rerun'],['--interval','99'],['--interval','1e3'],['--interval'],['--debounce','60001'],
    ['--json','--json'],['a','b'],['../x'],['default','--','node','client.mjs'],['--save'],['absent']]) {
    const r = await start(...args).done;
    assert.equal(r.exit,2,args.join(' '));
    assert.equal(r.out,'');
    assert.notEqual(r.err,'');
  }
  assert.match(JSON.parse((await start('--json','--rerun').done).err).error,/Name the check/);
  assert.equal(runs(),0);
});

test('default observation reports edits, executes nothing and never claims verification',async t=>{
  const {start,put,runs} = await fixture(t);
  const w = start(...fast);
  assert.equal((await w.until(is('ready'))).armed,false);
  put('logic.js','edited');
  await w.until(is('invalidated'));
  assert.equal((await w.until(is('settled'))).verified,false);
  const r = await w.stop();
  assert.equal(r.exit,130);
  const summary = r.events.at(-1);
  assert.equal(summary.event,'summary');
  assert.equal(summary.last,null);
  assert.equal(summary.checks,0);
  assert.ok(!r.events.some(e=>e.event==='result'));
  assert.deepEqual(r.events.map(e=>e.sequence),r.events.map((_,i)=>i+1));
  assert.equal(runs(),0);
});

test('one observation never exits zero',async t=>{
  const {start,runs} = await fixture(t);
  settleFixture();
  const r = await start('--once').done;
  assert.ok([21,22].includes(r.exit),r.out+r.err);
  assert.match(r.out,/nothing is verified/);
  assert.match(r.out,/Nothing was verified/);
  assert.equal(runs(),0);
});

test('an armed check runs once and returns its real verdict',async t=>{
  const {dir,start,put,runs,clean} = await fixture(t);
  settleFixture(dir);
  const r = await start('default',...fast,'--rerun','--once').done;
  const result = r.events.find(is('result'));
  assert.equal(result.test,'PASS',r.out+r.err);
  assert.equal(r.exit,result.exitCode);
  assert.ok([0,21].includes(r.exit),r.out);
  assert.equal(runs(),1);
  put('service.mjs',service.replace("'80'","'90'"));
  const failed = await start('default',...fast,'--rerun','--once').done;
  assert.equal(failed.exit,1,failed.out);
  assert.equal(failed.events.find(is('result')).verdict,'TEST_FAILED');
  await clean();
});

test('continuing edits hold back the armed recheck until inputs are quiet',async t=>{
  const {start,put,runs} = await fixture(t);
  const w = start('default','--json','--interval','100','--debounce','1500','--rerun');
  await w.until(is('ready'));
  for (let i=0;i<10;i++) {
    put('logic.js',`edit ${i}`);
    await new Promise(done=>setTimeout(done,250));
    assert.equal(runs(),0);
    assert.ok(!w.events().some(is('checking')));
  }
  await w.until(is('result'));
  const count = w.events().filter(is('result')).length;
  put('logic.js','later');
  assert.equal((await w.until(e=>e.event==='invalidated' && e.resultInvalidated)).event,'invalidated');
  await w.until(is('result'),count+1);
  assert.ok(runs()>=2);
  await w.stop();
});

test('a changed or removed configuration ends the session without running the new command',async t=>{
  const {dir,start,put,config,runs} = await fixture(t);
  for (const change of [
    ()=>{ config.checks.default.command=['node','-e',"require('fs').writeFileSync('injected','yes')"]; put('wrongtree.json',JSON.stringify(config)); },
    ()=>rmSync(join(dir,'wrongtree.json')),
  ]) {
    const before = runs();
    const w = start('default','--json','--interval','100','--debounce','2000','--rerun');
    await w.until(is('ready'));
    change();
    const r = await w.done;
    assert.equal(r.exit,2,r.out+r.err);
    assert.equal(r.events.at(-1).reason,'configuration-changed');
    assert.equal(runs(),before);
    assert.ok(!existsSync(join(dir,'injected')));
  }
});

test('cancelling an active check stops its processes and frees its port',async t=>{
  const {start,put,runs,clean} = await fixture(t);
  put('hang','');
  const w = start('default',...fast,'--rerun');
  await w.until(is('checking'));
  const deadline = Date.now()+10000;
  while (!runs() && Date.now()<deadline) await new Promise(done=>setTimeout(done,25));
  assert.equal(runs(),1);
  const r = await w.stop();
  assert.equal(r.exit,130,r.out+r.err);
  const summary = r.events.at(-1);
  assert.equal(summary.reason,'interrupted');
  assert.equal(summary.cleanupComplete,true);
  assert.equal(summary.last,null);
  await clean();
});

test('a check that edits its own inputs is paused after three attempts and never matches',async t=>{
  const {start,put,runs} = await fixture(t);
  put('self-edit','');
  const w = start('default',...fast,'--rerun');
  await w.until(is('paused'));
  assert.equal(runs(),3);
  const r = await w.stop();
  assert.ok(r.events.filter(is('result')).every(e=>e.exitCode===21),r.out);
  assert.equal(r.events.at(-1).last.invalidated,true);
});

test('missing inputs hold back rechecks until restored',async t=>{
  const {dir,start,put,runs} = await fixture(t);
  const w = start('default','--json','--interval','100','--debounce','1000','--rerun');
  await w.until(is('ready'));
  rmSync(join(dir,'logic.js'));
  await w.until(is('invalidated'));
  await new Promise(done=>setTimeout(done,2000));
  assert.equal(runs(),0);
  put('logic.js','original');
  await w.until(is('result'));
  assert.ok(runs()>=1);
  await w.stop();
});

test('observing a running service notices restarts and removal of identity without executing or verifying',async t=>{
  const {start,marker,runs,calls} = await fixture(t);
  const w = start('live',...fast);
  assert.equal((await w.until(is('ready'))).restartAware,true);
  marker.instance = 'secret-instance-2';
  await w.until(is('service',{status:'RESTARTED'}));
  marker.build = 'secret-build-2';
  await w.until(is('service',{status:'IDENTITY_CHANGED'}));
  marker.instance = 'not valid!';
  assert.equal((await w.until(is('service',{status:'UNAVAILABLE'}))).reason,'invalid');
  const r = await w.stop();
  assert.equal(r.events.at(-1).restarts,1);
  assert.ok(!r.events.some(e=>e.event==='result'));
  assert.ok(calls()>3);
  assert.equal(runs(),0);
});

test('a reverted edit needs an observed restart before a live identity can match again',async t=>{
  const {start,put,marker,runs} = await fixture(t);
  const w = start('live',...fast,'--rerun');
  await w.until(is('result'));
  put('logic.js','edited');
  await w.until(is('result',{verdict:'CHANGED',verificationExitCode:21}));
  put('logic.js','original');
  const held = await w.until(is('result',{reason:'restart-not-observed'}));
  assert.equal(held.verificationExitCode,0);
  assert.equal(held.exitCode,22);
  marker.instance = 'secret-instance-2';
  await w.until(is('service',{status:'RESTARTED'}));
  const restarted = w.events().find(is('service',{status:'RESTARTED'})).sequence;
  await w.until(e=>e.event==='result' && e.sequence>restarted && e.exitCode===0);
  await w.stop();
  assert.equal(runs(),0);
});

test('a commit invalidates a live result even when declared inputs are untouched',async t=>{
  const {start,put,git} = await fixture(t);
  const w = start('live',...fast,'--rerun');
  await w.until(is('result'));
  put('other.txt','new');
  git('add','other.txt');
  git('commit','-qm','next');
  await w.until(is('invalidated',{reason:'git'}));
  await w.until(is('result',{verdict:'DIFFERENT'}));
  await w.stop();
});

test('configuration drift retires a prior match without counting a second run',async t=>{
  const {start,put}=await fixture(t);
  const w=start('live',...fast,'--rerun');
  await w.until(is('result',{exitCode:0}));
  put('wrongtree.json','{}');
  const summary=(await w.done).events.at(-1);
  assert.equal(summary.reason,'configuration-changed');
  assert.equal(summary.last.invalidated,true);
  assert.equal(summary.checks,1);
});

test('browser cleanup rejection is terminal and never exposes project error text',async t=>{
  const {dir,start,put,config}=await fixture(t);
  mkdirSync(join(dir,'node_modules','playwright'),{recursive:true});
  put('node_modules/playwright/index.js',`exports.chromium={launch:async()=>({
    newContext:async()=>{throw Error('secret-context')},close:async()=>{throw Error('secret-cleanup')}
  })}`);
  config.checks.page={browser:{web:'api',api:'web',page:'/',script:'/app.js',request:'/items',webBuild:'web-1',
    revision:'a'.repeat(40),click:'load',result:'price',text:'80'}};
  put('wrongtree.json',JSON.stringify(config));
  const r=await start('page','--rerun','--once',...fast).done;
  assert.equal(r.exit,2);
  const summary=r.events.at(-1);
  assert.equal(summary.reason,'cleanup-unconfirmed');assert.equal(summary.cleanupComplete,false);
  assert.equal(summary.last,null);
});

test('watch CLI bounds inputs and handles termination without running a command',{skip:process.platform==='win32'},async t=>{
  const {dir,put,config,runs}=await fixture(t);
  const cli=resolve('dist/cli.js');
  async function invoke(terminate) {
    const child=spawn(process.execPath,[cli,'watch','default',...fast],{cwd:dir,timeout:10000});
    const done=once(child,'close');let output='';let signalled=false;
    child.stdout.on('data',b=>{output+=b;if(terminate && !signalled && output.includes('"ready"')){signalled=true;child.kill('SIGTERM');}});
    let err='';child.stderr.on('data',b=>err+=b);
    return {exit:(await done)[0],output,err};
  }
  const stopped=await invoke(true);assert.equal(stopped.exit,143);
  assert.equal(JSON.parse(stopped.output.trim().split('\n').at(-1)).cleanupComplete,true);
  config.checks.default.inputs=Array.from({length:257},(_,i)=>`in-${i}.js`);
  put('wrongtree.json',JSON.stringify(config));
  const refused=await invoke(false);assert.equal(refused.exit,2);assert.match(refused.err,/256 inputs/);
  assert.equal(runs(),0);
});

test('a different service cannot clear an edit by briefly changing instance',async t=>{
  const {start,put,marker}=await fixture(t);
  const w=start('live',...fast,'--rerun');
  await w.until(is('result',{exitCode:0}));
  put('logic.js','edited');
  await w.until(is('result',{exitCode:21}));
  put('logic.js','original');
  await w.until(is('result',{reason:'restart-not-observed'}));
  marker.service='other';marker.instance='wrong';
  await w.until(is('result',{exitCode:20}));
  marker.service='web';marker.instance='secret-instance-1';
  const next=await w.until(is('result'),5);
  await w.stop();
  assert.equal(next.exitCode,22);
  assert.equal(next.reason,'restart-not-observed');
});
