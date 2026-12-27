import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { pythonHints, pythonStarter } from '../dist/python-onboarding.js';

const windows=process.platform==='win32';
const interpreter=windows?'.venv/Scripts/python.exe':'.venv/bin/python';

function setup(t) {
  const lab=mkdtempSync(join(tmpdir(),'wt python hints '));
  t.after(()=>rmSync(lab,{recursive:true,force:true,maxRetries:4}));
  const root=join(lab,'app');
  mkdirSync(root);
  const put=(...names)=>{
    for (const name of names) {
      mkdirSync(dirname(join(root,name)),{recursive:true});
      writeFileSync(join(root,name),"raise Exception('do-not-print')");
    }
  };
  const hints=(frameworks,runners=['Pytest'])=>{
    const result=pythonHints(root,frameworks,runners);
    assert.ok(!JSON.stringify(result).includes('do-not-print'));
    assert.ok(!result.notes.join().includes(lab));
    return result;
  };
  return {lab,root,put,hints};
}
const entries=result=>result.candidates.map(c=>`${c.entry} ${c.interface} ${c.app}`);

test('orders conventional FastAPI and Flask files and reports ambiguity',t=>{
  const {put,hints}=setup(t);
  put('src/app.py','app/main.py','main.py','unrelated.py');
  const api=hints(['FastAPI']);
  assert.deepEqual(entries(api),['main.py asgi app','app/main.py asgi app','src/app.py asgi app']);
  assert.match(api.notes.join('\n'),/More than one possible Python application/);
  put('app.py','wsgi.py');
  assert.deepEqual(entries(hints(['Flask'])).slice(0,3),['app.py wsgi app','wsgi.py wsgi app','main.py wsgi app']);
  const both=entries(hints(['Flask','FastAPI']));
  assert.ok(both.includes('app.py asgi app') && both.includes('app.py wsgi app'));
});

test('finds Django packages one level below manage.py, WSGI first',t=>{
  const {put,hints}=setup(t);
  put('shop/asgi.py','shop/wsgi.py','admin/wsgi.py','deep/shop/wsgi.py','not-a-package/wsgi.py','.hidden/wsgi.py');
  assert.deepEqual(entries(hints(['Django'])),[]);
  put('manage.py');
  assert.deepEqual(entries(hints(['Django'])),
    ['admin/wsgi.py wsgi application','shop/wsgi.py wsgi application','shop/asgi.py asgi application']);
});

test('one candidate is unambiguous and an unsupported stack does no detection',t=>{
  const {put,hints}=setup(t);
  put('main.py');
  assert.deepEqual(hints(['FastAPI']).notes,[]);
  assert.deepEqual(hints(['React'],[]),{candidates:[],venv:null,notes:[]});
});

test('does not follow linked folders or accept folders as entries',t=>{
  const {lab,root,put,hints}=setup(t);
  mkdirSync(join(lab,'outside','Scripts'),{recursive:true});
  for (const name of ['main.py','wsgi.py','pyvenv.cfg']) writeFileSync(join(lab,'outside',name),'');
  put('manage.py');
  mkdirSync(join(root,'main.py'));
  for (const name of ['app','shop','.venv']) symlinkSync(join(lab,'outside'),join(root,name),'junction');
  const result=hints(['FastAPI','Django']);
  assert.deepEqual(result.candidates,[]);
  assert.equal(result.venv,null);
  assert.match(result.notes.join('\n'),/Ignored app because it is a link/);
  assert.match(result.notes.join('\n'),/Ignored \.venv because it is a link/);
});

test('skips the package search in an oversized folder',t=>{
  const {root,put,hints}=setup(t);
  put('manage.py','shop/wsgi.py');
  for (let i=0;i<2000;i++) writeFileSync(join(root,`f${i}`),'');
  const result=hints(['Django']);
  assert.deepEqual(result.candidates,[]);
  assert.match(result.notes.join('\n'),/more than 2000 entries/);
});

test('Django candidates exclude separate repositories, environments and dependencies',t=>{
  const {put,hints}=setup(t);
  put('manage.py','separate/.git','separate/wsgi.py','runtime/pyvenv.cfg','runtime/asgi.py','node_modules/wsgi.py','shop/wsgi.py');
  assert.deepEqual(entries(hints(['Django'])),['shop/wsgi.py wsgi application']);
});

test('accepts only a complete .venv',t=>{
  const {put,hints}=setup(t);
  put('main.py','.venv/pyvenv.cfg');
  const partial=hints(['FastAPI']);
  assert.equal(partial.venv,null);
  assert.match(partial.notes.join('\n'),/Ignored \.venv/);
  put(interpreter);
  assert.equal(hints(['FastAPI']).venv,'.venv');
});

test('accepts the usual interpreter link but not a broken one',{skip:windows},t=>{
  const {root,put,hints}=setup(t);
  put('main.py','.venv/pyvenv.cfg');
  mkdirSync(join(root,'.venv/bin'));
  symlinkSync(join(root,'missing'),join(root,interpreter));
  assert.equal(hints(['FastAPI']).venv,null);
  rmSync(join(root,interpreter));
  symlinkSync(process.execPath,join(root,interpreter));
  assert.equal(hints(['FastAPI']).venv,'.venv');
});

test('builds a starter that needs explicit review',t=>{
  const {put,hints}=setup(t);
  put('main.py','app/main.py','.venv/pyvenv.cfg',interpreter);
  const found=hints(['FastAPI']);
  const first=pythonStarter(found);
  assert.deepEqual(first.config,{
    services:{api:{entry:'main.py',port:3100,python:{interface:'asgi',app:'app',venv:'.venv'}}},
    checks:{default:{services:['api'],command:[interpreter,'-m','pytest','-q'],inputs:[]}},
  });
  const text=first.notes.join('\n');
  for (const part of [/callable named app/,/3100 is a default/,/pytest and Uvicorn/,/wrongtree\.get/,/More than one/]) assert.match(text,part);
  const second=pythonStarter(found,1,4200);
  assert.equal(second.config.services.api.entry,'app/main.py');
  assert.equal(second.config.services.api.port,4200);
  assert.match(second.notes.join('\n'),/absolute imports/);
});

test('uses PATH without a venv and flags a missing pytest signal',t=>{
  const {put,hints}=setup(t);
  put('app.py');
  const {config,notes}=pythonStarter(hints(['Flask'],[]));
  assert.ok(!('venv' in config.services.api.python));
  assert.equal(config.checks.default.command[0],windows?'python':'python3');
  assert.match(notes.join('\n'),/Pytest was not detected/);
  assert.doesNotMatch(notes.join('\n'),/Uvicorn/);
});

test('rejects a missing candidate and an invalid port',t=>{
  const {put,hints}=setup(t);
  assert.throws(()=>pythonStarter(hints(['Flask'])),{name:'Error',message:/No Python application candidate/});
  put('app.py');
  const found=hints(['Flask']);
  for (const index of [-1,1,0.5]) assert.throws(()=>pythonStarter(found,index),/No Python application candidate/);
  for (const port of [0,65536,1.5,NaN]) assert.throws(()=>pythonStarter(found,0,port),/Port must be/);
});
