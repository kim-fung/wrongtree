import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const moduleUrl=pathToFileURL(resolve('dist/containers.js')).href;
const cli=resolve('dist/cli.js');

function fixture(t) {
  const lab=mkdtempSync(join(tmpdir(),'wt containers '));
  t.after(()=>rmSync(lab,{recursive:true,force:true,maxRetries:4}));
  const root=join(lab,'shop');
  mkdirSync(root);
  const env={...Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key))),HOME:lab,USERPROFILE:lab,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(lab,'empty'),
    APP_PATH:'../private-tree',COMPOSE_FILE:'private.yaml'};
  const git=(...args)=>execFileSync('git',['-c','user.name=Example','-c','user.email=test@example.invalid',...args],{cwd:root,env,stdio:'pipe'});
  git('init','-q','--template=');
  function put(name,text) {
    const path=join(root,name);
    mkdirSync(dirname(path),{recursive:true});
    writeFileSync(path,text);
  }
  function run(args=['--json'],exit=0,cwd='.') {
    const result=spawnSync(process.execPath,[cli,'containers',...args],
      {cwd:join(root,cwd),env,encoding:'utf8',timeout:20000});
    assert.ifError(result.error);
    assert.equal(result.status,exit,result.stdout+result.stderr);
    assert.doesNotMatch(result.stdout+result.stderr,/wt containers|private|secret|9081|APP_PATH|postgres|registry/i);
    const output=exit?result.stderr:result.stdout;
    return args.includes('--json')?JSON.parse(output):output;
  }
  return {root,git,put,run};
}

test('Compose reports declarations by position, without interpolation, identity or freshness claims',t=>{
  const {put,run,root}=fixture(t);
  put('server.js',"require('node:fs').writeFileSync('executed','')");
  put('.env','APP_PATH=../private-tree');
  put('private.yaml','services:\n  private:\n    image: postgres');
  put('compose.yaml',`services:
  private-api:
    build:
      context: ./src
      dockerfile: private.Dockerfile
    image: registry.invalid/private:latest
    ports:
      - "127.0.0.1:9081:80"
    environment:
      PASSWORD: secret
    env_file: private.env
    restart: always
    command: node server.js
    volumes:
      - './src:/app:ro' # private
      - \${APP_PATH}:/other
      - /app/node_modules
  db:
    image: postgres:16
    volumes:
      - data:/var/lib/postgresql/data
volumes:
  data:
`);
  const result=run();
  assert.equal(result.verified,false);
  assert.equal(result.files.length,1);
  assert.deepEqual(result.files[0].services,[
    {service:1,image:true,ports:true,buildContext:'project',mounts:['project','unknown','volume'],sourceMismatch:false},
    {service:2,image:true,ports:false,buildContext:null,mounts:['volume'],sourceMismatch:false},
  ]);
  assert.match(result.limitations.join(' '),/freshness.*Ports.*Restarts/);
  assert.match(run([]),/Unverified/);
  assert.equal(existsSync(join(root,'executed')),false);
});

test('synthetic lifecycle and stale image signals require independent observations and never verify',async()=>{
  const {syntheticContainerEvidence:compare}=await import(moduleUrl);
  const old=`sha256:${'a'.repeat(64)}`,expected=`sha256:${'b'.repeat(64)}`;
  const before={container:'api-1',started:'start-1',imageDigest:old};
  assert.deepEqual(compare(before,{...before,started:'start-2'},expected),{
    mode:'synthetic',verified:false,lifecycle:'restarted',image:'digest-mismatch',
  });
  assert.equal(compare(before,{...before,container:'api-2'}).lifecycle,'replaced');
  assert.deepEqual(compare(before,before,old),{
    mode:'synthetic',verified:false,lifecycle:'same-start',image:'same-digest',
  });
  assert.equal(compare(before,{...before,started:''},'latest').lifecycle,'unknown');
  assert.equal(compare(before,before,'latest').image,'unknown');
  assert.equal(compare(before,{...before,imageDigest:undefined},expected).image,'unknown');
});

test('nested project sources resolve from Compose directory, including registered sibling worktrees',t=>{
  const {put,run,git}=fixture(t);
  put('apps/api/package.json','{}');
  put('compose.yml','services:\n  gateway:\n    build: .');
  put('apps/api/docker-compose.yaml',`services:
  api:
    build: ../shared
    volumes:
      - type: bind
        source: ../../../private-tree/apps/api
        target: /app
      - ../../../other:/cache
      - ../shared:/lib
      - .:/local
`);
  git('add','.'); git('commit','-qm','fixture'); git('worktree','add','-q','--detach','../private-tree');
  assert.equal(run().files.length,2);
  const report=run(['--project','apps/api','--json'],0,'apps/api');
  assert.equal(report.files.length,1);
  const [service]=report.files[0].services;
  assert.deepEqual(service.mounts,['sibling-worktree','outside-root','outside-project','project']);
  assert.equal(service.buildContext,'outside-project');
  assert.equal(service.sourceMismatch,true);
  assert.equal(report.verified,false);
  assert.match(run(['--project','apps/api']),/sibling-worktree.*possible source mismatch/);
  assert.equal(git('status','--porcelain').toString(),'');
});

test('nested checkout compares mounts to the most specific worktree',t=>{
  const {put,git,run}=fixture(t);
  put('compose.yaml','services:\n  api:\n    volumes:\n      - ../src:/app\n      - ./src:/local\n');
  git('add','.');git('commit','-qm','fixture');git('worktree','add','-q','--detach','nested');
  const data=run(['--json'],0,'nested');
  assert.deepEqual(data.files[0].services[0].mounts,['sibling-worktree','project']);
});

test('ambiguous YAML and external composition cannot manufacture service evidence',t=>{
  const {put,run}=fixture(t);
  const service='services:\n  api:\n    image: private';
  put('compose.yaml',service+'\n    command: |\n      volumes:\n        - ../private:/app');
  put('compose.yml',service+'\n'+service);
  put('docker-compose.yml','include: private.yaml\n'+service);
  put('docker-compose.yaml','services:\n  api: &secret\n    volumes: ["../private:/app"]');
  const result=run();
  assert.equal(result.files.length,4);
  assert.ok(result.files.every(f=>f.status==='unavailable' && !f.services.length));
  assert.equal(result.verified,false);
});

test('linked, oversized and malformed metadata stay unavailable',t=>{
  const {put,root,run}=fixture(t);
  put('private.yml','services:\n  api:\n    build: ../private');
  linkSync(join(root,'private.yml'),join(root,'compose.yml'));
  put('compose.yaml','services:\n  api:\n    build: .\n'+'# private\n'.repeat(15000));
  put('docker-compose.yml',Buffer.from([0xff]));
  assert.deepEqual(run().files.map(f=>f.status),Array(3).fill('unavailable'));
});

test('no metadata is unverified; reject traversal, aliases, duplicate and unknown options',t=>{
  const {run}=fixture(t);
  assert.deepEqual(run().files,[]);
  assert.match(run([]),/No Compose/);
  for (const args of [['--project','../private'],['--project','./'],['--project'],['--json'],
    ['--project','.','--project','.'],['--save'],['--','private']]) {
    assert.match(run(['--json',...args],2).error,/Usage|exact project/);
  }
});
