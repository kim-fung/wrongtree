import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

test('help, version and invalid argument handling work without loading application modules',t=>{
  const cwd=mkdtempSync(join(tmpdir(),'wt-cold-'));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  mkdirSync(join(cwd,'dist'));
  writeFileSync(join(cwd,'package.json'),JSON.stringify({type:'module',version:'expected'}));
  const copy=modules=>{
    for (const file of modules) copyFileSync(`dist/${file}.js`,join(cwd,'dist',file+'.js'));
  };
  const invoke=(status,...args)=>{
    const r=spawnSync(process.execPath,['dist/cli.js',...args],{cwd,encoding:'utf8',timeout:10000});
    assert.equal(r.status,status,r.stderr);
    return status?r.stderr:r.stdout;
  };
  copy(['cli','terminal','commands']);
  assert.match(invoke(0,'--help'),/wrongtree demo/);
  assert.equal(invoke(0,'-v').trim(),'wrongtree expected');
  assert.deepEqual(JSON.parse(invoke(0,'--version','--json')),{schemaVersion:1,version:'expected'});
  assert.equal(JSON.parse(invoke(2,'demo','invalid','--json')).error,'Invalid arguments');
  copy(['config','marker','response-evidence','typescript','discovery','artifact','other-worktree','package-scripts']);
  writeFileSync(join(cwd,'wrongtree.json'),JSON.stringify({services:{},checks:{checkout:{}}}));
  assert.deepEqual(JSON.parse(invoke(0,'list','--json')).checks,['checkout']);
  // Leave package.json parseable by Node while simulating a missing manifest.
  rmSync(join(cwd,'package.json'));
  assert.match(JSON.parse(invoke(2,'--version','--json')).error,/package version/);
});

test('opt-in profiler leaves CLI JSON alone and does not log filenames or command arguments',t=>{
  const cwd=mkdtempSync(join(tmpdir(),'wt-private-'));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  writeFileSync(join(cwd,'wrongtree.json'),JSON.stringify({services:{},checks:{private:{command:['secret']}}}));
  const run=extra=>spawnSync(process.execPath,[...extra,resolve('dist/cli.js'),'list','--json'],{cwd,timeout:10000,encoding:'utf8'});
  const plain=run([]);
  const profiled=run(['--import',new URL('../scripts/bench/profile.mjs',import.meta.url).href]);
  assert.equal(plain.status,0);assert.equal(profiled.status,0);
  assert.equal(plain.stderr,'');assert.equal(profiled.stdout,plain.stdout);
  assert.doesNotMatch(profiled.stderr,/private|wrongtree\.json|secret/);
  const {calls,timeline}=JSON.parse(profiled.stderr.trim().replace(/^WT_PROFILE=/,''));
  assert(calls.readFileSync.count>=1);
  assert(timeline.exit>=timeline.firstOperation && timeline.firstOperation>=timeline.preload);
});
