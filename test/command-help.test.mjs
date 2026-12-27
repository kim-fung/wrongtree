import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const cli = resolve('dist/cli.js');
function emptyProject(t) {
  const cwd = mkdtempSync(join(tmpdir(),'wt-help-'));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  return (status,...args)=>{
    const result = spawnSync(process.execPath,[cli,...args],{cwd,encoding:'utf8',timeout:10000});
    assert.ifError(result.error);
    assert.equal(result.status,status,`${args.join(' ')}: ${result.stderr}`);
    assert.deepEqual(readdirSync(cwd),[]);
    if (status) return result.stderr;
    assert.equal(result.stderr,'');
    return result.stdout;
  };
}

test('every command explains itself before setup, validation or execution',t=>{
  const invoke = emptyProject(t);
  const commands = ['demo','discover','containers','init','list','doctor','check','browser','run',
    'watch','completion','evidence-plan','history','inspect','compare','recheck','export','agent','mcp'];
  for (const name of commands) {
    const guide = invoke(0,name,'--help');
    assert.match(guide,new RegExp(`^Usage: wrongtree ${name}\\b`));
    assert.match(guide,/Prerequisites: .+/);
    assert.match(guide,/Options and behavior:/);
    assert.match(guide,new RegExp(`Example: wrongtree ${name}\\b`));
    assert.equal(invoke(0,name,'-h'),guide);
  }
  assert.match(invoke(0,'init','--interactive','--goal','help','-h'),/--template/);
  assert.match(invoke(0,'agent','opencode','--write','--help'),/--write/);
  assert.match(invoke(0,'check','--request','--help'),/--request ID/);
});

test('overview and command help disclose observation requests and nonzero review exits',t=>{
  const invoke = emptyProject(t);
  const overview = invoke(0,'-h');
  const watch = invoke(0,'watch','checkout','--rerun','--once','--json','--help');
  for (const text of [overview,watch]) {
    assert.match(text,/HTTP GET/);
    for (const option of ['--once','--interval MS','--debounce MS','--rerun']) assert.ok(text.includes(option));
  }
  assert.match(watch,/100 to 60000, default 1000/);
  assert.match(watch,/50 to 60000, default 500/);
  assert.match(overview,/completion .*nonzero/);
  assert.match(invoke(0,'completion','--help'),/nonzero: 2 invalid .*21 stale .*22 otherwise/);
});

test('only help before the separator belongs to WrongTree',t=>{
  const invoke = emptyProject(t);
  assert.match(invoke(0,'run','checkout','-h','--','node','--help'),/^Usage: wrongtree run/);
  for (const flag of ['--help','-h']) {
    const error = invoke(2,'run','checkout','--json','--','node',flag);
    assert.match(JSON.parse(error).error,/No wrongtree.json/);
  }
});
