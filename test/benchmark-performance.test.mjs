import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { performanceCases } from '../scripts/bench/performance.mjs';

async function ports(count) {
  const sockets = Array.from({length:count}, () => createServer());
  try {
    for (const server of sockets) {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
    }
    return sockets.map(server => server.address().port);
  } finally {
    await Promise.all(sockets.map(server => new Promise(resolve => server.close(resolve))));
  }
}

const config = {services:{api:{entry:'server.mjs', port:3100}},
  checks:{default:{services:['api'], command:['node','--test'], inputs:[]}}};

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'wt perf '));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const env = {...process.env, GIT_CONFIG_GLOBAL:join(root, 'empty'), GIT_CONFIG_NOSYSTEM:'1'};
  for (const key of Object.keys(env)) if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR)$/i.test(key)) delete env[key];
  return {root, env, ports};
}

function result(cwd, [command, name]) {
  let report;
  if (command === 'run') {
    const {checks} = JSON.parse(readFileSync(join(cwd, 'wrongtree.json'), 'utf8'));
    report = {check:name, requests:Number(checks[name].command.at(-1)), exitCode:0, test:'PASS',
      runtime:'MATCH', source:{status:'STABLE'}, participants:[{service:checks[name].services[0], status:'MATCH'}]};
  } else if (command === 'discover') {
    const members = readdirSync(join(cwd, 'packages')).map(dir => ({path:`packages/${dir}`, suggestion:{entry:'server.mjs'}}));
    report = {mode:'discovery', workspace:true, projects:[{path:'.'}, ...members]};
  } else if (command === 'init' && name === '--dry-run') {
    report = {dryRun:true, wouldCreate:true, config};
  }
  return {code:0, ms:15, rssKiB:300, report, stdout:cwd};
}

test('paired commands, concurrent isolation, exact workspace members and starter footprint', async t => {
  let active = 0, peak = 0;
  const invoke = async (cwd, args) => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return result(cwd, args);
  };
  const rows = await performanceCases({...fixture(t), invoke, round:0, stress:false});
  assert.equal(peak, 2);
  assert.equal(rows.length, 7);
  for (const row of rows) {
    assert.equal(row.passed, true, row.name);
    assert.equal(row.ms, 15);
    assert.equal(row.rssKiB, 300);
    for (const [key, value] of Object.entries(row)) {
      if (!['name','kind','passed'].includes(key)) assert.ok(Number.isFinite(value), key);
    }
  }
  const pairs = rows.filter(r => r.kind === 'paired');
  assert.deepEqual(pairs.map(r => r.requests), [1, 50]);
  assert.ok(pairs.every(r => r.baselineFirst === 1 && r.baselineMs > 0 && r.baselineReleased === 1));
  const concurrent = rows.filter(r => r.kind === 'concurrent');
  assert.deepEqual(concurrent.map(r => r.observedRequests), [3, 7]);
  assert.ok(concurrent.every(r => r.overlapMs > 0 && r.portReleased === 1));
  assert.deepEqual(rows.filter(r => r.kind === 'discovery').map(r => r.discovered), [10, 100]);
  const preview = rows.find(r => r.kind === 'onboarding');
  assert.equal(preview.configBytes, Buffer.byteLength(JSON.stringify(config, null, 2) + '\n'));
  assert.equal(preview.unchanged, 1);
});

test('odd stress round retains errors, crossed evidence, duplicate projects and dry-run writes once', async t => {
  let calls = 0;
  const invoke = async (cwd, args) => {
    calls++;
    const data = result(cwd, args);
    if (args[1] === 'http-1') throw new Error(cwd);
    if (args[1] === 'http-50') {
      writeFileSync(join(cwd, 'client.mjs'), 'process.exit(9)');
      return {...data, code:22, report:null};
    }
    if (args[1] === 'concurrent-3') data.report.requests = 7;
    if (args[1] === 'concurrent-7') data.report.participants[0].service = 'concurrent-3';
    if (args[0] === 'discover') data.report.projects[1] = data.report.projects[2];
    if (args[0] === 'init') writeFileSync(join(cwd, 'wrongtree.json'), '{}');
    return data;
  };
  const rows = await performanceCases({...fixture(t), invoke, round:1, stress:true});
  assert.equal(calls, 7);
  assert.equal(rows.length, 7);
  assert.ok(rows.every(r => r.passed === false));
  assert.equal(rows[0].code, null);
  assert.equal(rows[1].code, 22);
  assert.equal(rows[1].baselineFirst, 0);
  assert.equal(rows[1].baselineCode, 9);
  assert.equal(rows[1].baselineReleased, 1);
  assert.deepEqual(rows.filter(r => r.kind === 'discovery').map(r => r.projects), [20, 180]);
  assert.equal(rows.at(-1).unchanged, 0);
  assert.ok(!JSON.stringify(rows).includes('wt perf '));
});
