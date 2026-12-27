import assert from 'node:assert/strict';
import test from 'node:test';
import { validReceiptOutcome as valid } from '../dist/receipt-consistency.js';

const clean={revision:'a'.repeat(40),digest:'b'.repeat(64),cleanliness:'CLEAN',count:2};
const unknown={...clean,digest:null,cleanliness:'UNKNOWN'};
const base={version:1,check:'default',before:clean,after:clean,verdict:'MATCH',test:'PASS',exitCode:0};
const run={...base,mode:'run',facts:{source:'STABLE',inputs:2,requests:1,override:false,
  unobservedLoopback:0,blockedRedirects:0,'api.runtime':'MATCH','api.missingRequests':0,
  'api.modules':'MATCH','api.count':1,'api.changed':false}};
const python={'api.python':'3.12.4','api.interface':'wsgi','api.environment':'venv'};
const check={...base,mode:'check',test:'NOT_RUN',facts:{source:'STABLE',inputs:2,requestChecked:false,
  'api.identity':'MATCH','api.revision':'MATCH','api.build':'MATCH','api.source':'CLEAN','api.status':'MATCH',
  'api.instance':'STABLE','api.markerChanged':false,'api.scope':'files','api.participation':'NOT_REQUESTED'}};
const browser={...base,mode:'browser',facts:{document:'MATCH',script:'MATCH',api:'MATCH',identity:'MATCH',
  instance:'STABLE',participation:'REPORTED'}};
const partial={verdict:'UNKNOWN',exitCode:22};
const failed={test:'FAIL',exitCode:1};
const changed={verdict:'CHANGED',exitCode:21};
const different={verdict:'DIFFERENT',exitCode:20};
const withFacts=(entry,facts,fields={})=>({...entry,...fields,facts:{...entry.facts,...facts}});

test('each mode needs exactly its own facts and a consistent result',()=>{
  for (const entry of [run,check,browser]) {
    assert.ok(valid(entry));
    for (const key of Object.keys(entry.facts)) {
      const facts={...entry.facts};
      delete facts[key];
      assert.equal(valid({...entry,facts}),false,`${entry.mode} missing ${key}`);
      assert.equal(valid(withFacts(entry,{[key]:'DIRTY'})),false,key);
    }
    for (const fields of [{...different},{...changed},{exitCode:1},{test:'FAIL'},{facts:null},{before:null}]) {
      assert.equal(valid({...entry,...fields}),false);
    }
    for (const facts of [{'other.identity':'MATCH'},{'other.runtime':'MATCH'},{instanceOf:true}]) {
      assert.equal(valid(withFacts(entry,facts)),false);
    }
  }
  for (const value of [null,{},[],false,{...run,version:2}]) assert.equal(valid(value),false);
});

test('managed runs preserve partial module evidence, missing requests and exit precedence',()=>{
  assert.ok(valid({...run,...failed}));
  assert.ok(valid(withFacts(run,{requests:0,'api.runtime':'UNKNOWN',override:true},{...partial,...failed})));
  assert.ok(valid(withFacts(run,{'api.runtime':'UNKNOWN','api.missingRequests':1},partial)));
  assert.ok(valid(withFacts(run,{'api.modules':'UNKNOWN','api.count':0},{...partial,after:unknown})));
  assert.ok(valid(withFacts(run,{source:'UNKNOWN'},{exitCode:22})));
  assert.ok(valid(withFacts(run,{source:'CHANGED','api.changed':true},{exitCode:21})));
  const mismatch=withFacts(run,{source:'CHANGED','api.changed':true,'api.modules':'DIFFERENT',blockedRedirects:1},
    {...different,after:unknown});
  assert.ok(valid(mismatch));
  assert.ok(valid({...mismatch,...failed}));
  assert.equal(valid({...mismatch,exitCode:21}),false);
  assert.equal(valid({...mismatch,after:clean}),false);
  for (const facts of [{requests:0},{'api.count':0},{'api.changed':true},{'api.missingRequests':1},
    {unobservedLoopback:1},{blockedRedirects:1},{source:'UNKNOWN'},{requestChecked:false}]) {
    assert.equal(valid(withFacts(run,facts)),false);
  }
  assert.equal(valid(withFacts(run,{'api.runtime':'UNKNOWN','api.missingRequests':2},partial)),false);
  assert.equal(valid({...run,test:'NOT_RUN'}),false);
});

test('Python facts must form a complete set on a managed participant',()=>{
  assert.ok(valid(withFacts(run,python)));
  assert.ok(valid(withFacts(run,{...python,'api.interface':'asgi','api.environment':'system'})));
  for (const key of Object.keys(python)) {
    const facts={...python};
    delete facts[key];
    assert.equal(valid(withFacts(run,facts)),false);
  }
  assert.equal(valid(withFacts(run,{'other.python':'3.12.1','other.interface':'asgi','other.environment':'system'})),false);
  for (const entry of [check,browser]) assert.equal(valid(withFacts(entry,python)),false);
});

