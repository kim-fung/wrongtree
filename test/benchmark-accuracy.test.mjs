import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { accuracy } from '../scripts/bench/accuracy.mjs';

// Canned CLI output. These tests never start the CLI or a service.
function canned(name) {
  const report = {schemaVersion:1, check:name, test:'PASS', runtime:'MATCH', source:{status:'STABLE', count:5}, requests:1,
    participants:[{service:'web', status:'MATCH', missingRequests:0}, {service:`api-${name}`, status:'MATCH', missingRequests:0}],
    modules:[{service:'web', status:'MATCH', count:1, changed:false}, {service:`api-${name}`, status:'MATCH', count:2, changed:false}],
    coverage:{unobservedLoopback:0, blockedRedirects:0}, advice:[], rerun:`wrongtree run ${name}`, exitCode:0};
  if (name.startsWith('python-')) {
    report.python = [{service:`api-${name}`, version:'3.13.1', environment:'system', interface:'wsgi'}];
  }
  if (name.includes('-wrong-')) {
    report.runtime = report.modules[1].status = 'DIFFERENT';
    if (name.endsWith('entry')) report.participants[1].status = 'DIFFERENT';
    report.exitCode = 20;
  } else if (name === 'node-no-request') {
    report.runtime = report.participants[0].status = report.participants[1].status = 'UNKNOWN';
    Object.assign(report,{requests:0, exitCode:22});
  } else if (name === 'node-failing-test') {
    Object.assign(report,{test:'FAIL', exitCode:1});
  } else if (name.endsWith('-edit')) {
    report.source.status = 'CHANGED';
    report.modules[1].changed = true;
    report.advice = [name === 'node-source-edit' ? 'Contents differed between start and end for 1 input.'
      : 'Only metadata (mtime, ctime) differed between start and end for 1 input.'];
    report.exitCode = 21;
  } else if (name === 'node-timeout') {
    return {schemaVersion:1, error:'Test command timed out.', stage:'test', timeoutMs:2000, cleanupComplete:true, exitCode:124};
  }
  return report;
}

async function freePorts(count) {
  const sockets = Array.from({length:count},() => createServer().listen(0,'127.0.0.1'));
  await Promise.all(sockets.map(s => once(s,'listening')));
  const found = sockets.map(s => s.address().port);
  await Promise.all(sockets.map(s => new Promise(done => s.close(done))));
  return found;
}

async function bench(t, {python = null, alter} = {}) {
  const lab = mkdtempSync(join(tmpdir(),'wt accuracy '));
  t.after(() => rmSync(lab,{recursive:true,force:true,maxRetries:4}));
  const root = join(lab,'round');
  const temp = join(lab,'temp');
  mkdirSync(root);
  mkdirSync(temp);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GIT_.*|TMPDIR|TMP|TEMP)$/i.test(key)));
  Object.assign(env,{TMPDIR:temp, TMP:temp, TEMP:temp, GIT_CONFIG_GLOBAL:join(lab,'empty'), GIT_CONFIG_NOSYSTEM:'1'});
  const calls = [];
  const rows = await accuracy({root, env, python, ports:freePorts, async invoke(cwd,args) {
    const [command, name] = args;
    assert.equal(command,'run');
    assert.equal(args.length,2);
    calls.push(name);
    if (name==='node-timeout') writeFileSync(join(cwd,'timeout.pid'),'2147483647');
    const price = join(cwd,'price.mjs');
    const report = canned(name);
    const result = {code:report.exitCode, report, ms:12.5, rssKiB:null};
    const context = {name, cwd, temp, result, edit:name === 'node-source-edit'};
    await alter?.(context);
    if (context.edit) writeFileSync(price,readFileSync(price,'utf8').replace('discount = 20','discount = 25'));
    return result;
  }});
  return {rows, calls, root, env, failed:rows.filter(r => !r.passed).map(r => r.name)};
}

