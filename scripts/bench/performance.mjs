import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const host = '127.0.0.1';
const server = `import { createServer } from 'node:http';
const http = createServer((req, res) => res.end(process.env.PORT));
http.listen(Number(process.env.PORT), '127.0.0.1', () => console.log('ready'));
setTimeout(() => process.exit(1), 60000).unref();`;
const client = `import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
const [, , port, count] = process.argv;
if (count==='3' || count==='7') {
  // Each test client must be alive before either may start its requests.
  writeFileSync('ready-'+count,'',{flag:'wx'});
  const deadline=performance.now()+10000;
  while (!existsSync(count==='3'?'ready-7':'ready-3')) {
    if (performance.now()>=deadline) throw Error('Concurrent client absent');
    await delay(10);
  }
}
for (let i = 0; i < Number(count); i++) {
  const response = await fetch('http://127.0.0.1:' + port, {signal: AbortSignal.timeout(5000)});
  assert.equal(response.status, 200);
  assert.equal(await response.text(), port);
}`;

function repository(cwd, env) {
  mkdirSync(cwd);
  execFileSync('git', ['init', '-q', '--template='], {cwd, env, stdio:'ignore', timeout:10000});
}

async function released(port) {
  const socket = createServer();
  try {
    socket.listen(port, host);
    await once(socket, 'listening');
    return true;
  } catch {
    return false;
  } finally {
    if (socket.listening) await new Promise(resolve => socket.close(resolve));
  }
}

async function direct(cwd, env, {port, command}) {
  const start = performance.now();
  let code = null;
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd, env:{...env, PORT:String(port)}, stdio:['ignore','pipe','ignore'], timeout:30000,
  });
  const closed = new Promise(resolve => child.once('close', resolve));
  child.on('error', () => {}); // A failed spawn also closes without a readiness message.
  try {
    const ready = await Promise.race([once(child.stdout, 'data'), closed.then(() => null)]);
    if (ready) {
      await execute(process.execPath, command.slice(1), {cwd, env, timeout:20000});
      if (child.exitCode === null && child.signalCode === null) code = 0;
    }
  } catch (error) {
    if (Number.isInteger(error.code)) code = error.code;
  } finally {
    child.kill();
    await closed;
  }
  return {baselineMs:Math.round((performance.now()-start)*100)/100, baselineCode:code, baselineReleased:Number(await released(port))};
}

async function sample(invoke, cwd, args) {
  const start = performance.now();
  try {
    const {code, ms, rssKiB, report} = await invoke(cwd, args);
    return {code, ms, rssKiB, report};
  } catch {
    return {code:null, ms:performance.now() - start, rssKiB:null, report:null};
  }
}

async function managed(invoke, cwd, {name, port, requests}, kind) {
  const start = performance.now();
  const {report, ...metrics} = await sample(invoke, cwd, ['run', name]);
  const end = performance.now();
  const portReleased = Number(await released(port));
  const observedRequests = Number.isSafeInteger(report?.requests) ? report.requests : null;
  const passed = metrics.code === 0 && portReleased === 1 && report?.exitCode === 0 &&
    report.check === name && report.test === 'PASS' && report.runtime === 'MATCH' &&
    report.source?.status === 'STABLE' && observedRequests === requests &&
    report.participants?.length === 1 && report.participants[0]?.service === name &&
    report.participants[0].status === 'MATCH';
  const ctimeOnly=Number(Array.isArray(report?.advice) && report.advice.some(note=>note.startsWith('Only metadata (ctime)')));
  return {start, end, row:{name, kind, ...metrics, requests, observedRequests, portReleased, ctimeOnly, passed}};
}

async function discovery(root, env, invoke, projects) {
  const name = `discover-${projects}`;
  const cwd = join(root, name);
  repository(cwd, env);
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({workspaces:['packages/*']}));
  const expected = new Set(['.']);
  for (let i = 0; i < projects; i++) {
    const path = `packages/app${i}`;
    expected.add(path);
    mkdirSync(join(cwd, path), {recursive:true});
    writeFileSync(join(cwd, path, 'package.json'), JSON.stringify({name:`app${i}`}));
    writeFileSync(join(cwd, path, 'server.mjs'), server);
  }
  const {report, ...metrics} = await sample(invoke, cwd, ['discover']);
  const found = Array.isArray(report?.projects) ? report.projects : [];
  const discovered = found.filter(p => p?.path !== '.').length;
  const passed = metrics.code === 0 && report?.mode === 'discovery' && report.workspace === true &&
    found.length === expected.size && found.every(p => expected.delete(p?.path) &&
      (p.path === '.' || p.suggestion?.entry === 'server.mjs'));
  return {name, kind:'discovery', ...metrics, projects, discovered, passed};
}

async function onboarding(root, invoke) {
  const cwd = join(root, 'starter');
  mkdirSync(cwd);
  writeFileSync(join(cwd, 'server.mjs'), server);
  const {report, ...metrics} = await sample(invoke, cwd, ['init', '--dry-run']);
  const files = readdirSync(cwd);
  const unchanged = files.length === 1 && files[0] === 'server.mjs' &&
    readFileSync(join(cwd, 'server.mjs'), 'utf8') === server;
  const config = report?.config;
  const text = config ? JSON.stringify(config, null, 2) + '\n' : '';
  const passed = metrics.code === 0 && unchanged && report?.dryRun === true && report.wouldCreate === true &&
    config?.services?.api?.entry === 'server.mjs' && Array.isArray(config.checks?.default?.command);
  return {name:'init-dry-run', kind:'onboarding', ...metrics, passed, unchanged:Number(unchanged),
    configBytes:Buffer.byteLength(text), configLines:text.split('\n').length - 1};
}

export async function performanceCases({root, env, invoke, ports, round, stress, rows=[]}) {
  const cwd = join(root, 'http');
  repository(cwd, env);
  writeFileSync(join(cwd, 'server.mjs'), server);
  writeFileSync(join(cwd, 'client.mjs'), client);
  const allocated = await ports(4);
  const services = {}, checks = {};
  const cases = [1, 50, 3, 7].map((requests, i) => {
    const name = `${i < 2 ? 'http' : 'concurrent'}-${requests}`;
    const port = allocated[i];
    const command = ['node', 'client.mjs', String(port), String(requests)];
    services[name] = {entry:'server.mjs', port};
    checks[name] = {services:[name], command};
    return {name, port, command, requests};
  });
  writeFileSync(join(cwd, 'wrongtree.json'), JSON.stringify({services, checks}));

  for (const spec of cases.slice(0, 2)) {
    const baselineFirst = round % 2 === 0;
    const before = baselineFirst ? await direct(cwd, env, spec) : null;
    const {row} = await managed(invoke, cwd, spec, 'paired');
    const baseline = before ?? await direct(cwd, env, spec);
    rows.push({...row, ...baseline, baselineFirst:Number(baselineFirst),
      passed:row.passed && baseline.baselineCode === 0 && baseline.baselineReleased === 1});
  }

  const [a, b] = await Promise.all(cases.slice(2).map(spec => managed(invoke, cwd, spec, 'concurrent')));
  const overlapMs = Math.round(Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start))*100)/100;
  for (const {row} of [a, b]) rows.push({...row, overlapMs, passed:row.passed && overlapMs > 0});
  for (const count of stress ? [20, 180] : [10, 100]) rows.push(await discovery(root, env, invoke, count));
  rows.push(await onboarding(root, invoke));
  return rows;
}
