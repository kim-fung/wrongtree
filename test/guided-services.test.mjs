import assert from 'node:assert/strict';
import { execFileSync,spawnSync } from 'node:child_process';
import { existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,symlinkSync,writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { dirname,join,resolve } from 'node:path';
import test from 'node:test';
import { settleFixture } from './settle.mjs';

const cli=resolve('dist/cli.js');
const python=process.platform==='win32'?'python':'python3';
function fixture(t) {
  const base=mkdtempSync(join(tmpdir(),'wt-services-'));
  t.after(()=>rmSync(base,{recursive:true,force:true,maxRetries:4}));
  const cwd=join(base,'project');mkdirSync(cwd);
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_|^NODE_TEST_CONTEXT$/i.test(key)));
  Object.assign(env,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(base,'empty'),HOME:base,USERPROFILE:base});
  const git=(...args)=>execFileSync('git',['-c','core.autocrlf=false','-c','user.name=Example','-c','user.email=t@example.invalid',...args],{cwd,env,stdio:'pipe'});
  git('init','-q','--template=');
  const put=(name,body='')=>{const file=join(cwd,name);mkdirSync(dirname(file),{recursive:true});writeFileSync(file,typeof body==='string'?body:JSON.stringify(body));};
  const run=(args,{code=0,input=[],at='.',all=false}={})=>{
    const r=spawnSync(process.execPath,[cli,...args],{cwd:join(cwd,at),env,encoding:'utf8',input:input.map(line=>line+'\n').join(''),timeout:60000});
    assert.ifError(r.error);assert.equal(r.status,code,r.stdout+r.stderr);
    assert(!`${r.stdout}${r.stderr}`.includes(base));
    return all?r.stdout+r.stderr:code===2?r.stderr:r.stdout;
  };
  const file=(at='.')=>join(cwd,at,'wrongtree.json');
  const saved=(at='.')=>JSON.parse(readFileSync(file(at),'utf8'));
  return {base,cwd,env,git,put,run,file,saved};
}
async function freePorts(count) {
  const servers=Array.from({length:count},()=>createServer().listen(0,'127.0.0.1'));
  await Promise.all(servers.map(s=>once(s,'listening')));
  const ports=servers.map(s=>s.address().port);
  await Promise.all(servers.map(s=>new Promise(done=>s.close(done))));
  return ports;
}
const setup=['init','--interactive'];

test('guided setup follows a test through web and API, and the saved check verifies both',async t=>{
  const {cwd,put,run,saved}=fixture(t);
  const [web,api]=await freePorts(2);
  put('api.mjs',`import {createServer} from 'node:http';createServer((_,r)=>r.end('80')).listen(+process.env.PORT,'127.0.0.1')`);
  put('web.mjs',`import {createServer} from 'node:http';createServer(async(_,r)=>r.end(await(await fetch('http://127.0.0.1:${api}/')).text())).listen(+process.env.PORT,'127.0.0.1')`);
  put('stock.test.mjs',`if(await(await fetch('http://127.0.0.1:${web}/')).text()!=='80') throw Error()`);
  // Defaults: the only test file, that file as a watched input, web first, then the remaining API.
  const text=run(setup,{input:['1','','','',String(web),'1',String(api),'','yes']});
  assert.deepEqual(saved(),{
    services:{web:{entry:'web.mjs',port:web},api:{entry:'api.mjs',port:api}},
    checks:{default:{services:['web','api'],command:['node','--test','stock.test.mjs'],inputs:['stock.test.mjs']}},
  });
  const review=text.slice(text.indexOf('Review your check'));
  assert(text.includes(readFileSync(join(cwd,'wrongtree.json'),'utf8').trim()));
  assert(review.indexOf('stock.test.mjs')<review.indexOf(`:${web}`) && review.indexOf(`:${web}`)<review.indexOf(`:${api}`));
  assert.match(review,new RegExp(`Your test calls web on port ${web}`));
  assert.match(review,new RegExp(`web calls api on port ${api}`));
  assert.match(review,/No services or tests were started[\s\S]*wrongtree doctor[\s\S]*wrongtree run[\s\S]*PASS[\s\S]*MATCH[\s\S]*STABLE/);
  settleFixture(cwd);
  const result=JSON.parse(run(['run','default','--agent']));
  assert.equal(result.agent.claim,'OBSERVED_RUN');
  assert.deepEqual(result.participants.map(p=>p.service).sort(),['api','web']);
});

