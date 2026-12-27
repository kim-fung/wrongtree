import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { detectStack } from '../dist/detectors.js';

function fixture(t, files = {}) {
  const base = mkdtempSync(join(tmpdir(),'wt-stack-'));
  t.after(() => rmSync(base,{recursive:true,force:true}));
  const dir = join(base,'app');
  mkdirSync(dir);
  for (const [file,text] of Object.entries(files)) writeFileSync(join(dir,file),text);
  return realpathSync.native(dir);
}

test('package signals use stable labels and never expose script or dependency values', t => {
  const folder = fixture(t,{'vite.config.ts':'throw new Error("secret")'});
  const manifest = {
    dependencies: Object.fromEntries(['next','react','express','fastify','@nestjs/core','vue','nuxt','@sveltejs/kit','@angular/core'].map(key => [key,'secret'])),
    devDependencies: {typescript:'secret', vite:'secret', '@playwright/test':'secret', jest:'secret'},
    peerDependencies: {vitest:'secret'}, optionalDependencies: {cypress:'secret'},
    scripts: {test:'node --test secret'},
  };
  const stack = detectStack(folder,manifest);
  assert.deepEqual(stack.languages,['JavaScript','TypeScript']);
  assert.deepEqual(stack.frameworks,['Next.js','React','Vite','Express','Fastify','NestJS','Vue','Nuxt','SvelteKit','Angular']);
  assert.deepEqual(stack.testRunners,['Playwright','Jest','Vitest','Cypress','node:test']);
  assert.deepEqual(stack.evidence.map(e => e.name),[...stack.languages,...stack.frameworks,...stack.testRunners]);
  assert.doesNotMatch(JSON.stringify(stack),/secret/);
  assert.deepEqual(stack,detectStack(folder,manifest));
});

test('direct test commands provide runner labels without copying arguments', t => {
  const folder = fixture(t);
  for (const [command,label] of [['playwright test','Playwright'],['jest','Jest'],['vitest run','Vitest'],['cypress run','Cypress'],['node --test','node:test']]) {
    const stack = detectStack(folder,{scripts:{test:`${command} secret`}});
    assert.deepEqual(stack.testRunners,[label]);
    assert.doesNotMatch(JSON.stringify(stack),/secret/);
  }
  const chained = detectStack(folder,{scripts:{test:'npm run build --silent && node --test test/*.test.mjs'}});
  assert.deepEqual(chained.testRunners,['node:test']);
  assert.doesNotMatch(JSON.stringify(chained),/--silent|test\.mjs/);
  for (const command of ['node --test-reporter spec','playwright test-other','cypress run-other','jest-worker','echo "npm run build && jest"']) {
    assert.deepEqual(detectStack(folder,{scripts:{test:command}}).testRunners,[]);
  }
});

test('config markers work without package metadata or executing files', t => {
  const folder = fixture(t,{'next.config.mjs':'throw Error()', 'vitest.config.ts':'invalid', 'angular.json':'', 'pytest.ini':''});
  const stack = detectStack(folder,{});
  assert.deepEqual(stack.frameworks,['Next.js','Angular']);
  assert.deepEqual(stack.testRunners,['Vitest','Pytest']);
  assert.deepEqual(stack.languages,['JavaScript','TypeScript','Python']);
  assert.ok(stack.evidence.some(e => e.name === 'Vitest' && e.source === 'vitest.config.ts'));
});

test('Python dependency declarations support extras, version constraints, optional and development groups', t => {
  const folder = fixture(t,{
    'pyproject.toml': `[project]
dependencies = [
  "FastAPI[standard]>=0.1", # secret
]
[project.optional-dependencies]
test = ['pytest>=8']
[dependency-groups]
browser = ["pytest-playwright"]
[tool.poetry.group.api.dependencies]
Flask = "^3"`,
    'requirements.txt':'\uFEFFDjango==5.0; python_version > "3"\r\n-r secret.txt\r\n',
    'requirements-dev.txt':'pytest==8',
  });
  const stack = detectStack(folder,{});
  assert.deepEqual(stack.languages,['Python']);
  assert.deepEqual(stack.frameworks,['FastAPI','Django','Flask']);
  assert.deepEqual(stack.testRunners,['Pytest','Playwright']);
  assert.doesNotMatch(JSON.stringify(stack),/secret|standard|python_version/);
});

test('Python filenames provide limited evidence without reading source', t => {
  const folder = fixture(t,{'app.py':'import flask', 'manage.py':'import fastapi'});
  const stack = detectStack(folder,{});
  assert.deepEqual(stack.languages,['Python']);
  assert.deepEqual(stack.frameworks,[]);
  assert.deepEqual(stack.testRunners,[]);
});

test('manage.py does not imply Django in a Flask application',t=>{
  const folder=fixture(t,{'manage.py':'','requirements.txt':'Flask'});
  assert.deepEqual(detectStack(folder,{}).frameworks,['Flask']);
});

