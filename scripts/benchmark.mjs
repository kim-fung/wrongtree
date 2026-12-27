// Local engineering benchmark. Run after npm run build. No project config is executed.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { trackSources } from '../dist/source.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const stress = process.argv.includes('--stress');
const lab = mkdtempSync(join(tmpdir(), 'wt bench '));
// Give temporary evidence a sibling directory, outside the watched source tree.
const dir = join(lab, 'project');
const env = { ...process.env, HOME:lab, USERPROFILE:lab, TMPDIR:lab, TMP:lab, TEMP:lab,
  GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:join(lab,'empty') };
for (const key of Object.keys(env)) if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR)$/i.test(key)) delete env[key];
const opts = { cwd: dir, env, timeout: 155000, encoding: 'utf8' };
const put = (name, data) => writeFileSync(join(dir,name),data);

async function sample(label, n, fn) {
  const times = [];
  for (let i=0;i<n;i++) {
    const start = performance.now();
    await fn();
    times.push(Math.round((performance.now()-start)*10)/10);
  }
  times.sort((a,b)=>a-b);
  console.log(`${label}: ${times[Math.floor(n/2)]} ms median (n=${n}, ${times[0]}–${times.at(-1)} ms)`);
}

async function freePorts(count) {
  const reservations = [];
  try {
    for(let i=0;i<count;i++) {
      const socket=createServer().listen(0,'127.0.0.1');
      reservations.push(socket);
      await once(socket,'listening');
    }
    return reservations.map(s=>s.address().port);
  } finally { await Promise.all(reservations.map(s=>new Promise(done=>s.close(done)))); }
}

try {
  mkdirSync(dir);
  execFileSync('git',['init','--template=','-q'],opts);
  console.log(process.platform,process.version,stress?'stress':'quick');
  put('server.mjs',`import {createServer} from 'node:http';
    createServer((req,res)=>res.end('ok')).listen(Number(process.env.PORT),'127.0.0.1');`);
  put('client.mjs',`import assert from 'node:assert/strict';
    for(let i=0;i<Number(process.argv[3]);i++) {
      const result=await fetch('http://127.0.0.1:'+process.argv[2]);
      assert.equal(await result.text(),'ok');
    }`);
  const call = command => JSON.parse(execFileSync(process.execPath,[cli,command,'--json'],opts));
  await sample('CLI version',5,()=>call('--version'));
  const ports=await freePorts(10);
  function configure(count,requests) {
    const services=Object.fromEntries(ports.slice(0,count).map((port,i)=>['app'+i,{entry:'server.mjs',port}]));
    const command=['node','client.mjs',String(ports[0]),String(requests)];
    put('wrongtree.json',JSON.stringify({services,checks:{default:{services:Object.keys(services),command}}}));
  }
  for(const count of [1,4,8,10]) {
    configure(count,1);
    await sample(`doctor: ${count} services, same directory`,3,()=>assert.equal(call('doctor').services.length,count));
  }
  const files=[];
  for (const count of process.argv.includes('--skip-files')?[]:stress?[100,1000,10000]:[100,1000]) {
    while (files.length<count) {
      const name=`input${files.length}.js`;
      put(name,'export const price = 80;\n');
      files.push(join(dir,name));
    }
    await sample(`source: ${count} files, both boundaries`,count>=10000?1:3,async()=>{
      const report=await trackSources(files).finish();
      assert.equal(report.status,'STABLE',JSON.stringify(report));
    });
  }
  for(const requests of stress?[1,100,1000,10000]:[1,100]) {
    configure(1,requests);
    await sample(`managed run: ${requests} sequential fetches`,requests>100?1:3,()=>{
      const r=call('run');
      assert.equal(r.requests,requests);assert.equal(r.exitCode,0);
    });
  }
  if (process.argv.includes('--cycles')) {
    const exec=promisify(execFile);
    const services={}, checks={};
    for(const [i,port] of ports.entries()) {
      const name='app'+i;
      services[name]={entry:'server.mjs',port};
      checks[name]={services:[name],command:['node','client.mjs',String(port),String(i+1)],timeouts:{startupMs:30000}};
    }
    put('wrongtree.json',JSON.stringify({services,checks}));
    for (let batch=0;batch<10;batch++) {
      const results=await Promise.allSettled(ports.map(async(_,i)=>{
        const {stdout}=await exec(process.execPath,[cli,'run','app'+i,'--json'],opts);
        const r=JSON.parse(stdout);
        assert.equal(r.check,'app'+i);assert.equal(r.requests,i+1);assert.equal(r.exitCode,0);
      }));
      const failure=results.find(r=>r.status==='rejected');
      if (failure) throw failure.reason;
      assert.deepEqual(readdirSync(lab).filter(n=>n.startsWith('wrongtree-run-')),[]);
    }
    console.log('100 checks: 10 concurrent checks × 10 rounds; all counts matched, no run directories left');
  }
} finally { rmSync(lab,{recursive:true,force:true,maxRetries:4}); }
