import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import test from 'node:test';

const preload = new URL('../dist/observe.js', import.meta.url).href;
const header = 'x-wrongtree-request';

const app = `
import { createServer } from 'node:http';
const { API, OUTSIDE, PORT, HOST } = process.env;
createServer((req, res) => {
  const seen = 'x-wrongtree-request' in req.headers || req.rawHeaders.some(h => /wrongtree/i.test(h));
  const reply = work => work.then(text => res.end(text), () => res.writeHead(502).end());
  if (req.url === '/redirect') return res.writeHead(302, { location: OUTSIDE }).end();
  if (req.url === '/bounce') return res.writeHead(308, { location: '/redirect' }).end();
  if (req.url.startsWith('/start')) return res.writeHead(307, { location: 'middle' }).end();
  if (req.url === '/middle') return res.writeHead(303, { location: '/finish' }).end();
  if (req.url === '/finish') return res.end(req.method + ':' + req.headers['x-example']);
  if (req.url === '/loop') return res.writeHead(301, { location: '/loop' }).end();
  if (req.url === '/credentials') return res.writeHead(302, { location: 'http://user:secret@' + req.headers.host }).end();
  if (req.url === '/mixed') return reply(Promise.all([fetch(API), fetch(OUTSIDE + '/secret')]).then(() => 'ok'));
  if (req.url === '/hop') return reply(fetch(API + '/redirect').then(r => r.text()));
  if (req.url === '/outside') return reply(fetch(OUTSIDE, { headers: req.headers }).then(r => r.text()));
  if (req.url === '/body') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => reply(fetch(API + '/price').then(r => r.text()).then(price => body + price)));
    return;
  }
  if (API && req.url === '/checkout') return reply(fetch(new Request(API + '/price')).then(r => r.text()));
  res.end(seen ? 'visible' : '80');
}).listen(Number(PORT), HOST || undefined);
`;

async function listen(handler) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

async function waitFor(done) {
  for (let i = 0; i < 200; i++) {
    if (done()) return;
    await sleep(25);
  }
  assert.fail('Timed out');
}