test('one service keeps the original starter, and an unrecognized file can be typed',t=>{
  const {put,run,saved,file}=fixture(t);
  put('server.mjs');put('lib/orders.mjs');
  run(setup,{input:['1','','','','','','y']});
  assert.deepEqual(saved(),{services:{api:{entry:'server.mjs',port:3100}},checks:{default:{services:['api'],command:['node','--test'],inputs:[]}}});
  rmSync(file());
  run(setup,{input:['1','','','lib/orders.mjs','','','y']});
  assert.deepEqual(saved().services,{orders:{entry:'lib/orders.mjs',port:3100}});
});

test('plain WSGI without framework metadata can be set up by hand',t=>{
  const {cwd,put,run,saved,file}=fixture(t);
  put('api.py',`def app(environ, start_response):\n    start_response('200 OK', [])\n    return [b'80']\n`);
  put('client.py','raise Exception()');
  assert.match(run(setup,{code:2,input:['']}),/No unconfigured/);
  assert.match(run(setup),/Cancelled because input ended/);
  // Entry, command, watched file, interface, callable, environment, port, no more services, save.
  run(setup,{input:['api.py',`${python} client.py`,'','','','','3177','','yes']});
  assert.deepEqual(saved(),{services:{api:{entry:'api.py',port:3177,python:{interface:'wsgi',app:'app'}}},
    checks:{default:{services:['api'],command:[python,'client.py'],inputs:['client.py']}}});
  assert.match(run(['doctor','--all']),/configuration valid/);
  rmSync(file());
  for (const [index,value] of [[3,'cgi'],[4,'create_app()'],[5,'missing-env']]) {
    const input=['api.py',`${python} client.py`,'','','','','3177','','yes'];input[index]=value;
    run(setup,{code:2,input});assert(!existsSync(join(cwd,'wrongtree.json')));
  }
});

test('services from other workspace folders are offered with paths relative to the check',t=>{
  const {put,run,saved,file}=fixture(t);
  put('apps/web/server.mjs');put('services/orders/server.ts');put('services/tax/requirements.txt','flask');put('services/tax/app.py');
  const text=run(setup,{input:['1','','','','','1','','../../services/tax/app.py','','','','yes']});
  assert.match(text,/\.\.\/\.\.\/services\/orders\/server\.ts/);assert.match(text,/TypeScript detected/);
  assert.deepEqual(Object.entries(saved('apps/web').services).map(([name,s])=>[name,s.entry,s.port]),
    [['web','server.mjs',3100],['orders','../../services/orders/server.ts',3101],['tax','../../services/tax/app.py',3102]]);
  assert(!existsSync(file()));
  assert.match(run(['doctor','--all'],{at:'apps/web'}),/configuration valid/);
});

test('guided services refuse other worktrees, repeated files or ports, and shell syntax',t=>{
  const {base,git,put,run,file}=fixture(t);
  put('server.mjs');put('api.mjs');put('notes.txt');git('add','.');git('commit','-qm','app');git('worktree','add','-q','--detach','../other');
  const start=['1','','','1',''];
  for (const [input,reason] of [
    [[...start,'../other/api.mjs'],/different Git worktree/],[[...start,'missing.mjs'],/Cannot find/],[[...start,'notes.txt'],/JavaScript, TypeScript or Python/],
    [[...start,'server.mjs'],/already/],[[...start,'api.mjs','3100'],/different port/],
    [['1','npm test && echo ok'],/without a shell/],[['1','PORT=1 npm test'],/without a shell/],[['1','node "a'],/quote/],[['1','','missing.json'],/Cannot find/],
  ]) {
    assert.match(run(setup,{code:2,input}),reason);assert(!existsSync(file()));
  }
  assert(existsSync(join(base,'other','api.mjs')));
  // With one candidate left, "y" can only mean that one.
  const only=run(setup,{input:[...start,'y','','','yes']});
  assert.match(only,/web calls api on port 3101/);
});

