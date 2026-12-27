import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { scanWorkspace } from '../dist/workspaces.js';

function project(t, files = {}) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(),'wt-workspaces-')));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const root = join(base,'repo');
  mkdirSync(root);
  for (const [name, value] of Object.entries(files)) {
    const path = join(root,name);
    mkdirSync(dirname(path), {recursive:true});
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
  }
  return root;
}

const names = result => result.folders.slice(1).map(path => relative(result.root,path).split(sep).join('/'));
const noted = (result, pattern) => assert.match(result.notes.join('\n'), pattern);

test('package.json arrays and objects list packages with exclusions', t => {
  const files = {'packages/b/package.json':{}, 'packages/a/package.json':{}, 'packages/old/package.json':{},
    'packages/empty/readme.md':'', 'tools/cli/package.json':{}, 'apps/unlisted/package.json':{}};
  const list = ['./packages/*/','tools/cli','!packages/old'];
  for (const workspaces of [list, {packages:list}]) {
    const root = project(t, {...files, 'package.json':{workspaces}});
    const result = scanWorkspace(root);
    assert.equal(result.root, root);
    assert.equal(result.folders[0], root);
    assert.ok(result.folders.every(isAbsolute));
    assert.deepEqual(names(result), ['packages/a','packages/b','tools/cli']);
    assert.deepEqual(result.notes, []);
    assert.equal(result.workspace, true);
    assert.deepEqual(scanWorkspace(root), result);
  }
});

test('pnpm block and inline lists support quotes, comments and globstars', t => {
  const files = {'libs/a/package.json':{}, 'libs/deep/b/package.json':{}, 'libs/a/test/fixture/package.json':{}, 'web/package.json':{}};
  for (const yaml of [
    "catalog:\r\n  x: 1\r\npackages: # list\r\n  - 'libs/**'\r\n\r\n  # comment\r\n  - web # site\r\n  - \"!**/test/**\"\r\nonlyBuiltDependencies:\r\n  - x\r\n",
    "packages:\n- libs/**\n- web\n- '!**/test/**'\n",
    "packages: ['libs/**', web, # note\n  \"!**/test/**\",]\n",
  ]) {
    const result = scanWorkspace(project(t, {...files, 'pnpm-workspace.yaml':yaml}));
    assert.deepEqual(names(result), ['libs/a','libs/deep/b','web']);
    assert.deepEqual(result.notes, []);
  }
});

test('common layouts are inferred for JavaScript and Python', t => {
  const result = scanWorkspace(project(t, {'apps/web/package.json':{}, 'services/api/pyproject.toml':'', 'services/jobs/requirements.txt':'',
    'services/node/server.ts':'', 'backend/manage.py':'', 'docs/package.json':{}, 'pnpm-workspace.yaml':'onlyBuiltDependencies: []\n'}));
  assert.deepEqual(names(result), ['apps/web','backend','services/api','services/jobs','services/node']);
  assert.equal(result.workspace, true);
});

test('Python apps are found beside a declared JavaScript workspace', t => {
  const result = scanWorkspace(project(t, {'package.json':{workspaces:['packages/*','!services/old']}, 'packages/ui/package.json':{},
    'services/api/pyproject.toml':'', 'services/old/pyproject.toml':'', 'services/unlisted/package.json':{}}));
  assert.deepEqual(names(result), ['packages/ui','services/api']);
});

test('src needs its own manifest and respects repository, environment and workspace boundaries',t=>{
  for (const file of ['requirements.txt','pyproject.toml','package.json']) {
    assert.deepEqual(names(scanWorkspace(project(t,{[`src/${file}`]:'','src/app/main.py':''}))),['src']);
  }
  for (const files of [{'src/main.py':''},{'src/server.ts':''},{'src/.git':'','src/requirements.txt':''},
    {'src/pyvenv.cfg':'','src/pyproject.toml':''},{'src/package.json':{},'package.json':{workspaces:['apps/*']}},
    {'src/requirements.txt':'','package.json':{workspaces:['apps/*','!src']}}]) {
    assert.deepEqual(names(scanWorkspace(project(t,files))),[]);
  }
});

test('a single package is not a workspace and parents are never searched', t => {
  const root = project(t, {'package.json':{workspaces:['packages/*']}, 'packages/a/package.json':{}, 'packages/b/package.json':{}});
  const start = join(root,'packages','a');
  assert.deepEqual(scanWorkspace(start), {root:start, folders:[start], notes:[], workspace:false});
});