async function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'wrongtree observe '));
  const dir = join(root, 'evidence');
  mkdirSync(dir);
  writeFileSync(join(root, 'app.mjs'), app);
  const children = [];
  const outsideHeaders = [];
  const outside = await listen((req, res) => { outsideHeaders.push(req.headers[header]); res.end('outside'); });
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }
    outside.closeAllConnections();
    outside.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });
  const reserved = [await listen(), await listen()];
  const [web, api] = reserved.map(server => server.address().port);
  await Promise.all(reserved.map(server => new Promise(done => server.close(done))));
  const id = randomUUID();
  const env = { ...process.env, WRONGTREE_ID: id, WRONGTREE_DIR: dir, WRONGTREE_PORTS: `${web},${api}`,
    WEB: `http://127.0.0.1:${web}`, OUTSIDE: `http://127.0.0.1:${outside.address().port}` };
  delete env.NODE_TEST_CONTEXT;
  const node = (args, extra = {}) => {
    const child = spawn(process.execPath, ['--import', preload, ...args], {
      cwd: root, env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    return child;
  };
  const service = (name, port, extra) => node(['app.mjs'], {
    WRONGTREE_SERVICE: name, WRONGTREE_PORT: String(port), PORT: String(port), ...extra });
  service('api', api, { HOST: '127.0.0.1' });
  service('web', web, { API: `http://127.0.0.1:${api}` });
  await waitFor(() => ['api.ready', 'web.ready'].every(name => existsSync(join(dir, name))));
  return {
    id, dir, env, node, outsideHeaders,
    files: () => readdirSync(dir).filter(name => !name.endsWith('.ready')).sort(),
    async script(code, extra) {
      const child = node(['--input-type=module', '-e', code], extra);
      let output = '', error = '';
      child.stdout.on('data', chunk => { output += chunk; });
      child.stderr.on('data', chunk => { error += chunk; });
      const [status] = await once(child, 'close');
      assert.equal(status, 0, error);
      return JSON.parse(output);
    },
  };
}

const requests = files => files.filter(name => name.startsWith('request-')).map(name => name.slice(8));

function markers(s, prefix, count) {
  const names = s.files().filter(name => name.startsWith(prefix + '-'));
  assert.equal(names.length, count);
  for (const name of names) {
    assert.match(name.slice(prefix.length + 1), /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    assert.equal(statSync(join(s.dir, name)).size, 0);
  }
}

test('concurrent requests keep separate evidence for each service', async t => {
  const s = await setup(t);
  const result = await s.script(`
    const get = path => fetch(process.env.WEB + path).then(r => r.text());
    const body = fetch(process.env.WEB + '/body', { method: 'POST', body: 'total ' }).then(r => r.text());
    console.log(JSON.stringify(await Promise.all([get('/checkout'), get('/checkout'), body, get('/price')])));
  `);
  assert.deepEqual(result, ['80', '80', 'total 80', '80']);
  await waitFor(() => s.files().length === 11);
  const files = s.files();
  const ids = requests(files);
  assert.equal(ids.length, 4);
  assert.ok(ids.every(id => files.includes(`web.${id}.hit`)));
  assert.equal(ids.filter(id => files.includes(`api.${id}.hit`)).length, 3);
});

test('correlation never reaches undeclared destinations or redirects', async t => {
  const s = await setup(t);
  const result = await s.script(`
    const { WEB, OUTSIDE } = process.env;
    const direct = await (await fetch(OUTSIDE)).text();
    const forwarded = await (await fetch(WEB + '/outside')).text();
    const followed = await fetch(WEB + '/bounce', { headers: { authorization: 'private', cookie: 'session=secret' } })
      .then(() => 'followed', () => 'rejected');
    const manual = (await fetch(WEB + '/redirect', { redirect: 'manual' })).status;
    const hop = (await fetch(WEB + '/hop')).status;
    console.log(JSON.stringify({ direct, forwarded, followed, manual, hop }));
  `);
  assert.deepEqual(result, { direct: 'outside', forwarded: 'outside', followed: 'rejected', manual: 302, hop: 502 });
  assert.deepEqual(s.outsideHeaders, [undefined, undefined]);
  assert.equal(requests(s.files()).length, 4);
  markers(s, 'unobserved', 2);
  markers(s, 'redirect', 2);
});

test('mixed direct and nested loopback fetches count separately without recording destinations', async t => {
  const s = await setup(t);
  await (await fetch(s.env.WEB + '/mixed')).text(); // unrelated service traffic
  assert.deepEqual(s.files(), []);
  const result = await s.script(`
    const { WEB, OUTSIDE } = process.env;
    const direct = await (await fetch(new Request(OUTSIDE + '/private?token=secret'))).text();
    const nested = await (await fetch(WEB + '/mixed')).text();
    console.log(JSON.stringify({ direct, nested }));
  `);
  assert.deepEqual(result, { direct: 'outside', nested: 'ok' });
  assert.deepEqual(s.outsideHeaders, [undefined, undefined, undefined]);
  await waitFor(() => s.files().length >= 5);
  markers(s, 'unobserved', 2);
  const [id] = requests(s.files());
  assert.deepEqual(s.files().filter(n => !n.startsWith('unobserved-')), [`api.${id}.hit`, `request-${id}`, `web.${id}.hit`]);
});

test('loopback aliases and HTTPS count even on failure; unrelated fetches do not', async t => {
  const s = await setup(t);
  await s.script(`
    const signal = AbortSignal.abort();
    const origins = ['http://localhost', 'http://[::1]', 'http://127.3.2.1', 'http://[::ffff:127.0.0.1]',
      process.env.WEB.replace('http:', 'https:'), 'http://127.example.org', 'data:text/plain,ok'];
    await Promise.allSettled(origins.map(origin => fetch(origin + '/secret', { signal })));
    console.log(true);
  `);
  markers(s, 'unobserved', 5);
  assert.equal(s.files().length, 5);
});

test('safe redirects preserve GET, HEAD and headers; scopes use only the original exact port and pathname', async t => {
  const s = await setup(t);
  const [web, api] = s.env.WRONGTREE_PORTS.split(',').map(Number);
  const routes = [[api, '/start'], [web, '/start'], [web, '/finish'], [web, '/start/']]
    .map(([port, path]) => ({ port, path, services: ['web'] }));
  const result = await s.script(`
    const url = process.env.WEB + '/start?private=secret';
    const get = await fetch(new Request(url, { headers: { 'x-example': 'value' } }));
    const head = await fetch(url, { method: 'HEAD' });
    const manual = await fetch(process.env.WEB + '/starter', { redirect: 'manual' });
    console.log(JSON.stringify([get.redirected, get.url, await get.text(), head.redirected, head.body, manual.status]));
  `, { WRONGTREE_ROUTES: JSON.stringify(routes) });
  assert.deepEqual(result, [true, s.env.WEB + '/finish', 'GET:value', true, null, 307]);
  await waitFor(() => s.files().length >= 8);
  const files = s.files();
  const ids = requests(files);
  assert.equal(ids.length, 3);
  assert.ok(ids.every(id => files.includes(`web.${id}.hit`)));
  assert.equal(ids.filter(id => files.includes(`scope-${id}-1`)).length, 2);
  const hops=files.filter(n=>n.startsWith('hop-'));
  assert.equal(hops.length,4);
  assert.ok(hops.every(hop=>ids.includes(hop.slice(4,40)) && files.includes(`web.${hop.slice(-36)}.hit`)));
  assert.equal(files.length,16);
});

test('redirect limits, credentials, unsupported replay and explicit error reject anonymously; abort is preserved', async t => {
  const s = await setup(t);
  const result = await s.script(`
    const run = (path, init) => fetch(process.env.WEB + path, init).then(() => 'followed', e => e.message);
    console.log(JSON.stringify(await Promise.all([run('/loop'), run('/credentials'), run('/start', { method: 'POST', body: 'secret' }),
      run('/start', { redirect: 'error' }), run('/start', { signal: AbortSignal.abort(new Error('cancelled')) })])));
  `);
  assert.deepEqual(result, ['fetch failed', 'fetch failed', 'fetch failed', 'fetch failed', 'cancelled']);
  markers(s, 'redirect', 4);
  markers(s, 'unobserved', 0);
});

test('uncorrelated, stale and malformed requests leave no evidence', async t => {
  const s = await setup(t);
  const values = [undefined, s.id, `${randomUUID()}:${randomUUID()}`, `${s.id}:../escape`, `${s.id}:${randomUUID()}:x`];
  for (const value of values) {
    const response = await fetch(`${s.env.WEB}/checkout`, { headers: value ? { [header]: value } : {} });
    assert.equal(await response.text(), '80');
  }
  // A valid request afterwards shows that observation was active throughout.
  const id = randomUUID();
  await (await fetch(`${s.env.WEB}/checkout`, { headers: { [header]: `${s.id}:${id}` } })).text();
  await waitFor(() => s.files().length >= 2);
  assert.deepEqual(s.files(), [`api.${id}.hit`, `web.${id}.hit`]);
});

test('readiness needs the expected port and settings must be valid', async t => {
  const s = await setup(t);
  const other = s.node(['--input-type=module', '-e', `
    import { createServer } from 'node:http';
    const server = createServer().listen(0, '127.0.0.1', () => server.close());
  `], { WRONGTREE_SERVICE: 'other', WRONGTREE_PORT: s.env.WRONGTREE_PORTS.split(',')[0] });
  assert.equal((await once(other, 'close'))[0], 0);
  assert.ok(!existsSync(join(s.dir, 'other.ready')));
  const unsafe = s.node(['-e', ''], { WRONGTREE_SERVICE: '../web', WRONGTREE_PORT: '1' });
  assert.notEqual((await once(unsafe, 'close'))[0], 0);
});
