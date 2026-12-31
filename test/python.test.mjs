import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { settleFixture } from './settle.mjs';

const cli=resolve('dist/cli.js');
const python=process.platform==='win32'?'python':'python3';
const supported=spawnSync(python,['-I','-B','-c','import sys;sys.exit(sys.version_info<(3,10))']).status===0;
const live={skip:supported?false:'CPython 3.10+ required'};
async function port() {
  const probe=createServer().listen(0,'127.0.0.1');
  await once(probe,'listening');
  const value=probe.address().port;
  await new Promise(done=>probe.close(done));
  return value;
}
async function fixture(t) {
  const base=mkdtempSync(join(tmpdir(),'wt-py-'));
  const cwd=mkdtempSync(join(base,'app-'));
  t.after(()=>rmSync(base,{recursive:true,force:true,maxRetries:4}));
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_|^WRONGTREE_/i.test(k)));
  Object.assign(env,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(base,'empty'),TEMP:base,TMP:base,TMPDIR:base});
  const git=(...args)=>execFileSync('git',['-c','core.autocrlf=false','-c','user.name=Fixture','-c','user.email=t@example.invalid',...args],{cwd,env,stdio:'pipe'});
  const put=(file,text)=>writeFileSync(join(cwd,file),text);
  const api=await port();
  const services={api:{port:api,entry:'api.py',python:{interface:'wsgi'}}};
  const check={services:['api'],command:[python,'client.py'],inputs:['client.py']};
  const save=()=>put('wrongtree.json',JSON.stringify({services,checks:{default:check}}));
  git('init','-q','--template=');
  put('price.py','PRICE = b"80"\n');
  put('api.py',`from price import PRICE
def app(environ, start_response):
    assert 'HTTP_X_WRONGTREE_REQUEST' not in environ
    start_response('200 OK', [('Content-Type', 'text/plain')])
    return [PRICE]
`);
  put('client.py',`from wrongtree import get\nassert get('http://127.0.0.1:${api}/checkout') == b'80'\n`);
  save();git('add','.');git('commit','-qm','base');
  const run=(code,...args)=>{
    const r=spawnSync(process.execPath,[cli,...args],{cwd,env,encoding:'utf8',timeout:30000});
    assert.ifError(r.error);
    assert.equal(r.status,code,r.stdout+r.stderr);
    assert.deepEqual(readdirSync(base).filter(f=>f.startsWith('wrongtree-run-')),[]);
    assert(!r.stdout.includes(cwd));
    if (args.includes('--json')||args.includes('--agent')) {
      const text=r.stdout||r.stderr;
      assert.doesNotMatch(text,/price\.py|private-path|wt-py-|Traceback/);
      return JSON.parse(text);
    }
    return r.stdout;
  };
  return {cwd,check,services,git,run,put,save,api};
}

test('Python settings are explicit, validated and never executed by doctor',async t=>{
  const {services,save,run}=await fixture(t);
  for (const invalid of [null,{},true,{interface:'auto'},{interface:'wsgi',app:'module.object'},
    {interface:'wsgi',args:[]},{interface:'asgi',venv:'.venv',executable:'python'}]) {
    services.api.python=invalid;save();assert.ok(run(2,'doctor','--json').error);
  }
  services.api.python={interface:'wsgi',executable:'private-path'};save();
  assert.deepEqual(run(0,'doctor','--json').services[0].python,{interface:'wsgi',selection:'executable'});
  assert.match(run(0,'doctor'),/Python WSGI .*not started/);
  assert.ok(run(2,'run','--json').error);
});

test('managed Python GET observes entry and helper, and releases the service port',live,async t=>{
  const {cwd,run,api}=await fixture(t);
  settleFixture(cwd);
  const report=run(0,'run','default','--agent','--save');
  assert.equal(report.agent.claim,'OBSERVED_RUN');assert.equal(report.requests,1);
  assert.equal(report.source.status,'STABLE');assert.equal(report.runtime,'MATCH');
  assert.deepEqual(report.modules,[{service:'api',status:'MATCH',count:2,changed:false}]);
  assert.match(report.python[0].version,/^3\./);assert.equal(report.python[0].interface,'wsgi');
  const facts=run(0,'inspect',report.receipt.id,'--json').receipt.facts;
  assert.equal(facts['api.python'],report.python[0].version);
  assert.equal(facts['api.interface'],'wsgi');assert.equal(facts['api.environment'],report.python[0].environment);
  assert(!existsSync(join(cwd,'__pycache__')));
  const probe=createServer().listen(api,'127.0.0.1');await once(probe,'listening');await new Promise(done=>probe.close(done));
  assert.match(run(0,'run'),/api: CPython 3\./);
});

test('plain Python HTTP without correlation cannot produce a matching receipt',live,async t=>{
  const {cwd,run,put,api}=await fixture(t);
  put('client.py',`import http.client\nc=http.client.HTTPConnection('127.0.0.1',${api})\nc.request('GET','/')\nassert c.getresponse().read()==b'80'`);
  settleFixture(cwd);
  const r=run(22,'run','default','--agent');
  assert.equal(r.test,'PASS');assert.equal(r.requests,0);assert.equal(r.runtime,'UNKNOWN');assert.equal(r.agent.claim,'NONE');
});

