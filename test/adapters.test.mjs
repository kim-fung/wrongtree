import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import * as adapters from '../dist/adapters.js';
import { readMarker } from '../dist/marker.js';

const { express, fastify, nest, vite, nextApp, nextPages } = adapters;
const options = { service:'api', revision:'a'.repeat(40), build:'build-1' };
const path = '/__build.json';

async function serve(t, handler) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return server.address().port;
}

const withNext = handler => (req, res) => handler(req, res, () => res.writeHead(418).end());
const read = (port, at = path) => readMarker(port, at, 5000, new AbortController().signal);

async function mountFastify(plugin) {
  let route;
  await plugin({ route: value => { route = value; } });
  return { route, handler(req, res) {
    const reply = {
      code(status) { res.statusCode = status; return reply; },
      headers(values) { for (const [key, value] of Object.entries(values)) res.setHeader(key, value); return reply; },
      send(body) { res.end(body); return reply; },
    };
    route.handler({ raw:req }, reply);
  } };
}

function mountVite(plugin, watch, experimental) {
  const watcher = new EventEmitter();
  let handler;
  plugin.configureServer({ watcher, config:{ server:{ watch }, experimental }, middlewares:{ use: value => { handler = value; } } });
  return { watcher, handler:withNext(handler) };
}

function mountApp(route) {
  return async (req, res) => {
    const response = route.GET(new Request(`http://localhost${req.url}`, { headers:{ host:req.headers.host } }));
    res.writeHead(response.status, Object.fromEntries(response.headers)).end(await response.text());
  };
}

const mounts = {
  express: async value => withNext(value),
  nest: async value => withNext(value),
  fastify: async value => (await mountFastify(value)).handler,
  vite: async value => mountVite(value).handler,
  nextApp: async value => mountApp(value),
  nextPages: async value => value,
};

function environment(t, value) {
  const previous = process.env.NODE_ENV;
  t.after(() => { if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; });
  process.env.NODE_ENV = value;
}

for (const [name, mount] of Object.entries(mounts)) {
  test(`${name} serves a stable marker the reader accepts and reports explicit requests`, async t => {
    const input = { ...options };
    const adapter = adapters[name](input);
    const port = await serve(t, await mount(adapter));
    input.build = 'mutated';

    const first = await read(port);
    assert.equal(first.ok, true);
    const { instance, ...rest } = first.value;
    assert.deepEqual(rest, options);
    assert.deepEqual(await read(port), first);

    assert.equal(adapter.report('order-1'), true);
    assert.equal(adapter.report('bad id'), false);
    assert.deepEqual((await read(port)).value, { ...options, instance, requests:['order-1'] });

    const other = await read(await serve(t, await mount(adapters[name](options))));
    assert.notEqual(other.value.instance, instance);
    assert.equal(other.value.requests, undefined);
  });

  test(`${name} hides the marker from other hosts and in production`, async t => {
    const adapter = adapters[name](options);
    const port = await serve(t, await mount(adapter));
    const { request } = await import('node:http');
    const status = host => new Promise((resolve, reject) => {
      request({ host:'127.0.0.1', port, path, headers:{ host } }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject).end();
    });
    const hidden = name === 'fastify' || name.startsWith('next') ? 404 : 418;
    assert.equal(await status(`localhost:${port}`), 200);
    assert.equal(await status('[::1]'), 200);
    assert.equal(await status('attacker.example'), hidden);
    assert.equal(await status('127.0.0.1.attacker.example'), hidden);

    environment(t, 'production');
    assert.equal(await status(`localhost:${port}`), hidden);
    assert.equal(adapter.report('order-1'), false);
  });

  test(`${name} rejects invalid identity values`, () => {
    for (const extra of [{ service:undefined }, { service:'bad name' }, { build:'' }, { revision:'HEAD' },
      { revision:'A'.repeat(40) }, { revision:undefined }, { path:'build.json' }, { path:'/a/../b' }, { path:'/a?b' }]) {
      assert.throws(() => adapters[name]({ ...options, ...extra }), TypeError);
    }
  });
}

test('peers outside loopback are refused even with a local Host header', async () => {
  const call = remoteAddress => {
    let passed = false;
    let status;
    express(options)({ method:'GET', url:path, headers:{ host:'127.0.0.1:3000' }, socket:{ remoteAddress } },
      { writeHead: value => { status = value; }, end() {} }, () => { passed = true; });
    return passed ? 'next' : status;
  };
  for (const address of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) assert.equal(call(address), 200);
  for (const address of ['192.168.1.4', '::ffff:10.0.0.1', undefined]) assert.equal(call(address), 'next');
});

