// Run against a separate directory containing the real framework dependencies.
// The child script runs in its own checkout so framework caches stay disposable.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

const self = fileURLToPath(import.meta.url);
const host = '127.0.0.1';
const put = (path,data) => writeFileSync(path,typeof data==='string' ? data : JSON.stringify(data));

async function main(lab,browserLab,channel) {
  assert(lab,'Usage: node scripts/check-frameworks.mjs PATH_TO_FIXTURE_DEPENDENCIES [PLAYWRIGHT_LAB [chrome|msedge]] [--servers-only]');
  assert(!channel || (browserLab && ['chrome','msedge'].includes(channel)));
  const root = dirname(dirname(self));
  const modules = resolve(lab,'node_modules');
  const tools=process.argv.includes('--servers-only')?[]:['jest','vitest','pnpm','yarn'];
  for (const name of ['express','fastify','@nestjs/core','vite','next',...tools]) {
    console.log(name,JSON.parse(readFileSync(join(modules,name,'package.json'),'utf8')).version);
  }
  const cwd = mkdtempSync(resolve(lab,'matrix-'));
  try {
    const local = join(cwd,'node_modules');
    const pkg = join(local,'wrongtree');
    mkdirSync(pkg,{recursive:true});
    cpSync(join(root,'dist'),join(pkg,'dist'),{recursive:true});
    copyFileSync(join(root,'package.json'),join(pkg,'package.json'));
    for (const name of tools) symlinkSync(join(modules,name),join(local,name),'junction');
    copyFileSync(self,join(cwd,'matrix.mjs'));
    for (const script of ['framework-cases.mjs','vite-cases.mjs']) copyFileSync(join(root,'scripts',script),join(cwd,script));
    const bin = process.platform==='win32' ? join(modules,'@oven','bun-windows-x64','bin') : join(modules,'.bin');
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^(GIT_|WRONGTREE_|PWDEBUG$|DEBUG$|PLAYWRIGHT_DEBUG_LOG$)/i.test(key)));
    const env = {...inherited,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(cwd,'empty'),NEXT_TELEMETRY_DISABLED:'1',NODE_ENV:'development',
      npm_config_offline:'true',YARN_DISABLE_SELF_UPDATE_CHECK:'true',BUN_INSTALL_AUTO:'disable'};
    const key = Object.keys(env).find(k=>k.toUpperCase()==='PATH') ?? 'PATH';
    env[key] = bin + (process.platform==='win32'?';':':') + env[key];
    const args=browserLab?[resolve(browserLab),...(channel?[channel]:[])]:[];
    execFileSync(process.execPath,['matrix.mjs','--fixture',...args,...(tools.length?[]:['--servers-only'])],{cwd,env,stdio:'inherit',timeout:420000});
  } catch {
    console.error('Framework checks failed. Review the case results.');
    process.exitCode=1;
  } finally { rmSync(cwd,{recursive:true,force:true,maxRetries:4}); }
}

async function fixture() {
  const cli = resolve('node_modules/wrongtree/dist/cli.js');
  const git = (...args)=>execFileSync('git',['-c','user.name=Fixture','-c','user.email=test@example.invalid',
    '-c','core.hooksPath=/dev/null',...args],{encoding:'utf8'}).trim();
  git('init','-q','--template=');
  put('package.json',{name:'fixture',private:true,scripts:{test:'node client.mjs'}});
  put('server.mjs',`import {createServer} from 'node:http';
    createServer((req,res)=>res.end('ok')).listen(Number(process.env.PORT),'127.0.0.1');`);
  git('add','server.mjs'); git('commit','-qm','fixture');
  const options = {service:'api',revision:git('rev-parse','HEAD'),build:'fixture-1'};
  const {frameworkCases,matrixReporter}=await import('./framework-cases.mjs');
  const {viteCases,prepareVite}=await import('./vite-cases.mjs');
  const {record,failures}=matrixReporter();
  const run = async (mode,name,expected=0,request) => {
    // Fresh files in Windows temp can receive delayed ctime updates even at idle.
    // Let setup settle before observation; never retry a changed verdict.
    if (process.platform==='win32' && (mode==='check' || name==='jest')) await delay(2500);
    const args=[cli,mode,name,'--json',...(request?['--request',request]:[])];
    const result = await promisify(execFile)(process.execPath,args,{timeout:60000}).catch(error=>error);
    const report = JSON.parse(result.stdout);
    if ((result.code??0)!==expected || report.exitCode!==expected) {
      console.error(`  expected ${expected}, got ${result.code??0}; sources ${report.source?.status??report.inputs?.status}; marker ${report.services?.[0]?.issues.join(',')||'none'}`);
    }
    assert.equal(result.code??0,expected);
    assert.equal(report.exitCode,expected);
    return report;
  };
  const verify = async (server,path='/__build.json',expected='MATCH',overrides={})=>{
    const identity={path,build:overrides.build??options.build,inputs:['server.mjs']};
    const existing={timeoutMs:15000,intervalMs:overrides.intervalMs??100};
    put('wrongtree.json',{services:{api:{port:server.address().port,identity}},checks:{default:{services:['api'],existing}}});
    const r=await run('check','default',({MATCH:0,DIFFERENT:20,CHANGED:21,UNKNOWN:22})[expected],overrides.request);
    assert.equal(r.test,'NOT_RUN');assert.equal(r.verdict,expected);
    assert(server.listening);
    return r;
  };
  const listen=async server=>{server.listen(0,host);await once(server,'listening');return server;};
  const close=server=>new Promise(done=>server.close(done));
  const probe=await listen(createServer());
  const port=probe.address().port;
  await close(probe);
  const body=`if(await (await fetch('http://127.0.0.1:${port}/')).text()!=='ok') throw Error('response');`;
  put('client.mjs',body);
  prepareVite();
  put('jest.test.cjs',`test('checkout',async()=>{${body}});`);
  put('vite.test.mjs',`import {test} from 'vitest'; test('checkout',async()=>{${body}});`);
  const commands=[['jest','--runInBand','jest.test.cjs'],['vitest','run','--pool=forks','--maxWorkers=1','vite.test.mjs'],
    ['npm','test'],['pnpm','test'],['yarn','test'],['bun','run','test'],['node','-e','void 0']];
  const checks=Object.fromEntries(commands.map(command=>[command[0],{services:['api'],command}]));
  put('wrongtree.json',{services:{api:{port,entry:'server.mjs'}},checks});
  const [browserLab,channel]=process.argv.slice(3).filter(arg=>arg!=='--servers-only');
  const serversOnly=process.argv.includes('--servers-only');
  if (serversOnly) console.log('SKIP runner and package manager cases: --servers-only');
  for (const command of serversOnly?[]:commands) {
    await record(command[0],async()=>{
      const missing=command[0]==='node';
      const r=await run('run',command[0],missing?22:0);
      assert.deepEqual([r.test,r.runtime,r.requests],['PASS',missing?'UNKNOWN':'MATCH',missing?0:1]);
    });
  }
  await viteCases({options,verify,record,git,browserLab,channel});
  await frameworkCases({options,verify,record});
  return failures()===0?0:1;
}

if (self.endsWith('matrix.mjs') && process.argv[2]==='--fixture' && dirname(self)===process.cwd()) {
  try { process.exit(await fixture()); } catch { console.error('FAIL framework setup or teardown'); process.exit(1); }
} else await main(...process.argv.slice(2).filter(arg=>arg!=='--servers-only'));