test('a tracked GET cannot mask a second plain Python loopback connection',live,async t=>{
  const {cwd,run,put,api}=await fixture(t);
  put('client.py',`import http.client, wrongtree
assert wrongtree.get('http://127.0.0.1:${api}/') == b'80'
c=http.client.HTTPConnection('127.0.0.1',${api})
c.request('GET','/another')
assert c.getresponse().read()==b'80'`);
  settleFixture(cwd);
  const r=run(22,'run','default','--agent');
  assert.equal(r.test,'PASS');assert.equal(r.requests,1);assert.equal(r.coverage.unobservedLoopback,1);
  assert.equal(r.runtime,'UNKNOWN');assert.equal(r.agent.claim,'NONE');
});

test('editing an imported Python helper after a successful request invalidates the result',live,async t=>{
  const {cwd,run,put,api}=await fixture(t);
  put('client.py',`from wrongtree import get\nassert get('http://127.0.0.1:${api}/')==b'80'\nopen('price.py','w').write('PRICE = 99')`);
  settleFixture(cwd);
  const r=run(21,'run','default','--agent');
  assert.equal(r.test,'PASS');assert.equal(r.modules[0].changed,true);assert.equal(r.source.status,'CHANGED');assert.equal(r.agent.claim,'NONE');
});

for (const [entry,exit] of [['api.py',0],['../other/api.py',20]]) {
test(`Node frontend reaches the ${exit?'sibling':'correct'} Python worktree for the same price`,live,async t=>{
  const {cwd,run,put,api,check,services,save,git}=await fixture(t);
  git('worktree','add','-q','--detach','../other');
  const web=await port();
  put('web.mjs',`import {createServer} from 'node:http';createServer(async(_,res)=>{
    res.end(await (await fetch('http://127.0.0.1:${api}/checkout')).text());
  }).listen(Number(process.env.PORT),'127.0.0.1');`);
  put('test.mjs',`if(await (await fetch('http://127.0.0.1:${web}/')).text()!=='80')throw Error();`);
  services.web={entry:'web.mjs',port:web};check.services.push('web');check.command=['node','test.mjs'];check.inputs=['test.mjs'];
  services.api.entry=entry;save();settleFixture(cwd);
  const r=run(exit,'run','default','--agent');
  assert.equal(r.test,'PASS');assert.equal(r.requests,1);
  assert.equal(r.participants.find(p=>p.service==='web').status,'MATCH');
  assert.equal(r.participants.find(p=>p.service==='api').status,exit?'DIFFERENT':'MATCH');
  assert.equal(r.agent.claim,exit?'NONE':'OBSERVED_RUN');
});
}

test('a Python startup failure never starts the command or saves a result',live,async t=>{
  const {cwd,run,check,services,save}=await fixture(t);
  services.api.python.app='absent';check.command=['node','-e',`require('fs').writeFileSync('ran','1')`];save();
  assert.match(run(2,'run','--json','--save').error,/no WSGI application named absent/);
  assert(!existsSync(join(cwd,'ran')));assert.deepEqual(run(0,'history','--json').receipts,[]);
});

test('an independently started WSGI marker supports read-only request comparisons',live,async t=>{
  const {cwd,api,services,save,git,run}=await fixture(t);
  services.api.identity={path:'/__build.json',build:'orders-1'};
  save();git('add','.');git('commit','-qm','marker');settleFixture(cwd);
  const child=spawn(python,['-I','-B','-c',`import sys, subprocess, threading
sys.path.insert(0,sys.argv[1])
from serve import _wsgi_server_factory
from wrongtree import identity_wsgi
revision = subprocess.check_output(['git','rev-parse','HEAD'],text=True).strip()
app = identity_wsgi(None,service='api',build='orders-1',revision=revision)
app.report('private-request')
make_server = _wsgi_server_factory()
with make_server(${api},app) as server:
    threading.Thread(target=server.serve_forever,daemon=True).start()
    print('ready',flush=True)
    sys.stdin.readline()
    server.shutdown()`,resolve('integrations/python')],{cwd,stdio:['pipe','pipe','ignore'],timeout:70000});
  const closed=once(child,'close');
  try {
    const [message]=await once(child.stdout,'data',{signal:AbortSignal.timeout(10000)});
    assert.equal(message.toString().trim(),'ready');
    const r=run(0,'check','default','--agent','--request','private-request');
    assert.equal(r.test,'NOT_RUN');assert.equal(r.services[0].participation,'REPORTED');
    assert.equal(r.agent.claim,'REPORTED_IDENTITY');assert(!JSON.stringify(r).includes('private-request'));
    assert.equal(run(22,'check','--json','--request','missing').services[0].participation,'UNKNOWN');
    assert.equal(child.exitCode,null);
  } finally {child.stdin.end();await closed;}
});
