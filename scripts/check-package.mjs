import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { settleFixture } from '../test/settle.mjs';
import { checkDistributionFiles, offlineNpm } from './private-candidate.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

function walk(base, dir = base) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(base, path) : [relative(base, path).replaceAll('\\', '/')];
  });
}

function checkManifest(manifest) {
  assert.equal(manifest.name, 'wrongtree');
  assert.equal(manifest.private, true, 'Publication needs owner approval: keep private=true');
  assert.match(manifest.version, /-dev\.\d+$/, 'Keep a development version until release is approved');
  assert.equal(manifest.license, 'MIT');
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    assert.deepEqual(Object.keys(manifest[field] ?? {}), [], `Unexpected ${field}`);
  }
  for (const hook of ['preinstall', 'install', 'postinstall']) {
    assert(!manifest.scripts?.[hook], `Unexpected ${hook} script`);
  }
}

function checkBuild() {
  const sources = walk(join(root, 'src'));
  const expected = sources.flatMap(file => ['.js','.d.ts'].map(ext => file.replace(/\.ts$/, ext)));
  assert.deepEqual(walk(join(root, 'dist')).sort(), expected.sort(),
    'dist does not match src. Remove stale output and run npm run build');
  for (const file of sources) {
    const built = join(root, 'dist', file.replace(/\.ts$/, '.js'));
    assert(statSync(built).mtimeMs >= statSync(join(root, 'src', file)).mtimeMs, `${file} changed. Run npm run build`);
  }
}

