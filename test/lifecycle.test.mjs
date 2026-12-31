import { settleFixture } from './settle.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const cli = resolve('dist/cli.js');
const fixture = `import { createServer } from 'node:http';
  import { writeFileSync } from 'node:fs';
  setTimeout(() => process.exit(93), 15000).unref();
  if (process.env.WAIT) {
    writeFileSync('starting', 'yes');
    setTimeout(() => process.exit(92), 14000);
  } else {
    createServer((req,res) => {
      if(req.url==='/stop') process.exit(1);
      res.end('80');
    }).listen(Number(process.env.PORT), '127.0.0.1');
  }`;
const client = `import { writeFileSync } from 'node:fs';
  import assert from 'node:assert/strict';
  const [port, count, mode] = process.argv.slice(2);
  if(mode==='retry') {
    await fetch('http://127.0.0.1:'+port+'/stop').catch(()=>{});
    setTimeout(()=>process.exit(91),14000);
  }
  for (let i=0; i<Number(count); i++) {
    assert.equal(await (await fetch('http://127.0.0.1:'+port)).text(), '80');
  }
  writeFileSync(mode, 'yes');
  if (mode === 'hang') setTimeout(() => process.exit(91),14000);
  if (mode === 'pass' || mode === 'empty') {
    const other = mode === 'pass' ? 'empty' : 'pass';
    const { existsSync } = await import('node:fs');
    const { setTimeout: delay } = await import('node:timers/promises');
    const deadline = Date.now()+8000;
    while(!existsSync(other)) {
      if (Date.now()>deadline) throw Error('Checks did not overlap');
      await delay(25);
    }
  }`;

async function bind(port=0) {
  const server = createServer().listen(port,'127.0.0.1');
  await once(server,'listening');
  return server;
}
const close = s => new Promise(done=>s.close(done));

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'wt lifecycle 樹 '));
  const env = {...process.env, TEMP:dir, TMP:dir, TMPDIR:dir, HOME:dir, USERPROFILE:dir,
    GIT_CONFIG_GLOBAL:join(dir,'empty-config'), GIT_CONFIG_NOSYSTEM:'1'};
  delete env.WAIT;
  const cwd = join(dir,'project');
  mkdirSync(cwd);
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:4}));
  execFileSync('git',['init','-q','--template='],{cwd,env});
  writeFileSync(join(cwd,'service.mjs'),fixture);
  writeFileSync(join(cwd,'client.mjs'),client);
  const sockets=await Promise.all([bind(),bind()]);
  const [a,b]=sockets.map(s=>s.address().port);
  await Promise.all(sockets.map(close));
  const service = port=>({entry:'service.mjs',port});
  const check = (name,port,count,mode,timeouts={})=>({services:[name],
    command:['node','client.mjs',String(port),String(count),mode], timeouts});
  const checks={
    start:check('api',a,1,'unexpected',{startupMs:350}),
    hang:check('api',a,1,'hang',{testMs:3000}),
    retry:check('api',a,0,'retry',{testMs:3000}),
    shortstop:check('api',a,1,'hang',{testMs:10000,shutdownMs:1}),
    pass:check('api',a,3,'pass'),
    empty:check('other',b,0,'empty'),
    single:check('api',a,1,'single'),
  };
  writeFileSync(join(cwd,'wrongtree.json'),JSON.stringify({services:{api:service(a),other:service(b)},checks}));
  execFileSync('git',['-c','core.autocrlf=false','add','service.mjs','client.mjs','wrongtree.json'],{cwd,env});
  async function run(name,{json=true, interrupt, waiting=false, cleanupFailure=false, lateReady=false}={}) {
    const flags = interrupt ? ['--import','data:text/javascript,'+encodeURIComponent(`
      import {existsSync} from 'node:fs';
      const timer=setInterval(()=>{
        if(existsSync('${interrupt}')){clearInterval(timer);process.emit('SIGINT')}
      },15);timer.unref();`)] : [];
    // Simulate a failed cleanup acknowledgement after actually removing the files.
    if(cleanupFailure) flags.push('--import','data:text/javascript,'+encodeURIComponent(`
      import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
      const remove=fs.rmSync; fs.rmSync=(...args)=>{remove(...args);throw Error('fixture')};
      syncBuiltinESMExports();`));
    // Simulate a delayed poll that sees a readiness file after expiry.
    if(lateReady) flags.push('--import','data:text/javascript,'+encodeURIComponent(`
      import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
      const exists=fs.existsSync; let polled=false;
      fs.existsSync=path=>{
        if(!String(path).endsWith('.ready')) return exists(path);
        if(polled) return true;
        polled=true;
        const now=performance.now.bind(performance);
        Object.defineProperty(performance,'now',{value:()=>now()+1000});
        return false;
      };
      syncBuiltinESMExports();`));
    const child=spawn(process.execPath,[...flags,cli,'run',name,...(json?['--json']:[])],{
      cwd,env:waiting?{...env,WAIT:'1'}:env,windowsHide:true,timeout:25000,killSignal:'SIGKILL',
    });
    let out='',err='';
    child.stdout.on('data',b=>out+=b);
    child.stderr.on('data',b=>err+=b);
    const [exit]=await once(child,'close');
    assert.notEqual(exit,null,`CLI exceeded test deadline: ${out} ${err}`);
    assert.ok(!(out+err).includes(dir));
    return {out,err,exit};
  }
  async function clean() {
    assert.deepEqual(readdirSync(dir).filter(f=>f.startsWith('wrongtree-run-')),[]);
    for(const p of [a,b]) await close(await bind(p));
  }
  return {run,clean,dir:cwd,a};
}

