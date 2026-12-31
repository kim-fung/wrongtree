import assert from 'node:assert/strict';
import { execFile,execFileSync,spawn,spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync,mkdirSync,mkdtempSync,readFileSync,renameSync,rmSync,symlinkSync,writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname,join,resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { settleFixture } from './settle.mjs';

const cli=resolve('dist/cli.js');
function fixture(t) {
  const base=mkdtempSync(join(tmpdir(),'wt-guide-'));
  t.after(()=>rmSync(base,{recursive:true,force:true,maxRetries:4}));
  const cwd=join(base,'project');mkdirSync(cwd);
  // Simulate invocation from a shell: a test-runner child would suppress a nested node --test.
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_|^NODE_TEST_CONTEXT$/i.test(key)));
  Object.assign(env,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(base,'empty'),HOME:base,USERPROFILE:base});
  const git=(...args)=>execFileSync('git',['-c','core.autocrlf=false','-c','user.name=Example','-c','user.email=t@example.invalid',...args],
    {cwd,env,stdio:'pipe',encoding:'utf8'}).trim();
  git('init','-q','--template=');
  const put=(name,body='')=>{const file=join(cwd,name);mkdirSync(dirname(file),{recursive:true});writeFileSync(file,typeof body==='string'?body:JSON.stringify(body));};
  const run=(args,code=0,input='')=>{
    const r=spawnSync(process.execPath,[cli,...args],{cwd,env,encoding:'utf8',input,timeout:30000});
    assert.ifError(r.error);assert.equal(r.status,code,r.stdout+r.stderr);
    assert(!`${r.stdout}${r.stderr}`.includes(base));
    assert.doesNotMatch(r.stdout+r.stderr,/do-not-print|private-key|9876/);
    const output=r.stdout||r.stderr;
    return args.includes('--json')||args.includes('--agent')?JSON.parse(output):output;
  };
  return {cwd,env,git,run,put,file:join(cwd,'wrongtree.json')};
}

test('mixed workspace recommendations and argument arrays are static, bounded and unverified',t=>{
  const {put,cwd,run}=fixture(t);
  put('package.json',{workspaces:['apps/*','services/*']});
  put('apps/shop/package.json',{dependencies:{vite:'1',react:'1',playwright:'1'},scripts:{test:'do-not-print'}});
  put('apps/shop/src/main.ts',`throw Error('do-not-print')`);
  put('services/orders/requirements.txt','fastapi\npytest');put('services/orders/main.py',`raise Exception('do-not-print')`);
  put('services/orders/.env','private-key=9876');
  put('services/other/package.json',{dependencies:{fastify:'1'}});put('services/other/src/http.mts');
  const data=run(['doctor','--json']);
  assert.deepEqual(data,run(['discover','--json']));assert.equal(data.verified,false);
  const [,web,api,other]=data.projects;
  assert.equal(web.recommendations[0].mode,'browser');assert.equal(web.suggestion,null);
  assert.equal(api.recommendations[0].template,'python');assert.equal(api.python.candidates[0].interface,'asgi');
  assert.equal(other.recommendations[0].template,'node');assert.equal(other.suggestion.entry,'src/http.mts');
  assert.deepEqual(data.relationships.pairs.map(p=>p.api),['services/orders','services/other']);
  for (const p of [web,api,other]) {
    const [exe,...args]=p.recommendations[0].preview;assert.equal(exe,'wrongtree');
    const result=run(args);assert.equal(result.verified,false);assert.equal(result.dryRun,true);
    assert(!existsSync(join(cwd,result.file)));
  }
  const human=run(['doctor']);assert.match(human,/Possible connections/);assert.match(human,/Needs/);
});

test('implicit setup cannot write a placeholder at an empty workspace root',t=>{
  const {put,run,file}=fixture(t);
  put('package.json',{workspaces:['packages/*']});
  assert.match(run(['init'],2),/workspace/);
  assert(!existsSync(file));
});

test('a package export alone cannot trigger implicit or guided service setup',t=>{
  const {put,run,file}=fixture(t);
  put('package.json',{main:'index.js',types:'index.d.ts',exports:'./index.js'});put('index.js');
  const p=run(['discover','--json']).projects[0];
  assert.equal(p.classification.role,'library');assert.equal(p.suggestion,null);
  assert.deepEqual(p.recommendations,[]);
  assert.match(run(['init'],2),/library/);
  assert.match(run(['init','--interactive'],2,'\n'),/No server was recognized/);
  assert.match(run(['init','--template','node','--dry-run']),/library/);
  assert(!existsSync(file));
});

