import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

const cli = resolve('dist/cli.js');

function project(t, files = {}) {
  const base = mkdtempSync(join(tmpdir(),'wt-discovery-'));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const dir = join(base,'app');
  mkdirSync(dir);
  for (const [name, value] of Object.entries(files)) {
    const path = join(dir,name);
    mkdirSync(dirname(path), {recursive:true});
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
  }
  return dir;
}

function invoke(cwd, ...args) {
  const r = spawnSync(process.execPath, [cli, ...args], {cwd, encoding:'utf8', timeout:10000});
  assert.ifError(r.error);
  return r;
}

function preview(cwd) {
  const r = invoke(cwd,'init','--dry-run','--json');
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

const entryOf = p => p.config.services.api.entry;
const commandOf = p => p.config.checks.default.command;
const noted = (p, pattern) => assert.match(p.notes.join('\n'), pattern);

test('preview writes nothing and init creates the same config', t => {
  const dir = project(t, {'src/api.js':'', 'package.json':{main:'./src/api', scripts:{test:'vitest run'}}});
  const before = readdirSync(dir);
  const p = preview(dir);
  assert.deepEqual(Object.keys(p), ['schemaVersion','dryRun','file','wouldCreate','config','notes']);
  assert.equal(p.schemaVersion, 1);
  assert.equal(p.dryRun, true);
  assert.equal(p.wouldCreate, true);
  assert.equal(entryOf(p), 'src/api.js');
  assert.deepEqual(commandOf(p), ['npm','test']);
  noted(p, /3100 is a default, not detected/);
  noted(p, /no extra inputs/);
  const human = invoke(dir,'init','--dry-run');
  assert.equal(human.status, 0);
  assert.match(human.stdout, /nothing was written/i);
  assert.ok(human.stdout.includes(JSON.stringify(p.config,null,2)));
  assert.deepEqual(readdirSync(dir), before);

  const created = invoke(dir,'init');
  assert.equal(created.status, 0);
  assert.match(created.stdout, /^Created wrongtree\.json with src\/api\.js on port 3100\./);
  assert.match(created.stdout, /Using npm test/);
  assert.deepEqual(JSON.parse(readFileSync(join(dir,'wrongtree.json'),'utf8')), p.config);
});

test('init keeps its JSON shape and starter defaults', t => {
  const dir = project(t);
  const r = invoke(dir,'init','--json');
  assert.equal(r.status, 0);
  assert.deepEqual(JSON.parse(r.stdout), {schemaVersion:1, message:
    'Created wrongtree.json with server.mjs on port 3100.\nReview entry, port, inputs and test command, then run wrongtree doctor.'});
  assert.deepEqual(JSON.parse(readFileSync(join(dir,'wrongtree.json'),'utf8')), {
    services:{api:{entry:'server.mjs',port:3100}},
    checks:{default:{services:['api'],command:['node','--test'],inputs:[]}},
  });
});

test('an existing config is reported by preview and never overwritten', t => {
  const dir = project(t, {'wrongtree.json':'keep me', 'server.js':''});
  const p = preview(dir);
  assert.equal(p.wouldCreate, false);
  noted(p, /already exists/);
  assert.equal(invoke(dir,'init').status, 2);
  assert.equal(readFileSync(join(dir,'wrongtree.json'),'utf8'), 'keep me');
});

test('several entries are listed, with a server file ahead of main', t => {
  const p = preview(project(t, {'server.js':'', 'lib.js':'', 'index.js':'', 'package.json':{main:'lib.js'}}));
  assert.equal(entryOf(p), 'server.js');
  noted(p, /Chose server\.js; also found lib\.js, index\.js/);
  const same = preview(project(t, {'index.js':'', 'package.json':{main:'./index.js'}}));
  assert.equal(entryOf(same), 'index.js');
  assert.doesNotMatch(same.notes.join('\n'), /More than one/);
  noted(same, /Confirm that index\.js starts an HTTP server/);
});

test('malformed package data falls back with a note', t => {
  for (const content of ['{broken', '[]', 'null', '"text"']) {
    const p = preview(project(t, {'package.json':content, 'server.js':''}));
    assert.equal(entryOf(p), 'server.js');
    assert.deepEqual(commandOf(p), ['node','--test']);
    noted(p, /not a readable JSON object/);
  }
  for (const main of [42, '', 'missing.js', 'README.md', 'bad\u001b[31m.js']) {
    const p = preview(project(t, {'README.md':'', 'package.json':{main, scripts:['test']}}));
    assert.equal(entryOf(p), 'server.mjs');
    assert.deepEqual(commandOf(p), ['node','--test']);
    noted(p, /Ignored package\.json main/);
    noted(p, /placeholder/);
  }
  const bom = preview(project(t, {'package.json':'\uFEFF{"main":"web.cjs"}', 'web.cjs':''}));
  assert.equal(entryOf(bom), 'web.cjs');
});

test('test scripts are recognized without running or revealing them', t => {
  const command = script => commandOf(preview(project(t, {'package.json':{scripts:{test:script}}})));
  assert.deepEqual(command('node --test'), ['node','--test']);
  for (const hook of ['pretest','posttest']) {
    const p = preview(project(t, {'package.json':{scripts:{test:'node --test',[hook]:'never-print-this'}}}));
    assert.deepEqual(commandOf(p), ['npm','test']);
    assert.doesNotMatch(JSON.stringify(p), /never-print-this/);
  }
  assert.deepEqual(command('echo "Error: no test specified" && exit 1'), ['node','--test']);
  assert.deepEqual(command('node --test test/*.mjs'), ['npm','test']);

  const write = `node -e "require('fs').writeFileSync('ran','')"`;
  const dir = project(t, {
    'server.js':`require('fs').writeFileSync('ran',''); // port 9876`,
    '.env':'PORT=9877\nTOKEN=env-secret',
    'package.json':{scripts:{pretest:write, start:'PORT=9878 node other.js', test:`TOKEN=script-secret ${write}`}},
  });
  for (const args of [['init','--dry-run'], ['init','--dry-run','--json'], ['init']]) {
    const r = invoke(dir,...args);
    assert.equal(r.status, 0);
    assert.doesNotMatch(r.stdout + r.stderr, /secret|987\d|other\.js/);
  }
  assert.doesNotMatch(readFileSync(join(dir,'wrongtree.json'),'utf8'), /secret|987\d/);
  assert.equal(existsSync(join(dir,'ran')), false);
});

test('files outside the project folder are not used', t => {
  const dir = project(t);
  const outside = join(dirname(dir),'outside');
  mkdirSync(outside);
  writeFileSync(join(outside,'server.js'),'');
  for (const main of ['../outside/server.js', join(outside,'server.js')]) {
    writeFileSync(join(dir,'package.json'), JSON.stringify({main}));
    const p = preview(dir);
    assert.equal(entryOf(p), 'server.mjs');
    noted(p, /main because it points outside/);
  }
  // Junctions need no elevated permission on Windows.
  symlinkSync(outside, join(dir,'src'), 'junction');
  writeFileSync(join(dir,'package.json'), '{}');
  const linked = preview(dir);
  assert.equal(entryOf(linked), 'server.mjs');
  noted(linked, /common entry file that links outside/);
});

test('folders named like entries are skipped, and parent manifests are not read', t => {
  const dir = project(t, {'server.js/keep':'', 'app.js':''});
  writeFileSync(join(dirname(dir),'package.json'), JSON.stringify({scripts:{test:'vitest'}}));
  const p = preview(dir);
  assert.equal(entryOf(p), 'app.js');
  assert.deepEqual(commandOf(p), ['node','--test']);
});

test('dry-run belongs to init only', t => {
  const dir = project(t);
  for (const args of [['--dry-run'], ['list','--dry-run'], ['doctor','--dry-run'], ['run','--dry-run'],
    ['init','extra','--dry-run'], ['init','--dry-run','--','node']]) {
    const r = invoke(dir,...args,);
    assert.equal(r.status, 2);
    assert.equal(r.stdout, '');
  }
  assert.deepEqual(readdirSync(dir), []);
  assert.match(invoke(dir,'--help').stdout, /init --dry-run/);
});
