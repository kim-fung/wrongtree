// Opt-in only. Run against an already built, trusted checkout.
import {execFile, execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {basename, dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const execute = promisify(execFile);
const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
const store = new URL('../../dist/receipt-store.js', import.meta.url).href;
const canary = 'WT_PRIVATE_72de_source_and_body';
const host = '127.0.0.1';
const active = new Set();
let stopping = false;
function stop() {
  stopping = true;
  for (const child of active) child.kill('SIGTERM');
}
async function bounded(args, options, onStart) {
  if (stopping) throw Error();
  const task = execute(process.execPath,args,{...options,timeout:30000,killSignal:'SIGKILL',maxBuffer:2*1024*1024});
  active.add(task.child);
  const timer = onStart?.(task.child);
  try { return await task; }
  finally {
    if (timer) clearInterval(timer);
    active.delete(task.child);
  }
}
const probe = 'data:text/javascript,' + encodeURIComponent(`import {writeSync} from 'node:fs';
  process.once('exit',()=>{
    const {maxRSS,userCPUTime,systemCPUTime}=process.resourceUsage();
    writeSync(2,'\\nWT_USAGE='+maxRSS+','+(userCPUTime+systemCPUTime)+'\\n');
  });`);

const server = `import {createServer} from 'node:http';
setTimeout(()=>process.exit(1), 25000).unref();
createServer((req,res)=>res.end('${canary}'+process.env.PORT)).listen(Number(process.env.PORT),'127.0.0.1');`;
const client = `import {existsSync, writeFileSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
const [mode,port,count]=process.argv.slice(2);
setTimeout(()=>process.exit(1), 15000).unref();
if (mode==='left'||mode==='right') {
  writeFileSync(mode,'ready');
  while (!existsSync(mode==='left'?'right':'left')) await delay(10);
}
if (mode!=='offline') for(let i=0;i<Number(count);i++) {
  const res=await fetch('http://127.0.0.1:'+port+'/?q=${canary}',{redirect:'error',signal:AbortSignal.timeout(3000)});
  if (res.status!==200 || await res.text()!=='${canary}'+port) process.exit(1);
}
if(mode==='cancel') { writeFileSync('cancel-ready','ready'); await delay(12000); }
if(mode==='burst') for(let i=0;i<64;i++) writeFileSync('packages/p0/f0.js','// edit '+i);
`;

async function bind(port = 0) {
  const socket = createServer(connection => connection.destroy()).listen(port, host);
  await once(socket,'listening');
  return socket;
}
const close = socket => new Promise(resolve => socket.close(resolve));
async function released(port) {
  try { await close(await bind(port)); return true; } catch { return false; }
}

async function exercise(root, rows) {
  const cwd = join(root,'repo');
  mkdirSync(cwd);
  const env = {PATH:dirname(process.execPath)+':'+process.env.PATH, HOME:root, TMPDIR:root,
    GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:join(root,'empty'), GIT_TERMINAL_PROMPT:'0'};
  execFileSync('git',['init','-q','--template='],{cwd,env,stdio:'ignore',timeout:5000});
  const put = (file,text) => writeFileSync(join(cwd,file),text);
  const inputs = [];
  const projects = new Set(['.']);
  put('package.json',JSON.stringify({workspaces:['packages/*']}));
  for (let i=0;i<64;i++) {
    const path = `packages/p${i}`;
    projects.add(path);
    mkdirSync(join(cwd,path),{recursive:true});
    put(`${path}/package.json`,JSON.stringify({name:`p${i}`}));
    for (let j=0;j<32;j++) {
      const file = `${path}/f${j}.js`;
      inputs.push(file);
      put(file,`// ${canary} ${i}:${j}\n`);
    }
  }
  put('server.mjs',server);
  put('client.mjs',client);
  const a = await bind();
  let b;
  const first = a.address().port;
  try { b = await bind(); } finally { await close(a); }
  const second = b.address().port;
  await close(b);
  if ([first,second].some(port=>[4311,18471,18472].includes(port))) throw Error();
  const services = {api:{entry:'server.mjs',port:first}, peer:{entry:'server.mjs',port:second}};
  const checks = {};
  for (const name of ['large','left','right','cancel','recovery','offline','burst']) {
    const service = name==='right'?'peer':'api';
    const count = {left:17,right:31,large:64,offline:0}[name] ?? 1;
    checks[name] = {services:[service],inputs:['large','burst'].includes(name)?inputs:[],
      command:['node','client.mjs',name,String(services[service].port),String(count)]};
  }
  put('wrongtree.json',JSON.stringify({services,checks}));

  const privateText = text => text.includes(canary) || text.includes(basename(root));
  async function invoke(name,args,expected,validate) {
    const start = performance.now();
    let interrupted = false;
    const result = await bounded(['--import',probe,cli,'--json',...args],{cwd,env},child=>
      name==='cancel' && setInterval(()=>{
        if (!interrupted && existsSync(join(cwd,'cancel-ready'))) interrupted = child.kill('SIGINT');
      },10)).catch(error=>error);
    if (stopping) throw Error();
    const wallMs = Math.round(performance.now()-start);
    const code = result instanceof Error ? Number.isInteger(result.code)?result.code:null : 0;
    const stdout = result.stdout ?? '';
    const stderr = result.stderr ?? '';
    const usage = /\nWT_USAGE=(\d+),(\d+)\s*$/.exec(stderr);
    let report;
    try { report = JSON.parse(stdout.trim() || stderr.slice(0,usage?.index)); } catch { /* fail below */ }
    const leak = privateText(stdout+stderr);
    const falsePass = expected!==0 && (code===0 || report?.exitCode===0);
    const row = {name,expected,code,wallMs,rssKiB:Number(usage?.[1])||null,
      cpuMs:usage?Math.round(Number(usage[2])/1000):null,leak,falsePass,
      ctimeOnly:report?.advice?.some(note=>note.startsWith('Only metadata (ctime)')) ?? false,
      passed:Boolean(usage && !leak && code===expected && !falsePass && report && validate(report,interrupted))};
    rows.push(row);
    return {row,report};
  }
  async function run(name,expected=0) {
    const check = checks[name];
    const service = check.services[0];
    const args = ['run',name];
    if (name==='recovery') args.push('--save');
    const {row,report} = await invoke(name,args,expected,(r,sent)=>{
      if (name==='cancel') return sent && r.exitCode===130 && r.cleanupComplete===true;
      const status = name==='offline'?'UNKNOWN':'MATCH';
      return r.exitCode===expected && r.check===name && r.test==='PASS' && r.runtime===status &&
        r.source?.status===(name==='burst'?'CHANGED':'STABLE') && r.source.count>=check.inputs.length &&
        r.requests===Number(check.command.at(-1)) && r.participants?.length===1 &&
        r.participants[0].service===service && r.participants[0].status===status &&
        (name!=='recovery'||r.receipt?.saved===true);
    });
    row.released = await released(services[service].port);
    row.passed &&= row.released;
    return report;
  }
  await invoke('discover',['discover'],0,r=>r.workspace===true && r.projects?.length===65 &&
    r.projects.every(p=>projects.delete(p.path)));
  await run('large');
  const concurrent = await Promise.allSettled([run('left'),run('right')]);
  if (concurrent.some(result=>result.status==='rejected')) throw Error();
  await run('offline',22);
  await run('burst',21);
  const busy = await bind(first);
  try {
    await invoke('conflict',['run','recovery'],2,r=>busy.listening && /api stopped/.test(r.error));
  } finally { await close(busy); }
  await run('cancel',130);
  const saved = await run('recovery');
  if (!saved?.receipt?.saved) throw Error();

  // Exercise real storage and pruning without starting 105 more services.
  put('seed.mjs',`import {readStored,saveStored} from '${store}';
    const cwd=process.cwd();
    const {data}=readStored(cwd,process.argv[2]);
    const ids=[];
    for(let i=0;i<105;i++) ids.unshift(saveStored(cwd,data).id);
    console.log(JSON.stringify(ids.slice(0,100)));`);
  const seed = await bounded(['seed.mjs',saved.receipt.id],{cwd,env});
  const ids = JSON.parse(seed.stdout);
  const base = join(cwd,'.git','wrongtree','receipts');
  const dir = join(base,readdirSync(base)[0]);
  const files = readdirSync(dir);
  const {row} = await invoke('history',['history'],0,r=>r.historical===true && r.verified===false &&
    r.receipts?.length===100 && r.receipts.every((item,i)=>item.id===ids[i] && item.check==='recovery' && item.exitCode===0));
  row.retained = files.length;
  row.leak ||= files.some(file=>privateText(readFileSync(join(dir,file),'utf8')));
  row.passed &&= !row.leak && files.length===100 && ids.every(id=>files.includes(`${id}.json`));
}

async function main() {
  if (process.argv.length!==3 || process.argv[2]!=='--local' || process.platform!=='linux') {
    console.error('Linux/WSL: node scripts/bench/stress.mjs --local');
    process.exitCode = 2;
    return;
  }
  const rows = [];
  process.on('SIGINT',stop);
  process.on('SIGTERM',stop);
  const start = performance.now();
  let root, complete=false, cleaned=false;
  try {
    root = mkdtempSync(join(tmpdir(),'wt-stress-'));
    await exercise(root,rows);
    complete = true;
  } catch { /* Never print child output or private filesystem diagnostics. */ }
  finally {
    if (root) try {
      rmSync(root,{recursive:true,force:true,maxRetries:3});
      cleaned = !existsSync(root);
    } catch { /* reflected in exit code */ }
  }
  const passed = !stopping && complete && cleaned && rows.length===10 && rows.every(row=>row.passed);
  console.log(JSON.stringify({node:process.version,wallMs:Math.round(performance.now()-start),complete,cleaned,
    falsePasses:rows.filter(row=>row.falsePass).length,passed,rows},null,2));
  process.exitCode = passed?0:1;
}
await main();
