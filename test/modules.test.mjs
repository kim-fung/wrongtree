import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import Module from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import { settleFixture } from './settle.mjs';
import { readModuleEvidence } from '../dist/modules.js';
import { windowsEntryArgument } from '../dist/runtime.js';

// Match the managed launcher's path spelling while keeping the observer's
// absolute entry and independent expected root in every scenario.
const launchPath = (cwd, entry) => process.platform === 'win32' ? windowsEntryArgument(cwd, entry) : entry;

const modules = new URL('../dist/modules.js', import.meta.url).href;
const preload = (before = '') => 'data:text/javascript,' + encodeURIComponent(
  `import Module, { syncBuiltinESMExports } from 'node:module'; ${before}
   const { installModuleObserver } = await import(${JSON.stringify(modules)}); installModuleObserver();`);
const loaders = [
  ['native hooks', preload(), true],
  ['fallback hooks', preload('Module.registerHooks = undefined; syncBuiltinESMExports();'), Boolean(Module.register)],
];
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));

function setup(t) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'wrongtree modules ')));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 4 }));
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com',
    '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', ...args], { cwd, env: gitEnv, stdio: 'pipe' });
  const put = (file, text) => {
    mkdirSync(dirname(join(base, file)), { recursive: true });
    writeFileSync(join(base, file), text);
  };
  put('main/price.mjs', 'export default 80;');
  put('main/price.cjs', 'module.exports = 80;');
  put('main/packages/tax/index.mjs', 'export default 1;');
  git(join(base, 'main'), 'init', '-q');
  git(join(base, 'main'), 'add', '.');
  git(join(base, 'main'), 'commit', '-qm', 'base');
  git(join(base, 'main'), 'worktree', 'add', '-q', '--detach', join(base, 'other'));
  git(join(base, 'main'), 'worktree', 'add', '-q', '--detach', join(base, 'main', '.trees', 'nested'));
  const root = join(base, 'main');
  let runs = 0;
  function run(loader, code, { name = 'app.mjs', env = {} } = {}) {
    const dir = join(base, `evidence-${runs++}`);
    mkdirSync(dir);
    put(`main/${name}`, code);
    settleFixture();
    const entry = join(root, name);
    const result = spawnSync(process.execPath, ['--no-deprecation', '--import', loader, launchPath(root,entry)], {
      cwd: root, encoding: 'utf8', timeout: 20000,
      env: { ...gitEnv, NODE_OPTIONS: '', WRONGTREE_DIR: dir, WRONGTREE_SERVICE: 'api', WRONGTREE_ROOT: root,
        WRONGTREE_ENTRY: entry, ...env },
    });
    assert.equal(result.status, 0, result.stderr);
    return { dir, read: () => readModuleEvidence(dir, 'api') };
  }
  return { base, root, git, put, run };
}

