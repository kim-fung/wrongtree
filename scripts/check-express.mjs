// Manual hosted compatibility check. Preparation never imports application code.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';

const repo = 'https://github.com/mdn/express-locallibrary-tutorial.git';
const commit = 'c58e408e8634765f0e32e60dd85de9f3dd65063d';
const hashes = {
  'LICENSE': '5537d4d10b76b81b6e8dfd8b644480a4b1efa332fbb0cdb61126c5be781ef7b4',
  'app.js': 'f2d03647edfc1033a19ebce2be19a5b1cbbe5991d7b9469c4aacac20820383de',
  'controllers/authorController.js': 'fac5198112b2ce9411dbc381f8edd1fc178ec4d010ec19dfccba7560b069fc40',
  'controllers/bookController.js': '33ae1a8b4deeffa07e0f1eb2e2b6120ae5f591bf56bdce7faa8f8d5e69c3e065',
  'controllers/bookinstanceController.js': 'ad54d3801d765446aee078b01c84f48cdd7596cb24add4000800e1fb7110df8d',
  'controllers/genreController.js': '8f7db172ae6f5b2d868cb04a153c2fa70c5d4889d244345563319cadf8fe0859',
  'models/author.js': 'ef18c06330e9962d804158464457a587b789c69ea7431a98c6681c1dc14dfd69',
  'models/book.js': '69686a6a895b8383bdcd4dbc5b01ed1309d95bab4b59076e719326a1233c3d98',
  'models/bookinstance.js': '79c9fbfe64d2aa73dd0ad30346e2b656eaecaef228c1ff294b772f754e2162be',
  'models/genre.js': 'cf3954358265f8f3df8de29d22156d0615eafa9538b94cb40076600c07cedc86',
  'package-lock.json': '04d9647d37c10d0d778d3ac7aa4d93fd264a870ed0c8976c34943a426bea9368',
  'package.json': '73a5c3d3af29a6bca8260b01144a9d1abe5e345e12e911fafe4c9be2d110da48',
  'routes/catalog.js': '856fab9b8deb134926f797205dfe18ef985acc54dfe5028f1c930c795295f938',
  'routes/index.js': 'ae6895ef3110f47966b9331d79723267f921e54aad475485163af55f99f28643',
  'routes/users.js': '8548dbdfee0aaf7f6136a9f5ce6443260cb86d30f4f10e3e855a7a618a4a2360',
};

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 60000 }).trim();
}

function verify(tree) {
  assert.equal(git(tree, 'rev-parse', 'HEAD'), commit);
  for (const [file, digest] of Object.entries(hashes)) {
    const path = join(tree, file);
    assert(lstatSync(path).isFile(), file);
    assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'), digest, file);
  }
}

function prepare() {
  assert.equal(process.env.GITHUB_EVENT_NAME, 'workflow_dispatch');
  assert.equal(process.env.TRIAL_RUNNER, 'github-hosted');
  const tree = join(process.env.RUNNER_TEMP, 'express-input');
  process.umask(0o022);
  mkdirSync(tree);
  git(tree, 'init', '-q', '--template=');
  git(tree, 'fetch', '--depth=1', '--no-tags', repo, commit);
  git(tree, 'sparse-checkout', 'set', '--no-cone', ...Object.keys(hashes).map(file => `/${file}`));
  git(tree, 'checkout', '-q', '--detach', commit);
  verify(tree);
  console.log(`${repo} ${commit}: verified ${Object.keys(hashes).length} SHA-256 hashes`);
  execFileSync('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: tree, timeout: 180000, stdio: 'inherit', env: { PATH: process.env.PATH, HOME: process.env.RUNNER_TEMP },
  });
}

// Start the exported app directly, without the database/server bootstrap.
const server = `import { createServer } from 'node:http';
import app from './app.js';
if (process.env.PORT !== '4311') throw new Error('Unexpected port');
createServer(app).listen(4311, '127.0.0.1');`;

