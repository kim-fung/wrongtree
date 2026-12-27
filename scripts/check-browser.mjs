// Real browser integration test. Supply an isolated directory containing Playwright.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { express } from '../dist/adapters.js';

const [lab,channel]=process.argv.slice(2);
const measure=process.argv[4]==='--measure';
const hardening=process.argv[4]==='--hardening';
const samples=[];
assert(lab,'Usage: node scripts/check-browser.mjs PATH_TO_PLAYWRIGHT_PROJECT [msedge|chrome]');
const cli=resolve('dist/cli.js');
const base=mkdtempSync(join(resolve(lab),'check-'));
const cwd=join(base,'current'), old=join(base,'previous');
const servers=[];
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_|^PWDEBUG$|^DEBUG$/i.test(k)));
Object.assign(env,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(base,'empty'),NODE_ENV:'development'});
const git=(...args)=>execFileSync('git',['-c','user.name=Fixture','-c','user.email=test@example.invalid',
  '-c','core.autocrlf=false',...args],{cwd,env,encoding:'utf8'}).trim();
async function serve(handler) {
  const server=createServer(handler).listen(0,'127.0.0.1');
  servers.push(server);
  await once(server,'listening');
  return server.address().port;
}
try {
  mkdirSync(cwd);
  git('init','-q','--template=');
  let scenario,marker,requests=0;
  const id='private-response-477';
  const api=await serve((req,res)=>marker(req,res,()=>{
    if (req.url!=='/checkout') return res.writeHead(404).end();
    requests++;
    if (scenario!=='unreported') marker.report(id);
    const artifact=JSON.parse(readFileSync(join(['wrong-api','wrong-without-id'].includes(scenario)?old:cwd,'api.json'),'utf8'));
    if (scenario==='cached-api') res.setHeader('Age','60');
    if (!['without-id','wrong-without-id'].includes(scenario)) res.setHeader('X-WrongTree-Request-Id',id);
    res.writeHead(scenario==='partial'?206:200,{'Access-Control-Allow-Origin':`http://127.0.0.1:${web}`,
      'Content-Type':'text/plain',
      'X-WrongTree-Build':artifact.build});
    res.end(artifact.price);
  }));
  for (const version of ['old','current']) {
    const build=`web-private-${version}`;
    writeFileSync(join(cwd,'index.html'),`<!doctype html><!--${build}--><button data-testid="buy">Checkout</button>
      <output data-testid="price"></output><script src="/app.js"></script>`);
    writeFileSync(join(cwd,'app.js'),`// ${build}
      document.querySelector('button').onclick=async()=>{
        const answer=await fetch('http://127.0.0.1:${api}/checkout');
        document.querySelector('output').textContent=await answer.text();
      };`);
    writeFileSync(join(cwd,'build.txt'),build);
    writeFileSync(join(cwd,'api.json'),JSON.stringify({build:`api-private-${version}`,price:'Price: 80'}));
    git('add','.'); git('commit','-qm',version);
  }
  git('worktree','add','--detach','-q',old,'HEAD~1');
  // Observe only children of each disposable CLI. No process enumeration or
  // browser arguments are written to the evidence file.
  const probe=join(base,'browser-exit.cjs');
  const events=join(base,'browser-events');
  const rss=join(base,'browser-rss');
  writeFileSync(probe, String.raw`
    const {subscribe}=require('node:diagnostics_channel');
    const {appendFileSync}=require('node:fs');
    const {basename,join}=require('node:path');
    const record=event=>appendFileSync(join(__dirname,'browser-events'),event+' ');
    process.once('exit',()=>require('node:fs').writeFileSync(join(__dirname,'browser-rss'),String(process.resourceUsage().maxRSS)));
    subscribe('child_process',({process:child})=>{
      child.once('spawn',()=>{
        if (!/^(?:chrome|msedge|chromium|headless_shell|chrome-headless-shell)(?:\.exe)?$/i.test(basename(child.spawnfile))) return;
        record('started');
        child.once('exit',()=>record('exited'));
      });
    });`);
  const revision=git('rev-parse','HEAD');
  const web=await serve((req,res)=>{
    const html=req.url==='/';
    if (!html && req.url!=='/app.js') return res.writeHead(404).end();
    const root=scenario===(html?'stale-page':'stale-script')?old:cwd;
    if (scenario===(html?'cached-page':'cached-script')) res.setHeader('Age','60');
    res.setHeader('Content-Type',html?'text/html':'application/javascript');
    res.setHeader('Set-Cookie','sample=cookie-private; SameSite=Strict');
    if (html || scenario!=='missing-label') res.setHeader('X-WrongTree-Build',readFileSync(join(root,'build.txt'),'utf8'));
    let source=readFileSync(join(root,html?'index.html':'app.js'),'utf8');
    if (html && scenario==='variant') source+='<script src="/app.js?old"></script>';
    if (html && scenario==='already-visible') source=source.replace('</output>','Price: 80</output>');
    if (!html && scenario==='local-result') source=`document.querySelector('button').onclick=()=>document.querySelector('output').textContent='Price: 80'`;
    res.end(source);
  });
  async function run(name,exit,json,sample) {
    scenario=name; requests=0;
    const build='api-private-current';
    marker=express({service:'api',build,revision:name==='wrong-revision'?git('rev-parse','HEAD~1'):revision,reportRequests:true});
    if (name==='reused') marker.report(id);
    const browser={web:'web',api:'api',page:'/',script:'/app.js',request:'/checkout',webBuild:'web-private-current',
      revision,click:'buy',result:'price',text:name==='failure'?'Price: 81':'Price: 80',timeoutMs:name==='failure'?3000:10000,channel};
    if (!json && !measure) {
      // Exercise the actual onboarding path for the terminal control. The
      // previous config belongs only to this disposable checkout.
      const file=join(cwd,'wrongtree.json');
      rmSync(file,{force:true});
      const fields={webPort:web,apiPort:api,apiBuild:build,webBuild:browser.webBuild,revision,
        click:browser.click,result:browser.result,text:browser.text,...(channel?{channel}:{})};
      const init=['init','--template','browser','--json',...Object.entries(fields).flatMap(([k,v])=>['--set',`${k}=${v}`])];
      const call=args=>JSON.parse(execFileSync(process.execPath,[cli,...args],{cwd,env,encoding:'utf8',timeout:15000}));
      const preview=call([...init,'--dry-run']);
      assert.equal(preview.verified,false);assert(!existsSync(file));
      call(init);assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),preview.config);
      const doctor=call(['doctor','--json']);
      assert.equal(doctor.verified,false);assert.equal(doctor.checks[0].mode,'browser');
      assert.equal(requests,0);
      console.log('Browser starter: preview, exclusive creation and read-only doctor passed.');
    } else writeFileSync(join(cwd,'wrongtree.json'),JSON.stringify({services:{web:{port:web},api:{port:api,identity:{path:'/__build.json',build}}},
      checks:{default:{browser},checkout:{browser}}}));
    const args=json?['browser','checkout','--json','--agent']:['browser'];
    const save=json && ['correct','stale-script','local-result','failure'].includes(name);
    if (save) args.push('--save');
    writeFileSync(events,'');
    writeFileSync(rss,'');
    const start=performance.now();
    const result=await promisify(execFile)(process.execPath,['--require',probe,cli,...args],{cwd,env,timeout:45000}).catch(error=>error);
    sample.ms=Math.round((performance.now()-start)*100)/100;
    sample.rssKiB=Number(readFileSync(rss,'utf8'))||null;
    sample.code=result instanceof Error?(Number.isInteger(result.code)?result.code:null):0;
    sample.cleanup=readFileSync(events,'utf8')==='started exited ';
    assert.equal(result.code??0,exit,`${name}: ${result.stdout} ${result.stderr}`);
    assert.equal(readFileSync(events,'utf8'),'started exited ',`${name}: browser process lifecycle`);
    assert.equal(result.stderr,'');
    assert.equal(requests,['already-visible','local-result'].includes(name)?0:1,name);
    for (const raw of [id,'private-',revision,'cookie-private','127.0.0.1','Price: 8',cwd]) assert(!result.stdout.includes(raw));
    assert(servers.every(s=>s.listening));
    if (!json) {
      assert.match(result.stdout,/Assertion: PASS.*Evidence: MATCH/);
      assert.match(result.stdout,/Request: REPORTED/);
      return;
    }
    const r=JSON.parse(result.stdout);
    sample.test=r.test; sample.runtime=r.verdict;
    assert.equal(r.agent.mode,'browser');
    assert.equal(r.agent.claim,exit===0?'BROWSER_ASSERTION':'NONE');
    if (save) {
      assert.equal(r.receipt.saved,true);
      const text=execFileSync(process.execPath,[cli,'export',r.receipt.id],{cwd,env,encoding:'utf8',timeout:15000});
      for (const raw of [id,'private-',revision,'cookie-private','127.0.0.1','Price: 8',cwd]) assert(!text.includes(raw));
      const receipt=JSON.parse(text).receipt;
      assert.equal(receipt.agent,undefined);
      assert.equal(receipt.mode,'browser');
      assert.equal(receipt.facts.script,r.script);
      assert.equal(receipt.exitCode,exit);
      assert.equal(receipt.test,r.test);
    } else assert.equal(r.receipt,undefined);
    assert.equal(r.exitCode,exit);
    assert.equal(r.test,name==='failure'?'FAIL':name==='already-visible'?'NOT_RUN':'PASS');
    assert.equal(r.verdict,exit===20?'DIFFERENT':exit===22?'UNKNOWN':'MATCH');
    if (!measure) console.log(name,r.test,r.verdict,r.exitCode);
    return r;
  }
  const cases=[['correct',0,'participation','REPORTED'],['stale-page',20,'document'],['stale-script',20,'script'],
    ['wrong-api',20,'api'],['wrong-revision',20,'identity'],['missing-label',22,'script'],['variant',22,'script'],
    ['unreported',22,'participation'],['reused',22,'participation'],['local-result',22,'api'],
    ['already-visible',22],['failure',1],['terminal',0]];
  if (hardening) cases.push(['cached-page',22,'document'],['cached-script',22,'script'],['cached-api',22,'participation'],
    ['partial',22,'api'],['without-id',22,'participation'],['wrong-without-id',20,'api']);
  for (const [name,expectedExit,field,value] of cases) {
    const kind=({0:'clean',20:'mismatch',22:'unknown',1:'failed'})[expectedExit];
    const sample={name,expectedExit,kind,code:null,ms:null,rssKiB:null,passed:false,cleanup:false};
    samples.push(sample);
    try {
      const result=await run(name==='terminal'?'correct':name,expectedExit,name!=='terminal',sample);
      if (field) assert.equal(result[field],value??(expectedExit===20?'DIFFERENT':'UNKNOWN'));
      sample.passed=true;
    } catch(error) {
      if (!measure) throw error;
      process.exitCode=1;
    } finally { if (measure) console.log(JSON.stringify(sample)); }
  }
  const history=JSON.parse(execFileSync(process.execPath,[cli,'history','--json'],{cwd,env,encoding:'utf8',timeout:15000}));
  assert.equal(history.receipts.length,4);
  if (!measure) {
    console.log('Four opt-in browser receipts exported and checked: exits 0, 20, 22 and 1.');
    console.log('Default terminal check passed. Listener survival and redaction confirmed.');
  }
} finally {
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise(done=>server.close(done));
  }
  rmSync(base,{recursive:true,force:true,maxRetries:4});
}
assert(servers.every(server=>!server.listening && server.address()===null));
assert(!existsSync(base));
if (measure) console.log(JSON.stringify({complete:true}));
else console.log(`Cleanup confirmed: ${samples.length} browser processes exited, both servers closed, disposable worktrees removed.`);
