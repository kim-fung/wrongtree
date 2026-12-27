import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import { readPythonModules } from '../dist/python-modules.js';

const integration = fileURLToPath(new URL('../integrations/python', import.meta.url));
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GIT_|PYTHON|WRONGTREE_)/i.test(key)));
// Keeps bytecode out of the shipped integration directory.
env.PYTHONDONTWRITEBYTECODE = '1';
const python = ['python3', 'python'].map(command => spawnSync(command, ['-c',
  'import sys; assert sys.version_info >= (3, 10); print(sys.executable)'], { encoding: 'utf8', env, timeout: 20000 }))
  .find(result => result.status === 0)?.stdout.trim();
const options = { skip: python ? false : 'Python 3.10 or newer is not available' };
const launcher = `import sys; sys.path.insert(0, ${JSON.stringify(integration)})
import wt_imports; wt_imports.install(); wt_imports.load_entry('__wrongtree_app__')`;

function setup(t) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'wrongtree python ')));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 4 }));
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com',
    '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', ...args],
  { cwd: join(base, cwd), env, stdio: 'pipe' });
  const put = (file, text) => {
    mkdirSync(dirname(join(base, file)), { recursive: true });
    writeFileSync(join(base, file), text);
    return join(base, file);
  };
  put('main/price.py', 'VALUE = 80\n');
  put('main/shop/__init__.py', '');
  put('main/shop/tax.py', 'from . import rate\n');
  put('main/shop/rate.py', 'VALUE = 1\n');
  git('main', 'init', '-q');
  git('main', 'add', '.');
  git('main', 'commit', '-qm', 'base');
  git('main', 'worktree', 'add', '-q', '--detach', join(base, 'other'));
  let runs = 0;
  function run(code, { extra = {}, root = join(base, 'main'), entry = join(base, 'main/app.py'), args = ['-c', launcher], fails = false } = {}) {
    const dir = join(base, `evidence-${runs++}`);
    mkdirSync(dir);
    if (code !== undefined) put('main/app.py', code);
    const result = spawnSync(python, args, { cwd: base, encoding: 'utf8', timeout: 30000,
      env: { ...env, WRONGTREE_DIR: dir, WRONGTREE_SERVICE: 'api', WRONGTREE_ROOT: root, WRONGTREE_ENTRY: entry, ...extra } });
    if (!fails) assert.equal(result.status, 0, result.stderr);
    return { dir, result, log: join(dir, 'api.python-modules'),
      read: observed => readPythonModules(dir, 'api', root, entry, observed) };
  }
  const python3 = (...args) => execFileSync(python, args, { cwd: base, env, stdio: 'pipe', encoding: 'utf8' });
  return { base, git, put, run, python3 };
}

const match = (count, changed = false) => ({ status: 'MATCH', count, changed });
const from = path => `import sys; sys.path.insert(0, ${JSON.stringify(path)})\n`;

test('Python: records the entry and its helpers, without the standard library', options, t => {
  const { base, run } = setup(t);
  const observed = new Set();
  const good = run(`import email.message, sqlite3, decimal, price, shop.tax\nassert __name__ == '__wrongtree_app__'
assert sys.modules[__name__].price is price\n`.replace('import ', 'import sys, '));
  assert.deepEqual(good.read(observed), match(5));
  assert.ok(observed.has(join(base, 'main', 'price.py')));
  assert.ok(!JSON.stringify(good.read()).includes('main'));
});

test('Python: reports files from a sibling worktree', options, t => {
  const { base, put, run } = setup(t);
  const other = join(base, 'other');
  const different = count => ({ status: 'DIFFERENT', count, changed: false });
  assert.deepEqual(run(`${from(other)}import price\n`).read(), different(2));
  assert.deepEqual(run(`import importlib.util\nspec = importlib.util.spec_from_file_location('p', ${JSON.stringify(join(other, 'price.py'))})
spec.loader.exec_module(importlib.util.module_from_spec(spec))\n`).read(), different(2));
  assert.deepEqual(run('', { root: other }).read(), different(1));
  assert.deepEqual(run(undefined, { root: other, entry: put('other/app.py', 'import price\n') }).read(), match(2));
  symlinkSync(join(other, 'shop'), join(base, 'main', 'linked'), 'junction');
  assert.deepEqual(run('import linked.rate\n').read(), different(3));
  // Unsupported files still show who owns them.
  put('library/loose.py', '');
  assert.equal(run(`${from(join(base, 'library'))}import loose\n`).read().status, 'UNKNOWN');
});

