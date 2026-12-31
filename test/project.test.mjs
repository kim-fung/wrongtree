import assert from 'node:assert/strict';
import { execFileSync, fork, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { settleFixture } from './settle.mjs';

const cli = resolve('dist/cli.js');
const code = `import {createServer} from 'node:http';
createServer(async (_,res) => {
  if (_.url === '/crash') process.exit(1);
  const body = process.env.PORT === process.env.WEB
    ? await (await fetch('http://127.0.0.1:'+process.env.API)).text() : '80';
  res.end(body);
}).listen(Number(process.env.PORT),'127.0.0.1');`;

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'wt project '));
  t.after(() => rmSync(dir, {recursive:true,force:true,maxRetries:4}));
  const cwd = join(dir,'repo');
  mkdirSync(cwd);
  const sockets = [createServer(),createServer()];
  for (const server of sockets) {
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
  }
  const [web,api] = sockets.map(s => s.address().port);
  await Promise.all(sockets.map(s => new Promise(resolve => s.close(resolve))));
  const env = {...Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key))),TEMP:dir,TMP:dir,TMPDIR:dir,HOME:dir,USERPROFILE:dir,
    WEB:String(web),API:String(api),GIT_CONFIG_GLOBAL:join(dir,'empty'),GIT_CONFIG_NOSYSTEM:'1'};
  const git = (...args) => execFileSync('git',args,{cwd,env,stdio:'pipe'});
  git('init','-q','--template=');
  writeFileSync(join(cwd,'server.mjs'),code);
  git('add','server.mjs');
  git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','base');
  git('worktree','add','-q','--detach','../shared');
  writeFileSync(join(cwd,'client.mjs'),`import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
const response=await fetch('http://127.0.0.1:'+process.env.WEB);
assert.equal(await response.text(),'80');
if(process.argv.includes('edit'))writeFileSync('input.txt','changed');
if(process.argv.includes('fail'))process.exitCode=1;`);
  writeFileSync(join(cwd,'input.txt'),'initial');
  const config = {
    services:{web:{entry:'server.mjs',port:web},api:{entry:'server.mjs',port:api},unused:{entry:'absent.js',port:12345}},
    checks:{checkout:{services:['api','web'],command:['node','client.mjs'],inputs:['input.txt']},
      default:{services:['unused'],command:['node','-e','process.exit(1)']}},
  };
  const save = () => {
    writeFileSync(join(cwd,'wrongtree.json'),JSON.stringify(config));
    // Include the freshly created text input in Windows fixture preparation.
    // Its first read can deliver a delayed change notification during the run.
    settleFixture(cwd);
  };
  function run(exit,...args) {
    const start=performance.now();
    const r=spawnSync(process.execPath,[cli,...args],{cwd,env,encoding:'utf8',timeout:30000});
    const diagnostic = JSON.stringify({check:args[1],elapsedMs:Math.round(performance.now()-start),
      status:r.status,signal:r.signal,error:r.error?.code,stdout:r.stdout,stderr:r.stderr});
    assert.ok(!r.error,diagnostic);
    assert.equal(r.status,exit,diagnostic);
    assert.deepEqual(readdirSync(dir).filter(f=>f.startsWith('wrongtree-run-')),[]);
    assert.ok(!r.stdout.includes(dir));
    return args.includes('--json')?JSON.parse(exit===2?r.stderr:r.stdout):r.stdout;
  }
  return {config,save,run,cwd,env};
}

test('a second loopback API cannot supply a passing price behind an observed API', async t=>{
  const {cwd,env,config,save,run}=await fixture(t);
  const old=join(cwd,'../shared/old.mjs');
  writeFileSync(old, `import {createServer} from 'node:http';
    const s=createServer((req,res)=>res.end(req.headers['x-wrongtree-request']?'leaked':'80'));
    s.listen(0,'127.0.0.1',()=>process.send(s.address().port));`);
  const legacy=fork(old,[],{env,execArgv:[]});
  try {
    const [port]=await once(legacy,'message');
    config.services.web.entry='web.mjs';
    writeFileSync(join(cwd,'server.mjs'),code.replace(": '80'",": '75'"));
    writeFileSync(join(cwd,'web.mjs'),`import {createServer} from 'node:http';
      createServer(async (_,res)=>{
        const current=await (await fetch('http://127.0.0.1:'+process.env.API)).text();
        if(current!=='75') return res.end('bad fixture');
        res.end(await (await fetch('http://127.0.0.1:${port}')).text());
      }).listen(Number(process.env.PORT),'127.0.0.1');`);
    save();
    const report=run(22,'run','checkout','--json');
    assert.equal(report.test,'PASS');
    assert.equal(report.runtime,'UNKNOWN');
    assert.deepEqual(report.participants.map(p=>p.status),['MATCH','MATCH']);
    assert.equal(report.coverage.unobservedLoopback,1);
    assert.ok(!JSON.stringify(report).includes(String(port)));
  } finally {
    if (legacy.exitCode === null && !legacy.signalCode) {
      const closed=once(legacy,'close');legacy.kill();await closed;
    }
  }
});

