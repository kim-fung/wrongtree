import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const npmCli = process.env.npm_execpath;
assert(npmCli, 'Run this check with: npm run package:check');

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
    for (const match of text.matchAll(/\]\(\s*<?([^)\s>]+)|(?:src|href)="([^"]+)"/g)) {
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
  const cli = (cwd, ...args) => JSON.parse(execFileSync(process.execPath,
    [join(installed, 'dist', 'cli.js'), ...args, '--json'], { cwd, env, encoding: 'utf8', timeout: 45000 }));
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

checkManifest(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')));
checkBuild();

const dir = mkdtempSync(join(tmpdir(), 'wrongtree-package-'));
try {
  // The outer npm run exports its own settings; an empty cache and config prove the tarball stands alone.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(npm_|git_|init_cwd$)/i.test(name)));
  const userconfig = join(dir, 'npmrc');
  writeFileSync(userconfig, '');
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: userconfig,
    TMPDIR: dir, TEMP: dir, TMP: dir, npm_config_cache: join(dir, 'cache'), npm_config_userconfig: userconfig,
    npm_config_offline: 'true', npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false' });
  const npm = (cwd, ...args) => execFileSync(process.execPath, [npmCli, ...args], {
    cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 120000,
  });

  const packed = join(dir, 'packed');
  const consumer = join(dir, 'consumer');
  mkdirSync(packed);
  mkdirSync(consumer);
  writeFileSync(join(consumer, 'package.json'), '{"name":"package-check","private":true}\n');

  npm(root, 'pack', '--silent', '--ignore-scripts', '--pack-destination', packed);
  const tarballs = readdirSync(packed);
  assert.equal(tarballs.length, 1, 'Expected one tarball');
  npm(consumer, 'install', '--silent', '--ignore-scripts', join(packed, tarballs[0]));

  const installed = join(consumer, 'node_modules', 'wrongtree');
  const files = walk(installed).sort();
  const guides=JSON.parse(readFileSync(join(root,'package.json'),'utf8')).files.filter(file=>file.startsWith('docs/'));
  assert(guides.includes('docs/onboarding.md') && guides.every(file=>/^docs\/[a-z-]+\.md$/.test(file)));
  const expected = ['package.json', 'README.md', 'LICENSE', ...guides,
    'assets/logo.svg', 'assets/mascot.svg', 'assets/demo.svg', 'CONTRIBUTING.md',
    ...['dist', 'integrations', 'examples/checkout'].flatMap(folder =>
      walk(join(root, folder)).map(file => `${folder}/${file}`)),
  ].sort();
  assert(expected.includes('examples/checkout/wrongtree.json'), 'Missing checkout example');
  assert.deepEqual(files, expected, 'Unexpected package contents');
  const unsafe = files.filter(file => /(^|\/)(\.env[^/]*|\.npmrc|\.wrongtree|node_modules|coverage)(\/|$)|\.(tgz|log|pem|key)$/i.test(file));
  assert.deepEqual(unsafe, [], 'Files that must not ship');
  checkManifest(JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8')));
  checkLinks(installed, files);
  assert.deepEqual(readdirSync(join(consumer, 'node_modules')).filter(name => !name.startsWith('.')), ['wrongtree']);

  // npm exec resolves the installed bin shim on every platform, including .cmd on Windows.
  const demo = JSON.parse(npm(consumer, 'exec', '--yes=false', '--', 'wrongtree', 'demo', '--json'));
  assert.equal(demo.exitCode, 0);
  assert.deepEqual(demo.results.map(result => [result.scenario, result.test, result.runtime]), [
    ['correct', 'PASS', 'MATCH'], ['misrouted', 'PASS', 'DIFFERENT'], ['missing', 'PASS', 'UNKNOWN'],
  ]);
  const project = join(consumer, 'project');
  mkdirSync(project);
  writeFileSync(join(project, 'package.json'), '{"name":"starter","private":true}\n');
  checkConsumer(project, installed, env);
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
  const installedVersion=()=>JSON.parse(npm(consumer,'exec','--yes=false','--','wrongtree','--version','--json')).version;
  assert.equal(installedVersion(),earlier.version);
  assert(existsSync(join(installed,'dist','retired.js')));
  npm(consumer,'install','--silent','--ignore-scripts',join(packed,tarballs[0]));
  assert.equal(installedVersion(),JSON.parse(readFileSync(join(root,'package.json'),'utf8')).version);
  assert.deepEqual(walk(installed).sort(),files);
  assert.deepEqual(JSON.parse(npm(consumer,'exec','--yes=false','--','wrongtree','list','--json')).checks,['kept']);
  npm(consumer,'uninstall','--silent','--ignore-scripts','wrongtree');
  assert(!existsSync(installed));
  for (const name of ['wrongtree','wrongtree.cmd','wrongtree.ps1']) assert(!existsSync(join(consumer,'node_modules','.bin',name)));
  assert.equal(readFileSync(config,'utf8'),contents);
  console.log(`Package check passed: ${files.length} files, offline install, installed demo, discovery, starter preview/create, doctor, checkout PASS MATCH STABLE, synthetic-version upgrade and removal. Still private; nothing published.`);
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
}
