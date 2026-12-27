import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { settleFixture } from './settle.mjs';

const cli = resolve('dist/cli.js');

async function run(t, ext, scenario = 'match') {
  const base = mkdtempSync(join(tmpdir(),'wt-native-'));
  t.after(() => rmSync(base,{recursive:true,force:true,maxRetries:4}));
  const cwd = join(base,'app');
  mkdirSync(cwd);
  const git = (...args) => execFileSync('git',args,{cwd,stdio:'pipe'});
  git('init','-q');
  if (scenario === 'other') {
    const help = spawnSync('git',['worktree','add','-h'],{cwd,encoding:'utf8'});
    if (!(help.stdout + help.stderr).includes('--orphan')) return t.skip('Fixture requires git worktree add --orphan');
    git('worktree','add','--orphan','-b','alternate','../other');
  }
  const probe = createServer();
  await new Promise((done,fail) => probe.once('error',fail).listen(0,'127.0.0.1',done));
  const {port} = probe.address();
  await new Promise(done => probe.close(done));
  const entry = `server.${ext}`;
  const helper = scenario === 'other' ? '../other/value.ts' : './value.ts';
  const common = ext === 'cts';
  const write = (file,text) => writeFileSync(join(cwd,file),text);
  write('package.json',JSON.stringify({type:common ? 'commonjs' : 'module'}));
  write(helper,scenario === 'unsupported' ? 'enum SecretValue { A, B }\nexport const value = SecretValue.A;'
    : `const value: string = 'ok'; ${common ? 'module.exports = {value};' : 'export {value};'}`);
  write(entry, (common ? `const {createServer} = require('node:http'); const {value} = require('${helper}');`
    : `import {createServer} from 'node:http'; import {value} from '${helper}';`) + `
    const port: number = Number(process.env.PORT);
    createServer((req,res) => res.end(value)).listen(port,'127.0.0.1');`);
  write('client.mjs', `import {writeFileSync} from 'node:fs';
    const response = await fetch('http://127.0.0.1:${port}/');
    if (await response.text() !== 'ok') throw Error();
    ${scenario === 'edit' ? "writeFileSync('value.ts','// edited');" : ''}`);
  write('wrongtree.json',JSON.stringify({services:{api:{entry,port}},
    checks:{default:{services:['api'],command:[process.execPath,'client.mjs']}}}));
  settleFixture(cwd);
  const flags = scenario==='parent-strip' ? ['--experimental-strip-types'] : [];
  const r = spawnSync(process.execPath,[...flags,cli,'run','--json'],{cwd,encoding:'utf8',timeout:30000});
  assert.ifError(r.error);
  assert.doesNotMatch(r.stdout + r.stderr,/SecretValue/);
  if (scenario === 'unsupported') {
    assert.equal(r.status,2,r.stderr);
    assert.equal(r.stdout,'');
    return JSON.parse(r.stderr);
  }
  const report = JSON.parse(r.stdout);
  assert.equal(r.status,report.exitCode);
  assert.equal(report.test,'PASS',r.stdout);
  assert.equal(report.requests,1);
  return report;
}

for (const ext of ['ts','mts','cts']) test(`managed .${ext} loads a typed .ts helper`,async t => {
  const report = await run(t,ext);
  assert.equal(report.runtime,'MATCH');
  assert.equal(report.source.status,'STABLE',JSON.stringify(report));
  assert.deepEqual(report.modules,[{service:'api',status:'MATCH',count:2,changed:false}]);
  assert.equal(report.exitCode,0);
});

test('explicit CLI type stripping also works in a fresh service process',async t=>{
  const report = await run(t,'mts','parent-strip');
  assert.equal(report.exitCode,0,JSON.stringify(report));
  assert.equal(report.runtime,'MATCH');
});

test('typed helper edited after loading',async t => {
  const report = await run(t,'mts','edit');
  assert.equal(report.modules[0].changed,true);
  assert.equal(report.source.status,'CHANGED');
  assert.equal(report.exitCode,21);
});

test('typed helper from another worktree',async t => {
  const report = await run(t,'ts','other');
  if (!report) return;
  assert.equal(report.modules[0].status,'DIFFERENT');
  assert.equal(report.runtime,'DIFFERENT');
  assert.equal(report.exitCode,20);
});

test('unsupported TypeScript syntax stops startup',async t => {
  const report = await run(t,'ts','unsupported');
  assert.match(report.error,/erasable TypeScript/);
});