test('development servers and package exports stay out of suggested API connections',t=>{
  const {put,run}=fixture(t);
  put('package.json',{workspaces:['apps/*']});
  for (const name of ['shop','admin']) put(`apps/${name}/package.json`,{
    dependencies:{'@tanstack/react-start':'1'},devDependencies:{express:'1'}});
  put('apps/lib/package.json',{main:'index.js',types:'index.d.ts'});put('apps/lib/index.js');
  put('apps/api/package.json',{dependencies:{'@nestjs/core':'1'},scripts:{start:'nest start do-not-print'}});
  put('apps/api/src/main.ts');
  const data=run(['discover','--json']);
  assert.equal(data.relationships.pairs.length,2);
  assert(data.relationships.pairs.every(p=>p.api==='apps/api'));
  assert(data.projects.find(p=>p.path==='apps/shop').frameworks.includes('TanStack Start'));
  for (const args of [[],['--template','node']]) {
    assert.match(run(['init','--project','apps/api','--dry-run',...args]),/build and launcher/);
  }
});

test('frontend bundles and unconfirmed Python callables cannot silently become managed services',t=>{
  const {put,run,file}=fixture(t);
  put('package.json',{dependencies:{react:'1',express:'1'}});
  put('src/index.ts',`throw Error('do-not-print')`);
  const p=run(['doctor','--json']).projects[0];
  assert.equal(p.suggestion,null);
  assert.equal(p.recommendations[0].template,'existing');
  assert.match(run(['init'],2),/apiBuild/);
  put('requirements.txt','fastapi\npytest');put('main.py');
  assert.equal(run(['init','--dry-run','--json']).template,'python');
  assert.match(run(['init'],2),/Confirm/);assert(!existsSync(file));
});

test('existing-service and browser previews block missing values and refuse unsafe writes',t=>{
  const {run,file}=fixture(t);
  for (const type of ['existing','browser']) {
    const args=['init','--template',type];
    const p=run([...args,'--dry-run','--json']);
    assert(p.missing.includes('apiBuild'));assert.equal(p.wouldCreate,false);
    assert.match(run(args,2),/Missing/);
  }
  assert.match(run(['doctor','--all'],2),/No wrongtree.json/);
  for (const args of [['init','--set','apiBuild=a'],['init','--template','other'],['init','--template','existing','--set','apiBuild=x','--set','apiBuild=y'],
    ['init','--template','existing','--set','private-key=do-not-print'],['init','--template','python','--interactive','--set','candidate=1'],
    ['init','--project','--template','existing','.'],['init','--template','existing','--project','../outside'],['doctor','--template','node'],['run','--all']]) run(args,2);
  assert(!existsSync(file));
});

test('missing metadata stays uncertain until the user selects a Python web entry',t=>{
  const {put,run,cwd,file}=fixture(t);
  const sentinel="from pathlib import Path\nPath(__file__).with_suffix('.executed').touch()\nraise Exception('do-not-print')";
  put('backend/main.py',sentinel);
  put('backend/app/api.py',sentinel);
  const app=run(['discover','--json']).projects.find(p=>p.path==='backend');
  assert.equal(app.pythonStatus,'framework-missing');assert.deepEqual(app.recommendations,[]);
  assert.match(run(['doctor']),/--set framework/);
  const args=['init','--project','backend','--template','python','--set','framework=fastapi'];
  const choice=run([...args,'--dry-run','--json']);
  assert.deepEqual(choice.missing,['candidate']);assert.equal(choice.wouldCreate,false);
  const explicit=[...args,'--set','entry=app/api.py','--set','app=api','--set','apiPort=4312'];
  const preview=run([...explicit,'--dry-run','--json']);
  assert.equal(preview.verified,false);assert.equal(preview.wouldCreate,true);
  assert.deepEqual(preview.config.services.api,{entry:'app/api.py',port:4312,python:{interface:'asgi',app:'api'}});
  const target=join(cwd,'backend','wrongtree.json');assert(!existsSync(target));
  run(explicit);assert.deepEqual(JSON.parse(readFileSync(target,'utf8')),preview.config);
  assert(!existsSync(file));
  assert(!existsSync(join(cwd,'backend','main.executed')));
  assert(!existsSync(join(cwd,'backend','app','api.executed')));
});