test('startup timeout is bounded, cleans up, and never launches the test',async t=>{
  const {run,clean,dir}=await setup(t);
  const r=await run('start',{waiting:true});
  assert.equal(r.exit,124,r.err);
  assert.equal(r.out,'');
  assert.deepEqual(JSON.parse(r.err),{schemaVersion:1,error:'Service startup timed out after 350 ms. Waiting for api. Check PORT or increase timeouts.startupMs.',stage:'startup',timeoutMs:350,cleanupComplete:true,exitCode:124});
  assert.ok(!existsSync(join(dir,'unexpected')));
  await clean();
});

test('a late readiness marker cannot start a test after the deadline',async t=>{
  const {run,clean,dir}=await setup(t);
  const r=await run('start',{waiting:true,lateReady:true});
  assert.equal(r.exit,124,r.err);
  assert.equal(JSON.parse(r.err).stage,'startup');
  assert.ok(!existsSync(join(dir,'unexpected')));
  await clean();
});

test('a hanging test times out after a real request, with no receipt or port left behind',async t=>{
  const {run,clean,dir}=await setup(t);
  for (const json of [true,false]) {
    const began=performance.now();
    const r=await run('hang',{json});
    assert.equal(r.exit,124,r.err);
    assert.equal(r.out,'');
    assert.ok(existsSync(join(dir,'hang')));
    assert.match(r.err,/Test command timed out after 3000 ms/);
    assert.ok(performance.now()-began<14000,'the command should be stopped before its own expiry');
    if (json) {
      const error=JSON.parse(r.err);
      assert.equal(error.stage,'test');
      assert.equal(error.cleanupComplete,true);
      assert.equal(error.exitCode,124);
    }
    await clean();
  }
  assert.equal((await run('single')).exit,0);
  await clean();
});

test('overlapping runs keep distinct request counts, results and temporary evidence',async t=>{
  const {run,clean}=await setup(t);
  settleFixture();
  const [pass,empty]=await Promise.all([run('pass'),run('empty')]);
  for (const [r,code,n,status] of [[pass,0,3,'MATCH'],[empty,22,0,'UNKNOWN']]) {
    assert.equal(r.exit,code,r.err+r.out);
    const report=JSON.parse(r.out);
    assert.equal(report.requests,n);
    assert.equal(report.runtime,status);
  }
  await clean();
});

test('a stalled client after a service crash cannot hold the run open',async t=>{
  const {run,clean}=await setup(t);
  const r=await run('retry');
  assert.equal(r.exit,124,r.err);
  assert.match(JSON.parse(r.err).error,/Stopped services: api/);
  await clean();
});

test('a conflicting port gives a setup error and leaves the original listener running',async t=>{
  const {run,clean,a}=await setup(t);
  const busy=await bind(a);
  try {
    const r=await run('single');
    assert.equal(r.exit,2,r.err);
    assert.match(JSON.parse(r.err).error,/api: port \d+ is (already in use|unavailable)/);
    assert.ok(busy.listening);
  } finally {await close(busy);}
  await clean();
});

test('interruption during startup or execution cancels the check and frees both ports',async t=>{
  const {run,clean}=await setup(t);
  for(const waiting of [true,false]) {
    const r=await run('hang',{waiting,interrupt:waiting?'starting':'hang'});
    assert.equal(r.exit,130,r.err+r.out);
    assert.equal(JSON.parse(r.err).cleanupComplete,true);
    assert.equal(r.out,'');
    await clean();
  }
});

test('interruption reports unconfirmed cleanup separately from the interrupt code',async t=>{
  const {run}=await setup(t);
  const r=await run('shortstop',{interrupt:'hang'});
  assert.equal(r.exit,130,r.err+r.out);
  const diagnostic=JSON.parse(r.err);
  assert.equal(diagnostic.exitCode,130);
  assert.equal(typeof diagnostic.cleanupComplete,'boolean');
  if (!diagnostic.cleanupComplete) assert.match(diagnostic.error,/Cleanup could not be confirmed/);
});

test('cleanup failure preserves the observed result but never returns a successful receipt',async t=>{
  const {run,clean}=await setup(t);
  const r=await run('single',{cleanupFailure:true});
  assert.equal(r.exit,2,r.err);
  assert.equal(r.out,'');
  const error=JSON.parse(r.err);
  assert.equal(error.cleanupComplete,false);
  assert.equal(error.evidence.test,'PASS');
  assert.equal(error.evidence.runtime,'MATCH');
  assert.equal(error.evidence.requests,1);
  assert.ok(!('exitCode' in error.evidence));
  await clean();
});
