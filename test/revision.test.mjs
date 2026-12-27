import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readRevision } from '../dist/revision.js';

function repository(t) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(),'wrongtree revision ')));
  t.after(() => rmSync(base,{recursive:true,force:true}));
  const root = join(base,'源码 tree');
  const service = join(root,'my service');
  mkdirSync(service,{recursive:true});
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const git = (...args) => execFileSync('git',[
    '-c','user.name=Test','-c','user.email=test@example.invalid','-c','core.hooksPath=/dev/null',...args,
  ],{cwd:root,encoding:'utf8',env:{...env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(base,'empty')}}).trim();
  git('init','-q');
  const file = join(service,'数据 [ab].js');
  const other = join(service,'数据 a.js');
  const flag = join(root,'--short');
  for (const path of [file,other,flag]) writeFileSync(path,'original\n');
  writeFileSync(join(root,'.gitignore'),'ignored/\n');
  git('add','.');
  git('commit','-qm','initial');
  const revision = git('rev-parse','HEAD');
  const check = (inputs,cleanliness) => assert.deepEqual(readRevision(service,inputs),{revision,cleanliness});
  return {base,root,service,file,other,flag,git,revision,check};
}

test('literal input paths scope staged and unstaged changes from a service subdirectory', t => {
  const {file,other,flag,git,check} = repository(t);
  check([], 'CLEAN');
  writeFileSync(other,'modified');
  check([file,flag],'CLEAN');
  check([other],'DIRTY');
  git('add','.');
  check([other],'DIRTY');
  check([file],'CLEAN');
  writeFileSync(flag,'changed');
  check([flag],'DIRTY');
  check([],'DIRTY');
});

test('untracked files anywhere count for whole-worktree status; ignored inputs are unknown', t => {
  const {root,service,file,check} = repository(t);
  const ignored = join(root,'ignored');
  mkdirSync(ignored);
  const secret = join(ignored,'file');
  writeFileSync(secret,'ignored');
  check([],'CLEAN');
  const extra = join(root,'new.js');
  writeFileSync(extra,'new');
  check([],'DIRTY');
  check([file],'CLEAN');
  check([file,extra],'DIRTY');
  check([extra,secret],'UNKNOWN');
  check([service],'UNKNOWN');
  rmSync(file);
  check([file],'UNKNOWN');
});

test('detached linked worktrees have independent HEAD, index and path boundaries', t => {
  const {base,root,git,file,revision} = repository(t);
  const linked = join(base,'linked');
  git('worktree','add','-q','--detach',linked);
  git('commit','--allow-empty','-qm','next');
  const input = join(linked,'my service','数据 [ab].js');
  assert.deepEqual(readRevision(linked,[input]),{revision,cleanliness:'CLEAN'});
  writeFileSync(input,'edit');
  assert.deepEqual(readRevision(linked,[input]),{revision,cleanliness:'DIRTY'});
  assert.deepEqual(readRevision(linked,[file]),{revision,cleanliness:'UNKNOWN'});
  assert.deepEqual(readRevision(root,[input]),{revision:git('rev-parse','HEAD'),cleanliness:'UNKNOWN'});
  assert.deepEqual(readRevision(base,[]),{revision:null,cleanliness:'UNKNOWN'});
});

test('reading leaves the index untouched and rejects hidden changes and external filters', t => {
  const {root,file,git,check} = repository(t);
  const index = join(root,'.git','index');
  const before = readFileSync(index);
  const modified = statSync(index,{bigint:true}).mtimeNs;
  git('config','core.fsmonitor','echo called > monitor-called');
  check([file],'CLEAN');
  assert.equal(existsSync(join(root,'monitor-called')),false);
  assert.deepEqual(readFileSync(index),before);
  assert.equal(statSync(index,{bigint:true}).mtimeNs,modified);
  git('config','--unset','core.fsmonitor');
  git('update-index','--assume-unchanged','--',file);
  writeFileSync(file,'hidden');
  check([file],'UNKNOWN');
  git('update-index','--no-assume-unchanged','--',file);
  writeFileSync(join(root,'.gitattributes'),'*.js filter=example\n');
  check([file],'UNKNOWN');
});