test('ground-truth cases cover each outcome once in linked worktrees', async t => {
  const {rows, calls, root, env, failed} = await bench(t,{python:'/explicit/python'});
  assert.deepEqual(failed,[]);
  assert.deepEqual(calls,rows.map(r => r.name));
  assert.deepEqual(rows.map(r => [r.name,r.kind,r.expectedExit]),[
    ['node-correct','clean',0], ['node-wrong-entry','mismatch',20], ['node-wrong-import','mismatch',20],
    ['node-no-request','unknown',22], ['node-failing-test','failed',1], ['node-timeout','timeout',124],
    ['node-recovery','clean',0], ['node-restored-edit','changed',21], ['node-source-edit','changed',21],
    ['python-correct','clean',0], ['python-wrong-entry','mismatch',20],
  ]);
  assert.deepEqual(rows[0],{name:'node-correct', kind:'clean', expectedExit:0, code:0, ms:12.5, rssKiB:null, passed:true,
    test:'PASS', runtime:'MATCH', source:'STABLE', requests:1, cleanup:true});
  const timeout = rows.find(r => r.kind === 'timeout');
  assert.deepEqual([timeout.test,timeout.runtime,timeout.source,timeout.requests],[null,null,null,null]);

  const feature = join(root,'feature');
  const git = (cwd,...args) => execFileSync('git',args,{cwd,env,encoding:'utf8'}).trim();
  assert.equal(git(feature,'worktree','list','--porcelain').match(/^worktree /gm).length,2);
  assert.notEqual(git(feature,'rev-parse','HEAD'),git(join(root,'main'),'rev-parse','HEAD'));
  const {services, checks} = JSON.parse(readFileSync(join(feature,'wrongtree.json'),'utf8'));
  for (const service of Object.values(services)) assert.ok(existsSync(resolve(feature,service.entry)),service.entry);
  for (const [name, check] of Object.entries(checks)) assert.deepEqual(check.services,['web',`api-${name}`]);
  assert.equal(services['api-python-correct'].python.executable,'/explicit/python');
});

test('without Python only Node cases run', async t => {
  const {rows, failed, root} = await bench(t);
  assert.deepEqual(failed,[]);
  assert.equal(rows.length,9);
  assert.ok(!existsSync(join(root,'main','api.py')));
});

test('metadata noise stays a failed clean row and is never retried', async t => {
  const {rows, calls, failed} = await bench(t,{alter({name,result}) {
    if (name !== 'node-correct') return;
    result.report.source.status = 'CHANGED';
    result.code = result.report.exitCode = 21;
  }});
  assert.deepEqual(failed,['node-correct']);
  assert.equal(rows[0].code,21);
  assert.equal(rows[0].source,'CHANGED');
  assert.equal(calls.filter(name => name === 'node-correct').length,1);
});

test('the expected exit is insufficient without the expected findings', async t => {
  const changes = {
    'node-correct':r => { r.requests = 2; },
    'node-wrong-entry':r => { r.participants[1].status = 'MATCH'; },
    'node-wrong-import':r => { r.source.status = 'CHANGED'; },
    'node-no-request':r => { r.coverage.unobservedLoopback = 1; },
    'node-failing-test':r => { r.runtime = 'UNKNOWN'; },
    'node-timeout':r => { r.stage = 'startup'; },
    'node-recovery':r => { r.modules[1].count = 1; },
    'node-restored-edit':r => { r.advice = ['Contents differed between start and end for 1 input.']; },
    'node-source-edit':r => { r.modules[1].changed = false; },
    'python-correct':r => { delete r.python; },
    'python-wrong-entry':r => { r.exitCode = 0; },
  };
  const {rows, failed} = await bench(t,{python:'/explicit/python', alter:({name,result}) => changes[name](result.report)});
  assert.deepEqual(failed,Object.keys(changes));
  assert.ok(rows.every(r => r.code === r.expectedExit && r.cleanup));
});

test('missing output and an edit that never happened fail', async t => {
  const {rows, failed} = await bench(t,{alter(context) {
    if (context.name === 'node-correct') Object.assign(context.result,{code:null, report:null});
    if (context.name === 'node-recovery') context.result.report = null;
    context.edit = false;
  }});
  assert.deepEqual(failed,['node-correct','node-recovery','node-source-edit']);
  assert.equal(rows[0].code,null);
  assert.equal(rows[0].runtime,null);
});

test('leftover evidence and occupied ports fail only the responsible case', async t => {
  let held;
  t.after(() => held?.close());
  const {rows, failed} = await bench(t,{async alter({name,cwd,temp}) {
    if (name === 'node-wrong-entry') mkdirSync(join(temp,'wrongtree-run-left'));
    if (name === 'node-timeout') {
      const {services} = JSON.parse(readFileSync(join(cwd,'wrongtree.json'),'utf8'));
      held = createServer().listen(services.web.port,'127.0.0.1');
      await once(held,'listening');
    }
    if (name === 'node-recovery') await new Promise(done => held.close(done));
  }});
  assert.deepEqual(failed,['node-wrong-entry','node-timeout']);
  assert.deepEqual(rows.filter(r => !r.cleanup).map(r => r.name),failed);
});

test('a live timeout client prevents cleanup success even with released ports',async t=>{
  const {failed}=await bench(t,{alter({name,cwd}) {
    if(name==='node-timeout') writeFileSync(join(cwd,'timeout.pid'),String(process.pid));
  }});
  assert.deepEqual(failed,['node-timeout']);
});
