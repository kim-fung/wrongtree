// Explicit synthetic observation session. No application, test command or network traffic.
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {existsSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const cli=fileURLToPath(new URL('../../dist/cli.js',import.meta.url));
const cycles=200;
const sampler='data:text/javascript,'+encodeURIComponent(`import {writeSync} from 'node:fs';
const sample=()=>writeSync(2,'rss '+process.memoryUsage.rss()+' '+process.memoryUsage().heapUsed+'\\n');
setInterval(sample,1000).unref();process.once('exit',sample);`);

async function soak() {
  const cwd=mkdtempSync(join(tmpdir(),'wt-soak-'));
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(PATH|WINDIR|SYSTEMROOT|PATHEXT|COMSPEC)$/i.test(k)));
  Object.assign(env,{HOME:cwd,USERPROFILE:cwd,TMPDIR:cwd,TEMP:cwd,TMP:cwd,GIT_CONFIG_GLOBAL:join(cwd,'empty'),GIT_CONFIG_NOSYSTEM:'1'});
  const put=(name,value)=>writeFileSync(join(cwd,name),value);
  const samples=[];
  const start=performance.now();
  let child,done,timeout,changes=0,settled=0,sequence=0,ending=false;
  try {
    execFileSync('git',['init','-q','--template='],{cwd,env,stdio:'pipe'});
    put('server.mjs',"import {writeFileSync} from 'node:fs';writeFileSync('unexpected','started')");
    put('private-input.txt','initial');
    const config=JSON.stringify({services:{api:{entry:'server.mjs',port:4319}},
      checks:{default:{services:['api'],inputs:['private-input.txt'],command:['node','server.mjs']}}});
    put('wrongtree.json',config);
    child=spawn(process.execPath,['--import',sampler,cli,'watch','--json','--interval','100','--debounce','50'],
      {cwd,env,stdio:['ignore','pipe','pipe']});
    done=once(child,'close');
    timeout=setTimeout(()=>child.kill('SIGKILL'),150000);
    let buffer='',metrics='',summary;
    child.stderr.setEncoding('utf8');
    child.stderr.on('data',part=>{metrics+=part;if(metrics.length>65536) child.kill('SIGKILL');});
    child.stdout.setEncoding('utf8');
    for await (const part of child.stdout) {
      buffer+=part;
      assert(buffer.length<65536 && !buffer.includes(cwd) && !buffer.includes('private-input'));
      while(buffer.includes('\n')) {
        const split=buffer.indexOf('\n');
        const event=JSON.parse(buffer.slice(0,split));
        buffer=buffer.slice(split+1);
        assert.equal(event.sequence,++sequence);
        if(event.event==='ready') {
          assert.equal(event.armed,false);assert.equal(event.verified,false);
          put('private-input.txt','first');
        } else if(event.event==='invalidated') {
          assert(!ending);changes++;
        } else if(event.event==='settled') {
          assert.equal(event.verified,false);assert.equal(++settled,changes);
          if(settled===cycles) {ending=true;put('wrongtree.json',config+'\n');}
          else put('private-input.txt',String(settled));
        } else if(event.event==='summary') summary=event;
        else throw Error('Unexpected watch event');
      }
    }
    assert.equal((await done)[0],2);
    assert.equal(buffer,'');assert.equal(summary.reason,'configuration-changed');
    assert.equal(summary.checks,0);assert.equal(summary.last,null);assert.equal(summary.cleanupComplete,true);
    assert.equal(summary.changes,cycles);assert.equal(settled,cycles);assert(!existsSync(join(cwd,'unexpected')));
    for (const line of metrics.trim().split('\n')) {
      const match=/^rss (\d+) (\d+)$/.exec(line);assert(match);
      samples.push({rss:Number(match[1]),heapUsed:Number(match[2])});
    }
    assert(samples.length>2);
  } finally {
    clearTimeout(timeout);
    if(child && child.exitCode===null && child.signalCode===null) child.kill('SIGKILL');
    if(done) await done.catch(()=>{});
    rmSync(cwd,{recursive:true,force:true,maxRetries:4});
  }
  assert(!existsSync(cwd));
  console.log(JSON.stringify({node:process.version,platform:process.platform,cycles,changes,settled,sequence,
    elapsedMs:Math.round(performance.now()-start),configurationStop:true,executions:0,cleaned:true,samples},null,2));
}

if(process.argv.length!==3 || process.argv[2]!=='--local') {
  console.error('Usage: node scripts/bench/watch-soak.mjs --local');process.exitCode=2;
} else {
  try {await soak();} catch {console.error('Watch rehearsal failed or cleanup unconfirmed.');process.exitCode=1;}
}
