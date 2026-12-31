import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { terminal } from '../dist/terminal.js';

const cli = resolve('dist/cli.js');
function invoke(cwd, ...args) {
  const r = spawnSync(process.execPath, [cli, ...args], {cwd, encoding:'utf8', timeout:10000});
  assert.ifError(r.error);
  assert.doesNotMatch(r.stdout + r.stderr, /\x1b/);
  return r;
}

test('discover named checks from a subdirectory without executing commands or revealing arguments', t => {
  const dir = mkdtempSync(join(tmpdir(),'wt-list-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const cwd = join(dir,'sub');
  mkdirSync(cwd);
  const config = join(dir,'wrongtree.json');
  const spec = {services:{}, checks:{two:{command:['private-argument']}, one:{}}};
  writeFileSync(config, JSON.stringify(spec));
  const r = invoke(cwd,'list','--json');
  assert.equal(r.status,0);
  assert.deepEqual(JSON.parse(r.stdout), {schemaVersion:1,checks:['one','two']});
  assert.match(invoke(cwd,'list').stdout, /wrongtree doctor one/);
  assert.match(invoke(cwd,'doctor').stderr,/Available: one, two/);
  assert.equal(invoke(cwd,'list','two').status,2);
  spec.checks['bad\nname'] = {};
  writeFileSync(config,JSON.stringify(spec));
  assert.equal(invoke(cwd,'list').status,2);
});

test('version agrees with the manifest, help shows the first command', () => {
  const version = JSON.parse(readFileSync('package.json','utf8')).version;
  assert.equal(invoke('.', '-v').stdout.trim(),`wrongtree ${version} (built from source)`);
  assert.equal(JSON.parse(invoke('.', '--version','--json').stdout).version,version);
  assert.match(invoke('.', '--help').stdout,/wrongtree demo/);
});

test('color is optional and preserves the words in the report', () => {
  const example = {check:'checkout',test:'PASS',runtime:'UNKNOWN',source:{status:'CHANGED',count:2},
    requests:1,participants:[{service:'web',status:'UNKNOWN'}],modules:[],advice:['Check web.'],rerun:'wrongtree run checkout'};
  const plain = terminal(false).report(example);
  const ansi = terminal(true).report(example);
  assert.match(ansi,/\x1b\[33mUNKNOWN/);
  assert.equal(ansi.replace(/\x1b\[\d+m/g,''), plain);
  assert.match(plain,/1 tracked request · 2 inputs/);
  assert.match(plain,/Next steps\n  Check web./);
});
