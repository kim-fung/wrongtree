// Uses an already prepared Python lab. No project scripts or installers are run
// during discovery, preview or configuration. Only the final check starts Python.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter,join,resolve } from 'node:path';
import { settleFixture } from '../test/settle.mjs';

assert(process.argv[2],'Usage: node scripts/check-onboarding.mjs PATH_TO_PYTHON_VENV');
const venv=resolve(process.argv[2]);
const bin=join(venv,process.platform==='win32'?'Scripts':'bin');
const cli=resolve('dist/cli.js');
const layouts=[
  ['Flask','app.py','wsgi',`from flask import Flask
app = Flask(__name__)
@app.get('/checkout')
def checkout(): return '80'`],
  ['FastAPI','main.py','asgi',`from fastapi import FastAPI
from fastapi.responses import PlainTextResponse
app = FastAPI()
@app.get('/checkout')
async def checkout(): return PlainTextResponse('80')`],
  ['Django','wsgi.py','wsgi',`from django.conf import settings
from django.urls import path
from django.http import HttpResponse
from django.core.wsgi import get_wsgi_application
settings.configure(ROOT_URLCONF=__name__,ALLOWED_HOSTS=['127.0.0.1'],SECRET_KEY='fixture')
urlpatterns=[path('checkout',lambda request: HttpResponse('80'))]
application=get_wsgi_application()`],
];
for (const [framework,entry,kind,source] of layouts) {
  const cwd=mkdtempSync(join(tmpdir(),'wt-start-'));
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_|^PYTHON|^WRONGTREE_|^PATH$/i.test(k)));
  Object.assign(env,{PATH:bin+delimiter+process.env.PATH,PYTEST_DISABLE_PLUGIN_AUTOLOAD:'1',VIRTUAL_ENV:venv,
    GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(cwd,'empty')});
  const put=(file,text)=>writeFileSync(join(cwd,file),text);
  const call=(...args)=>JSON.parse(execFileSync(process.execPath,[cli,...args,'--json'],{cwd,env,encoding:'utf8',timeout:45000}));
  try {
    execFileSync('git',['init','-q','--template='],{cwd,env});
    const probe=createServer().listen(0,'127.0.0.1');await once(probe,'listening');
    const port=probe.address().port;await new Promise(done=>probe.close(done));
    put('requirements.txt',`${framework}\npytest\n`);
    put(entry,`open('started','w').close()\n${source}\n`);
    put('test_checkout.py',`from wrongtree import get\ndef test_price():\n    assert get('http://127.0.0.1:${port}/checkout') == b'80'\n`);
    const report=call('doctor');assert.equal(report.verified,false);
    const choice=report.projects[0].recommendations[0];assert.equal(choice.template,'python');
    const args=['init','--template',choice.template,'--set',`apiPort=${port}`];
    const preview=call(...args,'--dry-run');assert.equal(preview.wouldCreate,true);
    assert.equal(preview.config.services.api.python.interface,kind);
    const file=join(cwd,'wrongtree.json');assert(!existsSync(file));
    call(...args);assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),preview.config);
    assert.equal(call('doctor','--all').verified,false);assert(!existsSync(join(cwd,'started')));
    settleFixture(cwd);
    const result=call('run','default','--agent');
    assert.equal(result.agent.claim,'OBSERVED_RUN');assert.equal(result.requests,1);
    assert.equal(result.python[0].environment,'venv');assert(existsSync(join(cwd,'started')));
    console.log(`${framework}: static assessment → matching preview and file → ${result.test} ${result.runtime} ${result.source.status} (${result.requests} request)`);
  } finally {rmSync(cwd,{recursive:true,force:true,maxRetries:4});}
}
