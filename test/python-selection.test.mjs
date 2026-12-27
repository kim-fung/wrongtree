import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { pythonHints, pythonStarter, selectPython } from '../dist/python-onboarding.js';

function setup(t) {
  const lab=mkdtempSync(join(tmpdir(),'wt selection '));
  t.after(()=>rmSync(lab,{recursive:true,force:true,maxRetries:4}));
  const root=join(lab,'project');
  const put=(name,text="raise Exception('private-source')")=>{
    mkdirSync(dirname(join(root,name)),{recursive:true});
    writeFileSync(join(root,name),text);
  };
  put('app/api.py');
  const select=(values,frameworks=[])=>selectPython(root,frameworks,[],values);
  return {root,lab,put,select};
}

test('framework alone enables conventional discovery, including nested FastAPI',t=>{
  const {root,select}=setup(t);
  assert.deepEqual(select({}).candidates,[]);
  assert.deepEqual(select({framework:'fastapi'}),pythonHints(root,['FastAPI'],[]));
  assert.deepEqual(select({framework:'fastapi'},['Flask']).candidates,[{entry:'app/api.py',interface:'asgi',app:'app'}]);
});

test('explicit entry bypasses launcher and other files, preserving environment and review notes',t=>{
  const {put,select}=setup(t);
  put('main.py');
  put('Procfile','web: uvicorn app.api:launcher_only');
  put('.venv/pyvenv.cfg');
  put(process.platform==='win32'?'.venv/Scripts/python.exe':'.venv/bin/python');
  const hints=select({entry:'app/api.py',app:'api'},['React','FastAPI']);
  assert.deepEqual(hints.candidates,[{entry:'app/api.py',interface:'asgi',app:'api'}]);
  const {config,notes}=pythonStarter(hints);
  assert.equal(config.services.api.python.venv,'.venv');
  assert.match(notes.join(),/Pytest was not detected/);
  assert.match(notes.join(),/absolute imports/);
  assert.doesNotMatch(notes.join(),/Procfile|private-source|main\.py|launcher_only/);
});

test('explicit framework settles ambiguity and determines defaults',t=>{
  const {put,select}=setup(t);
  put('site/asgi.py');
  for (const [framework,entry,kind,app] of [['flask','app/api.py','wsgi','app'],['fastapi','app/api.py','asgi','app'],
    ['django','site/asgi.py','asgi','application'],['django','app/api.py','wsgi','application']]) {
    assert.deepEqual(select({framework,entry},['Flask','FastAPI']).candidates,[{entry,interface:kind,app}]);
  }
});

test('rejects ambiguous or missing framework, invalid selections and factory expressions',t=>{
  const {select}=setup(t);
  const entry='app/api.py';
  for (const frameworks of [[],['React'],['Django','Flask']]) assert.throws(()=>select({entry},frameworks),/framework/);
  for (const framework of ['','FastAPI','private-value']) assert.throws(()=>select({framework}),/^Error: Set framework to fastapi, flask or django\.$/);
  assert.throws(()=>select({framework:'flask',app:'api'}),/entry/);
  for (const app of ['','api()','obj.api','create_app','__dict__','1api','private-value']) {
    assert.throws(()=>select({entry,app},['Flask']),/^Error: Set app to a single ready application name\.$/);
  }
});

test('entry must be a local regular module outside links, repositories, dependencies, environments and output',t=>{
  const {root,lab,put,select}=setup(t);
  put('src/repo/.git');
  put('runtime/pyvenv.cfg');
  const blocked=['src/repo/pkg','runtime/pkg','node_modules','vendor','dist','env','build','__pycache__','.hidden'];
  for (const folder of blocked) put(`${folder}/private.py`);
  mkdirSync(join(root,'folder.py'));
  writeFileSync(join(lab,'private.py'),'');
  linkSync(join(lab,'private.py'),join(root,'hard.py'));
  symlinkSync(lab,join(root,'src/link'),'junction');
  for (const entry of [...blocked.map(folder=>`${folder}/private.py`),'src/link/private.py','hard.py','folder.py',
    '../private.py','app/../app/api.py','app//api.py','app\\api.py','/private.py','C:/private.py','app/api.py:private.py',
    'app/api.txt','private.py','private\0.py','']) {
    assert.throws(()=>select({entry},['FastAPI']),error=>error instanceof Error && !error.message.includes('private'));
  }
});
