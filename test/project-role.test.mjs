import test from 'node:test';
import assert from 'node:assert/strict';
import { projectRole } from '../dist/project-role.js';

const published={version:'1.2.3',license:'MIT'};
const runtime={dependencies:{express:'1'}};
const classify=(manifest,entries=[],frameworks=[])=>projectRole(manifest,entries,frameworks,'.');

test('distribution metadata corroborates implicit and declared package entries',()=>{
  for (const [manifest,entry] of [
    [{...published,files:['lib','index.js'],scripts:{test:'node --test'}},'index.js'],
    [{...published,main:'core.js',types:'core.d.ts'},'core.js'],
    [{exports:{'.':{import:'./index.mjs'}},files:['index.mjs']},'index.mjs'],
  ]) {
    const entries=Object.freeze([entry]);
    const result=classify(Object.freeze(manifest),entries);
    assert.equal(result.role,'library');
    assert.equal(result.suppressManaged,true);
    assert.match(result.notes.join(' '),/library/);
  }
});

test('weak, malformed or ambiguous evidence preserves candidate eligibility',()=>{
  for (const manifest of [{},{private:true},{main:'index.js'},{...published},
    {files:['index.js']},{bin:[],scripts:null,files:{},exports:{},types:42},
    {private:true,...published,main:'index.js',files:['index.js']}]) {
    assert.equal(classify(manifest,['index.js']).suppressManaged,false);
  }
  assert.equal(classify({...published,main:'app.js',files:['app.js']},['app.js']).role,'service');
  assert.equal(classify({private:true,main:'app.js'},['app.js']).suppressManaged,false);
});

test('a direct server or launcher coexists with package and CLI entry points',()=>{
  const api={...published,main:'index.js',types:'index.d.ts',files:['lib']};
  for (const entry of ['server.js','src/server.ts']) {
    assert.equal(classify({},[entry]).role,'service');
    const result=classify(api,['index.js',entry]);
    assert.equal(result.role,'mixed');
    assert.equal(result.suppressManaged,false);
  }
  const cli={main:'app.js',bin:{tool:'bin/tool.js'}};
  assert.equal(classify({bin:'tool.js'},['index.js']).role,'cli');
  assert.equal(classify(cli,['app.js']).suppressManaged,true);
  for (const manifest of [{...cli,...runtime,scripts:{start:'node app.js'}},
    {...api,scripts:{dev:'node index.js'}},{...api,scripts:{'start:prod':'node dist/main.js'}}]) {
    const result=classify(manifest,[manifest.main],['Express']);
    assert.equal(result.suppressManaged,false);
    assert.equal(result.role,'mixed');
  }
});

test('watching a library build is not a server launcher',()=>{
  assert.equal(classify({exports:'./index.js',types:'index.d.ts',scripts:{dev:'tsc --watch'}},['index.js']).role,'library');
});

test('frontend tooling alone does not imply an API relationship',()=>{
  for (const label of ['React','Vite','Next.js','TanStack Start','Vue']) {
    const frameworks=[label,'Express'];
    const result=classify({devDependencies:{express:'1'}},['src/main.ts'],frameworks);
    assert.equal(result.role,'frontend');
    assert.equal(result.suppressManaged,true);
    assert.equal(classify(runtime,['src/main.ts'],frameworks).role,'frontend');
    assert.equal(classify(runtime,['server.js'],frameworks).suppressManaged,false);
  }
});

test('review build and launcher hints without disclosing metadata or commands',()=>{
  for (const [scripts,frameworks] of [[{},['NestJS']],[{build:'tsc -p private-value'},[]],
    [{dev:'tsx watch private-value'},[]],[{start:'npx nx serve private-value'},[]],
    [{start:'node ./dist/private-value.js'},[]]]) {
    const result=projectRole({scripts,name:'private-value'},['src/main.ts'],frameworks,'private-value');
    assert.equal(result.buildReview,true);
    assert.match(result.notes.join(' '),/build/);
    assert.doesNotMatch(JSON.stringify(result),/private-value|npx|watch|tsc -p/);
  }
  assert.equal(classify({scripts:{test:'tsx test.ts'}},['src/server.ts']).buildReview,false);
});

test('workspace metadata alone is distinct from a runnable root',()=>{
  const manifest={workspaces:{packages:['apps/*']}};
  assert.equal(classify(manifest).role,'workspace');
  assert.equal(classify(manifest,['server.js']).role,'service');
  assert.equal(classify({}).role,'unknown');
});