test('Python: reports source edited after loading', options, t => {
  const { base, put, run } = setup(t);
  const edited = run('import price\n');
  assert.deepEqual(edited.read(), match(2));
  put('main/price.py', 'VALUE = 90\n');
  assert.deepEqual(edited.read(), match(2, true));
  const removed = run('import price\n');
  rmSync(join(base, 'main', 'price.py'));
  assert.deepEqual(removed.read(), match(2, true));
  put('main/price.py', 'VALUE = 80\n');
  assert.deepEqual(run(`import price\nopen(price.__file__, 'w').write('VALUE = 70')\n`).read(), match(2, true));
});

test('Python: ignores stale bytecode for project files', options, t => {
  const { base, put, run, python3 } = setup(t);
  for (const [name, stale, fresh] of [['price.py', 'VALUE = 80\n', 'VALUE = 90\n'],
    ['app.py', 'raise SystemExit(3)#\n', 'import price as p   \n']]) {
    const file = put(`main/${name}`, stale);
    const { atime, mtime } = statSync(file);
    python3('-c', `import py_compile, sys; py_compile.compile(sys.argv[1], doraise=True)`, file);
    // Equal size and time make the old bytecode look valid to Python.
    assert.equal(stale.length, fresh.length);
    writeFileSync(file, fresh);
    utimesSync(file, atime, mtime);
  }
  assert.equal(python3('-c', `${from(join(base, 'main'))}import price; print(price.VALUE)`).trim(), '80');
  assert.deepEqual(run(undefined).read(), match(2));
  assert.deepEqual(run('import price\nassert price.VALUE == 90\n').read(), match(2));
});