function checkLinks(installed, files) {
  for (const file of files.filter(name => name === 'README.md' || /^docs\/.*\.md$/.test(name))) {
    const text = readFileSync(join(installed, file), 'utf8').replace(/^```[\s\S]*?^```/gm, '');
    for (const match of text.matchAll(/\]\(\s*<?([^)\s>]+)|(?:src|srcset|href)="([^"]+)"/g)) {
      const link = match[1] ?? match[2];
      if (/^(?:[a-z][a-z\d+.-]*:|#|\/\/)/i.test(link)) continue;
      const target = posix.normalize(posix.join(posix.dirname(file), decodeURIComponent(link.split(/[?#]/)[0])))
        .replace(/\/$/, '');
      assert(target === '.' || files.some(name => name === target || name.startsWith(`${target}/`)),
        `${file} links to ${link}, which is not in the package`);
    }
  }
}

function checkConsumer(consumer, installed, env) {
  // Use the installed entry directly: npm exec can change cwd in nested projects.
  const cli = (cwd, ...args) => {
    try {
      return JSON.parse(execFileSync(process.execPath,
        [join(installed, 'dist', 'cli.js'), ...args, '--json'], { cwd, env, encoding: 'utf8', timeout: 45000 }));
    } catch (error) {
      if (error.stdout) console.error(error.stdout);
      throw error;
    }
  };
  execFileSync('git', ['init', '-q', '--template='], { cwd: consumer, env });
  const starter = join(consumer, 'wrongtree.json');
  cpSync(join(installed, 'examples', 'checkout', 'api.mjs'), join(consumer, 'server.mjs'));
  cpSync(join(installed, 'examples', 'checkout', 'price.mjs'), join(consumer, 'price.mjs'));
  const discovery = cli(consumer, 'discover');
  assert.equal(discovery.mode, 'discovery');
  assert.equal(discovery.git, true);
  assert.equal(discovery.verified, false);
  assert(discovery.projects.some(project => project.path === '.'));
  const preview = cli(consumer, 'init', '--dry-run');
  assert.equal(preview.dryRun, true);
  assert.equal(preview.wouldCreate, true);
  assert.equal(preview.config.services.api.entry, 'server.mjs');
  assert(!existsSync(starter));
  cli(consumer, 'init');
  assert.deepEqual(JSON.parse(readFileSync(starter, 'utf8')), preview.config);

  const checkout = join(consumer, 'checkout');
  cpSync(join(installed, 'examples', 'checkout'), checkout, { recursive: true });
  settleFixture(checkout);
  // Doctor probes both fixed ports by binding, not connecting. A conflict must
  // abort here before the test can issue a request to another listener.
  const doctor = cli(checkout, 'doctor', 'checkout');
  assert.equal(doctor.exitCode, 0);
  assert.equal(doctor.check, 'checkout');
  assert.deepEqual(doctor.services.map(s => [s.service, s.port, s.expectedTree]).sort(),
    [['api', 18471, true], ['web', 18472, true]]);
  assert.equal(doctor.source.status, 'STABLE');
  assert.equal(doctor.source.count, 5);
  const report = cli(checkout, 'run', 'checkout', '--agent');
  assert.equal(report.exitCode, 0);
  assert.equal(report.check, 'checkout');
  assert.equal(report.test, 'PASS');
  assert.equal(report.runtime, 'MATCH');
  assert.equal(report.agent.claim, 'OBSERVED_RUN');
  assert.deepEqual(report.source, doctor.source);
  assert.equal(report.requests, 1);
  assert.deepEqual(report.coverage, { unobservedLoopback: 0, blockedRedirects: 0 });
  assert.deepEqual(report.participants.map(p => [p.service, p.status]).sort(),
    [['api', 'MATCH'], ['web', 'MATCH']]);
  assert.deepEqual(report.modules.map(m => [m.service, m.status, m.count, m.changed]).sort(),
    [['api', 'MATCH', 2, false], ['web', 'MATCH', 1, false]]);
}

function checkDemo(demo) {
  assert.equal(demo.exitCode, 0);
  assert.deepEqual(demo.results.map(result => [result.scenario, result.test, result.runtime]), [
    ['correct', 'PASS', 'MATCH'], ['misrouted', 'PASS', 'DIFFERENT'], ['missing', 'PASS', 'UNKNOWN'],
  ]);
}

export function checkInstallation(dir, { npm, env }, tarball, manifest, expected) {
  checkDistributionFiles(expected);
  // Follow the README from an empty directory, before warming the install cache.
  const empty = join(dir, 'no-save');
  mkdirSync(empty);
  npm(empty, 'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--no-save', tarball);
  assert.deepEqual(readdirSync(empty), ['node_modules']);
  assert.deepEqual(readdirSync(join(empty, 'node_modules')).filter(name => !name.startsWith('.')), ['wrongtree']);
  const localCli = command => JSON.parse(execFileSync(process.execPath,
    ['./node_modules/wrongtree/dist/cli.js', command, '--json'], { cwd: empty, env, encoding: 'utf8', timeout: 45000 }));
  assert.equal(localCli('--version').version, manifest.version);
  checkDemo(localCli('demo'));
  assert.deepEqual(readdirSync(empty), ['node_modules']);

  const packed = join(dir, 'previous-packed');
  const consumer = join(dir, 'consumer');
  mkdirSync(packed);
  mkdirSync(consumer);
  const original = { name: 'package-check', private: true };
  writeFileSync(join(consumer, 'package.json'), JSON.stringify(original) + '\n');
  const readConsumer = file => JSON.parse(readFileSync(join(consumer, file), 'utf8'));

  npm(consumer, 'install', '--silent', '--ignore-scripts', tarball);
  const saved = readConsumer('package.json');
  assert.equal(saved.name, original.name);
  assert.equal(saved.private, original.private);
  assert.match(saved.dependencies.wrongtree, /^file:/);
  assert.equal(readConsumer('package-lock.json').packages['node_modules/wrongtree'].version, manifest.version);

  const installed = join(consumer, 'node_modules', 'wrongtree');
  const files = walk(installed).sort();
  assert(expected.includes('examples/checkout/wrongtree.json'), 'Missing checkout example');
  assert.deepEqual(files, expected, 'Unexpected package contents');
  const unsafe = files.filter(file => /(^|\/)(\.env[^/]*|\.npmrc|\.wrongtree|node_modules|coverage)(\/|$)|\.(tgz|log|pem|key)$/i.test(file));
  assert.deepEqual(unsafe, [], 'Files that must not ship');
  assert.deepEqual(JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8')), manifest);
  checkLinks(installed, files);
  assert.deepEqual(readdirSync(join(consumer, 'node_modules')).filter(name => !name.startsWith('.')), ['wrongtree']);

  // npm exec resolves the installed bin shim on every platform, including .cmd on Windows.
  const installedVersion=()=>JSON.parse(npm(consumer,'exec','--yes=false','--','wrongtree','--version','--json')).version;
  assert.equal(installedVersion(), manifest.version);
  const names = Object.keys(manifest.exports).map(key => manifest.name + key.slice(1));
  execFileSync(process.execPath, ['--input-type=module', '-e', `await Promise.all(${JSON.stringify(names)}.map(name => import(name)))`],
    { cwd: consumer, env, timeout: 30000 });
  const demo = JSON.parse(npm(consumer, 'exec', '--yes=false', '--', 'wrongtree', 'demo', '--json'));
  checkDemo(demo);
  const project = join(consumer, 'project');
  mkdirSync(project);
  writeFileSync(join(project, 'package.json'), '{"name":"starter","private":true}\n');
  checkConsumer(project, installed, env);
  const input = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'package-check', version: '1' },
  } }) + '\n';
  const handshake = JSON.parse(execFileSync(process.execPath, [join(installed, 'dist', 'cli.js'), 'mcp'],
    { cwd: join(project, 'checkout'), input, env, encoding: 'utf8', timeout: 10000 }));
  assert.deepEqual(handshake.result.serverInfo, { name: manifest.name, version: manifest.version });
  const snapshot = () => Object.fromEntries(walk(project).map(name => [name, readFileSync(join(project, name))]));
  const before = snapshot();
  // Exercise npm's replacement/removal path using a synthetic earlier build of
  // our own zero-dependency CLI. No registry lookup, scripts or global prefix.
  const previous=join(dir,'previous');
  cpSync(installed,previous,{recursive:true});
  const earlier=JSON.parse(readFileSync(join(previous,'package.json'),'utf8'));
  earlier.version='0.0.0-dev.0';
  writeFileSync(join(previous,'package.json'),JSON.stringify(earlier));
  writeFileSync(join(previous,'dist','retired.js'),'// Old package only\n',{flag:'wx'});
  const priorName=npm(previous,'pack','--silent','--ignore-scripts','--pack-destination',packed).trim();
  assert.equal(priorName,'wrongtree-0.0.0-dev.0.tgz');
  const config=join(consumer,'wrongtree.json');
  const contents='{"services":{},"checks":{"kept":{}}}\n';
  writeFileSync(config,contents,{flag:'wx'});
  npm(consumer,'install','--silent','--ignore-scripts',join(packed,priorName));
  assert.equal(installedVersion(),earlier.version);
  assert(existsSync(join(installed,'dist','retired.js')));
  npm(consumer,'install','--silent','--ignore-scripts',tarball);
  assert.equal(installedVersion(),manifest.version);
  assert.deepEqual(walk(installed).sort(),files);
  assert.deepEqual(JSON.parse(npm(consumer,'exec','--yes=false','--','wrongtree','list','--json')).checks,['kept']);
  npm(consumer,'uninstall','--silent','--ignore-scripts','wrongtree');
  const removed = readConsumer('package.json');
  assert.equal(removed.name, original.name);
  assert.equal(removed.private, original.private);
  const lock = readConsumer('package-lock.json');
  assert.equal(lock.name, original.name);
  assert.deepEqual(Object.keys(lock.packages), ['']);
  assert.equal(lock.packages[''].name, original.name);
  for (const entry of [removed, lock, lock.packages['']]) assert.deepEqual(entry.dependencies ?? {}, {});
  assert(!existsSync(installed));
  for (const name of ['wrongtree','wrongtree.cmd','wrongtree.ps1']) assert(!existsSync(join(consumer,'node_modules','.bin',name)));
  assert.equal(readFileSync(config,'utf8'),contents);
  assert.deepEqual(snapshot(), before, 'Upgrade or removal changed the consumer project');
  return { version: manifest.version, mcpVersion: handshake.result.serverInfo.version, exports: names, demo: demo.results.map(result => result.runtime),
    checkout: 'PASS MATCH STABLE', upgradeFrom: earlier.version, removed: true, projectPreserved: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const npmCli = process.env.npm_execpath;
  assert(npmCli, 'Run this check with: npm run package:check');
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  checkManifest(manifest);
  checkBuild();
  const guides = manifest.files.filter(file => file.startsWith('docs/'));
  assert(guides.includes('docs/onboarding.md') && guides.every(file => /^docs\/[a-z-]+\.md$/.test(file)));
  const expected = ['package.json', 'README.md', 'LICENSE', ...guides,
    ...['demo','demo-dark','terminal','verdicts','verdicts-dark','setup','setup-dark','agents','agents-dark']
      .map(name => `assets/${name}.svg`), 'CONTRIBUTING.md',
    ...['dist', 'integrations', 'examples/checkout'].flatMap(folder =>
      walk(join(root, folder)).map(file => `${folder}/${file}`)),
  ].sort();
  checkDistributionFiles(expected);
  const dir = mkdtempSync(join(tmpdir(), 'wrongtree-package-'));
  try {
    const runner = offlineNpm(dir);
    const packed = join(dir, 'packed');
    mkdirSync(packed);
    runner.npm(root, 'pack', '--silent', '--ignore-scripts', '--pack-destination', packed);
    const tarballs = readdirSync(packed);
    assert.equal(tarballs.length, 1, 'Expected one tarball');
    checkInstallation(dir, runner, join(packed, tarballs[0]), manifest, expected);
    console.log(`Package check passed: ${expected.length} files, offline install, installed demo, discovery, starter preview/create, doctor, checkout PASS MATCH STABLE, synthetic-version upgrade and removal. Still private; nothing published.`);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  }
}