test('Python template rejects unsafe, ambiguous and conflicting settings without writes',t=>{
  const {put,run,file,cwd}=fixture(t);put('main.py',"from pathlib import Path\nPath(__file__).with_suffix('.executed').touch()");
  for (const settings of [['entry=main.py'],['framework=do-not-print'],['framework=flask','entry=../private-key.py'],
    ['framework=fastapi','entry=main.py','candidate=1'],['framework=flask','app=api'],
    ['framework=flask','entry=main.py','app=create_app()']]) {
    run(['init','--template','python',...settings.flatMap(s=>['--set',s])],2);
  }
  run(['init','--template','node','--set','entry=main.py'],2);
  assert(!existsSync(file));
  assert(!existsSync(join(cwd,'main.executed')));
});

test('Python distribution evidence suppresses extension suggestions until an app is present',t=>{
  const {put,run}=fixture(t);
  put('pyproject.toml','[project]\nname="example"\nversion="1.0"\ndependencies=["Flask"]\nclassifiers=["Programming Language :: Python"]\n[project.urls]\nSource="private-key"\n[build-system]\nbuild-backend="example.backend"\n');
  put('frontend/package.json',{dependencies:{react:'1'}});
  const data=run(['discover','--json']);const p=data.projects[0];
  assert.deepEqual(p.frameworks,['Flask']);assert.equal(p.pythonStatus,'package');
  assert.equal(p.classification.role,'library');assert.deepEqual(p.recommendations,[]);
  assert.deepEqual(data.relationships.pairs,[]);assert.match(run(['init'],2),/consuming application/);
  put('app.py');const service=run(['discover','--json']).projects[0];
  assert.equal(service.pythonStatus,'candidate');assert.equal(service.recommendations[0].template,'python');
});

for (const tooling of [true,false]) test(`extension with ${tooling?'JS tooling':'a same-name module'} needs explicit service evidence`,t=>{
  const {put,run}=fixture(t);
  const folder='packages/flask-example';
  put('package.json',{workspaces:['packages/*']});
  put('packages/site/package.json',{dependencies:{react:'1'}});
  put(`${folder}/pyproject.toml`,'[project]\nname="flask-example"\nversion="1.0"\ndependencies=["Flask"]\n[project.urls]\nSource="private-key"\n[build-system]\nbuild-backend="example.backend"\n');
  const entry=tooling?'extension.py':'flask_example.py';
  put(`${folder}/${entry}`);
  if (tooling) {put(`${folder}/package.json`,{scripts:{lint:'do-not-print'}});put(`${folder}/tsconfig.json`,{});}
  const data=run(['discover','--json']);const p=data.projects.find(p=>p.path===folder);
  assert.deepEqual(p.recommendations,[]);assert.deepEqual(data.relationships.pairs,[]);
  const preview=run(['init','--project',folder,'--template','python','--set',`entry=${entry}`,'--dry-run','--json']);
  assert.equal(preview.config.services.api.entry,entry);
  put(`${folder}/server.js`);
  const mixed=run(['discover','--json']);
  assert.equal(mixed.projects.find(p=>p.path===folder).recommendations[0].template,'node');
  assert.deepEqual(mixed.relationships.pairs.map(p=>p.api),[folder]);
});

test('Python ambiguity requires a choice and writes the exact reviewed starter',t=>{
  const {put,run,file}=fixture(t);
  put('requirements.txt','flask\npytest');put('app.py');put('wsgi.py');
  const p=run(['init','--dry-run','--json']);assert.deepEqual(p.missing,['candidate']);
  assert.match(run(['init'],2),/candidate/);assert(!existsSync(file));
  const args=['init','--template','python','--set','candidate=2','--set','apiPort=4500'];
  const selected=run([...args,'--dry-run','--json']);assert.equal(selected.config.services.api.entry,'wsgi.py');
  run(args);assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),selected.config);
  assert.equal(run(['doctor','--all','--json']).checks[0].mode,'run');
  assert.match(run(args,2),/already exists.*existing file.*doctor --all/);
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),selected.config);
});

test('guided creation prints exact JSON before consent, declines by default and cancels on EOF',t=>{
  const {run,file}=fixture(t);
  const args=['init','--template','existing','--interactive'];
  const fields='4311\n/id\norders-12\n';
  for (const end of ['','n\n','\n']) {
    assert.match(run(args,0,fields+end),/Cancelled/);assert(!existsSync(file));
  }
  const out=run(args,0,fields+'yes\n');
  const config=readFileSync(file,'utf8').trimEnd();
  assert(out.indexOf(config)>=0 && out.indexOf(config)<out.indexOf('[y/N]'));
  assert.equal(JSON.parse(config).services.api.port,4311);
});

