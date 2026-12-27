// Source-checkout benchmark. Only generated projects are passed to WrongTree.
import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { availableParallelism, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { accuracy } from './accuracy.mjs';
import { performanceCases } from './performance.mjs';
import { summarize, render } from './report.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const cli=join(root,'dist','cli.js');
const exec=promisify(execFile);
const usage='node scripts/bench/run.mjs [--rounds 1..20] [--json] [--profile] [--stress] [--skip-python] [--browser LAB --channel chrome|msedge]';
const probe='data:text/javascript,'+encodeURIComponent(`import {writeSync} from 'node:fs';
  process.once('exit',()=>writeSync(2,'\\nWT_BENCH_RSS='+process.resourceUsage().maxRSS+'\\n'));`);

function options(args) {
  const flags=new Map();
  for (let i=0;i<args.length;i++) {
    const name=args[i];
    if (flags.has(name)) throw Error();
    if (['--json','--profile','--stress','--skip-python'].includes(name)) flags.set(name,true);
    else if (['--rounds','--browser','--channel'].includes(name) && args[i+1] && !args[i+1].startsWith('-')) flags.set(name,args[++i]);
    else throw Error();
  }
  const rounds=flags.get('--rounds')??'3';
  const channel=flags.get('--channel');
  if (!/^(?:[1-9]|1\d|20)$/.test(rounds) || (channel && (!flags.has('--browser')||!['chrome','msedge'].includes(channel)))) throw Error();
  if (flags.has('--profile') && !flags.has('--json')) throw Error();
  return {rounds:Number(rounds),json:flags.has('--json'),profile:flags.has('--profile'),stress:flags.has('--stress'),python:!flags.has('--skip-python'),
    browser:flags.has('--browser')?resolve(flags.get('--browser')):null,channel};
}

async function ports(n) {
  const servers=[];
  try {
    for (let i=0;i<n;i++) {
      const server=createServer().listen(0,'127.0.0.1');
      servers.push(server);
      await once(server,'listening');
    }
    return servers.map(s=>s.address().port);
  } finally {await Promise.all(servers.map(s=>new Promise(done=>s.close(done))));}
}

function environment(dir) {
  const inherited=Object.fromEntries(Object.entries(process.env).filter(([key])=>
    /^(path|pathext|systemroot|windir|comspec|lang|lc_all)$/i.test(key)));
  return {...inherited,HOME:dir,USERPROFILE:dir,TEMP:dir,TMP:dir,TMPDIR:dir,
    GIT_CONFIG_GLOBAL:join(dir,'empty'),GIT_CONFIG_NOSYSTEM:'1',GIT_TERMINAL_PROMPT:'0',PYTHONDONTWRITEBYTECODE:'1'};
}

function pythonInfo(cwd,env) {
  for (const command of process.platform==='win32'?['python','python3']:['python3','python']) {
    const r=spawnSync(command,['-I','-B','-c',`import json,sys
if sys.implementation.name=='cpython' and sys.version_info>=(3,10):print(json.dumps([sys.executable,sys.version.split()[0]]))`],
      {cwd,env,timeout:5000,encoding:'utf8',windowsHide:true});
    if (r.status===0 && r.stdout.trim()) {
      const [executable,version]=JSON.parse(r.stdout);
      return {executable,version};
    }
  }
  return null;
}

const elapsed=start=>Math.round((performance.now()-start)*100)/100;
function invoker(env,profiles,round) {
  return async (cwd,args)=>{
    const start=performance.now();
    const extra=profiles?['--import',new URL('./profile.mjs',import.meta.url).href]:[];
    const outcome=await exec(process.execPath,[...extra,'--import',probe,cli,'--json',...args],
      {cwd,env,encoding:'utf8',windowsHide:true,timeout:155000,maxBuffer:4*1024*1024}).catch(error=>error);
    const ms=elapsed(start);
    const code=outcome instanceof Error?(Number.isInteger(outcome.code)?outcome.code:null):0;
    const stderr=(outcome.stderr??'').replace(/\nWT_PROFILE=([^\n]+)\n/,(_,text)=>{
      const name=args[0]==='run'?args[1]:args[0]==='discover'?basename(cwd):'init';
      profiles?.push({round:round+1,name,...JSON.parse(text)});
      return '';
    });
    const memory=/\nWT_BENCH_RSS=(\d+)\s*$/.exec(stderr);
    const rssKiB=Number(memory?.[1])||null;
    let report=null;
    try {report=JSON.parse(outcome.stdout?.trim()||stderr.replace(/\nWT_BENCH_RSS=\d+\s*$/,''));} catch { /* malformed or failed child */ }
    return {ms,code,rssKiB,report};
  };
}

function errorRow(suite,round,name) {
  return {suite,round,name,kind:'infrastructure',code:null,ms:null,rssKiB:null,passed:false};
}

async function browserCases(opts,samples) {
  const args=[join(root,'scripts/check-browser.mjs'),opts.browser,opts.channel??'','--measure'];
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^(NODE_OPTIONS|NODE_PATH|WRONGTREE_.*|PWDEBUG|DEBUG|PLAYWRIGHT_DEBUG_LOG)$/i.test(key)));
  const result=await exec(process.execPath,args,{env,cwd:root,encoding:'utf8',windowsHide:true,timeout:750000}).catch(error=>error);
  let complete=false,count=0;
  for (const line of (result.stdout??'').split('\n').filter(Boolean)) {
    const row=JSON.parse(line);
    if (row.complete) {complete=true;continue;}
    samples.push({...row,suite:'browser',round:1});count++;
  }
  if (!complete || count!==13 || (result instanceof Error && result.code!==1)) samples.push(errorRow('browser',1,'incomplete-suite'));
}