test('closed input and a declined save are reported differently, and nothing is written',t=>{
  const {put,run,file}=fixture(t);
  put('server.mjs');
  const closed=run(setup);
  assert.match(closed,/Cancelled/);assert.match(closed,/terminal.*init --dry-run/);
  const declined=run(setup,{input:['1','','','','','','n']});
  assert.match(declined,/Cancelled\. No file written\.$/m);assert.doesNotMatch(declined,/Use a terminal/);
  assert(!existsSync(file()));
});

test('an empty folder preview does not suggest saving the placeholder',t=>{
  const {put,run}=fixture(t);
  const empty=run(['init','--dry-run']);
  assert.match(empty,/placeholder/);assert.doesNotMatch(empty,/Create it/);assert.match(empty,/init --interactive/);
  put('server.mjs');assert.match(run(['init','--dry-run']),/Create it/);
});

test('a test from another worktree cannot earn a verified result from setup or a hand-written check',async t=>{
  const {cwd,git,put,run,file}=fixture(t);
  const [port]=await freePorts(1);
  put('api.mjs',`import {createServer} from 'node:http';createServer((_,r)=>r.end('7')).listen(+process.env.PORT,'127.0.0.1')`);
  put('stock.test.mjs',`if(await(await fetch('http://127.0.0.1:${port}/')).text()!=='7') throw Error()`);
  git('add','.');git('commit','-qm','app');git('worktree','add','-q','--detach','../other');git('worktree','add','-q','--detach','nested/other');
  for (const other of ['../other/stock.test.mjs','nested/other/stock.test.mjs']) {
    assert.match(run(setup,{code:2,input:['1','node --test '+other]}),/different Git worktree/);
    assert.match(run(setup,{code:2,input:['1','',other]}),/different Git worktree/);
    assert(!existsSync(file()));
  }
  const save=(command,inputs=[])=>{put('wrongtree.json',{services:{api:{entry:'api.mjs',port}},checks:{default:{services:['api'],command,inputs}}});settleFixture(cwd);};
  const refused=/another worktree of this repository.*Nothing was started/;
  put('ran.mjs',"import {writeFileSync} from 'node:fs';writeFileSync('ran','')");
  for (const [command,inputs] of [
    [['node','--test','../other/stock.test.mjs']],[['node','--test','../other/*.test.mjs']],[['node','--test','../other']],
    [['node','--import=./ran.mjs','--test','nested/other/stock.test.mjs']],[['node','tool.mjs','--config=../other/stock.test.mjs']],
    [['node','--test','stock.test.mjs'],['nested/other/stock.test.mjs']],
  ]) {
    save(command,inputs);
    for (const args of [['doctor'],['run'],['run','default','--agent']]) {
      const text=run(args,{code:2});assert.match(text,refused);assert.doesNotMatch(text,/OBSERVED_RUN|stock/);
    }
    assert.match(run(['doctor','--all','--json'],{code:2,all:true}),refused);
  }
  assert(!existsSync(join(cwd,'ran')));
  save(['node','--test','stock.test.mjs']);
  assert.match(run(['run','--','node','--test','../other/stock.test.mjs'],{code:2}),refused);
  assert(!JSON.parse(run(['doctor','--json'])).advice);
  assert.equal(JSON.parse(run(['run','default','--agent'])).agent.claim,'OBSERVED_RUN');
});