test('workspace folder replacement at consent cannot redirect the write',async t=>{
  const {put,cwd,env}=fixture(t);
  put('apps/a/server.js');put('elsewhere/server.js');
  const child=spawn(process.execPath,[cli,'init','--interactive','--template','node','--project','apps/a'],{cwd,env,timeout:15000});
  const closed=once(child,'close');let text='',swapped=false;
  child.stdout.on('data',chunk=>{
    text+=chunk;
    if (!swapped && text.includes('[y/N]')) {
      swapped=true;
      renameSync(join(cwd,'apps/a'),join(cwd,'old'));
      symlinkSync(join(cwd,'elsewhere'),join(cwd,'apps/a'),'junction');
      child.stdin.end('yes\n');
    }
  });
  child.stdin.write('\n\n\n4401\n\n');
  const [code]=await closed;assert(swapped);assert.equal(code,2);
  assert(!existsSync(join(cwd,'elsewhere/wrongtree.json')));
});

test('doctor --all explains individual mistakes without running commands or contacting a listener',async t=>{
  const {run,put,cwd,env}=fixture(t);
  let hits=0;
  const s=createServer((_,res)=>{hits++;res.end('no');}).listen(0,'127.0.0.1');await once(s,'listening');
  try {
    const port=s.address().port;
    put('server.js',`require('fs').writeFileSync('ran','do-not-print')`);
    const config={services:{api:{entry:'server.js',port,identity:{path:'/marker',build:'sample'}},bad:{port:0}},
      checks:{live:{services:['api']},managed:{services:['api'],command:['node','server.js','private-key']},
        broken:{services:['bad'],command:['do-not-print']}}};
    put('wrongtree.json',config);
    const report=run(['doctor','--all','--json'],2);
    assert.equal(report.verified,false);assert.equal(report.mode,'setup');
    assert.deepEqual(report.checks.map(c=>[c.name,c.mode,c.valid]),[['broken','run',false],['live','check',true],['managed','run',true]]);
    assert.match(report.checks[0].note,/port/);
    assert.match(report.checks[0].repair,/service names/);
    const {stdout}=await promisify(execFile)(process.execPath,[cli,'doctor','live'],{cwd,env,encoding:'utf8',timeout:15000});
    assert.match(stdout,/wrongtree check live/);assert.equal(hits,0);assert(!existsSync(join(cwd,'ran')));
  } finally {await new Promise(done=>s.close(done));}
});

test('a generated Node starter reaches a real service and a verified request',async t=>{
  const {run,put,file,cwd}=fixture(t);
  const s=createServer().listen(0,'127.0.0.1');await once(s,'listening');
  const port=s.address().port;await new Promise(done=>s.close(done));
  put('api.mjs',`import {createServer} from 'node:http';createServer((_,r)=>r.end('ok')).listen(+process.env.PORT,'127.0.0.1')`);
  put('client.test.mjs',`if(await(await fetch('http://127.0.0.1:${port}/')).text()!=='ok') throw Error()`);
  const args=['init','--template','node','--set',`apiPort=${port}`];
  const p=run([...args,'--dry-run','--json']);run(args);
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),p.config);
  settleFixture(cwd);
  const r=run(['run','default','--agent']);
  assert.equal(r.agent.claim,'OBSERVED_RUN');assert.equal(r.requests,1);
});

test('an existing template checks the selected marker only after explicit invocation',async t=>{
  const {run,cwd,env,git}=fixture(t);
  let hits=0,revision;
  const s=createServer((_,res)=>{
    hits++;res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({service:'api',build:'b1',revision,instance:'boot'}));
  }).listen(0,'127.0.0.1');await once(s,'listening');
  try {
    run(['init','--template','existing','--set','apiBuild=b1','--set',`apiPort=${s.address().port}`]);
    git('add','.');git('commit','-qm','fixture');revision=git('rev-parse','HEAD');
    settleFixture(cwd);
    assert.equal(run(['doctor','--json']).verified,false);assert.equal(hits,0);
    const {stdout}=await promisify(execFile)(process.execPath,[cli,'check','default','--agent'],{cwd,env,timeout:25000});
    const report=JSON.parse(stdout);assert.equal(report.test,'NOT_RUN');assert.equal(report.agent.claim,'REPORTED_IDENTITY');
    assert.equal(hits,2);
  } finally {await new Promise(done=>s.close(done));}
});
