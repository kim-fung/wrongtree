import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { settleFixture } from './settle.mjs';

test('existing starter: untracked config yields 21, reviewed config at new HEAD matches, wrong service yields 20', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'wrongtree-starter-'));
  const env = {...process.env, HOME:cwd, USERPROFILE:cwd, GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:join(cwd,'empty')};
  const git = (...args) => execFileSync('git', ['-c','user.name=Fixture','-c','user.email=test@example.invalid',...args],
    {cwd,env,encoding:'utf8',stdio:'pipe'}).trim();
  async function run(expected,...args) {
    const child = spawn(process.execPath,[resolve('dist/cli.js'),...args,'--json'],{cwd,env,timeout:30000});
    let out='', err='';
    child.stdout.on('data',chunk=>out+=chunk);
    child.stderr.on('data',chunk=>err+=chunk);
    const [code] = await once(child,'close');
    assert.equal(code,expected,out+err);
    return JSON.parse(out);
  }
  const marker = {service:'api',build:'orders-12',instance:'first'};
  const server = createServer((req,res) => {
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify(marker));
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(done=>server.close(done));
    rmSync(cwd,{recursive:true,force:true,maxRetries:4});
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  git('init','-q','--template=');
  git('commit','--allow-empty','-qm','base');
  marker.revision = git('rev-parse','HEAD');
  const init = ['init','--template','existing','--set','apiBuild=orders-12','--set',`apiPort=${server.address().port}`];
  for (const result of [await run(0,...init,'--dry-run'),await run(0,...init)]) {
    const notes = result.notes.join(' ');
    assert.match(notes,/whole worktree.*untracked wrongtree\.json.*exit 21/);
    assert.match(notes,/api key under services.*checks\.default\.services/);
  }
  assert.equal(git('status','--short'),'?? wrongtree.json');
  settleFixture(cwd);
  const dirty = (await run(21,'check')).services[0];
  assert.equal(dirty.source,'DIRTY');
  assert.equal(dirty.identity,'MATCH');
  assert.match(dirty.advice.join(' '),/untracked wrongtree\.json/);

  const file = join(cwd,'wrongtree.json');
  const config = JSON.parse(readFileSync(file,'utf8'));
  config.services.orders = config.services.api;
  delete config.services.api;
  config.checks.default.services = ['orders'];
  writeFileSync(file,JSON.stringify(config));
  git('add','wrongtree.json');
  git('commit','-qm','reviewed starter');
  assert.equal(git('status','--short'),'');
  Object.assign(marker,{service:'orders',revision:git('rev-parse','HEAD'),instance:'second'});
  settleFixture(cwd);
  const clean = await run(0,'check');
  assert.equal(clean.verdict,'MATCH');
  assert.equal(clean.services[0].source,'CLEAN');
  marker.service = 'other';
  const mismatch = (await run(20,'check')).services[0];
  assert.equal(mismatch.identity,'DIFFERENT');
  assert.match(mismatch.advice.join(' '),/port and marker path.*key under services.*services list/);
});
