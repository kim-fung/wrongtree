import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { pythonHints, pythonStarter } from '../dist/python-onboarding.js';

function setup(t,name='project') {
  const lab=mkdtempSync(join(tmpdir(),'wt python launchers '));
  t.after(()=>rmSync(lab,{recursive:true,force:true,maxRetries:4}));
  const root=join(lab,name);
  mkdirSync(root);
  const put=(...names)=>{
    for (const file of names) {
      mkdirSync(dirname(join(root,file)),{recursive:true});
      writeFileSync(join(root,file),"raise Exception('do-not-print')");
    }
  };
  const procfile=text=>writeFileSync(join(root,'Procfile'),text);
  const hints=(...frameworks)=>{
    const result=pythonHints(root,frameworks,['Pytest']);
    const text=JSON.stringify(result);
    assert.ok(!text.includes('do-not-print'));
    assert.ok(!result.notes.join().includes(lab));
    return result;
  };
  return {lab,root,put,procfile,hints};
}
const entries=result=>result.candidates.map(c=>`${c.entry} ${c.interface} ${c.app}`);

test('finds nested conventional applications after shallow ones',t=>{
  const {put,hints}=setup(t);
  put('src/interfaces/main.py');
  assert.deepEqual(hints('FastAPI'),{candidates:[{entry:'src/interfaces/main.py',interface:'asgi',app:'app'}],venv:null,notes:[]});
  put('src/api/main.py','src/main.py','app/api/main.py','src/one/two/main.py');
  const result=hints('FastAPI');
  assert.deepEqual(entries(result),['src/main.py asgi app','src/interfaces/main.py asgi app','src/api/main.py asgi app']);
  assert.match(result.notes.join('\n'),/More than one possible/);
  assert.equal(entries(hints('Flask'))[1],'src/interfaces/main.py wsgi app');
});

test('suggests a module named after the project folder with a warning',t=>{
  const {put,hints}=setup(t,'My-Blog');
  put('my_blog.py','other.py');
  const result=hints('Flask');
  assert.deepEqual(entries(result),['my_blog.py wsgi app']);
  assert.match(result.notes.join('\n'),/only because it matches the folder name/);
  assert.deepEqual(entries(hints('Django')),[]);
});

test('does not suggest tooling files or unsafe folder names',t=>{
  for (const [folder,file] of [['setup','setup.py'],['conftest','conftest.py'],['manage','manage.py'],['my blog','my blog.py'],['1site','1site.py']]) {
    const {put,hints}=setup(t,folder);
    put(file);
    assert.deepEqual(entries(hints('Flask')),[],folder);
  }
});

test('a project module that is also conventional appears once',t=>{
  const {put,hints}=setup(t,'main');
  put('main.py');
  assert.deepEqual(entries(hints('FastAPI')),['main.py asgi app']);
  assert.deepEqual(hints('FastAPI').notes,[]);
});

test('lists the Procfile module first without duplicates or exposed arguments',t=>{
  const {put,procfile,hints}=setup(t);
  put('main.py','src/service.py');
  procfile('# web: ignored\nrelease: secret-command --token hidden\nweb: uvicorn src.service:api --host 0.0.0.0 --port=${PORT:-8123} --workers $WEB_CONCURRENCY\n');
  const result=hints('FastAPI');
  assert.deepEqual(entries(result),['src/service.py asgi api','main.py asgi app']);
  assert.doesNotMatch(JSON.stringify(result),/secret|hidden|0\.0\.0\.0|8123|CONCURRENCY/);
  assert.match(result.notes.join('\n'),/src\/service\.py first because the Procfile/);
  procfile('web: uvicorn main:api');
  assert.deepEqual(entries(hints('FastAPI','Flask')),['main.py asgi api']);
});

test('accepts common launcher forms',t=>{
  const {put,procfile,hints}=setup(t);
  put('server.py');
  for (const [command,kind] of [
    ['gunicorn server:app','wsgi'],
    ['gunicorn -w 4 -b 0.0.0.0:$PORT --log-file - server:app','wsgi'],
    ['gunicorn --worker-class=gthread --threads 2 server:app --preload','wsgi'],
    ['gunicorn -k uvicorn.workers.UvicornWorker server:app','asgi'],
    ['python -m uvicorn server:app --proxy-headers','asgi'],
  ]) {
    procfile(`\uFEFFweb: ${command}\r\n`);
    assert.deepEqual(entries(hints('Flask','FastAPI')),[`server.py ${kind} app`],command);
  }
});