async function benchmark(opts) {
  const samples=[],skipped=[];
  const profiles=opts.profile?[]:undefined;
  const version=JSON.parse(readFileSync(join(root,'package.json'),'utf8')).version;
  const lab=mkdtempSync(join(tmpdir(),'wt-bench-'));
  let python=null;
  try {
    if (opts.python) python=pythonInfo(lab,environment(lab));
    if (!python) skipped.push(opts.python?'mixed Python: CPython 3.10+ unavailable':'mixed Python: --skip-python');
    for (let round=0;round<opts.rounds;round++) {
      for (const [suite,work] of [['accuracy',accuracy],['performance',performanceCases]]) {
        const project=join(lab,`${suite}-${round}`),temp=join(lab,`tmp-${suite}-${round}`);
        // Own the buffer here so later fixture failures cannot erase completed
        // measurements. Append the error after the last completed case.
        const rows=[];
        try {
          mkdirSync(project);mkdirSync(temp);
          const env=environment(temp);
          await work({root:project,env,ports,invoke:invoker(env,profiles,round),round,stress:opts.stress,python:python?.executable??null,rows});
          if (!rows.length) throw Error();
        } catch {rows.push(errorRow(suite,round+1,'fixture-error'));}
        for (const row of rows) samples.push({...row,suite,round:round+1});
      }
    }
    if (opts.browser) {
      try { await browserCases(opts,samples); } catch {samples.push(errorRow('browser',1,'fixture-error'));}
    } else skipped.push('browser: supply --browser LAB');
  } finally {
    try {rmSync(lab,{recursive:true,force:true,maxRetries:4});}
    catch {samples.push({...errorRow('runner',1,'cleanup'),cleanup:false});}
  }
  const summary=summarize(samples);
  // Only managed children receive the instrumentation. Never present the
  // difference against an uninstrumented direct process as application cost.
  if (opts.profile) for (const item of summary.cases) delete item.paired;
  return {schemaVersion:1,mode:'benchmark',profiled:opts.profile,createdAt:new Date().toISOString(),rounds:opts.rounds,stress:opts.stress,
    environment:{platform:process.platform,arch:process.arch,node:process.version,parallelism:availableParallelism(),
      version,python:python?.version??null,
      browser:opts.browser?opts.channel??'chromium':null},skipped,summary,samples,profiles,exitCode:summary.failed?1:0};
}

const args=process.argv.slice(2);
if (args.length===1 && args[0]==='--help') console.log(usage);
else {
  let settings;
  try {
    settings=options(args);
    if (!existsSync(cli)) throw Error();
    const result=await benchmark(settings);
    console.log(settings.json?JSON.stringify(result):render(result));
    process.exitCode=result.exitCode;
  } catch {
    const error=settings?'Cannot prepare benchmark. Check build, local tools and temporary storage.':usage;
    console.error(args.includes('--json')?JSON.stringify({schemaVersion:1,error,exitCode:2}):error);
    process.exitCode=2;
  }
}
