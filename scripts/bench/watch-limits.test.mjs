// Opt-in watch limits. All marker calls stay on an ephemeral loopback port.
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const cli=fileURLToPath(new URL('../../dist/cli.js',import.meta.url));

async function exercise(t,kind) {
  const cwd=mkdtempSync(join(tmpdir(),'wt-limit-'));
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(PATH|SYSTEMROOT|WINDIR|PATHEXT|COMSPEC)$/i.test(k)));
  Object.assign(env,{HOME:cwd,USERPROFILE:cwd,TMPDIR:cwd,TEMP:cwd,TMP:cwd,GIT_CONFIG_GLOBAL:join(cwd,'empty'),GIT_CONFIG_NOSYSTEM:'1'});
  const git=(...args)=>execFileSync('git',['-c','user.name=Fixture','-c','user.email=fixture@example.invalid',
    '-c','commit.gpgsign=false','-c','core.autocrlf=false',...args],{cwd,env,stdio:'pipe',encoding:'utf8'}).trim();
  let generation=0,revision,results=0,summary;
  const server=createServer((req,res)=>{
    if(kind==='event') generation++;
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({service:'api',build:'expected',revision,instance:`private-${generation}`}));
  });
  t.after(async()=>{
    if(server.listening) await new Promise(done=>server.close(done));
    rmSync(cwd,{recursive:true,force:true,maxRetries:4});
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  git('init','-q','--template=');
  writeFileSync(join(cwd,'wrongtree.json'),JSON.stringify({
    services:{api:{port:server.address().port,identity:{path:'/identity',build:'expected'}}},
    checks:{live:{services:['api'],existing:{intervalMs:1}}},
  }));
  git('add','.');git('commit','-qm','Marker fixture');revision=git('rev-parse','HEAD');
  // Advance only this child's clock after it emits ready. Do not change the OS clock.
  const advance=`const log=console.log; const now=performance.now.bind(performance);
    console.log=value=>{log(value);if(JSON.parse(value).event==='ready')
      Object.defineProperty(performance,'now',{value:()=>now()+8*60*60*1000+1});};`;
  const flags=kind==='session'?['--import','data:text/javascript,'+encodeURIComponent(advance)]:[];
  const child=spawn(process.execPath,[...flags,cli,'watch','live','--json','--interval','100','--debounce','50',
    ...(kind==='check'?['--rerun']:[])],{cwd,env,stdio:['ignore','pipe','ignore'],timeout:200000});
  const done=once(child,'close');
  t.after(()=>{if(child.exitCode===null && !child.signalCode) child.kill('SIGKILL');});
  let buffer='';
  for await(const chunk of child.stdout) {
    buffer+=chunk;
    assert(!buffer.includes('private-') && buffer.length<65536);
    while(buffer.includes('\n')) {
      const end=buffer.indexOf('\n'),event=JSON.parse(buffer.slice(0,end));buffer=buffer.slice(end+1);
      if(event.event==='result') {
        assert.equal(event.exitCode,0);results++;generation++;
      }
      if(event.event==='summary') summary=event;
    }
  }
  assert.equal((await done)[0],22);
  assert.equal(summary.reason,kind+'-limit');assert.equal(summary.cleanupComplete,true);
  assert.equal(summary.checks,kind==='check'?100:0);assert.equal(results,summary.checks);
  if(kind==='event') assert.equal(summary.sequence,1001);
  if(kind==='check') assert.equal(summary.last.invalidated,true);
}

for(const limit of ['session','check','event']) {
  test(`bounded watch: ${limit}`,t=>exercise(t,limit));
}
