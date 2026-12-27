import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { untilStopped } from '../dist/process.js';
import { CheckTimeout, waitForReady } from '../dist/project.js';

test('close wakes shutdown without advancing the timer', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const child = new EventEmitter();
  let closed = false;
  child.once('close', () => { closed = true; });
  const stopped = untilStopped(child, () => closed, () => true, performance.now()+5000);
  child.emit('close');
  assert.equal(await stopped,true);
  assert.equal(child.listenerCount('close'),0);
});

test('close still requires confirmation that descendants are gone', async () => {
  const child = new EventEmitter();
  let closed = false, probes = 0;
  const stopped = untilStopped(child, () => closed, () => ++probes === 2, performance.now()+5000);
  assert.equal(probes,0);
  closed = true;
  child.emit('close');
  assert.equal(await stopped,true);
  assert.equal(probes,2);
  assert.equal(await untilStopped(child, () => true, () => false, performance.now()),false);
});

test('shutdown deadline removes the close listener without claiming success', async () => {
  const child = new EventEmitter();
  assert.equal(await untilStopped(child, () => false, () => true, performance.now()+10),false);
  assert.equal(child.listenerCount('close'),0);
});

test('readiness requires every marker and respects cancellation and expiry', async t => {
  const dir = mkdtempSync(join(tmpdir(),'wt-ready-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const controller = new AbortController();
  const wait = (pending,ms=5000) => waitForReady(dir,pending,controller.signal,performance.now()+ms,ms);
  writeFileSync(join(dir,'api.ready'),'');
  const pending = new Set(['api','web']);
  const ready = wait(pending);
  assert.deepEqual([...pending],['web']);
  writeFileSync(join(dir,'web.ready'),'');
  await ready;
  assert.equal(pending.size,0);
  await assert.rejects(wait(new Set(['api']),0),CheckTimeout);
  const waiting = wait(new Set(['missing']));
  controller.abort(new Error('service stopped'));
  await assert.rejects(waiting,error => error === controller.signal.reason);
});