const probe = `import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
// Negative control: pass without making the required request.
if (process.argv[2] !== 'missing') {
  const response = await fetch('http://127.0.0.1:4311/users', { redirect: 'error', credentials: 'omit' });
  assert.equal(response.status, 200);
  assert.equal(response.headers.has('set-cookie'), false);
  assert.equal(await response.text(), 'respond with a resource');
  if (process.argv[2] === 'changed') writeFileSync('control.txt', 'changed');
}`;

function check(cwd, name, runtime, exit) {
  const sibling = name === 'sibling';
  const missing = name === 'missing';
  const inputs = ['app.js', 'routes/users.js', 'probe.mjs', 'control.txt'];
  if (sibling) inputs.push('../B/app.js', '../B/routes/users.js');
  const config = {
    services: { api: { entry: sibling ? '../B/start.mjs' : 'start.mjs', port: 4311 } },
    checks: { probe: {
      services: ['api'], inputs,
      command: ['node', 'probe.mjs', name],
      requiredRequests: [{ service: 'api', method: 'GET', path: '/users' }],
      timeouts: { startupMs: 30000, testMs: 15000 },
    } },
  };
  writeFileSync(join(cwd, 'wrongtree.json'), JSON.stringify(config));
  writeFileSync(join(cwd, 'control.txt'), 'initial');
  const result = spawnSync(process.execPath, ['/tool/dist/cli.js', 'run', 'probe', '--agent'], {
    cwd, encoding: 'utf8', timeout: 60000, maxBuffer: 65536, killSignal: 'SIGKILL',
  });
  if (result.error) throw result.error;
  assert.equal(result.status, exit, `${name}: unexpected CLI exit ${result.status}`);
  const report = JSON.parse(result.stdout);
  assert.equal(report.exitCode, exit);
  assert.equal(report.test, 'PASS');
  assert.equal(report.runtime, runtime);
  assert.equal(report.source.status, name === 'changed' ? 'CHANGED' : 'STABLE');
  assert.equal(report.agent.claim, exit === 0 ? 'OBSERVED_RUN' : 'NONE');
  assert(!report.source.incomplete);
  assert.deepEqual(report.coverage, { unobservedLoopback: 0, blockedRedirects: 0 });
  assert.deepEqual(report.requiredRequests, { total: 1, missing: missing ? 1 : 0 });
  assert.equal(report.requests, missing ? 0 : 1);
  assert.deepEqual(report.participants, [{ service: 'api', status: runtime, missingRequests: 0 }]);
  assert.equal(report.modules[0].status, sibling ? 'DIFFERENT' : 'MATCH');
  console.log(`${name}: PASS ${runtime} ${exit}; GET /users observed=${report.requests}; ${report.source.status} ${report.agent.claim}`);
}

function test() {
  assert.equal(process.getuid(), 1000);
  assert.deepEqual(Object.keys(networkInterfaces()), ['lo']);
  const cwd = '/tmp/A';
  cpSync('/input', cwd, { recursive: true, verbatimSymlinks: true });
  git(cwd, 'worktree', 'add', '-q', '--detach', '../B', commit);
  cpSync('/input/node_modules', '/tmp/B/node_modules', { recursive: true, verbatimSymlinks: true });
  for (const tree of [cwd, '/tmp/B']) {
    verify(tree);
    writeFileSync(join(tree, 'start.mjs'), server, { flag: 'wx' });
  }
  writeFileSync(join(cwd, 'probe.mjs'), probe, { flag: 'wx' });
  console.log(`Node ${process.version}; ${git(cwd, '--version')}; both worktrees at ${commit}`);
  check(cwd, 'correct', 'MATCH', 0);
  check(cwd, 'sibling', 'DIFFERENT', 20);
  check(cwd, 'missing', 'UNKNOWN', 22);
  check(cwd, 'changed', 'MATCH', 21);
  check(cwd, 'recovery', 'MATCH', 0);
}

assert.equal(process.version, 'v24.14.0');
if (process.argv[2] === 'prepare') prepare();
else if (process.argv[2] === 'test') test();
else throw new Error('Expected prepare or test');
