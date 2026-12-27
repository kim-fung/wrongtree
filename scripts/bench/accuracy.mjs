// Ground-truth checks against a disposable shop with two linked Git worktrees.
// Every outcome is reported once: no settling, retries or discarded rows.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const hangMs = 2000;

const nodeApi = price => `import { createServer } from 'node:http';
import { price } from '${price}';

createServer((request, response) => {
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify({ price }));
}).listen(Number(process.env.PORT), '127.0.0.1');
`;

const pythonApi = `import json
from price import price

def app(environ, start_response):
    start_response('200 OK', [('Content-Type', 'application/json')])
    return [json.dumps({'price': price}).encode()]
`;

const web = apiPort => `import { createServer } from 'node:http';

createServer(async (request, response) => {
  try {
    const api = await fetch('http://127.0.0.1:${apiPort}/price');
    const { price } = await api.json();
    response.end('Total: ' + price);
  } catch {
    response.writeHead(502).end();
  }
}).listen(Number(process.env.PORT), '127.0.0.1');
`;

const client = webPort => `import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';

const mode = process.argv[2];
const source = new URL('./price.mjs', import.meta.url);
if (mode === 'offline') {
  const { price } = await import(source);
  assert.equal(price, 80);
} else {
  const response = await fetch('http://127.0.0.1:${webPort}/checkout');
  assert.equal(response.status, 200);
  assert.equal(await response.text(), mode === 'fail' ? 'Total: 75' : 'Total: 80');
}
if (mode === 'edit' || mode === 'restore') {
  const original = readFileSync(source, 'utf8');
  const edited = original.replace('discount = 20', 'discount = 25');
  assert.notEqual(edited, original);
  writeFileSync(source, edited);
  if (mode === 'restore') writeFileSync(source, original);
}
if (mode === 'hang') {
  writeFileSync('timeout.pid', String(process.pid));
  setTimeout(() => process.exit(1), 15000);
}
`;

