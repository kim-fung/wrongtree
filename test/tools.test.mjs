import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch, localTool } from '../dist/process.js';

test('installed tools run with Node and literal arguments, including from workspace children', async t=>{
  const root=mkdtempSync(join(tmpdir(),'wt tool '));
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:4}));
  const cwd=join(root,'apps','api');
  mkdirSync(cwd,{recursive:true});
  mkdirSync(join(root,'.git'));
  const args=['one two','a&b','$(no-shell)','--json'];
  for (const [tool,entry] of [['jest','bin/jest.js'],['vitest','vitest.mjs'],['pnpm','bin/pnpm.cjs'],['yarn','bin/yarn.js']]) {
    const folder=join(root,'node_modules',tool);
    mkdirSync(join(folder,'bin'),{recursive:true});
    writeFileSync(join(folder,entry),`import('node:fs').then(fs=>fs.writeFileSync('${tool}.json',JSON.stringify(process.argv.slice(2))))`);
    const child=launch([tool,...args],cwd,process.env,true);
    assert.equal(await child.finished,0);
    assert.deepEqual(JSON.parse(readFileSync(join(cwd,tool+'.json'),'utf8')),args);
  }
  writeFileSync(join(cwd,'.git'),'gitdir: linked');
  assert.equal(localTool('vitest',cwd),undefined);
  assert.equal(localTool('toString',cwd),undefined);
  assert.equal(localTool('../jest',cwd),undefined);
});
