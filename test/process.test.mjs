import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { launch } from '../dist/process.js';
import { SetupError } from '../dist/config.js';

const windows = process.platform === 'win32';
// Every fixture expires by itself, even if the test runner is killed.
const expire = 'setTimeout(()=>process.exit(99),20000);';
const ready = file => `require('fs').writeFileSync(${JSON.stringify(file)},String(process.pid));`;
const node = script => [process.execPath, '-e', script];

function alive(pid) {
  try { process.kill(pid,0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

async function pidFrom(file) {
  const deadline = Date.now()+10000;
  while (!existsSync(file) || !readFileSync(file,'utf8')) {
    assert.ok(Date.now() < deadline,'fixture did not start');
    await delay(20);
  }
  return Number(readFileSync(file,'utf8'));
}

function temp(t) {
  const cwd = mkdtempSync(join(tmpdir(),'wrongtree-process-'));
  t.after(() => rmSync(cwd,{recursive:true,force:true,maxRetries:4}));
  return cwd;
}

function start(t, command, cwd) {
  const proc = launch(command,cwd,process.env,true);
  t.after(() => proc.stop(5000));
  return proc;
}

test('reports exit codes and stops cleanly after a normal exit', async t => {
  const cwd = temp(t);
  for (const code of [0,7]) {
    const proc = start(t,node(`process.exit(${code})`),cwd);
    assert.equal(await proc.finished,code);
    assert.equal(await proc.stop(1000),true);
  }
  assert.equal(await start(t,['node','-e','process.exit(3)'],cwd).finished,3);
});

test('runs npm without a shell', async t => {
  assert.equal(await start(t,['npm','--version'],temp(t)).finished,0);
});

test('reports spawn failures as setup errors with nothing to stop', async t => {
  const cwd = temp(t);
  for (const [command,dir] of [[['wrongtree-no-such-command'],cwd], [node(''),join(cwd,'missing')], [['bad\0name'],cwd]]) {
    const proc = start(t,command,dir);
    await assert.rejects(proc.finished,SetupError);
    assert.equal(await proc.stop(1000),true);
  }
});

test('an unobserved spawn failure is not an unhandled rejection', async t => {
  const proc = start(t,['wrongtree-no-such-command'],temp(t));
  await delay(100);
  assert.equal(await proc.stop(1000),true);
});

test('stops the owned tree once and leaves other processes alone', async t => {
  const cwd = temp(t);
  const other = spawn(process.execPath,['-e',expire],{stdio:'ignore',windowsHide:true});
  t.after(() => other.kill('SIGKILL'));
  const leaf = `${expire}${ready(join(cwd,'leaf'))}`;
  const proc = start(t,node(`${expire}require('child_process').spawn(process.execPath,['-e',${JSON.stringify(leaf)}],{stdio:'ignore',windowsHide:true});${ready(join(cwd,'root'))}`),cwd);
  const pids = [await pidFrom(join(cwd,'root')), await pidFrom(join(cwd,'leaf'))];
  const first = proc.stop(8000);
  assert.equal(proc.stop(1),first);
  assert.equal(await first,true);
  assert.deepEqual(pids.map(alive),[false,false]);
  assert.equal(await proc.stop(8000),true);
  assert.equal(alive(other.pid),true);
});

test('stops several processes concurrently', async t => {
  const cwd = temp(t);
  const files = ['a','b','c'].map(name => join(cwd,name));
  // On POSIX all three children can exit before the first 5 ms tick. Give
  // them a real graceful shutdown interval so the timer tests responsiveness.
  const graceful = windows ? '' : `process.on('SIGTERM',()=>setTimeout(()=>process.exit(0),60));`;
  const procs = files.map(file => start(t,node(`${expire}${graceful}${ready(file)}`),cwd));
  const pids = await Promise.all(files.map(pidFrom));
  let ticks = 0;
  const timer = setInterval(() => ticks++,5);
  try { assert.deepEqual(await Promise.all(procs.map(p => p.stop(8000))),[true,true,true]); }
  finally { clearInterval(timer); }
  assert.ok(ticks > 0,'stop must not block the event loop');
  assert.deepEqual(pids.map(alive),[false,false,false]);
});

test('an exhausted budget returns promptly without claiming closure', async t => {
  const cwd = temp(t), file = join(cwd,'root');
  const proc = start(t,node(`${expire}${ready(file)}`),cwd);
  const pid = await pidFrom(file);
  const began = Date.now();
  assert.equal(await proc.stop(0),false);
  assert.ok(Date.now()-began < 2000);
  // Failed shutdown deliberately unrefs the child. Keep the test runner alive
  // only long enough to verify that the forced termination reached it.
  let timer;
  try {
    await Promise.race([proc.finished,new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(new Error('child never closed')),5000);
    })]);
  } finally { clearTimeout(timer); }
  assert.equal(alive(pid),false);
});

test('POSIX: lets a process handle SIGTERM', {skip:windows}, async t => {
  const cwd = temp(t), file = join(cwd,'root');
  const proc = start(t,node(`${expire}process.on('SIGTERM',()=>process.exit(42));${ready(file)}`),cwd);
  await pidFrom(file);
  assert.equal(await proc.stop(4000),true);
  assert.equal(await proc.finished,42);
});

test('POSIX: kills a process that ignores SIGTERM within the budget', {skip:windows}, async t => {
  const cwd = temp(t), file = join(cwd,'root');
  const proc = start(t,node(`${expire}process.on('SIGTERM',()=>{});${ready(file)}`),cwd);
  const pid = await pidFrom(file);
  const began = Date.now();
  assert.equal(await proc.stop(2000),true);
  assert.ok(Date.now()-began < 2500);
  assert.equal(alive(pid),false);
});

test('POSIX: stops background descendants after the root exits', {skip:windows}, async t => {
  const cwd = temp(t), file = join(cwd,'leaf');
  const leaf = `${expire}${ready(file)}`;
  const proc = start(t,node(`require('child_process').spawn(process.execPath,['-e',${JSON.stringify(leaf)}],{stdio:'ignore'}).unref()`),cwd);
  assert.equal(await proc.finished,0);
  const pid = await pidFrom(file);
  assert.equal(await proc.stop(4000),true);
  assert.equal(alive(pid),false);
});
