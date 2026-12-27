import assert from 'node:assert/strict';
import test from 'node:test';
import { assess } from '../dist/verdict.js';
import { terminal } from '../dist/terminal.js';

const id='867684a7-50aa-423e-ab12-56a4d918906c';
const selected=['web','api'].map(service => ({service, root:'/feature', actual:'/feature'}));
const project={name:'checkout',selected,routes:[]};
const observed=[`request-${id}`,`web.${id}.hit`,`api.${id}.hit`];
const loaded=selected.map(({service})=>({service,status:'MATCH',count:1,changed:false}));
function verdict({files=observed,modules=loaded,passed=true,source='STABLE',stopped=[]}={}) {
  return assess(project,new Set(files),passed,{status:source,count:4},modules,new Set(stopped));
}

test('verdict combines entry and module coverage without hiding the individual observations',()=>{
  assert.equal(verdict().exitCode,0);
  const absent=verdict({modules:loaded.slice(0,1)});
  assert.equal(absent.exitCode,22);
  assert.equal(absent.runtime,'UNKNOWN');
  const modules=[loaded[0],{...loaded[1],status:'DIFFERENT',changed:true}];
  for(const passed of [true,false]) {
    const report=verdict({modules,passed,source:'UNKNOWN',files:[...observed,`unobserved-${id}`]});
    assert.equal(report.exitCode,passed?20:1);
    assert.equal(report.runtime,'DIFFERENT');
    assert.equal(report.source.status,'CHANGED');
    assert.equal(report.source.incomplete,true);
    assert.deepEqual(report.participants.map(p=>p.status),['MATCH','MATCH']);
    assert.equal(report.coverage.unobservedLoopback,1);
    assert.ok(!JSON.stringify(report).includes('/feature'));
  }
});

test('missing evidence, redirects and mixed routes override a matching response',()=>{
  assert.equal(verdict({stopped:['api']}).exitCode,22);
  assert.equal(verdict({files:[]}).exitCode,22);
  assert.equal(verdict({files:[...observed,'unobserved-worker.ready',`redirect-api.${id}.hit`]}).exitCode,0);
  const report=verdict({files:[...observed,`unobserved-${id}`,`unobserved-${id.replace('8','2')}`,`redirect-${id}`]});
  assert.equal(report.exitCode,22);
  assert.equal(report.runtime,'UNKNOWN');
  assert.deepEqual(report.coverage,{unobservedLoopback:2,blockedRedirects:1});
  assert.match(report.advice.join(' '),/redirect/);
});

test('an API response before a redirect does not count towards the final checkout',()=>{
  const hop='77532411-e93a-4669-9e18-2183e591747e';
  const files=[...observed,`hop-${id}-1-${hop}`,`web.${hop}.hit`];
  assert.equal(verdict({files}).exitCode,22);
  const verified=verdict({files:[...files,`api.${hop}.hit`]});
  assert.equal(verified.exitCode,0);
  assert.equal(verified.requests,1);
});

test('a wrong worktree never hides missing participation on another request',()=>{
  const second='12345678-0123-4123-8123-012345678901';
  const wrong={...project,selected:[selected[0],{...selected[1],actual:'/other'}]};
  const modules=[loaded[0],{...loaded[1],status:'DIFFERENT'}];
  const report=files=>assess(wrong,new Set(files),true,{status:'STABLE',count:2},modules,new Set());
  const partial=[...observed,`request-${second}`,`web.${second}.hit`];
  const full=report([...partial,`api.${second}.hit`]);
  for(const files of [partial,[...partial].reverse()]) {
    const result=report(files);
    assert.notDeepEqual(result,full);
    assert.equal(result.exitCode,20);
    assert.equal(full.exitCode,20);
    assert.equal(result.participants[1].status,'DIFFERENT');
    assert.equal(result.participants[1].missingRequests,1);
    assert.equal(full.participants[1].missingRequests,0);
    assert.match(terminal(false).report(result),/api: missing evidence for 1 required request/);
    assert.doesNotMatch(terminal(false).report(full),/api: missing evidence/);
    for(const privateValue of [id,second,'/other']) assert.ok(!JSON.stringify(result).includes(privateValue));
  }
});
