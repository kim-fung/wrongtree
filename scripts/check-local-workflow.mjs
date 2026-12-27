// Local synthetic contract, including an identity provider implemented in the
// test itself. No native runtime, container daemon or live agent is needed.
import assert from 'node:assert/strict';
import {execFile,execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {existsSync,mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const cli=fileURLToPath(new URL('../dist/cli.js',import.meta.url));
const lab=mkdtempSync(join(tmpdir(),'wt-contract-'));
const cwd=join(lab,'project');
const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>/^(PATH|SYSTEMROOT|WINDIR|PATHEXT|COMSPEC)$/i.test(key)));
Object.assign(env,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(lab,'empty'),HOME:lab,USERPROFILE:lab,TMPDIR:lab,TEMP:lab,TMP:lab});
const git=(...args)=>execFileSync('git',['-c','user.name=Fixture','-c','user.email=test@example.invalid',
  '-c','core.autocrlf=false','-c','commit.gpgsign=false',...args],{cwd,env,encoding:'utf8',stdio:'pipe'}).trim();
const run=promisify(execFile);
async function invoke(expected,args,dir=cwd) {
  const r=await run(process.execPath,[cli,...args,'--json'],{cwd:dir,env,timeout:30000,encoding:'utf8'}).catch(error=>error);
  assert.equal(r.code??0,expected,`Unexpected exit for ${args[0]}`);
  assert(!r.stderr && !r.signal);
  assert(!r.stdout.includes(lab) && !r.stdout.includes('private-fixture'));
  const rows=r.stdout.trim().split('\n').map(line=>JSON.parse(line));
  const result=rows.at(-1);
  assert.equal(result.schemaVersion,1);
  if (args[0]==='watch') assert.equal(result.event,'summary');
  else assert.equal(rows.length,1);
  if ('exitCode' in result) assert.equal(result.exitCode,expected);
  return result;
}

const marker={service:'api',revision:'',instance:'synthetic-1',build:'baseline'};
let calls=0;
const server=createServer((req,res)=>{
  if (req.url!=='/__build.json'||req.method!=='GET') {res.writeHead(404);res.end();return;}
  calls++;
  res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});
  res.end(JSON.stringify(marker));
});
try {
  mkdirSync(cwd);
  git('init','-q','--template=');
  const put=(file,text)=>writeFileSync(join(cwd,file),text);
  const manifests={dotnet:['Example.csproj','<Project Sdk="Microsoft.NET.Sdk.Web" />','ASP.NET Core'],
    go:['go.mod','module private-fixture\nrequire github.com/gin-gonic/gin v1.2.3\n','Gin'],
    java:['build.gradle',"plugins { id 'java'; id 'org.springframework.boot' }",'Spring Boot'],
    php:['composer.json','{"require":{"laravel/framework":"*"}}','Laravel'],
    ruby:['Gemfile',"gem 'rails'",'Rails'],rust:['Cargo.toml','[dependencies]\naxum = "0.8"','Axum']};
  mkdirSync(join(cwd,'apps','web'),{recursive:true});
  put('apps/web/package.json','{"dependencies":{"react":"1"}}');
  for(const [name,[file,text]] of Object.entries(manifests)) {
    mkdirSync(join(cwd,'services',name),{recursive:true});
    put(`services/${name}/${file}`,text);
  }
  const target='services/go', api=join(cwd,target);
  put(`${target}/compose.yaml`,'services:\n  worker:\n    image: private-fixture\n    volumes:\n      - ../../../other:/app\n');
  const discovery=await invoke(0,['discover']);
  assert.equal(discovery.verified,false);
  for(const [name,[,,label]] of Object.entries(manifests)) {
    const p=discovery.projects.find(p=>p.path===`services/${name}`);
    assert(p.frameworks.includes(label),`Expected ${label}`);
    assert.deepEqual(p.recommendations.map(x=>x.template),['existing']);
  }
  const pair=await invoke(0,['init','--goal','pair','--project',target]);
  assert.equal(pair.verified,false);assert.equal(pair.pairs.length,1);
  const containers=await invoke(0,['containers','--project',target]);
  assert.equal(containers.verified,false);assert(containers.files[0].services[0].sourceMismatch);
  const preview=await invoke(0,['init','--goal','service','--project',target]);
  assert.deepEqual(preview.missing,['apiBuild']);assert(!existsSync(join(api,'wrongtree.json')));
  assert.equal((await invoke(0,['evidence-plan','queue'])).verified,false);
  server.listen(0,'127.0.0.1');await once(server,'listening');
  await invoke(0,['init','--template','existing','--project',target,'--set','apiBuild=baseline','--set',`apiPort=${server.address().port}`]);
  git('add','.');git('commit','-qm','Synthetic project');marker.revision=git('rev-parse','HEAD');
  const setup=await invoke(22,['completion','default'],api);
  assert.equal(setup.claim,'NONE');assert.equal(calls,0);
  assert.deepEqual(setup.checks[0].verify,['wrongtree','check','default','--agent']);
  const check=await invoke(0,['check','default','--agent','--save'],api);
  assert.equal(check.agent.claim,'REPORTED_IDENTITY');assert.equal(check.test,'NOT_RUN');assert.equal(calls,2);
  const current=await invoke(22,['completion','default'],api);
  assert.equal(current.claim,'NONE');assert.equal(current.checks[0].evidence.status,'UNCHANGED');assert.equal(calls,2);
  const session=await invoke(0,['watch','default','--rerun','--once','--interval','100','--debounce','100'],api);
  assert.equal(session.checks,1);assert.equal(session.last.verdict,'MATCH');assert.equal(session.cleanupComplete,true);
  marker.build='replacement';
  const mismatch=await invoke(20,['check','default','--agent'],api);
  assert.equal(mismatch.agent.claim,'NONE');assert(mismatch.agent.remediation.some(r=>r.code==='WRONG_TARGET'));
  put(`${target}/wrongtree.json`,JSON.stringify({...preview.config,services:checkConfig(server.address().port)}));
  const stale=await invoke(21,['completion','default'],api);
  assert.equal(stale.claim,'NONE');assert.equal(stale.checks[0].evidence.status,'STALE');
  console.log('Six manifest families, pair, Compose, setup, identity, receipt, watch, wrong build and stale evidence passed. Synthetic only.');
} finally {
  if(server.listening) await new Promise(done=>server.close(done));
  rmSync(lab,{recursive:true,force:true,maxRetries:4});
}

function checkConfig(port) {
  return {api:{port,identity:{path:'/__build.json',build:'new-expected'}}};
}