test('middleware only answers GET on the exact path', async t => {
  for (const create of [express, nest]) {
    const port = await serve(t, withNext(create({ ...options, path:'/internal/build.json' })));
    const status = async (at, method = 'GET') => (await fetch(`http://127.0.0.1:${port}${at}`, { method })).status;
    assert.equal((await read(port, '/internal/build.json')).ok, true);
    assert.equal(await status('/internal/build.json?x=1'), 200);
    assert.equal(await status('/internal/build.json', 'POST'), 418);
    assert.equal(await status('/internal/build.json/'), 418);
    assert.equal(await status(path), 418);
  }
});

test('fastify registers only the configured GET route', async () => {
  const { route } = await mountFastify(fastify({ ...options, path:'/build' }));
  assert.equal(route.method, 'GET');
  assert.equal(route.url, '/build');
  assert.equal(route.exposeHeadRoute, false);
});

test('Next.js Pages refuses other methods', async t => {
  const port = await serve(t, nextPages(options));
  assert.equal((await fetch(`http://127.0.0.1:${port}${path}`, { method:'POST' })).status, 404);
});

test('reported requests stay recent, unique and within the reader limit', async t => {
  const marker = express(options);
  const port = await serve(t, withNext(marker));
  for (let i = 0; i < 200; i++) marker.report(`r${i}`);
  marker.report('r150');
  const short = (await read(port)).value.requests;
  assert.equal(short.length, 128);
  assert.equal(new Set(short).size, 128);
  assert.equal(short.at(-1), 'r150');
  assert.equal(short.includes('r71'), false);

  for (let i = 0; i < 128; i++) marker.report(`${i}-`.padEnd(128, 'x'));
  const long = await read(port);
  assert.equal(long.ok, true);
  assert.equal(long.value.requests.at(-1), '127-'.padEnd(128, 'x'));
});

test('vite stops claiming an identity after any watched change, even across restarts', async t => {
  for (const event of ['change', 'add', 'unlink']) {
    const plugin = vite(options);
    assert.equal(plugin.apply, 'serve');
    const { watcher, handler } = mountVite(plugin);
    const port = await serve(t, handler);
    assert.equal((await read(port)).ok, true);
    watcher.emit('all', event, 'src/main.ts');
    const reason={change:'vite-change',add:'vite-add',unlink:'vite-remove'}[event];
    assert.deepEqual(await read(port), { ok:false, reason });
    assert.equal((await fetch(`http://127.0.0.1:${port}${path}`)).status, 503);
    assert.equal(plugin.report('order-1'), false);
    assert.deepEqual(await read(await serve(t, mountVite(plugin).handler)), { ok:false, reason });
  }
});

test('vite renews its instance on restart and makes no claim without a watcher', async t => {
  const plugin = vite(options);
  const first = await read(await serve(t, mountVite(plugin).handler));
  plugin.report('order-1');
  const second = await read(await serve(t, mountVite(plugin).handler));
  assert.notEqual(second.value.instance, first.value.instance);
  assert.equal(second.value.requests, undefined);
  assert.deepEqual(await read(await serve(t, mountVite(vite(options), null).handler)), { ok:false, reason:'vite-unwatched' });
  const bundled = mountVite(vite(options), undefined, { bundledDev:true });
  assert.deepEqual(await read(await serve(t, bundled.handler)), { ok:false, reason:'vite-unwatched' });
});

test('an edit on the retiring watcher during restart still invalidates the replacement',async t=>{
  const plugin=vite(options);
  const old=mountVite(plugin);
  const oldPort=await serve(t,old.handler);
  const next=mountVite(plugin);
  const port=await serve(t,next.handler);
  old.watcher.emit('all','change','secret.js');
  assert.deepEqual(await read(oldPort),{ok:false,reason:'vite-replaced'});
  assert.deepEqual(await read(port),{ok:false,reason:'vite-change'});
  assert.equal(plugin.report('late'),false);
});

test('Vite keeps the first watcher failure private',async t=>{
  const plugin=vite(options);
  const next=mountVite(plugin);
  const port=await serve(t,next.handler);
  next.watcher.emit('error',new Error('private-directory'));
  next.watcher.emit('all','add','should-not-escape.js');
  assert.deepEqual(await read(port),{ok:false,reason:'vite-watch-error'});
  assert.equal(plugin.report('late'),false);
  const response=await fetch(`http://127.0.0.1:${port}${path}`);
  assert.equal(response.status,503);
  assert.equal(response.headers.get('cache-control'),'no-store');
  assert.doesNotMatch(await response.text(),/private|secret|should-not/);
});

test('Next.js App responses are uncached JSON', () => {
  const response = nextApp(options).GET(new Request('http://localhost/', { headers:{ host:'localhost:3000' } }));
  assert.equal(response.headers.get('content-type'), 'application/json');
  assert.equal(response.headers.get('cache-control'), 'no-store');
});