test('malformed manifests are noted and fall back to common layouts', t => {
  for (const [name, text] of [['package.json','{bad'], ['package.json','[]'], ['package.json','{"workspaces":"apps/*"}'],
    ['pnpm-workspace.yaml','packages: *shared\n'], ['pnpm-workspace.yaml','packages: ["apps/*'], ['pnpm-workspace.yaml','{packages: ["apps/*"]}']]) {
    const result = scanWorkspace(project(t, {[name]:text, 'apps/a/package.json':{}}));
    assert.deepEqual(names(result), ['apps/a'], text);
    noted(result, /Could not fully read the workspace list/);
  }
});

test('unsafe and unsupported patterns are noted without printing them', t => {
  const patterns = ['../secret','C:\\secret\\*','/secret','packages/{secret,b}','node_modules/secret','.secret/*','secret\u001b[31m',7,'!packages/[s]ecret'];
  const root = project(t, {'package.json':{workspaces:[...patterns,'packages\\a']}, 'packages/a/package.json':{}, '../secret/package.json':{}});
  const result = scanWorkspace(root);
  assert.deepEqual(names(result), ['packages/a']);
  assert.equal(result.notes.length, patterns.length);
  noted(result, /unsupported workspace exclusion 9 in package\.json/);
  assert.doesNotMatch(result.notes.join('\n'), /secret|\u001b|[A-Z]:\\/);
});

test('dependencies, builds, environments and nested repositories are skipped', t => {
  const result = scanWorkspace(project(t, {'package.json':{workspaces:['**']}, 'a/package.json':{}, 'node_modules/x/package.json':{},
    'a/node_modules/x/package.json':{}, 'dist/package.json':{}, '.cache/x/package.json':{}, 'custom/pyvenv.cfg':'', 'custom/x/package.json':{},
    'nested/.git':'gitdir: elsewhere', 'nested/package.json':{}}));
  assert.deepEqual(names(result), ['a']);
  noted(result, /Skipped nested because it is a separate Git repository/);
  noted(result, /Skipped dist because its name suggests build output/);
  const named = scanWorkspace(project(t, {'package.json':{workspaces:['packages/build']}, 'packages/build/package.json':{}}));
  assert.deepEqual(names(named), ['packages/build']);
});

test('linked folders are not followed', t => {
  const root = project(t, {'package.json':{workspaces:['packages/*']}, 'packages/a/package.json':{}, '../outside/package.json':{}});
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  symlinkSync(join(root,'..','outside'), join(root,'packages','out'), type);
  symlinkSync(root, join(root,'packages','loop'), type);
  const result = scanWorkspace(root);
  assert.deepEqual(names(result), ['packages/a']);
  assert.deepEqual(result.notes, ['Skipped packages/loop because it is a link.','Skipped packages/out because it is a link.']);
});

test('a linked manifest is not read', t => {
  const root = project(t, {'../outside.json':{workspaces:['hidden/*']}, 'hidden/a/package.json':{}});
  try { symlinkSync(join(root,'..','outside.json'), join(root,'package.json'), 'file'); }
  catch (error) {
    if (error.code === 'EPERM') return t.skip('file links need extra Windows permission');
    throw error;
  }
  const result = scanWorkspace(root);
  assert.deepEqual(names(result), []);
  noted(result, /Ignored package\.json because it is linked/);
});

test('depth and folder limits are reported', t => {
  const deep = scanWorkspace(project(t, {'package.json':{workspaces:['**']}, '1/2/3/4/5/6/7/8/package.json':{}, '1/2/3/4/5/6/7/8/9/package.json':{}}));
  assert.deepEqual(names(deep), ['1/2/3/4/5/6/7/8']);
  noted(deep, /more than 8 levels/);
  const many = Object.fromEntries(Array.from({length:201}, (_, i) => [`packages/p${String(i).padStart(3,'0')}/package.json`, {}]));
  const wide = scanWorkspace(project(t, many));
  assert.equal(wide.folders.length, 200);
  assert.equal(names(wide).at(-1), 'packages/p198');
  noted(wide, /Stopped after 200 folders/);
});

test('Windows matches folder names without case', {skip:process.platform !== 'win32'}, t => {
  const root = project(t, {'package.json':{workspaces:['packages\\*']}, 'Packages/Api/package.json':{}});
  const result = scanWorkspace(root.toUpperCase());
  assert.equal(result.root, root);
  assert.deepEqual(names(result), ['Packages/Api']);
});