test('ignore unrelated names, comments, scripts, includes, nested files and environment data', t => {
  const folder = fixture(t,{
    '.env':'pytest', 'secret.txt':'flask', 'requirements.txt':'# django\n-r secret.txt\npytest-cov\nflask-login\n',
    'pyproject.toml':'[project]\nname="fastapi"\n# dependencies=["flask"]\n[tool.other]\ndependencies=["django"]',
  });
  mkdirSync(join(folder,'nested'));
  writeFileSync(join(folder,'nested','jest.config.js'),'');
  const stack = detectStack(folder,{
    dependencies: {preact:'1', 'express-session':'1', next:false}, devDependencies:['vite'],
    scripts:{test:'echo node --test secret',start:'jest'},
  });
  assert.deepEqual(stack.frameworks,[]);
  assert.deepEqual(stack.testRunners,[]);
  assert.doesNotMatch(JSON.stringify(stack),/secret/);
});

test('skip oversized manifests, directories and hard links', t => {
  const folder = fixture(t,{'requirements.txt':'flask\n' + 'x'.repeat(256*1024)});
  mkdirSync(join(folder,'next.config.js'));
  const target = join(folder,'..','secret');
  writeFileSync(target,'[project]\ndependencies=["django"]');
  linkSync(target,join(folder,'pyproject.toml'));
  const stack = detectStack(folder,{});
  assert.deepEqual(stack.frameworks,[]);
  assert.match(stack.notes.join(' '),/256 KiB/);
  assert.doesNotMatch(JSON.stringify(stack),/secret/);
});

test('ignore symbolic links even when the target is local', t => {
  const folder = fixture(t,{'local':'flask'});
  const outside = join(folder,'..','secret');
  writeFileSync(outside,'pytest');
  try {
    symlinkSync(outside,join(folder,'requirements.txt'),'file');
    symlinkSync(join(folder,'local'),join(folder,'requirements-dev.txt'),'file');
  } catch (error) {
    if (error.code === 'EPERM') return t.skip('File symlink permission unavailable');
    throw error;
  }
  const stack = detectStack(folder,{});
  assert.deepEqual(stack.evidence,[]);
  assert.equal(stack.notes.length,2);
  assert.doesNotMatch(JSON.stringify(stack),/secret|local/);
});

function nested(folder, files, name = 'requirements') {
  mkdirSync(join(folder,name));
  for (const [file,text] of Object.entries(files)) writeFileSync(join(folder,name,file),text);
}

test('follow conventional local requirements includes with constant evidence', t => {
  const folder = fixture(t,{'requirements.txt':'-r requirements/heroku.txt\r\n'});
  nested(folder,{'heroku.txt':'--requirement=prod.txt # note', 'prod.txt':'--requirement ./common.txt', 'common.txt':'-rdev.txt\nFlask==3', 'dev.txt':'pytest'});
  const stack = detectStack(folder,{});
  assert.deepEqual(stack.frameworks,['Flask']);
  assert.deepEqual(stack.testRunners,['Pytest']);
  assert.deepEqual(stack.evidence.slice(1).map(e => e.source),Array(2).fill('requirements.txt: local include'));
  assert.deepEqual(stack.notes,[]);
  assert.doesNotMatch(JSON.stringify(stack),/heroku|prod|common|dev\.txt/);
  assert.deepEqual(detectStack(folder,{},file => file.startsWith('requirements/')).frameworks,[]);
});

test('root includes resolve and direct declarations keep their own evidence', t => {
  const folder = fixture(t,{'requirements.txt':'-r requirements_base.txt\n-r requirements-dev.txt', 'requirements_base.txt':'django\nflask', 'requirements-dev.txt':'flask\n-r requirements.txt'});
  const {evidence} = detectStack(folder,{});
  assert.equal(evidence.find(e => e.name === 'Flask').source,'requirements-dev.txt');
  assert.equal(evidence.find(e => e.name === 'Django').source,'requirements.txt: local include');
});

test('reject unconventional, remote, traversing and expanded includes', t => {
  const folder = fixture(t,{'secret.txt':'flask', 'common.txt':'flask'});
  nested(folder,{'secret.txt':'flask', 'base.txt':'-r ../secret.txt\n-r ../common.txt\n-r secret.txt\n-r requirements/dev.txt', 'dev.txt':'flask'});
  nested(folder,{'base.txt':'flask'},'venv');
  writeFileSync(join(folder,'..','requirements.txt'),'flask');
  for (const value of ['secret.txt','common.txt','requirements/secret.txt','../requirements.txt','requirements/../secret.txt',
    'requirements//dev.txt','requirements\\dev.txt',join(folder,'requirements','dev.txt'),'https://example.com/requirements.txt',
    'file:requirements/dev.txt','${HOME}/requirements.txt','$(echo requirements/dev.txt)','~/requirements.txt','venv/base.txt',
    'requirements/base.txt','requirements/dev.txt:stream','requirements/dev.txt && secret','requirements/dev.txt ${HOME}']) {
    writeFileSync(join(folder,'requirements.txt'),`-r ${value}`);
    const stack = detectStack(folder,{});
    assert.deepEqual(stack.frameworks,[],value);
    assert.doesNotMatch(JSON.stringify(stack),/secret|example|HOME|stream/);
  }
  for (const line of ['# -r requirements/dev.txt','-c requirements/dev.txt','example \\\n-r requirements/dev.txt']) {
    writeFileSync(join(folder,'requirements.txt'),line);
    assert.deepEqual(detectStack(folder,{}).frameworks,[],line);
  }
});

