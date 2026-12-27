import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { classify, distribution, render, summarize } from '../scripts/bench/report.mjs';

test('even and odd medians, nearest-rank p95 and missing measurements',()=>{
  assert.deepEqual(distribution([3,1,0,7,NaN,null,-1]),{n:4,min:0,median:2,p95:7,max:7});
  assert.equal(distribution([1,7,4]).median,4);
  assert.equal(distribution(Array.from({length:20},(_,i)=>i+1)).p95,19);
  assert.equal(distribution([null]),null);
});

test('mismatches separate exact detections, false passes and unresolved outcomes',()=>{
  const rows=[['clean',0,21],['clean',0,22],['clean',0,0],['mismatch',20,0],['mismatch',20,20],
    ['mismatch',20,22],['unknown',22,22],['changed',21,0],['failed',1,1],['timeout',124,124]]
    .map(([kind,expectedExit,code],index)=>({name:`node-${index}`,suite:'accuracy',kind,expectedExit,code,passed:code===expectedExit}));
  const s=summarize(rows);
  assert.equal(s.passed,5);
  assert.deepEqual(s.accuracy.falsePasses,{n:2,total:7,percent:28.57});
  for (const metric of ['falseAlarms','cleanUnknown','detectedMismatches','missedMismatches','unresolvedMismatches']) {
    assert.deepEqual(s.accuracy[metric],{n:1,total:3,percent:33.33});
  }
  assert.equal(s.accuracy.expectedUnknown.n,1);
  assert.equal(classify({...rows[3],passed:true}),'falsePass');
  assert.equal(classify({...rows[2],cleanup:false}),'cleanupFailure');
  assert.equal(classify({...rows[2],code:null}),'executionError');
  assert.equal(summarize([]).accuracy.falsePasses.percent,null);
});

test('pair deltas use only valid pairs and retain failed timings in the overall distribution',()=>{
  const row={suite:'performance',name:'http',kind:'paired',code:0,baselineCode:0,passed:true};
  const s=summarize([{...row,ms:90,baselineMs:100},{...row,ms:40,baselineMs:10},
    {...row,ms:35,baselineMs:30},{...row,baselineCode:1,baselineMs:1,ms:900,passed:false}]);
  assert.equal(s.failed,1);
  assert.equal(s.cases[0].allMs.n,4);
  assert.equal(s.cases[0].ms.n,3);
  assert.equal(s.cases[0].paired.n,3);
  assert.equal(s.cases[0].paired.medianDeltaMs,5);
  assert.equal(s.cases[0].rssKiB,null);
  assert.equal(s.accuracy.exact.total,0);
  assert.equal(s.failures[0].classification,'baselineFailure');
});

test('runtime groups, skips and infrastructure failures are explicit',()=>{
  const s=summarize([{suite:'accuracy',name:'python-correct',kind:'clean',expectedExit:0,code:0,passed:true},
    {suite:'browser',name:'correct',kind:'clean',expectedExit:0,code:0,passed:true},
    {suite:'accuracy',name:'fixture-error',kind:'infrastructure',code:null,passed:false,round:2}]);
  assert.equal(s.accuracy.exact.total,2);
  assert.equal(s.byRuntime.python.exact.n,1);
  assert.equal(s.byRuntime.browser.exact.n,1);
  assert.equal(s.failed,1);
  const text=render({environment:{platform:'test',arch:'x64',node:'v22'},rounds:2,summary:s,skipped:['example']});
  assert.match(text,/fixture-error round 2/);assert.match(text,/Skipped: example/);
});

test('benchmark rejects malformed options before generating fixtures',()=>{
  for (const args of [['--rounds','0'],['--rounds','21'],['--rounds','1.5'],['--browser'],['--rounds','1','--rounds','2'],
    ['--channel','chrome'],['--browser','private-path','--channel','bad'],['--command','private-value']]) {
    const r=spawnSync(process.execPath,['scripts/bench/run.mjs','--json',...args],{encoding:'utf8',timeout:10000});
    assert.equal(r.status,2);assert.equal(r.stdout,'');
    assert.equal(JSON.parse(r.stderr).exitCode,2);assert.doesNotMatch(r.stderr,/private-/);
  }
});

test('a late discovery setup error preserves failed pairs and earlier accuracy cases in both output modes',t=>{
  const cwd=mkdtempSync(join(tmpdir(),'wt-report-'));
  t.after(()=>rmSync(cwd,{recursive:true,force:true,maxRetries:4}));
  cpSync('scripts/bench',join(cwd,'scripts/bench'),{recursive:true});
  mkdirSync(join(cwd,'dist'));
  writeFileSync(join(cwd,'package.json'),JSON.stringify({type:'module',version:'test'}));
  // This stand-in runs only inside the runner's disposable fixture. Fail the
  // second direct client, then prevent discovery from creating its directory.
  writeFileSync(join(cwd,'dist/cli.js'),`import {writeFileSync,unlinkSync} from 'node:fs';
    const name=process.argv.at(-1);
    if(name==='http-1') {
      writeFileSync('client.mjs','process.exit(9)');
      writeFileSync('../discover-10','occupied');
    }
    if(name==='node-no-request') unlinkSync('price.mjs');
    console.log('{}');process.exitCode=2;`);
  for (const json of [true,false]) {
    const r=spawnSync(process.execPath,['scripts/bench/run.mjs','--rounds','1','--skip-python',...(json?['--json']:[])],
      {cwd,timeout:45000,encoding:'utf8'});
    assert.equal(r.status,1,r.stderr);
    assert.doesNotMatch(r.stdout+r.stderr,/wt-report-|wt-bench-|EEXIST/);
    if (json) {
      const {samples,summary,exitCode}=JSON.parse(r.stdout);
      assert.equal(exitCode,1);
      assert.equal(samples.filter(s=>s.name==='node-correct').length,1);
      assert.equal(samples.filter(s=>s.kind==='paired').length,2);
      assert.equal(samples.find(s=>s.name==='http-50').baselineCode,9);
      assert.equal(summary.failures.filter(s=>s.name==='fixture-error').length,2);
    } else {
      assert.match(r.stdout,/accuracy\/node-correct/);
      assert.match(r.stdout,/performance\/http-50 round 1: baselineFailure/);
      assert.match(r.stdout,/performance\/fixture-error/);
      assert.match(r.stdout,/accuracy\/fixture-error/);
    }
  }
});
