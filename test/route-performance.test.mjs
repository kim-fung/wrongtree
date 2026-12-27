import assert from 'node:assert/strict';
import test from 'node:test';
import { requestExpectations, assess } from '../dist/verdict.js';

const selected=['web','api'].map(service=>({service,root:'expected',actual:'expected'}));
const project={name:'orders',selected,routes:[{services:['web']},{services:['api']}]};
const id='a'.repeat(36),hop='b'.repeat(36),last='c'.repeat(36);

test('scope markers preserve canonical indices, configured order and final redirect coverage',()=>{
  const get=(...names)=>requestExpectations(project,new Set([...names,`request-${id}`]));
  for (const suffix of ['01','1x','2','-1','1.0','1\n','99999999999999999999999']) {
    assert.deepEqual(get(`scope-${id}-${suffix}`),[{id,required:selected}]);
  }
  assert.deepEqual(get(`scope-${id}-1`),[{id,required:[selected[1]]}]);
  assert.deepEqual(get(`scope-${id}-1`,`scope-${id}-0`),[{id,required:[selected[0]]}]);
  assert.deepEqual(get(`scope-${id}-0`,`hop-${id}-2-${last}`,`hop-${id}-1-${hop}`,`scope-${last}-0`),
    [{id:last,required:selected}]);
});

test('late hit, wrong entry and unsupported traffic remain visible after indexing',()=>{
  const files=new Set([`request-${id}`,`scope-${id}-0`,`web.${id}.hit`,`request-${hop}`,`web.${hop}.hit`]);
  const evaluate=()=>assess(project,files,true,{status:'STABLE',count:2},
    selected.map(s=>({service:s.service,count:1,status:'MATCH',changed:false})),new Set());
  assert.equal(evaluate().exitCode,22);
  files.add(`api.${hop}.hit`);assert.equal(evaluate().exitCode,0);
  files.add(`unobserved-${last}`);assert.equal(evaluate().exitCode,22);
  const wrong={...project,selected:[selected[0],{...selected[1],actual:'other'}]};
  const r=assess(wrong,new Set([`request-${id}`,`scope-${id}-0`,`web.${id}.hit`,`api.${id}.hit`]),true,{status:'STABLE',count:2},[],new Set());
  assert.equal(r.exitCode,20);
});

test('large sparse scope tables avoid a route scan for each request',()=>{
  const routes=Array.from({length:500},()=>({services:['web']}));
  const files=new Set();
  for(let i=0;i<1600;i++) {
    const root=String(i).padStart(36,'0');
    files.add(`request-${root}`);files.add(`scope-${root}-499`);
  }
  let lookups=0;
  files.has=function(key){lookups++;return Set.prototype.has.call(this,key);};
  const rows=requestExpectations({selected,routes},files);
  assert.equal(rows.length,1600);
  assert(rows.every(r=>r.required.length===1 && r.required[0].service==='web'));
  assert(lookups<=rows.length);
});