test('optional required request counts are paired, bounded and affect runtime',()=>{
  const pair={requests:2,requiredRequests:2,missingRequiredRequests:0};
  assert.ok(valid(withFacts(run,pair)));
  assert.equal(valid(withFacts(run,{...pair,requests:1})),false);
  assert.equal(valid(withFacts(run,{...pair,requests:65,requiredRequests:65})),false);
  assert.ok(valid(withFacts(run,{...pair,missingRequiredRequests:1},partial)));
  assert.ok(valid(withFacts(run,{...pair,missingRequiredRequests:2,'api.runtime':'DIFFERENT'},different)));
  for (const facts of [{requiredRequests:2},{missingRequiredRequests:0},{...pair,requiredRequests:0},
    {...pair,requiredRequests:1.5},{...pair,missingRequiredRequests:-1},{...pair,missingRequiredRequests:1}]) {
    assert.equal(valid(withFacts(run,facts)),false);
  }
  assert.equal(valid(withFacts(run,{...pair,missingRequiredRequests:3},partial)),false);
  for (const entry of [check,browser]) assert.equal(valid(withFacts(entry,pair)),false);
});

test('check recomputes service and aggregate statuses including dirty and unavailable samples',()=>{
  const dirty=withFacts(check,{'api.source':'DIRTY','api.status':'CHANGED'},changed);
  assert.ok(valid(dirty));
  assert.ok(valid(withFacts(dirty,{'api.build':'DIFFERENT','api.status':'DIFFERENT'},different)));
  assert.ok(valid(withFacts(check,{requestChecked:true,'api.participation':'REPORTED'})));
  assert.ok(valid(withFacts(check,{'api.identity':'UNKNOWN','api.build':'UNKNOWN','api.revision':'UNKNOWN',
    'api.instance':'UNKNOWN','api.status':'UNKNOWN','api.scope':'worktree'},partial)));
  assert.ok(valid(withFacts(check,{source:'CHANGED'},changed)));
  assert.equal(valid(withFacts(check,{'api.revision':'UNKNOWN','api.status':'UNKNOWN'},partial)),false);
  assert.equal(valid(withFacts(check,{requestChecked:true})),false);
  assert.equal(valid(withFacts(check,{'api.source':'DIRTY'})),false);
  assert.equal(valid(withFacts(dirty,{'api.source':'CLEAN','api.markerChanged':true})),false);
  assert.equal(valid(withFacts(dirty,{requestChecked:true,'api.participation':'REPORTED','api.instance':'CHANGED'})),false);
  assert.equal(valid({...check,test:'PASS'}),false);
});

test('a second service can override an otherwise matching or changed outcome',()=>{
  for (const entry of [run,check]) {
    const second=Object.fromEntries(Object.entries(entry.facts).filter(([key])=>key.startsWith('api.'))
      .map(([key,value])=>[key.replace('api.','worker.'),value]));
    assert.ok(valid(withFacts(entry,second)));
    if (entry===run) second['worker.runtime']='DIFFERENT';
    else Object.assign(second,{'worker.build':'DIFFERENT','worker.status':'DIFFERENT'});
    assert.equal(valid(withFacts(entry,second)),false);
    assert.ok(valid(withFacts(entry,{...second,source:'CHANGED'},different)));
  }
});

test('browser assertion and hidden incomplete flag are independent of observed matches',()=>{
  assert.ok(valid({...browser,...failed}));
  assert.ok(valid({...browser,...partial}));
  assert.ok(valid({...browser,...partial,test:'NOT_RUN'}));
  assert.ok(valid(withFacts(browser,{identity:'DIFFERENT',instance:'UNKNOWN',participation:'UNKNOWN'},{...different,...failed})));
  assert.ok(valid(withFacts(browser,{instance:'CHANGED',participation:'UNKNOWN'},changed)));
  assert.equal(valid({...browser,test:'NOT_RUN'}),false);
  assert.equal(valid(withFacts(browser,{api:'UNKNOWN'},partial)),false);
  assert.equal(valid(withFacts(browser,{document:'DIFFERENT'},different)),false);
  assert.equal(valid(withFacts(browser,{instance:'CHANGED',participation:'UNKNOWN'},partial)),false);
});

test('snapshots may be dirty, unavailable or outside the fingerprint budget',()=>{
  assert.ok(valid({...run,before:{...clean,cleanliness:'DIRTY'},after:unknown}));
  const skipped={...unknown,revision:null,count:0};
  assert.ok(valid(withFacts(run,{inputs:300},{before:skipped,after:skipped})));
  for (const after of [{...clean,digest:null},{...clean,revision:null},{...clean,cleanliness:'UNKNOWN'},
    {...clean,count:1},{...unknown,count:0}]) assert.equal(valid({...run,after}),false);
  assert.equal(valid(withFacts(run,{inputs:3})),false);
});
