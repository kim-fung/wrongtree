import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { confirmPublicRevision, destination, previewManifest, previewReadme, verifyPreview } from '../scripts/preview-package.mjs';
import { checkDistributionFiles, checkManifest } from '../scripts/private-candidate.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const source = JSON.parse(readFileSync(join(root, 'package.json')));

test('only the audit manifest becomes 0.2.1; source and lock stay private development inputs', () => {
  const original = readFileSync(join(root, 'package.json'));
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json')));
  const manifest = previewManifest(source);
  assert.deepEqual(source, JSON.parse(original));
  assert.equal(lock.version, source.version);
  assert.equal(lock.packages[''].version, source.version);
  checkManifest(source);
  assert.throws(() => checkManifest(manifest), /private/);
  const expected = JSON.parse(original);
  for (const name of ['private', 'scripts', 'devDependencies']) delete expected[name];
  assert.deepEqual(manifest, { ...expected, version: '0.2.1',
    repository: { type: 'git', url: 'git+https://github.com/kim-fung/wrongtree.git' },
    bugs: { url: 'https://github.com/kim-fung/wrongtree/issues' }, homepage: 'https://kim-fung.github.io/wrongtree/',
    keywords: ['testing', 'git-worktree', 'coding-agents', 'developer-tools', 'localhost', 'cli'] });
});

test('the packaged README shows its images outside GitHub and changes nothing else', () => {
  const original = readFileSync(join(root, 'README.md'), 'utf8');
  const packaged = previewReadme(Buffer.from(original)).toString();
  const address = 'https://raw.githubusercontent.com/kim-fung/wrongtree/v0.2.1/';
  assert(packaged.includes(`srcset="${address}assets/demo-dark.svg#play"`));
  assert.equal(packaged.replaceAll(address, ''), original);
  assert.throws(() => previewReadme(Buffer.from('<img src="../other.svg">')), /absolute/);
  const file = text => ({ mode: 0o644, bytes: Buffer.from(text) });
  const files = new Map([['package.json', file(JSON.stringify(source))], ['README.md', file(original)]]);
  const manifest = file(JSON.stringify(previewManifest(source), null, 2) + '\n');
  verifyPreview(files, new Map([['package.json', manifest], ['README.md', file(packaged)]]));
  assert.throws(() => verifyPreview(files, new Map([['package.json', manifest], ['README.md', file(packaged + 'x')]])), /README/);
});

test('preview refuses unverified, unsafe or newly introduced source metadata', () => {
  assert.throws(()=>previewManifest({...source,files:[...source.files,'docs/preview-release.md']}),/Unreviewed/);
  assert.throws(()=>checkDistributionFiles(['integrations/notes.md']),/Unreviewed/);
  for (const change of [{ private: false }, { version: '0.3.0-dev.0' }, { version: '0.2.0-dev.0' }, { version: '0.2.1' },
    { publishConfig: {} }, { scripts: { prepack: 'unexpected' } }, { dependencies: { extra: '*' } }, { workspaces: [] }]) {
    assert.throws(() => previewManifest({ ...source, ...change }));
  }
});

test('retained preview requires the reviewed commit, local HEAD and public main to agree',()=>{
  const commit='a'.repeat(40), other='b'.repeat(40);
  const ref=`${commit}\trefs/heads/main\n`;
  confirmPublicRevision(commit,commit,ref);
  assert.throws(()=>confirmPublicRevision(commit,other,ref),/Checkout differs/);
  assert.throws(()=>confirmPublicRevision(other,other,ref),/Public main differs/);
  assert.throws(()=>confirmPublicRevision(commit,commit,ref.replace('main','test')),/Public main differs/);
});

test('the audit tar must preserve every path, mode and byte except the exact distribution manifest', () => {
  const entry = (text, mode = 0o644) => ({ mode, bytes: Buffer.from(text) });
  const original = new Map([['package.json', entry(JSON.stringify(source))], ['dist/cli.js', entry('cli', 0o755)]]);
  const manifest = previewManifest(source);
  const staged = new Map(original).set('package.json', entry(JSON.stringify(manifest, null, 2) + '\n'));
  verifyPreview(original, staged);
  for (const change of [{ version: source.version }, { private: false }, { scripts: {} }, { publishConfig: {} },
    { devDependencies: {} }, { exports: {} }]) {
    const edited = entry(JSON.stringify({ ...manifest, ...change }, null, 2) + '\n');
    assert.throws(() => verifyPreview(original, new Map(staged).set('package.json', edited)), /package.json/);
  }
  assert.throws(() => verifyPreview(original, new Map(staged).set('dist/cli.js', entry('cli'))), /Mode/);
  assert.throws(() => verifyPreview(original, new Map(staged).set('dist/cli.js', entry('edited', 0o755))), /cli.js/);
  assert.throws(() => verifyPreview(original, new Map(staged).set('extra', entry(''))), /list/);
  staged.delete('dist/cli.js');
  assert.throws(() => verifyPreview(original, staged), /list/);
});

test('CLI rejects release flags, checkout destinations and overwrites before building', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wrongtree-output-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  writeFileSync(join(dir, 'inventory.json'), 'keep');
  const run = (...args) => execFileSync(process.execPath, [join(root, 'scripts/preview-package.mjs'), ...args],
    { cwd: dir, stdio: 'pipe', encoding: 'utf8' });
  assert.throws(() => run('--publish'), /Usage/);
  assert.throws(() => run('--out', join(dir,'new')), /Usage/);
  assert.throws(() => run('--out', join(root, 'preview'), '--public-commit', 'a'.repeat(40)), /outside/);
  assert.throws(() => run('--out', dir, '--public-commit', 'a'.repeat(40)), /already exist/);
  assert(destination(join(dir, 'new')).endsWith('new'));
  assert.deepEqual(readdirSync(dir), ['inventory.json']);
  assert.equal(readFileSync(join(dir, 'inventory.json'), 'utf8'), 'keep');
});