for (const [label, loader, supported] of loaders) {
  test(`${label}: classifies imports by worktree`, { skip: !supported }, t => {
    const { base, git, put, run, root } = setup(t);
    const match = (count, changed = false) => ({ status: 'MATCH', count, changed });
    const different = count => ({ status: 'DIFFERENT', count, changed: false });

    assert.deepEqual(run(loader, `import 'node:fs'; import './price.mjs'; import './packages/tax/index.mjs';`).read(), match(3));
    for (const tree of ['../other', './.trees/nested']) {
      assert.deepEqual(run(loader, `import '${tree}/price.mjs';`).read(), different(2), tree);
      assert.deepEqual(run(loader, `await import('${tree}/price.mjs?v=1');`).read(), different(2), tree);
      assert.deepEqual(run(loader, `require('${tree}/price.cjs');`, { name: 'app.cjs' }).read(), different(2), tree);
    }
    assert.deepEqual(run(loader, `require('./price.cjs');`, { name: 'app.cjs' }).read(), match(2));
    assert.deepEqual(run(loader, `import { createRequire } from 'node:module';
      createRequire(import.meta.url)('../other/price.cjs');`).read(), different(2));
    put('main/relay.cjs', `module.exports = require('../other/price.cjs');`);
    assert.deepEqual(run(loader, `import './relay.cjs';`).read(), different(3));

    put('main/node_modules/dep/index.js', 'module.exports = 1;');
    assert.deepEqual(run(loader, `import 'dep';`).read(), match(1));
    put('other/packages/tax/package.json', '{"name":"tax","exports":"./index.mjs"}');
    symlinkSync(join(base, 'other/packages/tax'), join(root, 'node_modules/tax'), 'junction');
    assert.deepEqual(run(loader, `import 'tax';`).read(), different(2));

    // The entry itself is in the wrong worktree.
    assert.deepEqual(run(loader, `import '../other/price.mjs';`, { env: {
      WRONGTREE_ROOT: join(base, 'other') } }).read(), different(2));
    put('library/index.mjs', '');
    git(join(base, 'library'), 'init', '-q');
    assert.equal(run(loader, `import '../library/index.mjs';`).read().status, 'UNKNOWN');
  });

  test(`${label}: accepts an explicit shared root`, { skip: !supported }, t => {
    const { base, run } = setup(t);
    // Same relative entry in the configured shared checkout.
    const shared = join(base, 'other', 'app.mjs');
    writeFileSync(shared, `import './price.mjs';`);
    const dir = join(base, 'shared-evidence');
    mkdirSync(dir);
    const result = spawnSync(process.execPath, ['--import', loader, launchPath(process.cwd(),shared)], { encoding: 'utf8', timeout: 20000,
      env: { ...gitEnv, NODE_OPTIONS: '', WRONGTREE_DIR: dir, WRONGTREE_SERVICE: 'api',
        WRONGTREE_ROOT: join(base, 'other'), WRONGTREE_ENTRY: shared } });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readModuleEvidence(dir, 'api'), { status: 'MATCH', count: 2, changed: false });
    assert.equal(run(loader, '').read().status, 'MATCH');
  });

  test(`${label}: reports an import edited after loading`, { skip: !supported }, t => {
    const { root, run } = setup(t);
    const esm = run(loader, `import './price.mjs';`);
    assert.equal(esm.read().changed, false);
    writeFileSync(join(root, 'price.mjs'), 'export default 90;');
    assert.deepEqual(esm.read(), { status: 'MATCH', count: 2, changed: true });
    const cjs = run(loader, `require('./price.cjs');`, { name: 'app.cjs' });
    rmSync(join(root, 'price.cjs'));
    assert.deepEqual(cjs.read(), { status: 'MATCH', count: 2, changed: true });
    // The service itself changes the file, then keeps serving the old import.
    assert.equal(run(loader, `import './price.mjs'; import { writeFileSync } from 'node:fs';
      writeFileSync(new URL('./price.mjs', import.meta.url), 'export default 70;');`).read().changed, true);
  });
}

test('submodules belong to their checkout unless they are the expected root', t => {
  const { base, git, put, root, run } = setup(t);
  const [, loader] = loaders[0];
  put('library/index.mjs', '');
  git(join(base, 'library'), 'init', '-q');
  git(join(base, 'library'), 'add', '.');
  git(join(base, 'library'), 'commit', '-qm', 'base');
  for (const tree of ['main', 'other']) {
    git(join(base, tree), '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', join(base, 'library'), 'lib');
  }
  assert.equal(run(loader, `import './lib/index.mjs';`).read().status, 'MATCH');
  assert.equal(run(loader, `import '../other/lib/index.mjs';`).read().status, 'DIFFERENT');
  assert.equal(run(loader, `import './index.mjs';`, { name: 'lib/app.mjs',
    env: { WRONGTREE_ROOT: join(root, 'lib') } }).read().status, 'MATCH');
});

test('missing or incomplete observations are UNKNOWN', t => {
  const { base, root, run } = setup(t);
  const [, loader] = loaders[0];
  assert.deepEqual(readModuleEvidence(base, 'api'), { status: 'UNKNOWN', count: 0, changed: false });
  const status = (code, env) => run(loader, code, { env }).read().status;
  assert.equal(status('', { WRONGTREE_ROOT: '' }), 'UNKNOWN');
  assert.equal(status('', { WRONGTREE_ENTRY: join(root, 'price.mjs') }), 'UNKNOWN');
  assert.equal(status('', { NODE_OPTIONS: '--import=data:text/javascript,' }), 'UNKNOWN');
  if (Module.registerHooks) {
    assert.equal(status(`import { registerHooks } from 'node:module'; registerHooks({});`), 'UNKNOWN');
  }
  const good = run(loader, '');
  assert.equal(good.read().status, 'MATCH');
  assert.ok(readFileSync(join(good.dir, 'api.modules'), 'utf8').endsWith('\n'));
  appendFileSync(join(good.dir, 'api.modules'), '{"file":');
  assert.equal(good.read().status, 'UNKNOWN');
});
