import assert from 'node:assert/strict';
import { execFileSync,spawnSync } from 'node:child_process';
import { existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { dirname,join,resolve } from 'node:path';
import test from 'node:test';
import { settleFixture } from './settle.mjs';

const cli=resolve('dist/cli.js');
const python=process.platform==='win32'?'python':'python3';
function fixture(t) {
  const base=mkdtempSync(join(tmpdir(),'wt-flags-'));
  t.after(()=>rmSync(base,{recursive:true,force:true,maxRetries:4}));
  const cwd=join(base,'project');mkdirSync(cwd);
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_|^NODE_TEST_CONTEXT$/i.test(key)));
  Object.assign(env,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(base,'empty'),HOME:base,USERPROFILE:base});
  const git=(...args)=>execFileSync('git',['-c','core.autocrlf=false','-c','user.name=Example','-c','user.email=t@example.invalid',...args],{cwd,env,stdio:'pipe'});
  git('init','-q','--template=');
  const put=(name,body='')=>{const file=join(cwd,name);mkdirSync(dirname(file),{recursive:true});writeFileSync(file,body);};
  const run=(args,code=0)=>{
    const r=spawnSync(process.execPath,[cli,...args],{cwd,env,encoding:'utf8',input:'',timeout:60000});
    assert.ifError(r.error);assert.equal(r.status,code,r.stdout+r.stderr);
    assert(!`${r.stdout}${r.stderr}`.includes(base));
    return code===2?r.stderr:args.includes('--json')||args.includes('--agent')?JSON.parse(r.stdout):r.stdout;
  };
  const file=(at='.')=>join(cwd,at,'wrongtree.json');
  return {cwd,git,put,run,file,saved:(at='.')=>JSON.parse(readFileSync(file(at),'utf8'))};
}
async function freePorts(count) {
  const servers=Array.from({length:count},()=>createServer().listen(0,'127.0.0.1'));
  await Promise.all(servers.map(s=>once(s,'listening')));
  const ports=servers.map(s=>s.address().port);
  await Promise.all(servers.map(s=>new Promise(done=>s.close(done))));
  return ports;
}

test('an agent can preview, create and verify several services without prompts',async t=>{
  const {cwd,put,run,file,saved}=fixture(t);
  const [web,api]=await freePorts(2);
  put('api.mjs',`import {createServer} from 'node:http';createServer((_,r)=>r.end('80')).listen(+process.env.PORT,'127.0.0.1')`);
  put('web.mjs',`import {createServer} from 'node:http';createServer(async(_,r)=>r.end(await(await fetch('http://127.0.0.1:${api}/')).text())).listen(+process.env.PORT,'127.0.0.1')`);
  put('stock.test.mjs',`if(await(await fetch('http://127.0.0.1:${web}/')).text()!=='80') throw Error()`);
  put('prices.json','{}');
  const args=['init','--service',`shop=web.mjs:${web}`,'--service',`api=api.mjs:${api}`,'--watch','prices.json'];
  const command=['--','node','--test','stock.test.mjs'];
  const preview=run([...args,'--dry-run','--json',...command]);
  assert.deepEqual(preview.config,{
    services:{shop:{entry:'web.mjs',port:web},api:{entry:'api.mjs',port:api}},
    checks:{default:{services:['shop','api'],command:['node','--test','stock.test.mjs'],inputs:['stock.test.mjs','prices.json']}},
  });
  assert.deepEqual([preview.schemaVersion,preview.dryRun,preview.verified,preview.wouldCreate,preview.file,preview.problems],[1,true,false,true,'wrongtree.json',[]]);
  assert.match(preview.notes[0],/not something WrongTree checked/);
  assert(preview.notes.some(n=>n.includes(`Your test calls shop on port ${web}`)) && preview.notes.some(n=>n.includes(`shop calls api on port ${api}`)));
  assert(!existsSync(file()));
  assert.match(run([...args,'--dry-run',...command]),/nothing was written[\s\S]*Your test calls shop[\s\S]*without --dry-run/);
  const created=run([...args,'--json',...command]);
  assert.equal(created.verified,false);assert.deepEqual(created.config,preview.config);assert.deepEqual(saved(),preview.config);
  assert.deepEqual(created.next,['doctor','default','--json']);
  settleFixture(cwd);
  assert.equal(run(['run','default','--agent']).agent.claim,'OBSERVED_RUN');
  const again=run([...args,'--dry-run','--json',...command]);
  assert.equal(again.wouldCreate,false);
  assert.match(run([...args,...command],2),/already exists/);
  assert.deepEqual(saved(),preview.config);
});