test('Python: excludes packages in a virtual environment', options, t => {
  const { base, put, run, python3 } = setup(t);
  python3('-m', 'venv', '--without-pip', join(base, 'main', '.venv'));
  const executable = join(base, 'main', '.venv', ...(process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python']));
  const packages = execFileSync(executable, ['-c', 'import sysconfig; print(sysconfig.get_path("purelib"))'],
    { env, encoding: 'utf8' }).trim();
  writeFileSync(join(packages, 'dep.py'), '');
  symlinkSync(join(base, 'other', 'shop'), join(packages, 'editable'), 'junction');
  const start = (code, name) => {
    const dir = join(base, name);
    mkdirSync(dir);
    const root = join(base, 'main');
    const entry = put('main/app.py', code);
    execFileSync(executable, ['-c', launcher], { stdio: 'pipe', env: { ...env, WRONGTREE_DIR: dir,
      WRONGTREE_SERVICE: 'api', WRONGTREE_ROOT: root, WRONGTREE_ENTRY: entry } });
    return readPythonModules(dir, 'api', root, entry);
  };
  assert.deepEqual(start('import dep\n', 'venv-package'), match(1));
  assert.deepEqual(start('import editable\n', 'venv-link'), { status: 'DIFFERENT', count: 2, changed: false });
  const info=join(packages,'dep-1.0.dist-info');
  mkdirSync(info);
  writeFileSync(join(info,'METADATA'),'Name: dep\nVersion: 1.0\n');
  writeFileSync(join(info,'direct_url.json'),JSON.stringify({url:'file:///other/project',dir_info:{}}));
  writeFileSync(join(info,'RECORD'),'dep.py,,\n');
  assert.equal(start('import dep\n','venv-copy').status,'UNKNOWN');
  assert.equal(run('').read().status, 'MATCH');
});

test('Python: unsupported ways to load code are UNKNOWN', options, t => {
  const { base, put, run, python3 } = setup(t);
  const status = (code, settings) => run(code, settings).read().status;
  const main = join(base, 'main');
  put('main/bare_source.py', '');
  python3('-c', 'import py_compile, sys; py_compile.compile(sys.argv[1], cfile=sys.argv[2])',
    join(main, 'bare_source.py'), join(main, 'bare.pyc'));
  assert.equal(status('import bare\n'), 'UNKNOWN');
  python3('-c', `import zipfile, sys; zipfile.ZipFile(sys.argv[1], 'w').writestr('zipped.py', '')`, join(main, 'lib.zip'));
  assert.equal(status(`${from(join(main, 'lib.zip'))}import zipped\n`), 'UNKNOWN');
  assert.equal(status(`import runpy\nrunpy.run_path(${JSON.stringify(join(main, 'price.py'))})\n`), 'UNKNOWN');
  assert.equal(status(`path = ${JSON.stringify(join(main, 'price.py'))}\nexec(compile(open(path).read(), path, 'exec'))\n`), 'UNKNOWN');
  assert.equal(status(`import sys, importlib, importlib.util
class Custom:
    def find_spec(self, name, path=None, target=None):
        return importlib.util.spec_from_loader(name, self) if name == 'virtual' else None
    def create_module(self, spec): return None
    def exec_module(self, module): exec('x = 1', module.__dict__)
sys.meta_path.insert(0, Custom())
importlib.import_module('virtual')
import wave\n`), 'UNKNOWN');
  assert.equal(status(`import subprocess, sys\nsubprocess.run([sys.executable, '-c', ''], check=True)\n`), 'UNKNOWN');
  assert.equal(status(`import os\nos.system('echo fixture')\n`), 'UNKNOWN');
  assert.equal(status(`import subprocess\nsubprocess.run('echo fixture', shell=True, check=True)\n`), 'UNKNOWN');
  assert.equal(status(`import multiprocessing, sys\nif __name__ == '__wrongtree_app__':\n    process = multiprocessing.get_context('spawn').Process(target=print)\n    process.start()\n    process.join()\n`), 'UNKNOWN');
  assert.equal(status(`import subprocess\nsubprocess.run(['git', '--version'], check=True, capture_output=True)\n`), 'MATCH');
  assert.equal(status(`exec('x = 1')\nimport collections; collections.namedtuple('P', 'x')\n`), 'MATCH');
  // Project code that ran before the observer.
  assert.equal(status('', { args: ['-c', `${from(main)}import price\n${launcher}`] }), 'UNKNOWN');
});

test('Python: a failing entry raises its own error', options, t => {
  const { run } = setup(t);
  const { result } = run(`raise LookupError('from the app')\n`, { fails: true });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /LookupError: from the app/);
});

test('Python: missing or invalid evidence is UNKNOWN', options, t => {
  const { base, put, run } = setup(t);
  const entry = put('main/app.py', '');
  const root = join(base, 'main');
  assert.deepEqual(readPythonModules(base, 'api', root, entry), { status: 'UNKNOWN', count: 0, changed: false });
  assert.equal(readPythonModules(base, '../api', root, entry).status, 'UNKNOWN');
  assert.equal(run('', { extra: { WRONGTREE_ROOT: '' } }).read().status, 'UNKNOWN');
  assert.notEqual(run('', { extra: { WRONGTREE_SERVICE: '../api' }, fails: true }).result.status, 0);
  const good = run('');
  const text = readFileSync(good.log, 'utf8');
  assert.equal(readPythonModules(good.dir, 'api', root, join(root, 'price.py')).status, 'UNKNOWN');
  for (const line of ['{"file":', 'null\n', '{"incomplete": true}\n', '{"file": "price.py", "print": "0"}\n', '\n']) {
    writeFileSync(good.log, text + line);
    assert.equal(good.read().status, 'UNKNOWN', line);
  }
  writeFileSync(good.log, text);
  assert.equal(good.read().status, 'MATCH');
  appendFileSync(good.log, ' '.repeat(9 * 1024 * 1024));
  assert.deepEqual(good.read(), { status: 'UNKNOWN', count: 0, changed: false });
});

test('Python: a full log stops growing and is UNKNOWN', options, t => {
  const { run } = setup(t);
  const full = run('import price\n', { args: ['-c', launcher.replace('wt_imports.install()',
    'wt_imports._LOG_LIMIT = 200; wt_imports.install()')] });
  assert.equal(full.read().status, 'UNKNOWN');
  assert.ok(statSync(full.log).size < 400);
});
