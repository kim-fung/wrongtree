import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';

const cli = resolve('dist/cli.js');
function run(args, extraEnv = {}, flags = []) {
  const dir = mkdtempSync(join(tmpdir(), 'wrongtree test '));
  try {
    const result = spawnSync(process.execPath, [...flags, cli, ...args], {
      cwd: dir, encoding: 'utf8', timeout: 45000,
      env: {...process.env, TMP: dir, TEMP: dir, TMPDIR: dir, ...extraEnv},
    });
    assert.ifError(result.error);
    assert.deepEqual(readdirSync(dir).filter(name => name.startsWith('wrongtree-')), []);
    assert.ok(!(result.stdout + result.stderr).includes(dir));
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  }
}

test('all three live routes return the right price; only one matches', () => {
  const r = run(['demo']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /correct\s+price PASS\s+runtime MATCH/);
  assert.match(r.stdout, /misrouted\s+price PASS\s+runtime DIFFERENT/);
  assert.match(r.stdout, /missing\s+price PASS\s+runtime UNKNOWN/);
});

for (const [scenario, runtime, exit] of [['correct','MATCH',0],['misrouted','DIFFERENT',20],['missing','UNKNOWN',22]]) {
  test(`JSON and exit code: ${scenario}`, () => {
    const r = run(['demo',scenario,'--json']);
    assert.equal(r.status, exit, r.stderr);
    assert.equal(r.stderr, '');
    assert.deepEqual(JSON.parse(r.stdout), {
      schemaVersion: 1, exitCode: exit, results: [{
        scenario, schemaVersion: 1, test:'PASS', runtime, exitCode: exit,
        participants: [{service:'web',status:'MATCH'},{service:'api',status:runtime}],
      }],
    });
  });
}

test('unknown scenario and missing Git fail cleanly', () => {
  for (const r of [run(['demo','oops','--json']),run(['demo','--json'],{PATH:''})]) {
    assert.equal(r.status, 2);
    assert.equal(r.stdout, '');
    assert.ok(JSON.parse(r.stderr).error);
  }
});

for (const [mode, code] of [['SIGINT',130],['SIGTERM',143],['failure',2]]) {
  test(`cleans up live processes and worktrees on ${mode}`, () => {
    // Inject only into the parent at the point when both demo services are ready.
    const preload = `
      import cp from 'node:child_process';
      import {syncBuiltinESMExports} from 'node:module';
      const fork = cp.fork;
      const children = [];
      cp.fork = (...args) => {
        const child = fork(...args);
        children.push(child);
        child.once('close', () => console.log('closed'));
        return child;
      };
      syncBuiltinESMExports();
      globalThis.fetch = async () => {
        if (process.env.MODE === 'failure') children[0].kill();
        else process.emit(process.env.MODE);
        throw Error('private fixture error');
      };`;
    const r = run(['demo','correct'],{MODE:mode},['--import','data:text/javascript,'+encodeURIComponent(preload)]);
    assert.equal(r.status, code, r.stderr);
    assert.equal(r.stdout.trim().split(/\s+/).join(','), 'closed,closed');
    assert.doesNotMatch(r.stderr, /private fixture error/);
  });
}