test('service flags accept Python applications, environments and other project folders',t=>{
  const {put,run,saved}=fixture(t);
  put('apps/web/server.mjs');put('apps/web/package.json','{}');put('tax/api.py');put('tax/client.py');
  put('tax/env/pyvenv.cfg');put(process.platform==='win32'?'tax/env/Scripts/python.exe':'tax/env/bin/python');
  const {config,notes}=run(['init','--project','apps/web','--service','web=server.mjs:4100','--service','tax=../../tax/api.py:4200:asgi:app:../../tax/env','--dry-run','--json','--',python,'../../tax/client.py']);
  assert.deepEqual(config.services,{web:{entry:'server.mjs',port:4100},tax:{entry:'../../tax/api.py',port:4200,python:{interface:'asgi',app:'app',venv:'../../tax/env'}}});
  assert(notes.some(n=>/Uvicorn/.test(n)));
  run(['init','--project','apps/web','--service','web=server.mjs:4100','--service','tax=../../tax/api.py:4200:wsgi:app','--',python,'../../tax/client.py']);
  assert.deepEqual(saved('apps/web').services.tax.python,{interface:'wsgi',app:'app'});
});

test('service flags stop on anything uncertain, without echoing it or writing a file',t=>{
  const {git,put,run,file}=fixture(t);
  put('web.mjs');put('api.mjs');put('api.py');put('notes.txt');put('a.test.mjs');git('add','.');git('commit','-qm','app');git('worktree','add','-q','--detach','../other');
  const command=['--','node','--test','a.test.mjs'];
  const web='web=web.mjs:3100';
  for (const [args,reason] of [
    [['--service','web.mjs:3100',...command],/NAME=FILE:PORT/],
    [['--service','web=web.mjs',...command],/NAME=FILE:PORT/],
    [['--service','Secret Name=web.mjs:3100',...command],/lowercase/],
    [['--service','web=web.mjs:99999',...command],/1 to 65535/],
    [['--service','web=web.mjs:310x',...command],/web: Port must be/],
    [['--service','web=secret.mjs:3100',...command],/web.*Cannot find that file/],
    [['--service','web=notes.txt:3100',...command],/JavaScript, TypeScript or Python/],
    [['--service','web=../other/web.mjs:3100',...command],/different Git worktree/],
    [['--service',web,'--service','web=api.mjs:3101',...command],/different name/],
    [['--service',web,'--service','api=web.mjs:3101',...command],/already/],
    [['--service',web,'--service','api=api.mjs:3100',...command],/different port/],
    [['--service','api=api.py:3100',...command],/wsgi or asgi/],
    [['--service','api=api.py:3100:cgi:app',...command],/interface must be wsgi or asgi/],
    [['--service','api=api.py:3100:wsgi:secret()',...command],/application name/],
    [['--service','api=api.py:3100:wsgi:app:secret-env',...command],/No Python interpreter/],
    [['--service','web=web.mjs:3100:wsgi:app',...command],/only for \.py/],
    [['--service',web,'--watch','secret.json',...command],/Cannot find/],
    [['--service',web,'--watch','../other/api.mjs',...command],/different Git worktree/],
    [['--service',web,'--','node','../other/a.test.mjs'],/different Git worktree/],
    [['--service',web],/after --/],
    [['--service',web,'node','--test'],/PowerShell.*'--'/],
    [['--service',web,'--'],/after --/],
    [['--watch','a.test.mjs',...command],/Invalid arguments/],
    [['--service',web,'--interactive',...command],/Invalid arguments/],
    [['--service',web,'--template','node',...command],/Invalid arguments/],
    [['--service',web,'--goal','tests',...command],/Invalid arguments/],
    [['--service'],/Invalid arguments/],
  ]) {
    const text=run(['init',...args],2);
    assert.match(text,reason,JSON.stringify(args));assert.doesNotMatch(text,/secret/i);
    assert(!existsSync(file()));
  }
  run(['run','--service',web,...command],2);
  assert.match(run(['run','default','node','--test'],2),/PowerShell.*'--'/);
  const {problems}=run(['init','--service',web,'--dry-run','--json','--','node','--test','later.test.mjs']);
  assert.match(problems.join(),/does not exist/);
});