test('a route narrows only the named target and exact path, with no unrelated passes',async t=>{
  const {config,save,run,cwd}=await fixture(t);
  config.checks.checkout.routes=[{service:'api',path:'/health',services:['api']}];
  save();
  function check(exit,path,includeWeb=true) {
    return run(exit,'run','checkout','--json','--','node','--input-type=module','-e',`
      await (await fetch('http://127.0.0.1:'+process.env.API+'${path}')).text();
      if(${includeWeb}) await (await fetch('http://127.0.0.1:'+process.env.WEB+'/checkout')).text()`);
  }
  assert.equal(check(0,'/health?test=1').requests,2);
  assert.equal(check(22,'/healthier').runtime,'UNKNOWN');
  assert.equal(check(22,'/health',false).runtime,'UNKNOWN');
  const {entry}=config.services.api;
  writeFileSync(join(cwd,entry),code.replace("if (_.url === '/crash') process.exit(1);",`
    if (_.url === '/health') return res.writeHead(302,{location:'/checkout'}).end();`));
  settleFixture();
  assert.equal(check(22,'/health').runtime,'UNKNOWN');
  config.checks.checkout.routes[0].services=['web'];save();
  assert.match(run(2,'doctor','checkout','--json').error,/route/i);
});

test('a redirect keeps the web-to-API chain; blocked redirects remain visible even when caught',async t=>{
  const {config,save,run,cwd}=await fixture(t);
  config.services.web.entry='web.mjs';
  writeFileSync(join(cwd,'web.mjs'),code.replace("if (_.url === '/crash') process.exit(1);",`
    if (_.url === '/') return res.writeHead(302,{location:'/checkout'}).end();
    if (_.url === '/health') {
      await (await fetch('http://127.0.0.1:'+process.env.API)).text();
      return res.writeHead(302,{location:'/skipped'}).end();
    }
    if (_.url === '/skipped') return res.end('80');
    if (_.url === '/cross') return res.writeHead(302,{location:'http://127.0.0.1:'+process.env.API}).end();`));
  save();
  const valid=run(0,'run','checkout','--json');
  assert.equal(valid.requests,1);
  assert.equal(valid.coverage.blockedRedirects,0);
  const skipped=run(22,'run','checkout','--json','--','node','--input-type=module','-e',`
    await (await fetch('http://127.0.0.1:'+process.env.WEB+'/health')).text();`);
  assert.equal(skipped.runtime,'UNKNOWN');
  const blocked=run(22,'run','checkout','--json','--','node','--input-type=module','-e',`
    await fetch('http://127.0.0.1:'+process.env.WEB+'/cross').catch(()=>{});`);
  assert.equal(blocked.test,'PASS');
  assert.equal(blocked.coverage.blockedRedirects,1);
  assert.match(blocked.advice.join(' '),/redirect/);
});

test('changed imported module and undeclared shared code cannot pass silently',async t=>{
  const {cwd,config,save,run}=await fixture(t);
  const price=join(cwd,'price.mjs');
  writeFileSync(price,"export const price='80'");
  const imported=code.replace(": '80'",': price');
  writeFileSync(join(cwd,'server.mjs'),`import {price} from './price.mjs';${imported}`);
  save();
  const r=run(21,'run','checkout','--json','--','node','--input-type=module','-e',`
    await import('./client.mjs');(await import('node:fs')).writeFileSync('price.mjs',"export const price='99'")`);
  assert.equal(r.source.status,'CHANGED');
  assert.equal(r.test,'PASS');
  assert.match(r.advice.join(' '),/module/i);
  writeFileSync(join(cwd,'../shared/price.mjs'),"export const price='80'");
  writeFileSync(join(cwd,'server.mjs'),`import {price} from '../shared/price.mjs';${imported}`);
  config.services.web.entry='web.mjs';writeFileSync(join(cwd,'web.mjs'),code);save();
  const wrong=run(20,'run','checkout','--json');
  assert.equal(wrong.runtime,'DIFFERENT');
  assert.equal(wrong.modules.find(m=>m.service==='api').status,'DIFFERENT');
  assert.ok(!JSON.stringify(wrong).includes('price.mjs'));
});

test('changing parsed configuration refuses the stale command before launch',async t=>{
  const {cwd,config,save}=await fixture(t);
  config.checks.checkout.command=['node','-e',"require('fs').writeFileSync('executed','')"];save();
  const base=new URL('../dist/',import.meta.url);
  const script=`import {loadProject} from '${base}config.js'; import {runProject} from '${base}project.js';
    import {appendFileSync} from 'node:fs';const p=loadProject('checkout');appendFileSync('wrongtree.json',' ');
    try {await runProject(p,new AbortController().signal,true)}catch(e){console.log(e.message);process.exitCode=2}`;
  const r=spawnSync(process.execPath,['--input-type=module','-e',script],{cwd,encoding:'utf8',timeout:20000});
  assert.equal(r.status,2,r.stderr);
  assert.match(r.stdout,/config.*changed/i);
  assert.equal(existsSync(join(cwd,'executed')),false);
});

