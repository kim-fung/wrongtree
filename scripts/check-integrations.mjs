import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const skill = join(root, 'integrations/wrongtree');
const guide = readFileSync(join(root, 'docs/agents.md'), 'utf8');
const temp = mkdtempSync(join(resolve(process.argv[2] ?? tmpdir()), 'wrongtree-integrations-'));
const env = {
  PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PATHEXT: process.env.PATHEXT,
  HOME: temp, USERPROFILE: temp, TEMP: temp, TMP: temp, TMPDIR: temp,
  GIT_CONFIG_GLOBAL: join(temp, 'empty'), GIT_CONFIG_NOSYSTEM: '1',
};

function stage(project, folder, client) {
  const plan=cli(project,0,'agent',client);
  assert.equal(plan.status,'preview');
  assert.equal(cli(project,0,'agent',client,'--write').status,'installed');
  assert.equal(cli(project,0,'agent',client,'--write').status,'unchanged');
  if (client==='cursor') {
    const rule='.cursor/rules/wrongtree.mdc';
    assert.ok(guide.includes(`\`${rule}\``));
    const text=readFileSync(join(project,rule),'utf8');
    assert.equal(text,readFileSync(join(root,'integrations/cursor/wrongtree.mdc'),'utf8'));
    assert.match(text,/^alwaysApply: false$/m);
    assert.match(text,/--agent/);
    console.log(`Staged: ${rule}`);
    return;
  }
  const path = `${folder}/skills/wrongtree`;
  assert.ok(guide.includes(`\`${path}/SKILL.md\``), `Missing documented path: ${path}`);
  const dest = join(project, path);
  if (folder === '.agents') {
    const policy = readFileSync(join(dest, 'agents/openai.yaml'), 'utf8');
    assert.match(policy, /^policy:\r?\n +allow_implicit_invocation: false\s*$/);
  }
  const text = readFileSync(join(dest, 'SKILL.md'), 'utf8');
  assert.equal(text, readFileSync(join(skill, 'SKILL.md'), 'utf8'));
  const header = text.replaceAll('\r\n', '\n').match(/^---\n([\s\S]+?)\n---\n/)?.[1];
  assert.match(header, /^name: wrongtree$/m);
  assert.match(header, /^description: \S/m);
  assert.match(header, /^disable-model-invocation: true$/m);
  for (const args of ['list', 'doctor NAME', 'run NAME']) {
    assert.ok(text.includes(`node CLI ${args} --json`), `Missing skill step: ${args}`);
  }
  console.log(`Staged: ${path}/SKILL.md${folder === '.agents' ? ' + agents/openai.yaml' : ''}`);
}

async function preparePorts(cwd) {
  const sockets = [createServer(), createServer()];
  try {
    for (const socket of sockets) {
      socket.listen(0, '127.0.0.1');
      await once(socket, 'listening');
    }
    const [api, web] = sockets.map(socket => socket.address().port);
    for (const file of ['wrongtree.json', 'web.mjs', 'checkout.mjs']) {
      const path = join(cwd, file);
      const text = readFileSync(path, 'utf8');
      writeFileSync(path, text.replace(/1847[12]/g, port => String(port === '18471' ? api : web)));
    }
    return [api, web];
  } finally {
    await Promise.all(sockets.map(socket => new Promise(done => socket.close(done))));
  }
}

function cli(cwd, exit, ...args) {
  const result = spawnSync(process.execPath, [join(temp, 'dist/cli.js'), ...args, '--json'],
    { cwd, env, encoding: 'utf8', timeout: 45000 });
  assert.ifError(result.error);
  assert.equal(result.status, exit, `${args.join(' ')}: ${result.stderr}`);
  const report = JSON.parse(result.stdout);
  assert.equal(report.schemaVersion, 1);
  if (args[0] !== 'list') assert.equal(report.exitCode, result.status);
  return report;
}

function evidence(report, runtime, exit) {
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.exitCode, exit);
  assert.equal(report.test, 'PASS');
  assert.equal(report.runtime, runtime);
  assert.deepEqual(report.participants.map(p => [p.service, p.status]).sort(),
    [['api', runtime], ['web', 'MATCH']]);
}

try {
  cpSync(join(root, 'dist'), join(temp, 'dist'), { recursive: true });
  cpSync(join(root, 'integrations'), join(temp, 'integrations'), {recursive:true});
  cpSync(join(root, 'package.json'), join(temp, 'package.json'));
  for (const [client, folder, target] of [['Claude Code', '.claude','claude'], ['Codex', '.agents','codex'],
    ['OpenCode', '.opencode','opencode'],['Cursor','.cursor','cursor'],['GitHub Copilot','.github','copilot']]) {
    const project = join(temp, client);
    const cwd = join(project, 'examples/checkout');
    cpSync(join(root, 'examples/checkout'), cwd, { recursive: true });
    execFileSync('git', ['init', '-q', '--template='], { cwd: project, env });
    stage(project, folder, target);
    const ports = await preparePorts(cwd);
    assert.deepEqual(cli(cwd, 0, 'list').checks, ['checkout']);
    const doctor = cli(cwd, 0, 'doctor', 'checkout');
    assert.equal(doctor.check, 'checkout');
    assert.deepEqual(doctor.services.map(s => [s.service, s.port, s.expectedTree]).sort(),
      [['api', ports[0], true], ['web', ports[1], true]]);
    const report = cli(cwd, 0, 'run', 'checkout','--agent');
    assert.equal(report.agent.claim,'OBSERVED_RUN');
    evidence(report, 'MATCH', 0);
    assert.equal(report.check, 'checkout');
    assert.equal(report.source.status, 'STABLE');
    assert.equal(report.requests, 1);
    assert.deepEqual(report.coverage,{unobservedLoopback:0,blockedRedirects:0});
    assert.deepEqual(report.modules.map(m => [m.service,m.status,m.changed]).sort(),
      [['api','MATCH',false],['web','MATCH',false]]);
    console.log(`Live CLI (${client} fixture): list, doctor, checkout PASS MATCH STABLE, 1 request, exit 0`);
  }
  for (const [scenario, runtime, exit] of [['misrouted', 'DIFFERENT', 20], ['missing', 'UNKNOWN', 22]]) {
    const { results } = cli(temp, exit, 'demo', scenario);
    assert.equal(results.length, 1);
    assert.equal(results[0].scenario, scenario);
    evidence(results[0], runtime, exit);
    console.log(`Live CLI demo ${scenario}: PASS ${runtime}, exit ${exit}`);
  }
  console.log('Host discovery and model invocation were not exercised by this script.');
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 4 });
}
