import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs, { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackSources } from '../dist/source.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'wrongtree-source-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, '.env');
  writeFileSync(join(dir, '.gitignore'), '.env\n');
  writeFileSync(file, 'initial');
  return { dir, file };
}

test('only distinct declared files count; sibling output is irrelevant', async t => {
  const { dir, file } = fixture(t);
  const second = join(dir, 'app.js');
  writeFileSync(second, '');
  const tracker = trackSources([file, second, file]);
  writeFileSync(join(dir, 'output.log'), 'written during check');
  assert.deepEqual(await tracker.finish(), { status: 'STABLE', count: 2 });
  tracker.close();
  assert.deepEqual(await tracker.finish(), { status: 'STABLE', count: 2 });
});

test('Windows: missing directory event names cannot produce a clean pass', {skip:process.platform!=='win32'}, async t=>{
  const {dir,file}=fixture(t);
  let notify;
  t.mock.method(fs,'watch',(_file,_options,listener)=>{
    notify=listener;
    return Object.assign(new EventEmitter(),{close(){}});
  });
  syncBuiltinESMExports();
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports()});
  const tracker=trackSources([file,join(dir,'.gitignore')]);
  notify('change',null);
  assert.equal((await tracker.finish()).status,'UNKNOWN');
  assert.match(tracker.diagnostics().join(' '),/directory watcher/);
});

test('reading an input with an old access time stays stable', async t => {
  const { file } = fixture(t);
  utimesSync(file, new Date('2000-01-01'), new Date('2022-01-01'));
  const tracker = trackSources([file]);
  readFileSync(file);
  assert.equal((await tracker.finish()).status, 'STABLE');
});

test('sibling watches preserve detection of temporary changes and isolate unrelated files', async t=>{
  const {dir,file}=fixture(t);
  const sibling=join(dir,'résumé 樹.js');
  writeFileSync(sibling,'one');
  const spy=t.mock.method(fs,'watch');
  syncBuiltinESMExports();
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports()});
  const tracker=trackSources([file,sibling]);
  assert.equal(spy.mock.callCount(),process.platform==='win32'?1:2);
  writeFileSync(join(dir,'other.js'),'unrelated');
  writeFileSync(sibling,'two');
  writeFileSync(sibling,'one');
  assert.equal((await tracker.finish()).status,'CHANGED');
  assert.equal(tracker.diagnostics().length,1);
});

test('same-length edits to a declared ignored file invalidate evidence', async t => {
  const { file } = fixture(t);
  const tracker = trackSources([file]);
  writeFileSync(file, 'changed');
  assert.deepEqual(await tracker.finish(), { status: 'CHANGED', count: 1 });
});

test('observable writes survive restoration of contents and mtime', async t => {
  const { file } = fixture(t);
  const time = new Date('2020-01-01T00:00:00Z');
  utimesSync(file, time, time);
  const tracker = trackSources([file]);
  writeFileSync(file, 'changed');
  writeFileSync(file, 'initial');
  utimesSync(file, time, time);
  assert.deepEqual(await tracker.finish(), { status: 'CHANGED', count: 1 });
});

function assertDetail(tracker, { dir }, pattern) {
  const details = tracker.diagnostics();
  assert.equal(details.length, 1);
  assert.match(details[0], pattern);
  assert.ok(!details[0].includes(dir));
  assert.ok(!details[0].includes('.env'));
}

test('diagnostics identify content drift without paths', async t => {
  const source = fixture(t);
  const tracker = trackSources([source.file]);
  writeFileSync(source.file, 'changed');
  assert.equal((await tracker.finish()).status, 'CHANGED');
  assertDetail(tracker, source, /^Contents differed .* 1 input\./);
});

test('diagnostics identify metadata-only drift without excluding restored edits', async t => {
  const source = fixture(t);
  const tracker = trackSources([source.file]);
  utimesSync(source.file, new Date('2020-01-01'), new Date('2020-01-01'));
  assert.equal((await tracker.finish()).status, 'CHANGED');
  assertDetail(tracker, source, /^Only metadata \(mtime.*restored edits cannot be excluded/);
});

test('diagnostics distinguish watcher-only activity from boundary differences', async t => {
  const source = fixture(t);
  let notify;
  t.mock.method(fs, 'watch', (_file, _options, listener) => {
    notify = listener;
    return Object.assign(new EventEmitter(), { close() {} });
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const tracker = trackSources([source.file]);
  notify('rename');
  assert.deepEqual(await tracker.finish(), { status: 'CHANGED', count: 1 });
  assertDetail(tracker, source, /^File activity .*matched at start and end.*restored edits cannot be excluded/);
});

test('stable and incomplete evidence has no drift diagnostics', async t => {
  const { file } = fixture(t);
  const stable = trackSources([file]);
  await stable.finish();
  assert.deepEqual(stable.diagnostics(), []);
  const incomplete = trackSources([file]);
  rmSync(file);
  await incomplete.finish();
  assert.deepEqual(incomplete.diagnostics(), []);
});

test('empty selection and unavailable inputs at either boundary fail closed', async t => {
  const { dir, file } = fixture(t);
  assert.deepEqual(await trackSources([]).finish(), { status: 'UNKNOWN', count: 0 });
  assert.deepEqual(await trackSources([dir]).finish(), { status: 'UNKNOWN', count: 1 });
  const tracker = trackSources([file]);
  rmSync(file);
  assert.deepEqual(await tracker.finish(), { status: 'UNKNOWN', count: 1 });
  const missing = trackSources([file]);
  writeFileSync(file, 'initial');
  assert.deepEqual(await missing.finish(), { status: 'UNKNOWN', count: 1 });
});

test('early close is idempotent and leaves incomplete evidence', async t => {
  const { file } = fixture(t);
  const tracker = trackSources([file]);
  tracker.close();
  tracker.close();
  assert.deepEqual(await tracker.finish(), { status: 'UNKNOWN', count: 1 });
});

test('unavailable inputs never erase known content changes in either order',async t=>{
  for(const missingFirst of [true,false]) {
    const {dir,file}=fixture(t);
    const deleted=join(dir,'deleted.txt');
    writeFileSync(deleted,'initial');
    const tracker=trackSources(missingFirst?[deleted,file]:[file,deleted]);
    writeFileSync(file,'changed');rmSync(deleted);
    const result=await tracker.finish();
    assert.equal(result.status,'CHANGED');
    assert.equal(result.incomplete,true);
    assert.match(tracker.diagnostics().join(' '),/Contents differed/);
  }
});

test('a witnessed metadata change survives loss of the same file',async t=>{
  const {file}=fixture(t);
  let notify;
  t.mock.method(fs,'watch',(_file,_options,listener)=>{
    notify=listener;
    return Object.assign(new EventEmitter(), {close() {}});
  });
  syncBuiltinESMExports();
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports()});
  const tracker=trackSources([file]);
  utimesSync(file,new Date(0),new Date(0));
  notify('change');
  rmSync(file);
  assert.deepEqual(await tracker.finish(),{status:'CHANGED',count:1,incomplete:true});
  assert.match(tracker.diagnostics().join(' '),/became unavailable/);
});
