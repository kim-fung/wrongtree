import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadProject, SetupError } from '../dist/config.js';

function fixture(t) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'wrongtree 配置 ')));
  t.after(() => rmSync(dir, {recursive:true, force:true, maxRetries:4}));
  t.mock.method(process, 'cwd', () => dir);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const { execFileSync } = childProcess;
  const git = (...args) => execFileSync('git', args, {cwd:dir, env, stdio:'pipe'});
  git('init', '-q', '--template=');
  writeFileSync(join(dir, 'app.js'), '');
  const services = {app:{entry:'app.js', port:3000}};
  function configure(timeouts) {
    const check = {services:Object.keys(services), command:['node', 'test.js']};
    writeFileSync(join(dir, 'wrongtree.json'), JSON.stringify({services, checks:{
      baseline:check, custom:{...check, timeouts},
    }}));
  }
  return {dir, git, services, configure};
}

test('timeouts default independently per check and include both endpoints', t => {
  const {configure} = fixture(t);
  const defaults = {startupMs:10000, testMs:120000, shutdownMs:5000};
  configure({});
  assert.deepEqual(loadProject('custom').timeouts, defaults);
  configure({testMs:42});
  assert.deepEqual(loadProject('custom').timeouts, {...defaults, testMs:42});
  const limits = {startupMs:1, testMs:2147483647, shutdownMs:23};
  configure(limits);
  assert.deepEqual(loadProject('custom', ['node']).timeouts, limits);
  assert.deepEqual(loadProject('baseline').timeouts, defaults);
});

test('timeouts require a strict object of positive integer millisecond budgets', t => {
  const {configure} = fixture(t);
  for (const invalid of [null, [], true, 1, '100', {testMs:1, extra:2}]) {
    configure(invalid);
    assert.throws(() => loadProject('custom'), SetupError);
  }
  for (const key of ['startupMs', 'testMs', 'shutdownMs']) {
    for (const invalid of [null, false, {}, [], '100', 0, -1, 1.5, 2147483648, 2 ** 53]) {
      configure({[key]:invalid});
      assert.throws(() => loadProject('custom'), {name:'Error', message:new RegExp(`timeouts\\.${key}`)});
    }
  }
});

test('Git runs once per canonical directory per load, including newly nested worktrees', t => {
  const {dir, git, services, configure} = fixture(t);
  git('add', 'app.js');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
  const nested = join(dir, 'inner 樹');
  mkdirSync(nested);
  writeFileSync(join(nested, 'app.js'), '');
  symlinkSync(nested, join(dir, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  services.api = {entry:'inner 樹/app.js', port:3001};
  services.web = {entry:'alias/app.js', root:'alias', port:3002};
  configure();

  const spy = t.mock.method(childProcess, 'execFileSync');
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const resolutions = () => spy.mock.calls.map(({arguments:[file, args, options]}) => {
    assert.equal(file, 'git');
    assert.deepEqual(args, ['rev-parse', '--show-toplevel']);
    return options.cwd;
  });
  const roots = () => loadProject('baseline').selected.map(({root, actual}) => [root, actual]);
  assert.deepEqual(roots(), [[dir, dir], [dir, dir], [dir, dir]]);
  assert.deepEqual(resolutions(), [dir, nested]);

  renameSync(nested, join(dir, 'previous'));
  git('worktree', 'add', '-q', '--detach', nested);
  assert.deepEqual(roots(), [[dir, dir], [dir, nested], [nested, nested]]);
  assert.deepEqual(resolutions(), [dir, nested, dir, nested]);
});