test('rejects shell syntax, factories and unsupported commands without repeating them',t=>{
  const {put,procfile,hints}=setup(t);
  put('server.py');
  const rejected=[
    'gunicorn server:app; echo leaked','leaked upgrade; gunicorn server:app','gunicorn server:app && leaked','gunicorn server:app | leaked',
    'LEAKED=1 gunicorn server:app','sh -c "gunicorn server:app"','gunicorn $(leaked) server:app','gunicorn `leaked` server:app',
    'gunicorn server:app > leaked','gunicorn server:app -b $LEAKED','gunicorn server:app -b $PORTleaked','gunicorn server:app -c leaked.py',
    'gunicorn --chdir leaked server:app','gunicorn -e LEAKED=1 server:app','gunicorn --pythonpath /leaked server:app','gunicorn server:app --log-file /leaked',
    'gunicorn -k leaked.Worker server:app','gunicorn -k constructor server:app','uvicorn --app-dir leaked server:app','uvicorn --factory server:app',
    'uvicorn server:app --env-file leaked','uvicorn server:app --port','uvicorn server:app server:leaked','/leaked/uvicorn server:app',
    'python server.py','gunicorn','gunicorn server','gunicorn server:create_app','gunicorn "server:create_app()"','gunicorn server:app.leaked',
    'gunicorn ../server:app','gunicorn ..server:app','gunicorn /leaked/server:app','gunicorn leaked\\server:app','gunicorn server:_app',
    `gunicorn server:app ${'--preload '.repeat(200)}`,`gunicorn ${'a.'.repeat(9)}server:app`,
  ];
  for (const command of rejected) {
    procfile(`web: ${command}\n`);
    const result=hints('Flask','FastAPI');
    assert.deepEqual(entries(result),[],command);
    assert.match(result.notes.join('\n'),/Ignored the Procfile web command/,command);
    assert.doesNotMatch(JSON.stringify(result),/leaked/i,command);
  }
  procfile('web: gunicorn server:app\nweb: gunicorn server:app\n');
  assert.match(hints('Flask').notes.join('\n'),/more than one web process/);
  procfile('worker: gunicorn server:app\n');
  assert.doesNotMatch(hints('Flask').notes.join('\n'),/Procfile/);
});

test('a Procfile package cannot fall back to its shadowed module',t=>{
  const {put,procfile,hints}=setup(t);
  put('app/__init__.py','app.py');
  procfile('web: gunicorn app:application');
  assert.deepEqual(entries(hints('Flask')),[]);
});

test('rejects launchers for another framework, packages and missing modules',t=>{
  const {put,procfile,hints}=setup(t);
  put('server.py','bundle/__init__.py','bundle.py');
  procfile('web: gunicorn server:app');
  assert.deepEqual(entries(hints('FastAPI')),[]);
  assert.match(hints('FastAPI').notes.join('\n'),/does not match the detected framework/);
  assert.deepEqual(entries(hints('Django')),['server.py wsgi app']);
  procfile('web: gunicorn bundle:app');
  assert.match(hints('Flask').notes.join('\n'),/names a package/);
  procfile('web: gunicorn missing.module:app');
  assert.match(hints('Flask').notes.join('\n'),/not a usable \.py file/);
});

test('ignores linked, oversized and non-file Procfiles',t=>{
  const {lab,root,put,procfile,hints}=setup(t);
  put('server.py');
  const check=()=>{
    const result=hints('Flask');
    assert.deepEqual(entries(result),[]);
    assert.match(result.notes.join('\n'),/Ignored Procfile/);
    rmSync(join(root,'Procfile'),{recursive:true});
  };
  procfile(`web: gunicorn server:app\n${'#'.repeat(16*1024)}`);
  check();
  mkdirSync(join(root,'Procfile'));
  check();
  writeFileSync(join(lab,'outside'),'web: gunicorn server:app');
  linkSync(join(lab,'outside'),join(root,'Procfile'));
  check();
  symlinkSync(lab,join(root,'Procfile'),'junction');
  check();
});

test('uses manage.py for Flask only with corroboration',t=>{
  const {put,procfile,hints}=setup(t);
  put('manage.py');
  assert.deepEqual(entries(hints('Flask')),[]);
  put('app/__init__.py');
  const result=hints('Flask');
  assert.deepEqual(entries(result),['manage.py wsgi app']);
  assert.match(result.notes.join('\n'),/may only run commands/);
  assert.deepEqual(entries(hints('Flask','Django')),[]);
  assert.deepEqual(entries(hints('FastAPI')),[]);
  procfile('web: gunicorn manage:app');
  const launched=hints('Flask','Django');
  assert.deepEqual(entries(launched),['manage.py wsgi app']);
  assert.doesNotMatch(launched.notes.join('\n'),/may only run commands/);
});

test('checks every folder for links, repositories, environments and dependencies',t=>{
  const {lab,root,put,procfile,hints}=setup(t);
  mkdirSync(join(lab,'outside'));
  writeFileSync(join(lab,'outside','main.py'),'');
  put('src/api/.git','src/api/main.py','src/app/pyvenv.cfg','src/app/main.py','vendor/tool/main.py','src/build/main.py');
  symlinkSync(join(lab,'outside'),join(root,'src','interfaces'),'junction');
  mkdirSync(join(root,'src','server'));
  linkSync(join(lab,'outside','main.py'),join(root,'src','server','main.py'));
  assert.deepEqual(entries(hints('FastAPI')),[]);
  for (const module of ['src.api.main','src.app.main','src.interfaces.main','src.server.main','vendor.tool.main','src.build.main']) {
    procfile(`web: uvicorn ${module}:app`);
    assert.deepEqual(entries(hints('FastAPI')),[],module);
  }
  put('server/main.py');
  symlinkSync(join(lab,'outside'),join(root,'server','.git'),'junction');
  assert.deepEqual(entries(hints('FastAPI')),[]);
});

test('the starter uses the launcher callable and keeps review notes',t=>{
  const {put,procfile,hints}=setup(t);
  put('src/web.py');
  procfile('web: gunicorn src.web:server');
  const {config,notes}=pythonStarter(hints('Flask'));
  assert.deepEqual(config.services.api,{entry:'src/web.py',port:3100,python:{interface:'wsgi',app:'server'}});
  const text=notes.join('\n');
  for (const part of [/callable named server/,/was not checked/,/needs a module-level instance/,/absolute imports/,/was not run/]) assert.match(text,part);
});
