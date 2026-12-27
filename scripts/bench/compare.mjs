// Interleave two trusted builds on identical generated inputs. This is a
// separate experiment from the direct-vs-managed performance baseline.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { distribution } from './report.mjs';

const reference=process.argv[2];
assert(reference,'Pass the path to a trusted previous build of dist/cli.js');
const builds={before:resolve(reference),after:resolve('dist/cli.js')};
const lab=mkdtempSync(join(tmpdir(),'wt-compare-'));
const cwd=join(lab,'project');
const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>
  /^(path|pathext|systemroot|windir|comspec|lang|lc_all)$/i.test(key)));
Object.assign(env,{HOME:lab,USERPROFILE:lab,TEMP:lab,TMP:lab,TMPDIR:lab,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(lab,'empty')});
const samples=[];
const put=(path,data)=>writeFileSync(join(cwd,path),data);
try {
  mkdirSync(cwd);
  execFileSync('git',['init','--template=','-q'],{cwd,env,timeout:10000,stdio:'ignore'});
  const socket=createServer().listen(0,'127.0.0.1');
  await once(socket,'listening');
  const port=socket.address().port;
  await new Promise(done=>socket.close(done));
  put('package.json',JSON.stringify({workspaces:['packages/*']}));
  put('server.mjs',`import {createServer} from 'node:http';createServer((req,res)=>res.end('80')).listen(+process.env.PORT,'127.0.0.1');`);
  put('client.mjs',`if(await(await fetch('http://127.0.0.1:${port}/')).text()!=='80') throw Error();`);
  put('wrongtree.json',JSON.stringify({services:{api:{port,entry:'server.mjs'}},checks:{default:{services:['api'],command:['node','client.mjs']}}}));
  for(let i=0;i<100;i++) {
    const dir=`packages/p${i}`;
    mkdirSync(join(cwd,dir),{recursive:true});
    put(`${dir}/package.json`,JSON.stringify({name:`p${i}`}));
    put(`${dir}/server.mjs`,'');
  }
  const cases=['--version','discover','run'];
  for (let round=1;round<=8;round++) for (const command of cases) {
    const row={round,command,first:round%2?'before':'after'};
    const results=[];
    for (const label of round%2?['before','after']:['after','before']) {
      const start=performance.now();
      let text;
      try {
        text=execFileSync(process.execPath,[builds[label],command,'--json'],{cwd,env,encoding:'utf8',timeout:60000,stdio:'pipe'});
        row[label+'Exit']=0;
      } catch(error) {row[label+'Exit']=error.status??null;text=error.stdout;}
      row[label]=Math.round((performance.now()-start)*100)/100;
      results.push(text);
    }
    row.identical=Boolean(results[0]) && results[0]===results[1];
    let report;
    try { report=JSON.parse(results[0]); } catch { /* invalid evidence */ }
    row.passed=row.identical && row.beforeExit===0 && row.afterExit===0 && report?.schemaVersion===1 &&
      (command==='run'?report.requests===1 && report.runtime==='MATCH' && report.test==='PASS' && report.source?.status==='STABLE':
        command==='discover'?report.projects?.length===101:Boolean(report.version));
    samples.push(row);
  }
  const casesSummary=cases.map(command=>{
    const good=samples.filter(row=>row.command===command && row.passed);
    return {command,matched:good.length,before:distribution(good.map(r=>r.before)),after:distribution(good.map(r=>r.after))};
  });
  const failed=samples.filter(row=>!row.passed).length;
  console.log(JSON.stringify({platform:process.platform,node:process.version,failed,cases:casesSummary,samples}));
  process.exitCode=failed?1:0;
} finally {rmSync(lab,{recursive:true,force:true,maxRetries:4});}