test('shared packages, separate repositories and a declared service root stay usable',async t=>{
  const {base,cwd,git,put,run}=fixture(t);
  const [port]=await freePorts(1);
  put('api.mjs',`import {createServer} from 'node:http';createServer((_,r)=>r.end('7')).listen(+process.env.PORT,'127.0.0.1')`);
  git('add','.');git('commit','-qm','app');git('worktree','add','-q','--detach','../other');
  const check=`if(await(await fetch('http://127.0.0.1:${port}/')).text()!=='7') throw Error()`;
  mkdirSync(join(base,'other/node_modules/runner'),{recursive:true});writeFileSync(join(base,'other/node_modules/runner/cli.mjs'),check);
  symlinkSync(join(base,'other/node_modules'),join(cwd,'node_modules'),'junction');
  mkdirSync(join(base,'e2e'));execFileSync('git',['init','-q','--template=',join(base,'e2e')]);writeFileSync(join(base,'e2e/price.mjs'),check);
  put('local.mjs',check);
  for (const [service,command,inputs] of [
    [{entry:'api.mjs'},['node','node_modules/runner/cli.mjs'],[]],[{entry:'api.mjs'},['node','../e2e/price.mjs'],['../e2e/price.mjs']],
    [{entry:'../other/api.mjs',root:'../other'},['node','local.mjs'],['../other/api.mjs']],
  ]) {
    put('wrongtree.json',{services:{api:{...service,port}},checks:{default:{services:['api'],command,inputs}}});settleFixture(cwd);
    assert.equal(JSON.parse(run(['run','--json'])).runtime,'MATCH');
  }
  // Watching the files of a misrouted service must not hide the more useful mismatch.
  put('wrongtree.json',{services:{api:{entry:'../other/api.mjs',port}},checks:{default:{services:['api'],command:['node','local.mjs'],inputs:['local.mjs','../other/api.mjs']}}});settleFixture(cwd);
  const mismatch=JSON.parse(run(['run','default','--agent'],{code:20}));
  assert.equal(mismatch.runtime,'DIFFERENT');assert.equal(mismatch.agent.claim,'NONE');
});

test('misspelled programs and test files are pointed out before the test runs',t=>{
  const {cwd,put,run,file}=fixture(t);
  put('server.mjs');put('stock.test.mjs');
  assert.match(run(setup,{input:['1','node --test stok.test.mjs','','','','','n']}),/names a file that does not exist/);
  assert.match(run(setup,{input:['1','nodex --test stock.test.mjs','','','','','yes']}),/program was not found/);
  settleFixture(cwd);
  assert.match(JSON.parse(run(['doctor','--json'])).advice.join(),/program was not found/);
  const review=run(['doctor']);assert.match(review,/Correct checks\.default\.command in wrongtree\.json/);assert.doesNotMatch(review,/Next:/);
  assert.match(JSON.parse(run(['doctor','--json'])).problems.join(),/program was not found/);
  put('server.mjs',`import {createServer} from 'node:http';createServer().listen(+process.env.PORT,'127.0.0.1')`);settleFixture(cwd);
  assert.match(run(['run'],{code:2}),/Correct checks\.default\.command/);
  rmSync(file());
  const text=run(setup,{input:['1','','','','','','yes']});
  assert.doesNotMatch(text,/not found|does not exist/);
  settleFixture(cwd);assert(!JSON.parse(run(['doctor','--json'])).advice);
});

test('a missing Python application name is explained without a traceback',t=>{
  const {cwd,env,put,run}=fixture(t);
  put('api.py','app = 1\n');
  put('wrongtree.json',{services:{api:{entry:'api.py',port:3177,python:{interface:'wsgi',app:'ap'}}},checks:{default:{services:['api'],command:['node','-e','1'],inputs:[]}}});
  settleFixture(cwd);
  const r=spawnSync(process.execPath,[cli,'run'],{cwd,env,encoding:'utf8',timeout:60000});
  assert.equal(r.status,2);assert.match(r.stderr,/api\.py has no WSGI application named ap/);
  assert.doesNotMatch(r.stderr,/Traceback|__wrongtree_app__|stopped|CPython/);
  assert.match(JSON.parse(run(['run','default','--agent'],{code:2})).error,/python\.app/);
  assert(!run(['doctor','--all']).includes('ap.py'));
});
