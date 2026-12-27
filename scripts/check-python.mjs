// Run from the built checkout against an explicitly prepared, disposable venv.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { settleFixture } from '../test/settle.mjs';

if (!process.argv[2]) {
  console.error('FAIL setup Usage: node scripts/check-python.mjs PATH_TO_VENV');
  process.exit(1);
}
const venv=resolve(process.argv[2]);
const bin=join(venv,process.platform==='win32'?'Scripts':'bin');
const python=join(bin,process.platform==='win32'?'python.exe':'python');
const cli=resolve('dist/cli.js');
const pytest=['-m','pytest','-q','-p','no:cacheprovider','test_price.py'];
const matrix=[['flask','wsgi',[python,...pytest],['flask']],
  ['django','wsgi',['uv','run','--no-project','--no-sync','--python',python,'python',...pytest],['django']],
  ['fastapi','asgi',[python,'-m','poetry','run','python',...pytest],['fastapi','uvicorn','poetry']]];

function fixtureEnv(cwd) {
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_|^PYTHON|^WRONGTREE_|^POETRY_|^UV_|^PATH$/i.test(key)));
  return Object.assign(env,{PATH:bin+delimiter+process.env.PATH,VIRTUAL_ENV:venv,PYTHONDONTWRITEBYTECODE:'1',
    PYTEST_DISABLE_PLUGIN_AUTOLOAD:'1',UV_OFFLINE:'1',UV_PYTHON_DOWNLOADS:'never',UV_CACHE_DIR:join(cwd,'.uv'),
    POETRY_CACHE_DIR:join(cwd,'.poetry-cache'),POETRY_CONFIG_DIR:join(cwd,'.poetry-config'),POETRY_NO_INTERACTION:'1',
    POETRY_VIRTUALENVS_CREATE:'false',GIT_CONFIG_GLOBAL:join(cwd,'empty'),GIT_CONFIG_NOSYSTEM:'1'});
}
async function freePort() {
  const s=createServer().listen(0,'127.0.0.1');
  await once(s,'listening');
  const port=s.address().port;
  await new Promise(done=>s.close(done));
  return port;
}
async function runCase([name,kind,command,packages],edit) {
  const label=edit?`${name}-loaded-edit`:name;
  let stage='fixture';
  const failures=[];
  let cwd;
  try {
    cwd=mkdtempSync(join(tmpdir(),'wt-frameworks-'));
    const env=fixtureEnv(cwd);
    const put=(file,body)=>writeFileSync(join(cwd,file),body);
    stage='venv';
    execFileSync(python,['-I','-B','-c',`from importlib.metadata import version
import sys
assert sys.prefix != sys.base_prefix
for name in sys.argv[1:]: version(name)`,'pytest',...packages],{cwd,env,stdio:'pipe'});
    stage='fixture';
    execFileSync('git',['init','-q','--template='],{cwd,env,stdio:'pipe'});
    const port=await freePort();
    const web=await freePort();
    put('pyproject.toml',`[project]\nname = "fixture"\nversion = "0.1.0"\nrequires-python = ">=3.10"\n`);
    const initial='value = "80"\n';
    const edited='value = "99"\n';
    put('price.py',initial);
    if (name==='flask') put('flask_app.py',`from flask import Flask
from price import value
app = Flask(__name__)
@app.get('/checkout')
def checkout():
    return value
`);
    if (name==='django') put('django_app.py',`from django.conf import settings
from django.urls import path
from django.http import HttpResponse
from django.core.wsgi import get_wsgi_application
from price import value
settings.configure(ROOT_URLCONF=__name__, ALLOWED_HOSTS=['127.0.0.1'], SECRET_KEY='disposable-test-only')
urlpatterns = [path('checkout', lambda request: HttpResponse(value))]
application = get_wsgi_application()
`);
    if (name==='fastapi') put('fastapi_app.py',`from fastapi import FastAPI
from fastapi.responses import PlainTextResponse
from price import value
app = FastAPI()
@app.get('/checkout')
async def checkout():
    return PlainTextResponse(value)
`);
    // Python has served the imported value, but the outer request is still open.
    put('web.mjs',`import {createServer} from 'node:http';
  import {writeFileSync} from 'node:fs';
  createServer(async(_,res)=>{
    const body=await (await fetch('http://127.0.0.1:${port}/checkout')).text();
    if (${edit} && body==='80') writeFileSync('price.py',${JSON.stringify(edited)});
    res.end(body);
  }).listen(Number(process.env.PORT),'127.0.0.1');`);
    put('test_price.py',`import os, sys, wrongtree
def test_price():
    assert os.path.samefile(sys.prefix, os.environ['VIRTUAL_ENV'])
    assert wrongtree.get('http://127.0.0.1:${web}/') == b'80'
`);
    const services={web:{port:web,entry:'web.mjs'}};
    const checks={};
    services[name]={port,entry:`${name}_app.py`,python:{interface:kind,venv,app:name==='django'?'application':'app'}};
    checks[name]={services:['web',name],command,inputs:['price.py','test_price.py'],timeouts:{startupMs:30000,testMs:45000}};
    put('wrongtree.json',JSON.stringify({services,checks}));
    settleFixture(cwd);
    const price=()=>readFileSync(join(cwd,'price.py'),'utf8');
    assert.equal(price(),initial);
    stage='cli';
    const result=spawnSync(process.execPath,[cli,'run',name,'--agent'],{cwd,env,encoding:'utf8',timeout:95000});
    assert.ifError(result.error);
    const expected=edit?21:0;
    stage=`expected exit ${expected}, got ${result.status}`;
    assert.equal(result.status,expected);
    stage='price contents';
    assert.equal(price(),edit?edited:initial);
    stage='agent output';
    assert(!result.stdout.includes(venv) && !result.stdout.includes(cwd));
    const r=JSON.parse(result.stdout);
    assert.equal(r.exitCode,expected);
    assert.equal(r.agent.claim,edit?'NONE':'OBSERVED_RUN');
    assert.equal(r.test,'PASS');assert.equal(r.requests,1);
    assert.equal(r.runtime,'MATCH');
    stage='python environment';
    assert.equal(r.python[0].environment,'venv');assert.equal(r.python[0].interface,kind);
    stage='loaded module evidence';
    const modules=r.modules.find(m=>m.service===name);
    assert(modules.count>=2);
    assert.equal(modules.status,'MATCH');
    assert.equal(modules.changed,edit);
    assert.equal(r.source.status,edit?'CHANGED':'STABLE');
    stage='participation';
    assert.deepEqual(r.participants.map(p=>p.status),['MATCH','MATCH']);
    assert.deepEqual(r.participants.map(p=>p.service).sort(),[name,'web']);
  } catch {
    failures.push(stage);
  } finally {
    if (cwd) {
      try { rmSync(cwd,{recursive:true,force:true}); }
      catch { failures.push('cleanup'); }
    }
  }
  if (failures.length) {
    process.exitCode=1;
    console.log(`FAIL ${label} ${failures.join(', ')}`);
  } else console.log(`PASS ${label}`);
}

for (const row of matrix) {
  await runCase(row,false);
  await runCase(row,true);
}
