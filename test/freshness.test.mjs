import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { compareSnapshots, snapshot } from '../dist/freshness.js';

function fixture(t) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(),'wrongtree freshness ')));
  t.after(() => rmSync(base,{recursive:true,force:true}));
  const root = join(base,'repo');
  const dir = join(root,'project');
  mkdirSync(dir,{recursive:true});
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const git = (...args) => execFileSync('git',[
    '-c','user.name=Test','-c','user.email=test@example.invalid','-c','core.hooksPath=/dev/null',...args,
  ],{cwd:root,env:{...env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(base,'empty')}});
  git('init','-q');
  const config = join(dir,'wrongtree.json');
  const file = join(dir,'数据.js');
  const other = join(root,'same.js');
  writeFileSync(config,'{}');
  for (const path of [file,other]) writeFileSync(path,'original');
  git('add','.');
  git('commit','-qm','initial');
  return {base,root,dir,config,file,other,git,take:() => snapshot(dir,[config,file])};
}

test('distinct declared paths and config bytes determine the digest independently of order', t => {
  const {dir,config,file,other,take} = fixture(t);
  const a = take();
  assert.equal(a.cleanliness,'CLEAN');
  assert.match(a.digest,/^[a-f0-9]{64}$/);
  assert.equal(a.count,2);
  assert.deepEqual(snapshot(dir,[file,config,file]),a);
  assert.equal(compareSnapshots(a,take()),'UNCHANGED');
  assert.equal(compareSnapshots(a,snapshot(dir,[config,other])),'STALE');
  writeFileSync(config,'[]');
  const b = take();
  assert.notEqual(a.digest,b.digest);
  writeFileSync(file,'modified');
  const c = take();
  assert.notEqual(b.digest,c.digest);
  assert.equal(compareSnapshots(b,c),'STALE');
  assert.equal(compareSnapshots(c,c),'UNKNOWN');
});

test('whole-worktree changes and new revisions guard unchanged input bytes', t => {
  const {root,other,git,take} = fixture(t);
  const a = take();
  const extra = join(root,'untracked');
  for (const path of [extra,other]) {
    writeFileSync(path,'changed');
    const b = take();
    assert.equal(b.cleanliness,'DIRTY');
    assert.equal(b.digest,a.digest);
    assert.equal(compareSnapshots(a,b),'STALE');
    assert.equal(compareSnapshots(b,a),'UNKNOWN');
    if (path === extra) rmSync(extra);
  }
  git('commit','-qam','next');
  const c = take();
  assert.equal(c.cleanliness,'CLEAN');
  assert.equal(a.digest,c.digest);
  assert.notEqual(a.revision,c.revision);
  assert.equal(compareSnapshots(a,c),'STALE');
});

test('incomplete, outside, missing, non-file and oversized inputs fail privately', t => {
  const {base,dir,config,file,take} = fixture(t);
  const a = take();
  const outside = join(base,'private');
  writeFileSync(outside,'secret');
  for (const b of [snapshot(base,[outside]),snapshot(dir,[]),snapshot(dir,[config,outside]),
    snapshot(dir,[config,dir]),snapshot(dir,[config,'relative']),snapshot(dir,[config,join(dir,'missing')])]) {
    assert.equal(b.cleanliness,'UNKNOWN');
    assert.equal(b.digest,null);
    assert.equal(compareSnapshots(a,b),'UNKNOWN');
    assert.doesNotMatch(JSON.stringify(b),/private|secret|wrongtree|ENOENT/);
  }
  assert.equal(compareSnapshots(a,{...a,revision:null}),'UNKNOWN');
  assert.equal(compareSnapshots(a,{...a,digest:null}),'UNKNOWN');
  assert.equal(compareSnapshots(a,{...a,count:0}),'UNKNOWN');
  truncateSync(file,8 * 1024 * 1024 + 1);
  assert.equal(take().cleanliness,'UNKNOWN');
  const many = Array.from({length:257},(_,i) => join(dir,String(i)));
  for (const path of many) writeFileSync(path,'');
  assert.equal(snapshot(dir,many).cleanliness,'UNKNOWN');
});

test('rejects linked ancestors, linked files and unreadable files', t => {
  const {root,dir,file,take} = fixture(t);
  const alias = join(root,'alias');
  symlinkSync(dir,alias,'junction');
  assert.equal(snapshot(dir,[join(alias,'数据.js')]).cleanliness,'UNKNOWN');
  if (process.platform !== 'win32') {
    const link = join(dir,'link');
    symlinkSync(file,link);
    assert.equal(snapshot(dir,[link]).cleanliness,'UNKNOWN');
    chmodSync(file,0);
    assert.equal(take().cleanliness,'UNKNOWN');
  }
});
