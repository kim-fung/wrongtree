// Exercise the real SDK in a separate lab without adding it to the CLI.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readStored, saveStored } from '../dist/receipt-store.js';

assert(process.argv[2],'Usage: node scripts/check-mcp.mjs PATH_TO_SDK_LAB');
const local=createRequire(resolve(process.argv[2],'package.json'));
const { Client }=local('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport }=local('@modelcontextprotocol/sdk/client/stdio.js');
const cli=fileURLToPath(new URL('../dist/cli.js',import.meta.url));
const cwd=mkdtempSync(join(tmpdir(),'wt-mcp-'));
const env={PATH:process.env.PATH,HOME:cwd,USERPROFILE:cwd,TEMP:cwd,TMP:cwd,TMPDIR:cwd,
  GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(cwd,'empty')};
if (process.platform==='win32') Object.assign(env,{SystemRoot:process.env.SystemRoot,PATHEXT:process.env.PATHEXT});
const put=(name,value)=>writeFileSync(join(cwd,name),value);
const git=(...args)=>execFileSync('git',['-c','user.name=Fixture','-c','user.email=test@example.invalid','-c','core.autocrlf=false',...args],{cwd,env,encoding:'utf8'}).trim();
const client=new Client({name:'evidence-consumer',version:'1'});
try {
  git('init','-q','--template=');
  put('trap.cjs',`require('fs').writeFileSync('executed','unexpected')`);
  put('wrongtree.json',JSON.stringify({services:{api:{entry:'trap.cjs',port:4100}},
    checks:{example:{services:['api'],command:['node','trap.cjs','private-argument'],existing:{intervalMs:1}}}}));
  // Fail the fixture if the server attempts to listen or initiate a connection.
  put('guard.cjs',`const net=require('node:net');
    net.Server.prototype.listen=net.Socket.prototype.connect=function(){require('node:fs').writeFileSync('network','unexpected');throw Error('network')};`);
  git('add','.');git('commit','-qm','demo');
  const producer=()=>{
    // No configured identity endpoint: check must save UNKNOWN without probing a port.
    try { execFileSync(process.execPath,[cli,'check','example','--agent','--save'],{cwd,env,encoding:'utf8'}); }
    catch (error) {
      assert.equal(error.status,22,error.stdout);
      const result=JSON.parse(error.stdout);
      assert.equal(result.agent.claim,'NONE');
      assert.equal(result.receipt.saved,true);
      return result.receipt.id;
    }
    assert.fail('An unconfigured marker cannot verify identity.');
  };
  const first=producer();
  await client.connect(new StdioClientTransport({command:process.execPath,cwd,env,
    args:['--require',join(cwd,'guard.cjs'),cli,'mcp']}));
  const {tools}=await client.listTools();
  assert.deepEqual(tools.map(t=>t.name).sort(),['wrongtree_compare','wrongtree_history','wrongtree_inspect','wrongtree_list','wrongtree_recheck']);
  assert(tools.every(t=>t.annotations.readOnlyHint));
  const call=async (name,args={})=>{
    const reply=await client.callTool({name:`wrongtree_${name}`,arguments:args});
    assert(!reply.isError,JSON.stringify(reply.content));
    const text=reply.content[0].text;
    assert.doesNotMatch(text,/private-argument|trap\.cjs|wt-mcp-/);
    const result=JSON.parse(text);
    assert.equal(result.verified,false);
    return result;
  };
  assert.deepEqual((await call('list')).checks,['example']);
  assert.equal((await call('inspect',{id:first})).receipt.exitCode,22);
  assert.equal((await call('recheck',{id:first})).freshness,'UNCHANGED');
  const second=producer();
  assert.equal((await call('history')).receipts.length,2);
  assert.equal((await call('compare',{from:first,to:second})).sameCheck,true);
  put('trap.cjs','// changed');
  assert.equal((await call('recheck',{id:first})).freshness,'STALE');
  for (const [name,args] of [['wrongtree_run',{}],['wrongtree_history',{directory:'..'}]]) {
    await assert.rejects(client.callTool({name,arguments:args}));
  }
  assert.equal(git('status','--porcelain'),'M trap.cjs');
  const original=readStored(cwd,first);
  const inconsistent=saveStored(cwd,{...original.data,exitCode:0,verdict:'MATCH'});
  const refused=await client.callTool({name:'wrongtree_inspect',arguments:{id:inconsistent.id}});
  assert.equal(refused.isError,true);
  assert.doesNotMatch(JSON.stringify(refused.content),/private-argument|trap\.cjs|wt-mcp-|MATCH/);
  assert.equal((await call('inspect',{id:first})).receipt.exitCode,22);
  console.log('SDK: contradictory outcome refused, genuine incomplete receipt preserved.');
  rmSync(join(cwd,'wrongtree.json'));
  assert.equal((await client.callTool({name:'wrongtree_history',arguments:{}})).isError,true);
  assert(!existsSync(join(cwd,'executed')) && !existsSync(join(cwd,'network')));
  console.log('SDK: five read-only tools, two producer receipts, unchanged → stale, project isolation and denied actions passed.');
} finally {
  try { await client.close(); } finally { rmSync(cwd,{recursive:true,force:true,maxRetries:4}); }
}