// Edits run after the other Node cases so they cannot disturb a stable control.
const nodeCases = [
  {name:'node-correct', kind:'clean', exit:0},
  {name:'node-wrong-entry', kind:'mismatch', exit:20, entry:'../main/api.mjs',
    expect:{runtime:'DIFFERENT', api:'DIFFERENT', apiModules:'DIFFERENT'}},
  {name:'node-wrong-import', kind:'mismatch', exit:20, entry:'api-wrong-import.mjs',
    expect:{runtime:'DIFFERENT', apiModules:'DIFFERENT'}},
  {name:'node-no-request', kind:'unknown', exit:22, mode:'offline',
    expect:{runtime:'UNKNOWN', requests:0, web:'UNKNOWN', api:'UNKNOWN'}},
  {name:'node-failing-test', kind:'failed', exit:1, mode:'fail', expect:{test:'FAIL'}},
  {name:'node-timeout', kind:'timeout', exit:124, mode:'hang'},
  {name:'node-recovery', kind:'clean', exit:0},
  {name:'node-restored-edit', kind:'changed', exit:21, mode:'restore',
    expect:{source:'CHANGED', apiChanged:true}, advice:/^Only metadata \(/},
  {name:'node-source-edit', kind:'changed', exit:21, mode:'edit',
    expect:{source:'CHANGED', apiChanged:true}, advice:/^Contents differed /},
];
const pythonCases = [
  {name:'python-correct', kind:'clean', exit:0, python:true},
  {name:'python-wrong-entry', kind:'mismatch', exit:20, python:true, entry:'../main/api.py',
    expect:{runtime:'DIFFERENT', api:'DIFFERENT', apiModules:'DIFFERENT'}},
];

function prepare(root, env, [webPort, apiPort], python, cases) {
  const main = join(root,'main');
  const feature = join(root,'feature');
  const git = (cwd, ...args) => execFileSync('git',['-c','user.name=Benchmark',
    '-c','user.email=bench@example.invalid','-c','commit.gpgsign=false',...args],{cwd,env,stdio:'pipe',timeout:30000});
  const put = (cwd, files) => {
    for (const [name, body] of Object.entries(files)) writeFileSync(join(cwd,name),body);
  };

  mkdirSync(main);
  git(main,'init','-q','--template=');
  put(main,{
    'api.mjs':nodeApi('./price.mjs'), 'price.mjs':'export const price = 80;\n',
    'web.mjs':web(apiPort), 'client.mjs':client(webPort),
    ...(python ? {'api.py':pythonApi, 'price.py':'price = 80\n'} : {}),
  });
  git(main,'add','.');
  git(main,'commit','-qm','Add checkout');
  git(main,'worktree','add','-q','-b','feature','../feature');

  // The feature computes the same total differently, so price alone cannot tell them apart.
  const services = {web:{entry:'web.mjs', port:webPort}};
  const checks = {};
  for (const {name, entry, mode, python:wsgi} of cases) {
    const api = `api-${name}`;
    services[api] = {entry:entry ?? (wsgi ? 'api.py' : 'api.mjs'), port:apiPort,
      ...(wsgi ? {python:{interface:'wsgi', executable:python}} : {})};
    checks[name] = {services:['web',api], command:['node','client.mjs',...(mode ? [mode] : [])],
      inputs:[wsgi ? 'price.py' : 'price.mjs','client.mjs'],
      timeouts:{startupMs:30000, testMs:mode === 'hang' ? hangMs : 30000}};
  }
  put(feature,{
    'price.mjs':'const list = 100;\nconst discount = 20;\nexport const price = list * (100 - discount) / 100;\n',
    'api-wrong-import.mjs':nodeApi('../main/price.mjs'),
    ...(python ? {'price.py':'list_price = 100\ndiscount = 20\nprice = list_price * (100 - discount) // 100\n'} : {}),
    'wrongtree.json':JSON.stringify({services, checks},null,2) + '\n',
  });
  git(feature,'add','.');
  git(feature,'commit','-qm','Calculate the discount');
  return feature;
}

function matches(item, code, report) {
  if (code !== item.exit || !report || report.schemaVersion !== 1 || report.exitCode !== item.exit) return false;
  if (item.kind === 'timeout') {
    return report.stage === 'test' && report.timeoutMs === hangMs && report.cleanupComplete === true &&
      report.test === undefined && report.runtime === undefined;
  }
  const want = {test:'PASS', runtime:'MATCH', source:'STABLE', requests:1, web:'MATCH', api:'MATCH',
    apiModules:'MATCH', apiChanged:false, ...item.expect};
  const api = `api-${item.name}`;
  const pick = (list, ...keys) => Array.isArray(list) &&
    list.map(value => Object.fromEntries(keys.map(key => [key,value?.[key]])));
  return isDeepStrictEqual({
    check:report.check, test:report.test, runtime:report.runtime, requests:report.requests,
    // Configuration, two entries, the price module and the client.
    source:report.source, coverage:report.coverage,
    participants:pick(report.participants,'service','status','missingRequests'),
    modules:pick(report.modules,'service','status','count','changed'),
    python:report.python === undefined ? null : pick(report.python,'service','interface'),
  },{
    check:item.name, test:want.test, runtime:want.runtime, requests:want.requests,
    source:{status:want.source, count:5}, coverage:{unobservedLoopback:0, blockedRedirects:0},
    participants:[{service:'web', status:want.web, missingRequests:0},
      {service:api, status:want.api, missingRequests:0}],
    modules:[{service:'web', status:'MATCH', count:1, changed:false},
      {service:api, status:want.apiModules, count:2, changed:want.apiChanged}],
    python:item.python ? [{service:api, interface:'wsgi'}] : null,
  }) && (!item.advice || (Array.isArray(report.advice) && report.advice.some(line => item.advice.test(line))));
}

function released(port) {
  return new Promise(done => {
    const probe = createServer(socket => socket.destroy());
    probe.once('error',() => done(false));
    probe.listen({host:'127.0.0.1', port, exclusive:true},() => probe.close(() => done(true)));
  });
}

function timeoutExited(cwd) {
  let pid;
  try { pid=Number(readFileSync(join(cwd,'timeout.pid'),'utf8')); } catch { return false; }
  if (!Number.isSafeInteger(pid) || pid<=0) return false;
  try { process.kill(pid,0); return false; } catch(error) { return error.code==='ESRCH'; }
}

export async function accuracy({root, env, invoke, ports, python, rows=[]}) {
  if (!env.TMPDIR) throw new Error('Set env.TMPDIR to an isolated directory.');
  const evidence = () => readdirSync(env.TMPDIR).filter(name => name.startsWith('wrongtree-run-'));
  const cases = python ? [...nodeCases,...pythonCases] : nodeCases;
  const reserved = await ports(2);
  const cwd = prepare(root,env,reserved,python,cases);
  const price = join(cwd,'price.mjs');
  for (const item of cases) {
    const earlier = new Set(evidence());
    const before = readFileSync(price,'utf8');
    const {code, report, ms, rssKiB} = await invoke(cwd,['run',item.name]).catch(()=>({code:null,report:null,ms:null,rssKiB:null}));
    const cleanup = (await Promise.all(reserved.map(released))).every(Boolean) &&
      evidence().every(name => earlier.has(name)) && (item.kind!=='timeout' || timeoutExited(cwd));
    // Confirm the scenario itself: only a real edit may leave different source on disk.
    const edited = readFileSync(price,'utf8') !== before;
    if (item.mode==='edit' && edited) writeFileSync(price,before);
    rows.push({name:item.name, kind:item.kind, expectedExit:item.exit, code, ms, rssKiB,
      passed:cleanup && edited === (item.mode === 'edit') && matches(item,code,report),
      ...(Array.isArray(report?.advice) && report.advice.some(message=>typeof message==='string' && message.startsWith('Only metadata (ctime)')) ? {ctimeOnly:true} : {}),
      test:report?.test ?? null, runtime:report?.runtime ?? null, source:report?.source?.status ?? null,
      requests:report?.requests ?? null, cleanup});
  }
  return rows;
}
