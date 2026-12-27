import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { inventory } from '../dist/inventory.js';
import { scanWorkspace } from '../dist/workspaces.js';

const junction = process.platform === 'win32' ? 'junction' : 'dir';

function project(t, files) {
  const base = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(),'wt-inventory-')));
  t.after(() => fs.rmSync(base, {recursive:true, force:true, maxRetries:4}));
  const root = join(base,'repo');
  for (const [name, value] of Object.entries(files)) put(root,name,value);
  return root;
}

function put(root, name, value = '') {
  const path = join(root,name);
  fs.mkdirSync(dirname(path), {recursive:true});
  fs.writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
}

function survey(root) {
  const cwd = process.cwd();
  const {lstatSync} = fs;
  const {native} = fs.realpathSync;
  const calls = {lstat:0, realpath:0};
  process.chdir(root);
  fs.lstatSync = (...args) => { calls.lstat++; return lstatSync(...args); };
  fs.realpathSync.native = (...args) => { calls.realpath++; return native(...args); };
  syncBuiltinESMExports();
  try { return {report:inventory().report, calls}; }
  finally {
    fs.lstatSync = lstatSync;
    fs.realpathSync.native = native;
    syncBuiltinESMExports();
    process.chdir(cwd);
  }
}

// A non-ASCII name turns the shortcut off for its folder, which gives the fully checked result.
function compare(root) {
  const fast = survey(root);
  for (const folder of scanWorkspace(root).folders) put(folder,'é.txt');
  const full = survey(root);
  assert.deepEqual(fast.report, full.report);
  assert.ok(fast.calls.lstat < full.calls.lstat);
  assert.ok(fast.calls.realpath < full.calls.realpath);
  return {fast, full};
}

test('listed folders skip missing names and keep the same report', t => {
  const files = {'package.json':{workspaces:['packages/*']}, 'pnpm-lock.yaml':''};
  for (let i = 0; i < 20; i++) files[`packages/p${i}/package.json`] = {dependencies:{express:'1'}};
  const {fast, full} = compare(project(t, files));
  assert.equal(fast.report.projects.length, 21);
  assert.ok(fast.calls.realpath * 5 < full.calls.realpath, JSON.stringify({fast:fast.calls, full:full.calls}));
  assert.ok(fast.calls.lstat * 3 < full.calls.lstat, JSON.stringify({fast:fast.calls, full:full.calls}));
});

test('mixed projects, custom main paths and note order match full checks', t => {
  const root = project(t, {
    'package.json':{workspaces:['apps/*'], packageManager:'other'}, 'compose.yaml':'', 'yarn.lock':'', 'bun.lock':'',
    'apps/main/package.json':{main:'./lib/deep/../start'}, 'apps/main/lib/start.js':'', 'apps/main/lib/deep/x':'',
    'apps/many/package.json':{main:'app.js', scripts:{test:'vitest'}}, 'apps/many/app.js':'', 'apps/many/src/server.ts':'',
    'apps/many/package-lock.json':'', 'apps/many/yarn.lock':'', 'apps/many/wrongtree.json':'{}',
    'apps/bad/package.json':'{bad', 'apps/bad/tsconfig.json/x':'', 'apps/bad/requirements.txt/x':'',
    'services/py/pyproject.toml':'[project]\ndependencies = ["fastapi"]\n', 'services/py/conftest.py':'',
  });
  const {report} = compare(root).fast;
  const at = path => report.projects.find(item => item.path === path);
  assert.deepEqual(at('apps/main').entries, ['lib/start.js']);
  assert.deepEqual(at('apps/many').entries, ['src/server.ts','app.js']);
  assert.equal(at('apps/many').configured, true);
  assert.deepEqual(at('services/py').testRunners, ['Pytest']);
});

test('main through a link back into the project is still checked', t => {
  const root = project(t, {'package.json':{main:'../back/lib/start.js'}, 'lib/start.js':''});
  fs.symlinkSync(root, join(root,'..','back'), junction);
  assert.deepEqual(compare(root).fast.report.projects[0].entries, ['../back/lib/start.js']);
});

test('linked src folders are resolved, inside or outside the project', t => {
  const root = project(t, {'package.json':{workspaces:['apps/*']}, 'apps/in/package.json':{}, 'apps/in/code/server.js':'',
    'apps/away/package.json':{}, '../outside/server.js':'', 'apps/broken/package.json':{}});
  fs.symlinkSync(join(root,'apps','in','code'), join(root,'apps','in','src'), junction);
  fs.symlinkSync(join(root,'..','outside'), join(root,'apps','away','src'), junction);
  fs.symlinkSync(join(root,'..','gone'), join(root,'apps','broken','src'), junction);
  const {report} = compare(root).fast;
  const at = path => report.projects.find(item => item.path === path);
  assert.deepEqual(at('apps/in').entries, ['src/server.js']);
  assert.deepEqual(at('apps/away').entries, []);
  assert.match(at('apps/away').notes.join('\n'), /links outside this folder/);
  assert.deepEqual(at('apps/broken').entries, []);
});

test('case variants are left to the file system', t => {
  const root = project(t, {'package.json':{workspaces:['apps/*']}, 'apps/a/package.json':{}, 'apps/a/SERVER.JS':'',
    'apps/a/Yarn.Lock':'', 'apps/a/PIPFILE':''});
  const insensitive = fs.existsSync(join(root,'apps/a/server.js'));
  const {report} = compare(root).fast;
  assert.deepEqual(report.projects[1].entries, insensitive ? ['server.js'] : []);
});

test('listings cover complete ASCII folders only, up to the exact entry limit', t => {
  const root = project(t, {'package.json':{workspaces:['apps/*']}, 'apps/a/package.json':{}, 'apps/b/package.json':{}, 'apps/b/\u212A.js':''});
  const listings = new Map();
  assert.deepEqual(scanWorkspace(root,listings), scanWorkspace(root));
  assert.deepEqual([...listings.keys()], [root,join(root,'apps','a')]);

  for (let i = 0; i < 9998; i++) fs.writeFileSync(join(root,`f${i}`),'');
  const full = new Map();
  scanWorkspace(root,full);
  assert.equal(full.get(root)?.size, 10_000);
  put(root,'server.js');
  const over = new Map();
  assert.match(scanWorkspace(root,over).notes.join('\n'), /more than 10000 entries/);
  assert.equal(over.size, 0);
  assert.deepEqual(survey(root).report.projects[0].entries, ['server.js']);
});

test('each call sees files added since the last one', t => {
  const root = project(t, {'package.json':{}});
  assert.deepEqual(survey(root).report.projects[0].entries, []);
  put(root,'server.js');
  assert.deepEqual(survey(root).report.projects[0].entries, ['server.js']);
});

test('folders that can be listed but not searched report the same failures',
  {skip:process.platform === 'win32' || process.getuid?.() === 0}, t => {
    const root = project(t, {'package.json':{workspaces:['apps/*']}, 'apps/a/package.json':{}});
    const folder = join(root,'apps','a');
    fs.chmodSync(folder,0o444);
    try {
      const listings = new Map();
      scanWorkspace(root,listings);
      assert.equal(listings.has(folder), false);
      assert.match(survey(root).report.projects[1].notes.join('\n'), /Could not inspect tsconfig\.json/);
    } finally { fs.chmodSync(folder,0o755); }
  });
