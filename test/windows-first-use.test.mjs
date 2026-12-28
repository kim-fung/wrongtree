import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { serviceCommand } from '../dist/runtime.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const server = `import assert from 'node:assert/strict';
  import { createServer } from 'node:http';
  import { fileURLToPath } from 'node:url';
  assert.equal(process.env.WRONGTREE_ENTRY, fileURLToPath(import.meta.url));
  assert.equal(process.env.WRONGTREE_ROOT, process.cwd());
  createServer((req, res) => res.end('80')).listen(Number(process.env.PORT), '127.0.0.1');`;

for (const [entry, runtime, exit] of [['server.mjs', 'MATCH', 0], ['../sibling/server.mjs', 'DIFFERENT', 20]]) {
  test(`Windows first use: ${entry} at the same commit gives PASS ${runtime}`, {
    skip: process.platform !== 'win32',
  }, async t => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'wt first use ')));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
    const cwd = join(dir, 'project');
    mkdirSync(cwd);
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(path|pathext|systemroot|windir|comspec)$/i.test(key))),
      TEMP: dir, TMP: dir, TMPDIR: dir, HOME: dir, USERPROFILE: dir,
      GIT_CONFIG_GLOBAL: join(dir, 'empty-config'), GIT_CONFIG_NOSYSTEM: '1',
    };
    const git = (...args) => execFileSync('git', args, { cwd, env, stdio: 'pipe' });
    git('init', '-q', '--template=');
    writeFileSync(join(cwd, 'server.mjs'), server);
    git('add', 'server.mjs');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
    git('worktree', 'add', '-q', '--detach', '../sibling', 'HEAD');

    const socket = createServer().listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const { port } = socket.address();
    await new Promise(resolve => socket.close(resolve));
    writeFileSync(join(cwd, 'client.mjs'), `import assert from 'node:assert/strict';
      const response = await fetch('http://127.0.0.1:${port}/price');
      assert.equal(await response.text(), '80');`);
    writeFileSync(join(cwd, 'wrongtree.json'), JSON.stringify({
      services: { api: { entry, port } },
      checks: { price: { services: ['api'], command: ['node', 'client.mjs'] } },
    }));

    // Node expands argv[1] before the service runs. Check the raw argument at construction.
    const command = serviceCommand({ file: join(cwd, entry) }, 'observer', cwd);
    assert.equal(command.at(-1), `.\\${entry.replaceAll('/', '\\')}`);
    const result = spawnSync(process.execPath, [cli, 'run', 'price', '--json'], {
      cwd, env, encoding: 'utf8', timeout: 30000,
    });
    assert.ifError(result.error);
    const diagnostic = result.stdout + result.stderr;
    assert.equal(result.status, exit, diagnostic);
    const report = JSON.parse(result.stdout);
    assert.equal(report.exitCode, exit, diagnostic);
    assert.equal(report.test, 'PASS', diagnostic);
    assert.equal(report.requests, 1, diagnostic);
    assert.equal(report.runtime, runtime, diagnostic);
    assert.equal(report.participants[0].status, runtime, diagnostic);
    assert.equal(report.modules[0].status, runtime, diagnostic);
    assert.equal(report.source.status, 'STABLE', diagnostic);
  });
}
