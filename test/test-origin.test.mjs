import assert from 'node:assert/strict';
import { execFileSync,spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync,mkdirSync,mkdtempSync,rmSync,symlinkSync,writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import Module from 'node:module';
import { tmpdir } from 'node:os';
import { dirname,join,resolve } from 'node:path';
import test from 'node:test';
import { settleFixture } from './settle.mjs';

const cli=resolve('dist/cli.js');
const python=process.platform==='win32'?'python':'python3';
const refused=/another worktree of this repository.*Nothing was started/;

// Two worktrees of one repository. The API in "project" is always the right one.
async function fixture(t) {
  const base=mkdtempSync(join(tmpdir(),'wt-origin-'));
  t.after(()=>rmSync(base,{recursive:true,force:true,maxRetries:4}));
  const cwd=join(base,'project');mkdirSync(cwd);
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_|^NODE_TEST_CONTEXT$|^npm_/i.test(key)));
  Object.assign(env,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(base,'empty'),HOME:base,USERPROFILE:base});
  const git=(...args)=>execFileSync('git',['-c','core.autocrlf=false','-c','user.name=Example','-c','user.email=t@example.invalid',...args],{cwd,env,stdio:'pipe'});
  const server=createServer().listen(0,'127.0.0.1');await once(server,'listening');
  const {port}=server.address();await new Promise(done=>server.close(done));
  const put=(name,body='')=>{const file=join(cwd,name);mkdirSync(dirname(file),{recursive:true});writeFileSync(file,typeof body==='string'?body:JSON.stringify(body));};
  const url=`http://127.0.0.1:${port}/`;
  put('api.mjs',`import {createServer} from 'node:http';createServer((_,r)=>r.end('80')).listen(+process.env.PORT,'127.0.0.1')`);
  put('helper.mjs','export const price="80"');
  put('helper.cjs','module.exports={price:"80"}');
  put('helper.py','price=b"80"');
  put('tests/price.mjs',`if(await(await fetch('${url}')).text()!=='80') throw Error()`);
  git('init','-q','--template=');git('add','.');git('commit','-qm','app');git('worktree','add','-q','--detach','../other');
  const check=(command,service={},inputs=[])=>{
    put('wrongtree.json',{services:{api:{entry:'api.mjs',port,...service}},checks:{default:{services:['api'],command,inputs}}});settleFixture(cwd);
  };
  const run=(args,code=0)=>{
    const r=spawnSync(process.execPath,[cli,...args],{cwd,env,encoding:'utf8',timeout:60000});
    assert.ifError(r.error);assert.equal(r.status,code,r.stdout+r.stderr);
    assert(!r.stdout.includes(base));
    return code===2?r.stderr:args.includes('--json')||args.includes('--agent')?JSON.parse(r.stdout):r.stdout;
  };
  return {base,cwd,git,put,check,run,url};
}

