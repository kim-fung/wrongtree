import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { candidateRevision, checkContents, checkManifest, openGates, readTar } from '../scripts/private-candidate.mjs';

test('packaging cannot clear independent readiness gates',()=>{
  for (const gate of [/hosted ci/i,/native macos/i,/windows source/i,/agent host/i,/earlier package/i,/owner review/i,/publication approval/i]) {
    assert(openGates.some(text=>gate.test(text)),String(gate));
  }
});

function tar(entries) {
  const blocks = entries.flatMap(({ name, text = '', type = '0' }) => {
    const header = Buffer.alloc(512);
    header.write(name, 0);
    header.write('0000755\0', 100);
    header.write(text.length.toString(8).padStart(11, '0') + '\0', 124);
    header.write('        ', 148);
    header.write(type, 156);
    header.write('ustar\x0000', 257);
    header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148);
    const body = Buffer.alloc(Math.ceil(text.length / 512) * 512);
    body.write(text);
    return [header, body];
  });
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}

const manifest = {
  name: 'wrongtree', version: '0.1.0-dev.0', private: true, license: 'MIT',
  bin: { wrongtree: 'dist/cli.js' }, exports: { './artifact': { import: './dist/artifact.js' } },
};

function checkout(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'wrongtree-revision-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 4 }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)));
  const run = (command, ...args) => execFileSync(command, args, {
    cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const git = (...args) => run('git', '-c', 'core.hooksPath=.git/no-hooks', '-c', 'commit.gpgSign=false',
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args);
  const write = (name, data) => {
    mkdirSync(dirname(join(cwd, name)), { recursive: true });
    writeFileSync(join(cwd, name), data);
  };
  git('init', '--quiet', '--template=');
  git('config', '--local', 'core.autocrlf', 'false');
  const source = { ...manifest, files: ['dist', 'docs/public.md', 'examples/app'] };
  write('package.json', JSON.stringify(source));
  write('scripts/private-candidate.mjs', readFileSync(new URL('../scripts/private-candidate.mjs', import.meta.url)));
  return { cwd, git, write, source, cli: () => run(process.execPath, 'scripts/private-candidate.mjs', '--strict', '--json') };
}

test('strict JSON fails before building when HEAD is absent or inputs are dirty', t => {
  const { git, write, cli } = checkout(t);
  write('package.json', readFileSync(new URL('../package.json', import.meta.url)));
  const fails = pattern => assert.throws(cli, error => {
    assert.equal(error.status, 1);
    assert.equal(error.stdout, '');
    assert.match(error.stderr, pattern);
    return true;
  });
  fails(/Cannot identify candidate revision.*committed HEAD/);
  git('add', '--', 'package.json', 'scripts/private-candidate.mjs');
  git('commit', '-qm', 'fixture');
  write('package-lock.json', '{}');
  fails(/clean inputs.*package-lock\.json/);
});

for (const flag of ['assume-unchanged','skip-worktree']) {
  test(`strict revision refuses files hidden by ${flag}`, t => {
    const { cwd, git, write, source } = checkout(t);
    write('src/app.ts', 'original\n');
    git('add', '--', 'package.json', 'src/app.ts', 'scripts/private-candidate.mjs');
    git('commit', '-qm', 'fixture');
    git('update-index', `--${flag}`, '--', 'src/app.ts');
    write('src/app.ts', 'hidden edit\n');
    assert.equal(git('status', '--porcelain', '--', 'src/app.ts').trim(), '');
    assert.throws(() => candidateRevision(cwd, source, true), /index.*src\/app\.ts/);
  });
}

test('strict revision covers staged, unstaged, untracked and ignored public inputs only', t => {
  const { cwd, git, write, source } = checkout(t);
  const paths = ['src/app.ts', 'package-lock.json', 'tsconfig.json', 'README.md', 'LICENSE', 'docs/public.md',
    'examples/app/file.js', 'scripts/check-package.mjs', 'scripts/private-candidate.mjs', 'test/check.test.mjs'];
  for (const path of paths) write(path, 'original\n');
  write('.gitignore', 'dist/\nexamples/app/ignored.js\n');
  git('add', '--', '.gitignore', 'package.json', ...paths);
  git('commit', '-qm', 'fixture');
  for (const path of ['dist/app.js', 'docs/private-release.md', 'scripts/sandbox/local.py', '.planning/notes.md']) write(path, 'local');
  const revision = strict => candidateRevision(cwd, source, strict);
  assert.deepEqual(revision(true), { commit: git('rev-parse', 'HEAD').trim(), uncommitted: 0 });
  for (const path of paths) {
    write(path, 'changed\n');
    if (path === 'tsconfig.json') git('add', '--', path);
  }
  assert.equal(revision(false).uncommitted, paths.length);
  assert.throws(() => revision(true), error => paths.every(path => error.message.includes(path)));
  git('add', '--', ...paths);
  git('commit', '-qm', 'updated fixture');
  write('examples/app/ignored.js', 'ignored');
  assert.throws(() => revision(true), /ignored\.js/);
});

function contents(extra = {}) {
  return new Map(Object.entries({
    'package.json': JSON.stringify(manifest), LICENSE: 'MIT License\n',
    'dist/cli.js': '#!/usr/bin/env node\n', 'dist/artifact.js': '', ...extra,
  }).map(([name, text]) => [name, { bytes: Buffer.from(text), mode: 0o755 }]));
}

test('candidate archives accept only unique regular files inside the package', () => {
  const files = readTar(gzipSync(tar([{ name: 'package/a.txt', text: 'one' }, { name: 'package/b/c.txt', text: 'two' }])));
  assert.deepEqual([...files].map(([name, file]) => [name, file.bytes.toString()]), [['a.txt', 'one'], ['b/c.txt', 'two']]);
  for (const [entries, message] of [
    [[{ name: 'package/../escape' }], /Unsafe archive path/],
    [[{ name: 'package/C:/escape' }], /Unsafe archive path/],
    [[{ name: 'package/a\\b' }], /Unsafe archive path/],
    [[{ name: 'other/file' }], /outside package/],
    [[{ name: 'package/link', type: '2' }], /only regular files/],
    [[{ name: 'package/a' }, { name: 'package/A' }], /Duplicate archive path/],
  ]) assert.throws(() => readTar(gzipSync(tar(entries))), message);
  const damaged = tar([{ name: 'package/a' }]);
  damaged[8] ^= 1;
  assert.throws(() => readTar(gzipSync(damaged)), /checksum/);
  assert.throws(() => readTar(gzipSync(tar([{ name: 'package/a', text: 'x' }]).subarray(0, 512))), /Truncated/);
});

test('candidate stays private without runtime dependencies or lifecycle hooks', () => {
  checkManifest(manifest);
  for (const change of [{ private: false }, { version: '1.0.0' }, { license: 'ISC' }, { dependencies: { other: '1' } },
    { scripts: { prepare: 'node x' } }, { publishConfig: { access: 'public' } }]) {
    assert.throws(() => checkManifest({ ...manifest, ...change }));
  }
});

test('candidate contents reject private files, credentials and missing entry points', () => {
  checkContents(contents());
  for (const name of ['docs/.env.local', '.npmrc', 'integrations/python/__pycache__/x.pyc', 'docs/signing.key']) {
    assert.throws(() => checkContents(contents({ [name]: 'x' })), /Must not ship/);
  }
  assert.throws(() => checkContents(contents({ 'docs/a.md': ['npm', 'a'.repeat(36)].join('_') })), /may contain a credential/);
  checkContents(contents({ 'docs/a.md': '[license](../LICENSE)\n```html\n<script src="/app.js"></script>\n```\n' }));
  assert.throws(() => checkContents(contents({ 'docs/a.md': '[script](../scripts/a.mjs)' })), /docs\/a\.md -> \.\.\/scripts\/a\.mjs/);
  const incomplete = contents();
  incomplete.delete('dist/artifact.js');
  assert.throws(() => checkContents(incomplete), /Missing entry point/);
});
