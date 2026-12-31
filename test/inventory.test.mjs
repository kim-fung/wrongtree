import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';

const cli=resolve('dist/cli.js');

function setup(t) {
  const lab=mkdtempSync(join(tmpdir(),'wt survey 樹 '));
  t.after(()=>rmSync(lab,{recursive:true,force:true,maxRetries:4}));
  const root=join(lab,'shop');
  mkdirSync(root);
  const env={...process.env, HOME:lab, USERPROFILE:lab, TMP:lab, TEMP:lab, TMPDIR:lab,
    GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:join(lab,'empty')};
  const git=(...args)=>execFileSync('git',['-c','core.autocrlf=false','-c','user.name=Example',
    '-c','user.email=test@example.invalid',...args],{cwd:root,env,stdio:'pipe'});
  git('init','-q','--template=');
  function put(name,value='') {
    const path=join(root,name);
    mkdirSync(dirname(path),{recursive:true});
    writeFileSync(path,typeof value==='string'?value:JSON.stringify(value));
  }
  function run(args,{cwd='.',input='',exit=0}={}) {
    const r=spawnSync(process.execPath,[cli,...args],{cwd:join(root,cwd),env,input,encoding:'utf8',timeout:20000});
    assert.ifError(r.error);
    assert.equal(r.status,exit,r.stdout+r.stderr);
    const output=exit?r.stderr:r.stdout;
    assert.ok(!output.includes(lab));
    assert.doesNotMatch(output,/do-not-print|9998|9999/);
    return args.includes('--json')?JSON.parse(output):output;
  }
  return {put,run,root,git};
}

test('doctor discovers a mixed workspace from a Git subdirectory, with no runtime claim or project execution',t=>{
  const {put,run,git,root}=setup(t);
  put('package.json',{workspaces:['apps/*'],packageManager:'pnpm@10.0.0'});
  put('compose.yaml','do-not-print');
  put('apps/web/package.json',{dependencies:{next:'latest',react:'latest'},devDependencies:{'@playwright/test':'latest'}});
  put('apps/web/next.config.ts',"throw Error('do-not-print')");
  put('apps/樹 api/src/server.ts',"throw Error('do-not-print')");
  put('apps/樹 api/package.json',{dependencies:{express:'latest'},scripts:{
    start:'PORT=9998 node unsafe.js',test:'vitest run --do-not-print'}});
  put('apps/樹 api/.env','PORT=9999');
  put('services/payments/requirements.txt','fastapi>=1\npytest');
  git('add','.');git('commit','-qm','fixture');git('worktree','add','-q','--detach','../second');
  const r=run(['doctor','--json'],{cwd:'apps/樹 api/src'});
  assert.deepEqual(r,run(['discover','--json']));
  assert.equal(r.mode,'discovery');assert.equal(r.verified,false);
  assert.equal(r.worktrees,2);assert.equal(r.workspace,true);
  for(const key of ['runtime','exitCode','test','participants','source']) assert.ok(!(key in r));
  const [base,web,api,python]=r.projects;
  assert.deepEqual(base.markers,['compose.yaml']);
  assert.deepEqual(web.frameworks,['Next.js','React']);
  assert.ok(web.testRunners.includes('Playwright'));
  assert.equal(web.suggestion,null);
  assert.equal(api.path,'apps/樹 api');
  assert.ok(api.languages.includes('TypeScript'));
  assert.deepEqual(api.frameworks,['Express']);assert.deepEqual(api.testRunners,['Vitest']);
  assert.equal(api.readiness,'typescript');assert.equal(api.suggestion.entry,'src/server.ts');
  assert.deepEqual(api.suggestion.command,['pnpm','test']);assert.equal(api.suggestion.port,3100);
  assert.equal(python.suggestion,null);assert.deepEqual(python.frameworks,['FastAPI']);
  assert.equal(python.packageManager.name,null);
  assert.match(python.notes.join(' '),/python\.interface \(wsgi or asgi\) manually/);
  assert.match(run(['doctor']),/No application or test was run/);
  assert.equal(git('status','--porcelain').toString(),'');
  assert.equal(existsSync(join(root,'wrongtree.json')),false);
});

test('doctor keeps the nearest config, reports malformed or missing named checks and never falls back on errors',t=>{
  const {put,run}=setup(t);
  assert.match(run(['doctor','missing'],{exit:2}),/No wrongtree.json/);
  put('wrongtree.json',{services:{},checks:{rootCheck:{}}});
  put('apps/shop/wrongtree.json','{');put('apps/shop/src/server.js');
  assert.match(run(['doctor'],{exit:2,cwd:'apps/shop/src'}),/JSON syntax/);
  put('apps/shop/wrongtree.json',{services:{},checks:{shop:{}}});
  assert.match(run(['doctor'],{exit:2,cwd:'apps/shop/src'}),/Available: shop/);
  assert.equal(run(['discover','--json'],{cwd:'apps/shop/src'}).verified,false);
  assert.match(run(['doctor'],{exit:2}),/lowercase names/);
});