test('package scripts that reach another worktree are refused before anything starts',async t=>{
  const {cwd,git,put,check,run}=await fixture(t);
  git('worktree','add','-q','--detach','../other tree');
  put('web/package.json',{scripts:{test:'node ../tests/price.mjs',other:'node ../../other/tests/price.mjs'}});
  put('ran.mjs',"import {writeFileSync} from 'node:fs';writeFileSync('ran','')");
  for (const [command,scripts] of [
    [['npm','test'],{test:'node ../other/tests/price.mjs'}],
    [['npm','t'],{pretest:'node ran.mjs && node ../other/tests/price.mjs',test:'node tests/price.mjs'}],
    [['npm','run','check','--','--quiet'],{check:'cross-env CI=1 npm run unit',unit:'jest --rootDir="../other"'}],
    [['npm','--silent','run','check'],{check:'cd ../other && node tests/price.mjs'}],
    [['npm','test'],{test:'cd tests && node ../../other/tests/price.mjs'}],
    [['npm','test'],{test:'concurrently "npm:lint" "npm run unit"',lint:'eslint .',unit:"vitest --root '../other'"}],
    [['npm','--prefix','web','run','other'],{}],
    [['pnpm','unit'],{unit:'node ../other/tests/price.mjs'}],
    [['yarn','run','unit'],{unit:'node ../other/tests/*.mjs'}],
    [['node','--run','unit'],{unit:'node ../other/tests/price.mjs'}],
    [['npm','test'],{test:"node ../'other tree'/tests/\"price\".mjs"}],
    [['npm','test'],{test:'node ../other\\ tree/tests/price.mjs'}],
    [['npm','test'],{test:'echo "../other/a" && node ../other/tests/price.mjs'}],
  ]) {
    put('package.json',{scripts});check(command);
    const text=run(['run','default','--agent'],2);
    assert.match(text,refused,JSON.stringify([command,scripts]));assert.match(text,/"A package script/);assert.doesNotMatch(text,/price|other\/|rootDir/);
    run(['doctor'],2);
  }
  assert(!existsSync(join(cwd,'ran')));
});

test('ordinary package scripts still earn a verified result',async t=>{
  const {base,cwd,put,check,run}=await fixture(t);
  writeFileSync(join(base,'other','.env'),'A=1');
  mkdirSync(join(base,'other/node_modules/tool'),{recursive:true});writeFileSync(join(base,'other/node_modules/tool/cli.mjs'),'');
  symlinkSync(join(base,'other/node_modules'),join(cwd,'node_modules'),'junction');
  writeFileSync(join(base,'other','common.env'),'A=1');
  put('package.json',{scripts:{pretest:'node --env-file=../other/common.env node_modules/tool/cli.mjs ../other/.env',test:"echo ../other/tests && printf '%s' '../other/tests/price.mjs' && node tests/price.mjs",loop:'npm run loop'}});
  check(['npm','test']);
  const result=run(['run','default','--agent']);
  assert.equal(result.agent.claim,'OBSERVED_RUN');assert(!('testCode' in result));
  check(['npm','run','loop']);assert.match(run(['doctor']),/expected tree/);
  check(['npm','run','missing']);assert.match(run(['doctor']),/expected tree/);
});

test('test code loaded from another worktree cannot be verified, even through imports',async t=>{
  const {base,cwd,put,check,run,url}=await fixture(t);
  const fetchPrice=`if(await(await fetch('${url}')).text()!==price) throw Error()`;
  put('tests/local.mjs',`import {price} from '../helper.mjs';${fetchPrice}`);
  put('tests/required.cjs',`const {price}=require('../../other/helper.cjs');(async()=>{${fetchPrice}})()`);
  put('tests/child.mjs',`import {spawnSync} from 'node:child_process';import {fileURLToPath} from 'node:url';${fetchPrice.replace('price)',"'80')")};process.exitCode=spawnSync(process.execPath,[fileURLToPath(new URL('../../other/tests/price.mjs',import.meta.url))],{stdio:'inherit'}).status`);
  // Jest and Vitest read a file, then compile it under its own name.
  put('tests/compiled.cjs',`const fs=require('node:fs'),vm=require('node:vm');const filename=require('node:path').resolve(__dirname,'../../other/helper.cjs');
const module_={};new vm.Script('(function(module){'+fs.readFileSync(filename,'utf8')+'})',{filename}).runInThisContext()(module_);const {price}=module_.exports;(async()=>{${fetchPrice}})()`);
  const cases=['tests/required.cjs','tests/child.mjs','tests/compiled.cjs'];
  if (Module.registerHooks) {
    put('tests/imported.mjs',`import {price} from '../../other/helper.mjs';${fetchPrice}`);
    put('tests/dynamic.mjs',`const {price}=await import('../../other/helper.mjs');${fetchPrice}`);
    cases.push('tests/imported.mjs','tests/dynamic.mjs');
  }
  for (const file of cases) {
    check(['node',file]);
    const result=run(['run','default','--agent','--save'],20);
    assert.equal(result.test,'PASS');assert.equal(result.testCode,'DIFFERENT');assert.equal(result.runtime,'DIFFERENT');
    assert(result.participants.every(p=>p.status==='MATCH') && result.modules.every(m=>m.status==='MATCH'));
    assert.equal(result.agent.claim,'NONE');assert.deepEqual(result.agent.remediation.map(r=>r.code),['WRONG_TEST']);
    const saved=run(['inspect',result.receipt.id,'--json']).receipt;
    assert.equal(saved.facts.testCode,'DIFFERENT');assert.equal(saved.exitCode,20);
  }
  assert.match(run(['run'],20),/Test code: DIFFERENT[\s\S]*loaded code from another worktree/);
  put('package.json',{scripts:{test:'node tests/required.cjs'}});check(['npm','test']);
  assert.equal(run(['run','--json'],20).testCode,'DIFFERENT');
  check(['node','--test','tests/local.mjs']);
  assert.equal(run(['run','default','--agent']).agent.claim,'OBSERVED_RUN');
  put('tests/reads.cjs',`require('node:fs').readFileSync(require('node:path').resolve(__dirname,'../../other/helper.cjs'));const price='80';(async()=>{${fetchPrice}})()`);
  check(['node','tests/reads.cjs']);assert.equal(run(['run','--json']).exitCode,0);
  // Loading JSON is the same as reading it.
  put('../other/price.json','"80"');put('tests/json.cjs',`const price=require('../../other/price.json');(async()=>{${fetchPrice}})()`);
  put('tests/json.mjs',`import price from '../../other/price.json' with {type:'json'};${fetchPrice}`);
  for (const file of ['tests/json.cjs','tests/json.mjs']) {check(['node',file]);assert.equal(run(['run','--json']).exitCode,0);}
  // A separate test repository and a deliberately declared service checkout are not mistakes.
  mkdirSync(join(base,'e2e'));execFileSync('git',['init','-q','--template=',join(base,'e2e')]);writeFileSync(join(base,'e2e/helper.cjs'),'module.exports={price:"80"}');
  put('tests/separate.cjs',`const {price}=require('../../e2e/helper.cjs');(async()=>{${fetchPrice}})()`);
  check(['node','tests/separate.cjs']);assert.equal(run(['run','--json']).exitCode,0);
  check(['node','tests/required.cjs'],{entry:'../other/api.mjs',root:'../other'});assert.equal(run(['run','--json']).exitCode,0);
  assert(existsSync(cwd));
});

test('Python test modules from another worktree cannot be verified',async t=>{
  const {put,check,run,url}=await fixture(t);
  const client=folder=>`import sys\nsys.path.insert(0,${JSON.stringify(folder)})\nfrom helper import price\nfrom wrongtree import get\nassert get(${JSON.stringify(url)})==price\n`;
  put('app.py',"def app(environ,start):\n    start('200 OK',[])\n    return [b'80']\n");
  const service={entry:'app.py',python:{interface:'wsgi',app:'app'}};
  put('client.py',client('../other'));check([python,'client.py'],service);
  const result=run(['run','default','--agent'],20);
  assert.equal(result.testCode,'DIFFERENT');assert.equal(result.agent.claim,'NONE');
  // Code can also be run by path, in a child process, or just before an abrupt exit.
  const start=`import os,runpy,subprocess,sys,importlib.util\nfrom wrongtree import get\nassert get(${JSON.stringify(url)})==b'80'\n`;
  put('../other/direct.py',`from wrongtree import get\nassert get(${JSON.stringify(url)})==b'80'\n`);
  for (const [name,body] of Object.entries({
    runpath:"assert runpy.run_path('../other/helper.py')['price']==b'80'\n",
    loader:"s=importlib.util.spec_from_file_location('x','../other/helper.py')\nm=importlib.util.module_from_spec(s)\ns.loader.exec_module(m)\n",
    executed:"exec(compile(open('../other/helper.py').read(),'../other/helper.py','exec'))\n",
    child:"subprocess.run([sys.executable,'../other/direct.py'],check=True)\n",
    abrupt:"sys.path.insert(0,'../other')\nimport helper\nos._exit(0)\n",
  })) {
    put(`${name}.py`,start+body);check([python,`${name}.py`],service);
    assert.equal(run(['run','--json'],20).testCode,'DIFFERENT',name);
  }
  put('reads.py',start+"open('../other/helper.py').read()\nsys.path.append('../other')\nexec('1')\n");check([python,'reads.py'],service);
  assert.equal(run(['run','--json']).exitCode,0);
  put('client.py',client('.'));check([python,'client.py'],service);
  assert.equal(run(['run','default','--agent']).agent.claim,'OBSERVED_RUN');
});