test('include cycles end and depth, edge, file and byte limits hold', t => {
  const folder = fixture(t,{'requirements.txt':'-r requirements/base.txt'});
  nested(folder,{'base.txt':'-r dev.txt\n-r base.txt', 'dev.txt':'-r base.txt\nflask'});
  const run = () => detectStack(folder,{});
  const put = (name,text) => writeFileSync(join(folder,'requirements',`${name}.txt`),text);
  const root = text => writeFileSync(join(folder,'requirements.txt'),text);
  assert.deepEqual(run().frameworks,['Flask']);
  assert.deepEqual(run().notes,[]);

  put('base','-r common.txt'); put('common','-r prod.txt'); put('prod','-r web.txt'); put('web','-r dev.txt');
  assert.deepEqual(run().frameworks,[]);
  assert.match(run().notes.join(),/limit reached/);

  root('-r secret.txt\n'.repeat(64) + '-r requirements/dev.txt');
  assert.deepEqual(run().frameworks,[]);
  assert.match(run().notes.join(),/limit reached/);

  const many = ['base','common','core','main','default','app','web','api','server','prod','production','staging','local','test','tests','ci'];
  for (const name of many) put(name,'');
  root([...many,'dev'].map(name => `-r requirements/${name}.txt`).join('\n'));
  assert.deepEqual(run().frameworks,[]);
  assert.match(run().notes.join(),/limit reached/);

  for (const name of ['base','common','core']) put(name,'x'.repeat(200*1024));
  put('core','flask\n' + 'x'.repeat(200*1024));
  root('-r requirements/base.txt\n-r requirements/common.txt\n-r requirements/core.txt');
  assert.deepEqual(run().frameworks,[]);
  assert.deepEqual(run().notes,['Ignored requirements.txt: local include: exceeds the include size limit.']);
});

test('includes ignore hard links, linked directories, other checkouts and environments', t => {
  const folder = fixture(t,{'requirements.txt':'-r requirements/base.txt'});
  const outside = join(folder,'..','private');
  mkdirSync(outside);
  writeFileSync(join(outside,'base.txt'),'flask');
  const directory = join(folder,'requirements');
  symlinkSync(outside,directory,'junction');
  assert.deepEqual(detectStack(folder,{}).frameworks,[]);
  rmSync(directory);
  nested(folder,{});
  linkSync(join(outside,'base.txt'),join(directory,'base.txt'));
  const linked = detectStack(folder,{});
  assert.deepEqual(linked.frameworks,[]);
  assert.match(linked.notes.join(),/without links/);
  assert.doesNotMatch(JSON.stringify(linked),/base|private/);
  rmSync(join(directory,'base.txt'));
  writeFileSync(join(directory,'base.txt'),'flask');
  assert.deepEqual(detectStack(folder,{}).frameworks,['Flask']);
  for (const marker of ['.git','pyvenv.cfg']) {
    writeFileSync(join(directory,marker),'');
    assert.deepEqual(detectStack(folder,{}).frameworks,[],marker);
    rmSync(join(directory,marker));
  }
});

test('Python distribution signal needs corroborated project metadata and keeps framework labels', t => {
  const folder = fixture(t);
  const signal = text => {
    writeFileSync(join(folder,'pyproject.toml'),text);
    return detectStack(folder,{});
  };
  const build = '[build-system]\nrequires = ["flit_core"]\nbuild-backend = "flit_core.buildapi"\n';
  const project = '[project]\nname = "sample-extension"\ndependencies = ["flask"]\n';
  const classifiers = 'classifiers = [\n  "Framework :: Flask",\n]\n';
  const urls = '[project.urls]\nSource = "https://example.com/sample"\n';
  for (const text of [build + project + 'version = "1.0"\n' + classifiers,
    build + project + 'dynamic = [\n  "version",\n]\n' + urls,
    project + "version = '1'\n" + urls + build + "[tool.black]\nexclude = '''\nx\n'''"]) {
    const stack = signal(text);
    assert.equal(stack.pythonDistribution,true,text);
    assert.deepEqual(stack.frameworks,['Flask']);
    assert.doesNotMatch(JSON.stringify(stack),/sample|example|flit/);
  }
  for (const text of [project + 'version = "1"\n' + classifiers + urls,
    build + project + 'version = "1"\n', build + project + classifiers,
    build + project + 'dynamic = ["readme"]\n' + urls,
    build + '[project]\nversion = "1"\n' + classifiers,
    build + project + 'version = ""\n' + urls,
    build + project + 'version = "1"\n[project.urls]\n',
    build + project + 'version = "1"\nclassifiers = ["Private :: Do Not Upload"]\n' + urls,
    build + '[tool.other]\nname = "x"\nversion = "1"\n' + classifiers]) {
    assert.equal('pythonDistribution' in signal(text),false,text);
  }
});