test('package manager evidence: conflicting lockfiles require review; explicit declaration wins',t=>{
  const {put,run}=setup(t);
  put('server.js');put('package.json',{scripts:{test:'do-not-print'}});
  for(const [file,expected] of [['yarn.lock','yarn'],['pnpm-lock.yaml','pnpm'],['bun.lock','bun'],['package-lock.json','npm']]) {
    const {put:write,run:read}=setup(t);
    write('server.js');write('package.json',{scripts:{test:'do-not-print'}});write(file);
    const [project]=read(['doctor','--json']).projects;
    assert.equal(project.packageManager.name,expected);
    assert.deepEqual(project.suggestion.command,expected==='bun'?['bun','run','test']:[expected,'test']);
  }
  put('yarn.lock');put('bun.lockb');
  const [p]=run(['doctor','--json']).projects;
  assert.equal(p.packageManager.conflict,true);assert.equal(p.packageManager.name,null);
  assert.match(p.notes.join(' '),/Conflicting/);
  put('package.json',{packageManager:'yarn@4',scripts:{test:'do-not-print'}});
  assert.deepEqual(run(['init','--dry-run','--json']).config.checks.default.command,['yarn','test']);
});

test('explicit project preview and write agree; selection cannot escape the discovered set',t=>{
  const {put,run,root}=setup(t);
  put('pnpm-workspace.yaml',"packages:\n  - 'apps/*'");put('pnpm-lock.yaml');
  put('apps/a/package.json',{scripts:{test:'jest'}});put('apps/a/server.js');
  put('apps/b/package.json',{});put('apps/b/src/server.ts');
  const args=['init','--project','apps/a'];
  const p=run([...args,'--dry-run','--json']);
  assert.equal(p.file,'apps/a/wrongtree.json');assert.equal(p.wouldCreate,true);
  assert.deepEqual(p.config.checks.default.command,['pnpm','test']);
  assert.deepEqual(run(['init','--dry-run','--json'],{cwd:'apps/a'}).config,p.config);
  const path=join(root,p.file);
  assert.ok(!existsSync(path));
  run(args);
  assert.deepEqual(JSON.parse(readFileSync(path,'utf8')),p.config);
  assert.equal(run([...args,'--dry-run','--json']).wouldCreate,false);
  assert.match(run(args,{exit:2}),/existing/);
  assert.match(run(['init','--project','../other'],{exit:2}),/exact project/);
  assert.ok(!existsSync(join(root,'wrongtree.json')));
  assert.ok(!existsSync(join(root,'apps/b/wrongtree.json')));
});

test('unlisted subfolders and unavailable Git produce explicit diagnostics',t=>{
  const {put,run,root}=setup(t);
  put('examples/api/server.mjs');
  assert.match(run(['doctor'],{cwd:'examples/api'}),/current subfolder is not a discovered project/);
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>key.toLowerCase()!=='path'));
  const r=spawnSync(process.execPath,[cli,'discover','--json'],{cwd:root,encoding:'utf8',env:{...env,PATH:''}});
  assert.equal(r.status,0,r.stderr);
  const report=JSON.parse(r.stdout);
  assert.equal(report.git,null);
  assert.match(report.notes.join(' '),/Git root unavailable/);
});

test('interactive setup requires explicit consent and writes the chosen port to one workspace',t=>{
  const {put,run,root}=setup(t);
  put('apps/a/server.js');put('apps/b/server.ts');
  const args=['init','--interactive'];
  for(const input of ['','1\n\n','1\n\n\n\n\n\nn\n']) assert.match(run(args,{input}),/Cancelled/);
  assert.match(run(args,{input:'1\n\n\n\n70000\n\ny\n',exit:2}),/65535/);
  assert.match(run(args,{input:'2\n\n\n\n4512\n\ny\n'}),/TypeScript detected/);
  const file=join(root,'apps/b/wrongtree.json');
  assert.equal(JSON.parse(readFileSync(file,'utf8')).services.api.port,4512);
  assert.ok(!existsSync(join(root,'apps/a/wrongtree.json')));
  for(const option of ['--dry-run','--json']) run([...args,option],{exit:2});
});

test('ambiguous entry candidates can be reviewed and changed before confirmation',t=>{
  const {put,run,root}=setup(t);
  put('server.js');put('src/app.ts');
  assert.equal(run(['doctor','--json']).projects[0].suggestion.confidence,'ambiguous');
  const args=['init','--interactive'];
  run(args,{input:'1\n\n\n3\n',exit:2});
  assert.match(run(args,{input:'1\n\n\n2\n\n\nyes\n'}),/Which server does your test call first/);
  const config=JSON.parse(readFileSync(join(root,'wrongtree.json'),'utf8'));
  assert.deepEqual(config.services.api,{entry:'src/app.ts',port:3100});
});
