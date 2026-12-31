import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkInstallation } from './check-package.mjs';
import { candidateRevision, checkManifest, digest, extract, offlineNpm, pack, readTar, validate } from './private-candidate.mjs';

const root = realpathSync.native(fileURLToPath(new URL('..', import.meta.url)));
const version = '0.2.1';
const filename = `wrongtree-${version}.tgz`;
const repository = 'https://github.com/kim-fung/wrongtree';
const homepage = 'https://kim-fung.github.io/wrongtree/';
const keywords = ['testing', 'git-worktree', 'coding-agents', 'developer-tools', 'localhost', 'cli'];
const json = value => JSON.stringify(value, null, 2) + '\n';

export function previewManifest(source) {
  checkManifest(source);
  assert.match(source.version, /^0\.2\.1-dev\.\d+$/);
  const { private: _, scripts, devDependencies, ...metadata } = source;
  assert.deepEqual(Object.keys(metadata).sort(),
    ['bin', 'description', 'engines', 'exports', 'files', 'license', 'name', 'type', 'version'], 'Review changed package metadata');
  return { ...metadata, version, repository: { type: 'git', url: `git+${repository}.git` }, bugs: { url: `${repository}/issues` }, homepage, keywords };
}

// npm resolves a relative <img src> but not a relative <source srcset>, which would break every picture.
export function previewReadme(bytes) {
  const text = bytes.toString().replaceAll(/\b(src|srcset)="(assets\/[\w./#-]+)"/g,
    (_, name, path) => `${name}="https://raw.githubusercontent.com/kim-fung/wrongtree/v${version}/${path}"`);
  assert.doesNotMatch(text, /\b(?:src|srcset)="(?!https:)/, 'Every README image needs an absolute address');
  return Buffer.from(text);
}

export function verifyPreview(original, staged) {
  assert.deepEqual([...staged.keys()].sort(), [...original.keys()].sort(), 'Preview file list changed');
  const manifest = previewManifest(JSON.parse(original.get('package.json').bytes));
  for (const [name, { bytes, mode }] of original) {
    const file = staged.get(name);
    assert.equal(file.mode, mode, `Mode changed: ${name}`);
    const expected = name === 'package.json' ? Buffer.from(json(manifest)) : name === 'README.md' ? previewReadme(bytes) : bytes;
    assert(file.bytes.equals(expected), `Unexpected preview change: ${name}`);
  }
}

export function destination(path) {
  const absolute = resolve(path);
  const target = join(realpathSync.native(dirname(absolute)), basename(absolute));
  const rel = relative(root, target);
  assert(isAbsolute(rel) || rel.startsWith(`..${sep}`), 'Output must be outside the checkout');
  assert(!existsSync(target), 'Output directory must not already exist');
  return target;
}

export function confirmPublicRevision(expected, commit, remote) {
  assert.match(expected ?? '', /^[a-f0-9]{40}$/, 'Supply the full reviewed public commit');
  assert.equal(commit, expected, 'Checkout differs from reviewed public commit');
  assert.equal(remote.trim(), `${expected}\trefs/heads/main`, 'Public main differs from reviewed commit');
}

async function preview(output, expected) {
  const lock = readFileSync(join(root, 'package-lock.json'));
  const { files, report } = await validate(true, { isolated: true });
  if (output) assert.equal(report.commit, expected, 'Checkout differs from reviewed public commit');
  const source = JSON.parse(files.get('package.json').bytes);
  const manifest = previewManifest(source);
  const locked = JSON.parse(lock);
  assert.equal(locked.version, source.version);
  assert.equal(locked.packages[''].version, source.version);
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), 'wrongtree-preview-'));
  try {
    const stage = join(dir, 'stage');
    const inputs = new Map(files);
    inputs.set('package.json', { bytes: json(manifest) });
    inputs.set('README.md', { bytes: previewReadme(files.get('README.md').bytes) });
    extract(inputs, stage);
    const archive = pack(dir, stage);
    const staged = readTar(archive);
    verifyPreview(files, staged);
    const repeat = join(dir, 'repeat');
    mkdirSync(repeat);
    assert(archive.equals(pack(repeat, stage)), 'Preview pack is not reproducible');

    // Install only the bytes being audited, with a separate empty npm cache.
    const audit = join(dir, 'audit');
    mkdirSync(audit);
    const tarball = join(audit, filename);
    writeFileSync(tarball, archive, { flag: 'wx' });
    const checks = checkInstallation(audit, offlineNpm(audit), tarball, manifest, [...staged.keys()].sort());
    assert(archive.equals(readFileSync(tarball)), 'Archive changed during install checks');
    assert.equal(candidateRevision(root, source, true).commit, report.commit, 'Revision changed');
    assert(lock.equals(readFileSync(join(root, 'package-lock.json'))), 'Lockfile changed');
    assert(files.get('package.json').bytes.equals(readFileSync(join(root, 'package.json'))), 'Source manifest changed');
    if (output) {
      // Query a fixed public ref only. Never send the local commit, a branch name
      // from the checkout or repository credentials to the remote.
      const {env} = offlineNpm(audit);
      const ref = execFileSync('git', ['-c','credential.helper=','ls-remote','--exit-code',
        `${repository}.git`,'refs/heads/main'], {cwd:audit, env:{...env,GIT_TERMINAL_PROMPT:'0'},
        encoding:'utf8', timeout:30000, stdio:['ignore','pipe','pipe']});
      confirmPublicRevision(expected, report.commit, ref);
    }
    const inventory = {
      schemaVersion: 1, candidate: `${manifest.name}@${version}`, readyToPublish: false,
      provenance: output ? 'reviewed-public-main' : 'local-rehearsal',
      commit: report.commit, platform: report.platform, node: report.node,
      source: { candidate: report.candidate, private: report.private, strict: report.strict, sha256: report.tarball.sha256 },
      tarball: { filename, bytes: archive.length, sha256: digest(archive), integrity: `sha512-${digest(archive, 'sha512', 'base64')}`, files: staged.size },
      inventory: [...staged.keys()].sort().map(path => {
        const { bytes, mode } = staged.get(path);
        return { path, bytes: bytes.length, mode, sha256: digest(bytes) };
      }),
      checks, openGates: report.openGates,
    };
    if (output) {
      mkdirSync(destination(output));
      writeFileSync(join(output, filename), archive, { flag: 'wx' });
      writeFileSync(join(output, 'inventory.json'), json(inventory), { flag: 'wx' });
    }
    console.log(json(inventory).trimEnd());
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 4 || args[0] !== '--out' || !args[1] || args[1].startsWith('-') ||
    args[2] !== '--public-commit' || !/^[a-f0-9]{40}$/.test(args[3]))) {
    console.error('Usage: node scripts/preview-package.mjs [--out NEW_EXTERNAL_DIRECTORY --public-commit FULL_SHA]');
    process.exitCode = 2;
  } else {
    try {
      await preview(args.length ? destination(args[1]) : undefined, args[3]);
    } catch (error) {
      console.error(`Preview check failed: ${error.message.split('\n')[0]}`);
      process.exitCode = 1;
    }
  }
}