test('JSON and terminal explain missing evidence alongside a real test failure', async t=>{
  const {config,save,run}=await fixture(t);
  config.checks.checkout.command=['node','-e','process.exit(1)'];
  config.checks.checkout.inputs.push('absent.txt');save();
  const setup=run(22,'doctor','checkout','--json');
  assert.equal(setup.source.status,'UNKNOWN');
  assert.match(setup.advice.join(' '),/readable, watchable files/);
  assert.doesNotMatch(setup.advice.join(' '),/absent\.txt|recent edits/);
  const machine=run(1,'run','checkout','--json');
  const human=run(1,'run','checkout');
  assert.equal(machine.test,'FAIL');
  assert.equal(machine.runtime,'UNKNOWN');
  assert.equal(machine.source.status,'UNKNOWN');
  assert.match(human,/Tests: FAIL\s+Runtime: UNKNOWN\s+Source: UNKNOWN/);
  for (const message of machine.advice) assert.ok(human.includes(message),message);
  config.checks.checkout.command=['node','client.mjs','edit'];save();
  const drift=run(21,'run','checkout','--json');
  assert.equal(drift.source.status,'CHANGED');
  assert.equal(drift.source.incomplete,true);
  assert.match(drift.advice.join(' '),/missing/);
});

test('one named check exercises unmodified web and API; shared checkout requires opt-in',async t=>{
  const {config,save,run}=await fixture(t);
  run(0,'init');run(2,'init');save();
  assert.equal(run(0,'doctor','checkout','--json').services.length,2);
  const r=run(0,'run','checkout','--json');
  assert.equal(r.requests,1);
  assert.equal(r.runtime,'MATCH');
  assert.equal(r.source.status,'STABLE');
  assert.equal(r.rerun,'wrongtree run checkout');
  config.services.api.entry='../shared/server.mjs';save();
  assert.match(run(20,'run','checkout'),/api: DIFFERENT/);
  assert.equal(run(20,'run','checkout','--json').test,'PASS');
  config.services.api.root='../shared';save();
  assert.match(run(0,'run','checkout'),/Runtime: MATCH/);
});

test('doctor and run name a busy loopback port and release their own probes',async t=>{
  const {config,save,run}=await fixture(t);
  save();
  const port=config.services.web.port;
  const busy=createServer().listen(port,'127.0.0.1');
  await once(busy,'listening');
  try {
    const issue=run(2,'doctor','checkout','--json');
    assert.match(issue.error,new RegExp(`web: port ${port} is (already in use|unavailable)`));
    const blocked=run(2,'run','checkout','--json');
    assert.match(blocked.error,new RegExp(`web: port ${port} is (already in use|unavailable)`));
    assert.ok(busy.listening);
  } finally {
    await new Promise(resolve=>busy.close(resolve));
  }
  assert.match(run(0,'doctor','checkout'),/Next: wrongtree run checkout/);
});

test('a service that exits during startup is named without running the test',async t=>{
  const {cwd,config,save,run}=await fixture(t);
  writeFileSync(join(cwd,'broken.mjs'),'process.exit(1);');
  config.services.api.entry='broken.mjs';save();
  assert.match(run(2,'run','checkout','--json').error,/api stopped\. Check its entry and port/);
});

test('a server crash after launch preserves the failed test verdict',async t=>{
  const {save,run}=await fixture(t); save();
  const r=run(1,'run','checkout','--json','--','node','--input-type=module','-e',
    `await fetch('http://127.0.0.1:'+process.env.WEB+'/crash')`);
  assert.equal(r.test,'FAIL');
  assert.equal(r.runtime,'UNKNOWN');
  assert.match(r.advice.join(' '),/web stopped/);
});

test('overrides, inadequate observations, changed inputs and failing checks',async t=>{
  const {config,save,run}=await fixture(t);save();
  const check=(exit,...cmd)=>run(exit,'run','checkout','--json','--','node',...cmd);
  assert.equal(check(22,'-e','console.log("unobserved")').runtime,'UNKNOWN');
  const split = check(22,'--input-type=module','-e',`
    await fetch('http://127.0.0.1:'+process.env.WEB);
    await fetch('http://127.0.0.1:'+process.env.API);`);
  assert.equal(split.requests,2);
  assert.equal(split.participants.find(p=>p.service==='web').status,'UNKNOWN');
  assert.equal(split.rerun,null);
  assert.equal(check(1,'client.mjs','fail').test,'FAIL');
  assert.equal(check(21,'client.mjs','edit').source.status,'CHANGED');
  config.checks.checkout.inputs.push('missing.txt');save();
  assert.equal(check(22,'client.mjs').source.status,'UNKNOWN');
  config.services.api.port=config.services.web.port;save();
  assert.match(run(2,'run','checkout','--json').error,/port/);
});
