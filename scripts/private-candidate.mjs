import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';

const root = fileURLToPath(new URL('..', import.meta.url));
export const digest = (bytes, algorithm = 'sha256', encoding = 'hex') => createHash(algorithm).update(bytes).digest(encoding);

// Local evidence cannot close any of these.
export const openGates = [
  'Hosted CI on Windows, Ubuntu and macOS with Node 22.14.0 and current (six jobs)',
  'Native macOS behavior, including the installed command and process cleanup',
  'Windows source integrity controls and first-run owner walkthroughs',
  'Independent application trials and live agent host coverage',
  'Upgrade from a real earlier package: none has been released, so the older version here is synthetic',
  'Owner review of the inventory and platform results',
  'Separate publication approval; the manifest stays private',
];

function walk(base, dir = base) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return walk(base, path);
    assert(entry.isFile(), `Not a regular file: ${relative(base, path)}`);
    return [relative(base, path).replaceAll('\\', '/')];
  });
}

export function readTar(archive) {
  const tar = gunzipSync(archive, { maxOutputLength: 64 * 1024 * 1024 });
  const files = new Map();
  const seen = new Set();
  let offset = 0;
  for (;;) {
    assert(offset + 512 <= tar.length, 'Truncated archive');
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    const text = (start, length) => header.toString('utf8', start, start + length).split('\0')[0];
    const octal = (start, length) => {
      const value = text(start, length).trim();
      assert.match(value, /^[0-7]+$/, 'Unsupported archive number');
      return parseInt(value, 8);
    };
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : header[i];
    assert.equal(octal(148, 8), sum, 'Bad archive checksum');
    const type = text(156, 1);
    assert(type === '' || type === '0', `Unsupported archive entry type ${type}: only regular files may ship`);
    const prefix = text(345, 155);
    const full = (prefix ? `${prefix}/` : '') + text(0, 100);
    assert(full.startsWith('package/'), 'Archive entry outside package/');
    const name = full.slice('package/'.length);
    assert(name.split('/').every(part => part && !/^\.{1,2}$|[\\:\x00-\x1f]|[. ]$/.test(part)), 'Unsafe archive path');
    assert(!seen.has(name.toLowerCase()), `Duplicate archive path: ${name}`);
    seen.add(name.toLowerCase());
    const size = octal(124, 12);
    const start = offset + 512;
    assert(start + size <= tar.length, 'Truncated archive entry');
    files.set(name, { bytes: Buffer.from(tar.subarray(start, start + size)), mode: octal(100, 8) });
    offset = start + Math.ceil(size / 512) * 512;
  }
  assert(tar.subarray(offset).every(byte => byte === 0), 'Unexpected data after the archive');
  return files;
}

// A manifest edit alone cannot extend the release boundary. Each additional
// guide, example or integration requires independent review here too.
const guides = ['adapters','agents','benchmarks','browser','compatibility','completion','containers',
  'ecosystems','evidence','extended-evidence','integration-checks','onboarding','python','receipts','reference',
  'typescript','watch'].map(name => `docs/${name}.md`);
const assets = [...['demo','demo-dark','terminal','verdicts','verdicts-dark','setup','setup-dark','agents','agents-dark']
  .map(name => `assets/${name}.svg`),'CONTRIBUTING.md'];
export function checkDistributionFiles(paths) {
  const reviewed = ['package.json','README.md','LICENSE',...guides,...assets,
    'integrations/cursor/wrongtree.mdc','integrations/python/serve.py','integrations/python/wrongtree.py',
    'integrations/python/wt_imports.py','integrations/wrongtree/SKILL.md','integrations/wrongtree/agents/openai.yaml',
    ...['api.mjs','checkout.mjs','price.mjs','web.mjs','wrongtree.json'].map(file=>`examples/checkout/${file}`)];
  // The build check independently requires exactly the compiler outputs in dist.
  assert.deepEqual([...paths].filter(name=>!name.startsWith('dist/')).sort(), reviewed.sort(), 'Unreviewed distribution file list');
}

