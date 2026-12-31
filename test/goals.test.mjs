import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';

const cli=resolve('dist/cli.js');
function fixture(t) {
  const cwd=mkdtempSync(join(tmpdir(),'wt-goals-'));
  t.after(()=>rmSync(cwd,{recursive:true,force:true,maxRetries:4}));
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/i.test(k)));
  Object.assign(env,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(cwd,'empty')});
  const put=(name,content='')=>{
    const file=join(cwd,name);
    mkdirSync(dirname(file),{recursive:true});
    writeFileSync(file,typeof content==='string'?content:JSON.stringify(content));
  };
  const run=(args,input='',code=0)=>{
    const r=spawnSync(process.execPath,[cli,...args],{cwd,env,input,encoding:'utf8',timeout:20000});
    assert.ifError(r.error);
    const output=r.stdout+r.stderr;
    assert.equal(r.status,code,output);
    assert(!output.includes(cwd));
    assert.doesNotMatch(output,/secret-fixture/);
    assert(!existsSync(join(cwd,'ran')));
    return args.includes('--json')?JSON.parse(output):output;
  };
  const goal=(name,...args)=>run(['init','--goal',name,...args,'--json']);
  return {put,run,goal,file:(dir='.')=>join(cwd,dir,'wrongtree.json')};
}

test('Spring Boot without the Java plugin never falls back to a managed Node starter',t=>{
  const {put,run,file,goal}=fixture(t);
  put('build.gradle.kts','plugins { id("org.springframework.boot") version "3.0" }');
  assert.equal(run(['init','--dry-run','--json']).template,'existing');
  run(['init'],'',2);
  assert(!existsSync(file()));
  assert.deepEqual(goal('tests').choices,[]);
});

test('incidental frontend JS cannot make a native web app a Node service',t=>{
  const {put,run,file,goal}=fixture(t);
  put('composer.json','{"require":{"laravel/framework":"*"}}');put('app.js');
  const p=run(['discover','--json']).projects[0];
  assert.equal(p.recommendations[0].template,'existing');assert.equal(p.suggestion,null);
  assert.deepEqual(goal('tests').choices,[]);
  run(['init'],'',2);assert(!existsSync(file()));
  assert.equal(run(['init','--template','node','--dry-run','--json']).template,'node');
  put('server.js');
  assert.equal(goal('tests').choices[0].template,'node');
});

test('a bare Go module and incidental index.js cannot establish an API relationship',t=>{
  const {put,goal}=fixture(t);
  put('apps/site/package.json',{dependencies:{react:'1'}});
  put('services/helper/go.mod','module example\n');
  put('services/helper/index.js');
  assert.deepEqual(goal('pair').pairs,[]);
  put('services/helper/server.js');
  assert.deepEqual(goal('pair').pairs,[{web:'apps/site',api:'services/helper',confidence:'possible'}]);
});

test('goal previews are read-only and supply executable preview arguments',t=>{
  const {put,run,goal,file}=fixture(t);
  put('server.js',"require('fs').writeFileSync('ran','secret-fixture')");
  put('package.json',{scripts:{test:'secret-fixture'}});
  put('.env','secret-fixture');
  const help=goal('help');
  assert.deepEqual(help.goals.map(g=>g.name),['service','tests','browser','pair']);
  for (const option of help.goals) {
    const preview=run(option.preview.slice(1));
    assert.equal(preview.goal,option.name);
    assert.equal(preview.verified,false);assert.equal(preview.wouldCreate,false);
    if (option.name==='pair') {assert.deepEqual(preview.pairs,[]);continue;}
    assert.equal(preview.template,{tests:'node',browser:'browser',service:'existing'}[option.name]);
    const exact=run(preview.choices[0].preview.slice(1));
    assert.deepEqual(preview.config,exact.config);
    if (option.name!=='tests') assert(preview.missing.includes('apiBuild'));
  }
  assert.match(run(['init','--goal','tests']),/wrongtree init --goal tests --project \. --interactive/);
  assert(!existsSync(file()));
});

test('help selects the goal, previews exact JSON and requires consent',t=>{
  const {run,file,goal}=fixture(t);
  const args=['init','--goal','help','--interactive','--project','.'];
  const answers='1\n4300\n/build\norders-2\n';
  for (const input of ['','\n',answers,answers+'\n',answers+'no\n']) {
    assert.match(run(args,input),/Cancelled/);assert(!existsSync(file()));
  }
  const text=run(args,answers+'yes\n');
  const saved=readFileSync(file(),'utf8').trim();
  assert(text.includes(saved) && text.indexOf(saved)<text.indexOf('[y/N]'));
  assert.equal(JSON.parse(saved).services.api.port,4300);
  assert.match(goal('service').notes.join(' '),/doctor --all/);
  run(args,answers+'yes\n');assert.equal(readFileSync(file(),'utf8').trim(),saved);
});

test('workspace goals preserve ambiguity and treat possible connections as unverified',t=>{
  const {put,goal,run,file}=fixture(t);
  put('apps/web/package.json',{dependencies:{react:'1'}});
  put('services/orders/server.js');put('services/payments/requirements.txt','flask');put('services/payments/app.py');
  const tests=goal('tests');assert.equal(tests.choices.length,2);assert(!tests.config);
  assert.match(run(['init','--goal','tests','--interactive'],'\n\nyes\n'),/Cancelled/);
  const pair=goal('pair');assert.equal(pair.pairs.length,2);assert.equal(pair.verified,false);
  assert.equal(goal('pair','--project','services/orders').pairs.length,1);
  assert.match(run(['init','--goal','pair','--interactive'],'1\nyes\n'),/Possible:/);
  for (const folder of ['.','apps/web','services/orders','services/payments']) assert(!existsSync(file(folder)));
  const python=goal('tests','--project','services/payments');assert.equal(python.template,'python');
  run(python.next.slice(1),'\n\n\n\n\n\nyes\n');
  assert.deepEqual(JSON.parse(readFileSync(file('services/payments'),'utf8')),python.config);
});

test('unsafe guesses and conflicting flags cannot create a config',t=>{
  const {put,run,goal,file}=fixture(t);
  put('package.json',{main:'index.js',types:'index.d.ts'});put('index.js');
  assert.match(goal('tests').notes.join(' '),/library/);
  for (const args of [['bad'],['tests','--template','node'],['tests','--set','candidate=1'],
    ['tests','--goal','tests'],['help','--project','../outside']]) run(['init','--goal',...args],'',2);
  put('package.json',{});put('server.js');
  assert.deepEqual(goal('tests').missing,['candidate']);
  assert.match(run(['init','--goal','tests','--interactive'],'\n\n\nyes\n'),/Cancelled/);
  assert(!existsSync(file()));
});

test('uncertain Python launchers offer repairs and project arguments stay separate',t=>{
  const {put,run,goal,file}=fixture(t);
  put('backend/main.py','raise Exception("secret-fixture")');
  assert.match(goal('tests','--project','backend').notes.join(' '),/--set framework/);
  const project='apps/order & tax';
  put(`${project}/server.js`);
  const plan=goal('tests','--project',project);
  assert.equal(plan.choices[0].project,project);
  assert.deepEqual(run(plan.choices[0].preview.slice(1)).config,plan.config);
  const human=run(['init','--goal','tests','--project',project]);
  assert.match(human,/separate arguments/);assert.doesNotMatch(human,/--project apps\/order & tax/);
  assert(!existsSync(file(project)));
});