export function checkManifest(manifest) {
  if (manifest.files !== undefined) assert.deepEqual(manifest.files,
    ['dist',...guides,'integrations','examples/checkout',...assets], 'Unreviewed distribution scope');
  assert.equal(manifest.name, 'wrongtree');
  assert.equal(manifest.private, true, 'Publication needs owner approval: keep private=true');
  assert.match(manifest.version, /-dev\.\d+$/, 'Keep a development version until release is approved');
  assert.equal(manifest.license, 'MIT');
  assert.equal(manifest.publishConfig, undefined, 'Unexpected publishConfig');
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies', 'bundledDependencies']) {
    assert.deepEqual(Object.keys(manifest[field] ?? {}), [], `Unexpected ${field}`);
  }
  for (const hook of ['preinstall', 'install', 'postinstall', 'prepare', 'preprepare', 'postprepare', 'prepack', 'postpack',
    'prepublish', 'prepublishOnly', 'publish', 'postpublish']) {
    assert(!manifest.scripts?.[hook], `Unexpected ${hook} script`);
  }
}

function brokenLinks(file, text, files) {
  const broken = [];
  // Code samples describe the reader's application, not packaged files.
  for (const match of text.replace(/^```[\s\S]*?^```/gm, '').matchAll(/\]\(\s*<?([^)\s>]+)|(?:src|href)="([^"]+)"/g)) {
    const link = match[1] ?? match[2];
    if (/^(?:[a-z][a-z\d+.-]*:|#|\/\/)/i.test(link)) continue;
    const target = posix.normalize(posix.join(posix.dirname(file), decodeURIComponent(link.split(/[?#]/)[0]))).replace(/\/$/, '');
    if (target !== '.' && ![...files.keys()].some(name => name === target || name.startsWith(`${target}/`))) broken.push(`${file} -> ${link}`);
  }
  return broken;
}

export function checkContents(files) {
  const manifest = JSON.parse(files.get('package.json').bytes);
  checkManifest(manifest);
  assert.match(files.get('LICENSE')?.bytes.toString() ?? '', /^MIT License/, 'Missing MIT license text');
  const targets = [...Object.values(manifest.bin), ...Object.values(manifest.exports).flatMap(Object.values)];
  for (const target of targets) assert(files.has(target.replace(/^\.\//, '')), `Missing entry point: ${target}`);
  for (const target of Object.values(manifest.bin)) {
    const file = files.get(target.replace(/^\.\//, ''));
    assert(file.bytes.subarray(0, 20).toString() === '#!/usr/bin/env node\n', `${target} needs a Node shebang with LF`);
  }
  const home = [homedir(), homedir().replaceAll('\\', '/'), homedir().replaceAll('\\', '\\\\')].filter(path => path.length > 3);
  const broken = [];
  for (const [name, { bytes }] of files) {
    assert(!/(^|\/)(\.env[^/]*|\.npmrc|\.wrongtree|\.git|\.planning|node_modules|coverage|__pycache__)(\/|$)|\.(tgz|log|pem|key|pyc)$/i.test(name),
      `Must not ship: ${name}`);
    const text = bytes.toString('utf8');
    if (name.endsWith('.md')) broken.push(...brokenLinks(name, text, files));
    assert(!home.some(path => text.toLowerCase().includes(path.toLowerCase())), `${name} contains a local home path`);
    assert(!/-----BEGIN [A-Z ]*PRIVATE KEY-----|\bnpm_[A-Za-z0-9]{36}\b|\bgh[pousr]_[A-Za-z0-9]{36}|\bgithub_pat_\w{40}|\bAKIA[A-Z0-9]{16}\b/.test(text),
      `${name} may contain a credential`);
  }
  assert.equal(broken.length, 0, `Links to files that are not in the package: ${broken.join(', ')}`);
}

export function licenseInventory(directory) {
  const lock = JSON.parse(readFileSync(join(directory, 'package-lock.json'), 'utf8'));
  return Object.entries(lock.packages).filter(([path]) => path).map(([path, entry]) => {
    const folder = join(directory, path);
    const installed = existsSync(join(folder, 'package.json')) ? JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')) : undefined;
    return {
      name: path.replace(/^.*node_modules\//, ''), version: entry.version, license: entry.license ?? 'UNKNOWN',
      scope: entry.dev ? 'development only' : 'RUNTIME', integrity: entry.integrity?.split('-')[0] ?? 'none',
      installed: !installed ? 'absent' : installed.version === entry.version && installed.license === entry.license ? 'agrees' : 'DIFFERS',
      licenseFile: existsSync(folder) ? readdirSync(folder).find(name => /^licen[cs]e/i.test(name)) ?? null : null,
    };
  });
}

export function extract(files, target) {
  for (const [name, { bytes }] of files) {
    const path = join(target, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes, { flag: 'wx' });
  }
}

function snapshot(directory) {
  return Object.fromEntries(walk(directory).sort().map(name => [name, digest(readFileSync(join(directory, name)))]));
}

// Copies files as a package manager would. It never invokes one, so shims and lockfiles are out of scope.
export function simulateLifecycle(files, directory) {
  const consumer = join(directory, 'consumer');
  const home = join(directory, 'home');
  const installed = join(consumer, 'node_modules', 'wrongtree');
  mkdirSync(home);
  mkdirSync(consumer);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(npm_|init_cwd$|git_|node_options$|node_path$)/i.test(key)));
  Object.assign(env, { HOME: home, USERPROFILE: home, NO_COLOR: '1', GIT_CONFIG_NOSYSTEM: '1' });
  const run = (command, args) => execFileSync(command, args, {
    cwd: consumer, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000, windowsHide: true,
  });
  const cli = (...args) => JSON.parse(run(process.execPath, [join(installed, 'dist', 'cli.js'), ...args, '--json']));

  run('git', ['init', '--quiet', '--template=']);
  const owned = {
    'package.json': '{"name":"consumer","private":true,"type":"module"}\n',
    'server.mjs': '// Never executed.\n',
    'wrongtree.json': JSON.stringify({
      services: { api: { entry: 'server.mjs', port: 18499 } },
      checks: { kept: { services: ['api'], inputs: ['server.mjs'], command: ['node', 'server.mjs'] } },
    }) + '\n',
    '.git/wrongtree/sentinel': 'Local evidence\n',
  };
  for (const [name, text] of Object.entries(owned)) {
    mkdirSync(dirname(join(consumer, name)), { recursive: true });
    writeFileSync(join(consumer, name), text);
  }
  const manifest = JSON.parse(files.get('package.json').bytes);
  const old = new Map(files);
  old.set('package.json', { bytes: Buffer.from(JSON.stringify({ ...manifest, version: '0.0.0-dev.0' })) });
  old.set('dist/retired.js', { bytes: Buffer.from('// Removed by the candidate.\n') });
  extract(old, installed);
  assert.equal(cli('--version').version, '0.0.0-dev.0');
  const checks = cli('list');
  assert(JSON.stringify(checks).includes('kept'), 'The configured check was not listed');

  const clients = ['claude', 'codex', 'opencode', 'cursor', 'copilot'];
  for (const client of clients) assert.equal(cli('agent', client, '--write').status, 'installed');
  const projectFiles = () => Object.fromEntries(Object.entries(snapshot(consumer)).filter(([name]) => !name.startsWith('node_modules/')));
  const before = projectFiles();

  const staged = join(directory, 'staged');
  const retired = join(directory, 'retired');
  extract(files, staged);
  renameSync(installed, retired);
  renameSync(staged, installed);
  rmSync(retired, { recursive: true, force: true, maxRetries: 4 });
  assert.equal(cli('--version').version, manifest.version);
  assert.deepEqual(cli('list'), checks, 'The upgrade changed the configured checks');
  for (const client of clients) assert.equal(cli('agent', client, '--write').status, 'unchanged');
  const names = Object.keys(manifest.exports).map(key => manifest.name + key.slice(1));
  run(process.execPath, ['--input-type=module', '-e', `await Promise.all(${JSON.stringify(names)}.map(name => import(name)))`]);
  assert.deepEqual(snapshot(installed), Object.fromEntries([...files].map(([name, file]) => [name, digest(file.bytes)])
    .sort(([a], [b]) => a < b ? -1 : 1)), 'The upgraded package differs from the archive');

  rmSync(join(consumer, 'node_modules'), { recursive: true, force: true, maxRetries: 4 });
  assert.deepEqual(projectFiles(), before, 'Project files changed during upgrade or removal');
  assert.deepEqual(readdirSync(home), [], 'The package wrote to the home directory');
  return { upgrade: 'simulated', removal: 'simulated', preserved: Object.keys(before).filter(name => !name.startsWith('.git/') || name in owned), exports: names, agentTemplates: clients };
}

async function checkBuild(target) {
  const ts = (await import('typescript')).default;
  const path = join(root, 'tsconfig.json');
  const parsed = ts.parseJsonConfigFileContent(ts.readConfigFile(path, ts.sys.readFile).config, ts.sys, root);
  const program = ts.createProgram(parsed.fileNames, parsed.options);
  const emitted = new Map();
  const result = program.emit(undefined, (name, text) => emitted.set(relative(join(root, 'dist'), resolve(name)).replaceAll('\\', '/'), text));
  assert.equal([...parsed.errors, ...ts.getPreEmitDiagnostics(program), ...result.diagnostics].length, 0, 'Source does not type-check. Run npm run check');
  if (target !== root) {
    assert([...emitted.keys()].every(name => !name.split('/').includes('..')), 'Build escaped dist');
    extract([...emitted].map(([name, bytes]) => [name, { bytes }]), join(target, 'dist'));
  }
  assert.deepEqual(walk(join(target, 'dist')).sort(), [...emitted.keys()].sort(), 'dist has missing or stale files. Clean it and run npm run build');
  for (const [name, text] of emitted) {
    assert(readFileSync(join(target, 'dist', name), 'utf8') === text, `dist/${name} does not match src. Run npm run build`);
  }
  return emitted.size;
}

export function offlineNpm(directory) {
  const npmCli = [process.env.npm_execpath, join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
    join(dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js')].find(path => path && basename(path) === 'npm-cli.js' && existsSync(path));
  assert(npmCli, 'npm not found. Set npm_execpath to the absolute path of npm-cli.js');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(path|pathext|systemroot|windir|comspec|systemdrive|os|processor_architecture)$/i.test(key)));
  for (const name of ['userconfig', 'globalconfig']) {
    writeFileSync(join(directory, name), '');
    env[`npm_config_${name}`] = join(directory, name);
  }
  Object.assign(env, { HOME: directory, USERPROFILE: directory, TMPDIR: directory, TEMP: directory, TMP: directory,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(directory, 'globalconfig'), npm_config_cache: join(directory, 'cache'),
    npm_config_offline: 'true', npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false' });
  const npm = (cwd, ...args) => execFileSync(process.execPath, [npmCli, ...args], {
    cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 120000, windowsHide: true,
  });
  return { env, npm };
}

export function pack(directory, target) {
  const packed = join(directory, 'packed');
  mkdirSync(packed);
  offlineNpm(directory).npm(target, 'pack', '--silent', '--offline', '--ignore-scripts', '--pack-destination', packed);
  const tarballs = readdirSync(packed);
  assert.equal(tarballs.length, 1, 'Expected one tarball');
  return readFileSync(join(packed, tarballs[0]));
}

export function candidateRevision(directory, source, strict) {
  const git = (...args) => execFileSync('git', ['--no-optional-locks', ...args], {
    cwd: directory, encoding: 'utf8', timeout: 30000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key))),
  });
  let commit;
  try {
    assert.equal(git('rev-parse', '--show-prefix').trim(), '');
    commit = git('rev-parse', '--verify', 'HEAD^{commit}').trim();
    assert.match(commit, /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
  } catch {
    throw new Error('Cannot identify candidate revision: use a Git checkout with a committed HEAD at the package root');
  }
  // Only shipped docs and public verification inputs belong to the source snapshot.
  const inputs = ['src', 'package.json', 'package-lock.json', 'tsconfig.json', 'README.md', 'LICENSE',
    '.gitattributes', '.gitignore', '.github/workflows', 'scripts', 'test',
    ...source.files.filter(name => !name.startsWith('!')),
    ':(exclude)scripts/sandbox', ':(exclude)scripts/survey'];
  if (strict) {
    // Status can omit modified files marked assume-unchanged or skip-worktree.
    // As in the runtime revision check, require ordinary stage-zero entries.
    const index = git('ls-files', '-v', '--stage', '-z', '--', ...inputs);
    for (const entry of index.split('\0')) {
      if (!entry) continue;
      assert(/^H (?:100644|100755) [a-f0-9]+ 0\t/.test(entry),
        `Cannot verify index entry: ${entry.slice(entry.indexOf('\t') + 1)}`);
    }
  }
  const changed = git('status', '--porcelain=v1', '--no-renames', '--untracked-files=all', '--', ...inputs)
    .split('\n').filter(Boolean);
  if (strict) {
    // Ignored source or packaged files also escape ordinary Git status. Generated
    // dist is instead compared byte-for-byte with the in-memory build.
    const ignored = git('ls-files', '--others', '--ignored', '--exclude-standard', '--', ...inputs,
      ':(exclude)dist').split('\n').filter(Boolean);
    const dirty = [...changed, ...ignored];
    assert(!dirty.length, `Strict candidate requires clean inputs at ${commit}: ${dirty.slice(0, 10).join(', ')}`);
  }
  return { commit, uncommitted: changed.length };
}

export async function validate(strict, { isolated = false } = {}) {
  const source = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  checkManifest(source);
  const revision = candidateRevision(root, source, strict);
  const directory = mkdtempSync(join(realpathSync.native(tmpdir()), 'wrongtree-candidate-'));
  try {
    const target = isolated ? join(directory, 'private') : root;
    const built = await checkBuild(target);
    const origin = name => name === 'dist' || name.startsWith('dist/') ? target : root;
    const excluded = source.files.filter(name => name.startsWith('!')).map(name =>
      new RegExp(`^${name.slice(1).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '[^/]*')}$`));
    const expected = ['package.json', 'README.md', 'LICENSE', ...source.files.filter(name => !name.startsWith('!')).flatMap(name =>
      /\.\w+$/.test(name) ? [name] : walk(join(origin(name), name)).map(file => `${name}/${file}`))]
      .filter(name => !excluded.some(pattern => pattern.test(name))).sort();
    checkDistributionFiles(expected);
    if (isolated) {
      assert(expected.every(name => !/[\\:]/.test(name) && !name.split('/').includes('..')), 'Unsafe package input');
      extract(expected.filter(name => origin(name) === root).map(name => [name, { bytes: readFileSync(join(root, name)) }]), target);
    }
    const archive = pack(directory, target);
    const files = readTar(archive);
    assert.deepEqual([...files.keys()].sort(), expected, 'Unexpected package contents');
    checkContents(files);
    const licenses = licenseInventory(root);
    assert(licenses.every(item => item.scope === 'development only'), 'A runtime dependency needs license review');
    assert(licenses.every(item => item.license !== 'UNKNOWN' && item.installed !== 'DIFFERS'), 'Development license metadata is missing or inconsistent');
    const lifecycle = simulateLifecycle(files, directory);
    for (const [name, { bytes }] of files) {
      assert(bytes.equals(readFileSync(join(origin(name), name))), `${name} differs from the checkout or changed during validation`);
    }
    const finalRevision = candidateRevision(root, source, strict);
    assert.equal(finalRevision.commit, revision.commit, 'Candidate revision changed during validation; rerun the check');
    const report = {
      schemaVersion: 1, candidate: `${source.name}@${source.version}`, private: true, readyToPublish: false,
      platform: `${process.platform} ${process.arch}`, node: process.version, strict, ...finalRevision,
      tarball: { bytes: archive.length, sha256: digest(archive), integrity: `sha512-${digest(archive, 'sha512', 'base64')}`, files: files.size },
      builtFiles: built, lifecycle,
      licenses: { package: source.license, bundledThirdParty: 0, development: licenses,
        repositoryAssets: [{ path: 'assets/fonts', license: 'OFL-1.1', shipped: [...files.keys()].some(name => name.startsWith('assets/fonts/')) }] },
      inventory: [...files].map(([path, { bytes }]) => ({ path, bytes: bytes.length, sha256: digest(bytes) })).sort((a, b) => a.path < b.path ? -1 : 1),
      openGates,
    };
    return { files, report };
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 4 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args.some(arg => !['--json', '--strict'].includes(arg)) || new Set(args).size !== args.length) {
    console.error('Usage: node scripts/private-candidate.mjs [--strict] [--json]');
    process.exitCode = 2;
  } else {
    try {
      const { report } = await validate(args.includes('--strict'));
      if (args.includes('--json')) console.log(JSON.stringify(report, null, 2));
      else {
        console.log(`Local candidate checks passed: ${report.candidate} on ${report.platform}, Node ${report.node}`);
        console.log(`Commit ${report.commit}, ${report.uncommitted} uncommitted candidate inputs`);
        console.log(`Tarball: ${report.tarball.files} files, ${report.tarball.bytes} bytes, sha256 ${report.tarball.sha256}`);
        console.log('Upgrade and removal: simulated with file operations; project files and five agent templates preserved');
        for (const item of report.licenses.development) {
          console.log(`License: ${item.name}@${item.version} ${item.license}, ${item.scope}, lock integrity ${item.integrity}`);
        }
        console.log(`Not ready to publish. Open gates:\n${openGates.map(gate => `  - ${gate}`).join('\n')}`);
      }
    } catch (error) {
      console.error(`Candidate check failed: ${error.message.split('\n')[0]}`);
      process.exitCode = 1;
    }
  }
}
