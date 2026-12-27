import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import test from 'node:test';
import assert from 'node:assert/strict';
import { isMarkerId, isMarkerPath, readMarker } from '../dist/marker.js';

const path = '/.well-known/wrongtree';
const marker = { service:'api', revision:'a'.repeat(40), build:'build-1', instance:'instance_1' };
const idle = () => new AbortController().signal;
const failed = reason => ({ ok:false, reason });

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(done => { server.close(done); server.closeAllConnections?.(); }));
  return server.address().port;
}
const serve = (t, handler) => listen(t, createServer(handler));
function json(res, body, headers = {}) {
  res.writeHead(200, { 'content-type':'application/json', ...headers });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
async function read(t, body, headers) {
  const port = await serve(t, (_, res) => json(res, body, headers));
  return readMarker(port, path, 5000, idle());
}

test('marker paths and identifiers are strict', () => {
  for (const good of [path, '/a', '/a_b/c-d.json', '/...']) assert.equal(isMarkerPath(good), true, good);
  for (const bad of ['', '/', 'a', '//a', '/a/', '/a//b', '/.', '/..', '/a/../b', '/a/./b', '/a?b', '/a#b', '/%2e%2e',
    '/a\\b', '/a b', '/a\n', '/é', '/a@b', 'http://127.0.0.1/a', `/${'a'.repeat(256)}`, null, 1]) assert.equal(isMarkerPath(bad), false, String(bad));
  for (const good of ['a', '0', 'A.b_c-d', 'a'.repeat(128)]) assert.equal(isMarkerId(good), true, good);
  for (const bad of ['', '.a', '-a', '_a', 'a b', 'a\n', 'a/b', 'é', 'a'.repeat(129), null, 1, ['a']]) assert.equal(isMarkerId(bad), false, String(bad));
});

test('one plain GET returns only the known marker fields', async t => {
  const seen = [];
  const port = await serve(t, (req, res) => {
    seen.push(req);
    json(res, { ...marker, requests:['r1','r2'], secret:'do-not-echo' }, { 'content-type':'Application/JSON; charset=utf-8' });
  });
  assert.deepEqual(await readMarker(port, path, 5000, idle()), { ok:true, value:{ ...marker, requests:['r1','r2'] } });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].method, 'GET');
  assert.equal(seen[0].url, path);
  assert.equal(seen[0].headers.host, `127.0.0.1:${port}`);
  assert.equal(seen[0].headers.authorization, undefined);
  assert.equal(seen[0].headers.cookie, undefined);
});

test('sha256 revisions, empty requests and the request limit are accepted', async t => {
  for (const extra of [{}, { revision:'0'.repeat(64) }, { requests:[] }, { requests:Array(128).fill('r') }]) {
    const value = { ...marker, ...extra };
    assert.deepEqual(await read(t, value), { ok:true, value });
  }
});

test('malformed markers are invalid', async t => {
  const bodies = ['', '{', 'null', '[]', '"text"', Buffer.from([0x22, 0xff, 0x22]),
    ...Object.keys(marker).map(key => ({ ...marker, [key]:undefined })),
    { ...marker, service:'bad name' }, { ...marker, build:1 }, { ...marker, instance:'a'.repeat(129) },
    { ...marker, revision:'a'.repeat(39) }, { ...marker, revision:'A'.repeat(40) }, { ...marker, revision:'a'.repeat(50) },
    { ...marker, requests:null }, { ...marker, requests:'r' }, { ...marker, requests:['bad id'] },
    { ...marker, requests:Array(129).fill('r') }];
  for (const body of bodies) assert.deepEqual(await read(t, body), failed('invalid'), JSON.stringify(body));
  assert.deepEqual(await read(t, marker, { 'content-type':'text/html' }), failed('invalid'));
  assert.deepEqual(await read(t, marker, { 'content-encoding':'gzip' }), failed('invalid'));
});

test('identity evidence rejects cached and partial responses even with valid JSON',async t=>{
  for (const headers of [{age:'9'},{age:'invalid'},{'content-range':'bytes 0-9/20'},{warning:'110 proxy "Response is stale"'}]) {
    assert.equal((await read(t,marker,headers)).ok,false);
  }
  assert.equal((await read(t,marker,{age:'0'})).ok,true);
});

test('redirects are not followed and other statuses are http failures', async t => {
  let hits = 0;
  const port = await serve(t, (req, res) => {
    hits++;
    if (req.url === '/target') return json(res, marker);
    res.writeHead(req.url === '/redirect' ? 302 : Number(req.url.slice(1)), { location:'/target', 'content-type':'application/json' });
    res.end();
  });
  for (const route of ['/redirect', '/201', '/204', '/404', '/500']) assert.deepEqual(await readMarker(port, route, 5000, idle()), failed('http'), route);
  assert.equal(hits, 5);
});

test('only known Vite refusal codes on 503 can reach diagnostics',async t=>{
  for(const [status,state,reason] of [[503,'vite-change','vite-change'],[503,'private-path','http'],
    [503,'vite-other','http'],[503,['vite-change','private-id'],'http'],[404,'vite-add','http']]) {
    const port=await serve(t,(_,res)=>{
      res.writeHead(status,{'x-wrongtree-marker-state':state});res.end('private-response');
    });
    assert.deepEqual(await readMarker(port,path,5000,idle()),failed(reason));
  }
});

test('the body limit applies to declared and streamed sizes', async t => {
  const text = JSON.stringify(marker);
  const exact = text + ' '.repeat(16 * 1024 - text.length);
  assert.equal((await read(t, exact)).ok, true);
  assert.deepEqual(await read(t, exact + ' '), failed('oversize'));
  const port = await serve(t, (_, res) => {
    res.writeHead(200, { 'content-type':'application/json' });
    res.write(exact);
    res.write(' ');
  });
  assert.deepEqual(await readMarker(port, path, 5000, idle()), failed('oversize'));
});

test('the deadline is absolute for silent and dripping services', async t => {
  const silent = await serve(t, () => {});
  assert.deepEqual(await readMarker(silent, path, 100, idle()), failed('timeout'));
  const dripping = await serve(t, (_, res) => {
    res.writeHead(200, { 'content-type':'application/json' });
    const drip = setInterval(() => res.write(' '), 20);
    res.on('close', () => clearInterval(drip));
  });
  assert.deepEqual(await readMarker(dripping, path, 200, idle()), failed('timeout'));
});

test('cancellation is unavailable and closes the connection', async t => {
  let hits = 0;
  const controller = new AbortController();
  let closed;
  const port = await serve(t, (_, res) => {
    hits++;
    closed = once(res, 'close');
    controller.abort();
  });
  assert.deepEqual(await readMarker(port, path, 5000, controller.signal), failed('unavailable'));
  await closed;
  assert.deepEqual(await readMarker(port, path, 5000, controller.signal), failed('unavailable'));
  assert.equal(hits, 1);
});

test('refused, truncated, upgraded and non-HTTP connections are unavailable', async t => {
  const unused = createServer();
  unused.listen(0, '127.0.0.1');
  await once(unused, 'listening');
  const { port } = unused.address();
  await new Promise(done => unused.close(done));
  assert.deepEqual(await readMarker(port, path, 5000, idle()), failed('unavailable'));

  for (const raw of ['', 'not http\r\n\r\n', 'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n',
    `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n${JSON.stringify(marker)}`]) {
    const server = await listen(t, createTcpServer(socket => {
      socket.on('error', () => {});
      socket.once('data', () => socket.end(raw));
    }));
    assert.deepEqual(await readMarker(server, path, 5000, idle()), failed('unavailable'), raw);
  }
});

test('a body ended by connection close is read in full', async t => {
  const port = await listen(t, createTcpServer(socket => {
    socket.on('error', () => {});
    socket.once('data', () => socket.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(marker)}`));
  }));
  assert.deepEqual(await readMarker(port, path, 5000, idle()), { ok:true, value:marker });
});

test('invalid arguments never reach the service', async t => {
  let hits = 0;
  const port = await serve(t, (_, res) => { hits++; json(res, marker); });
  for (const args of [[0, path, 100], [65536, path, 100], [1.5, path, 100], [String(port), path, 100], [port, '/', 100],
    [port, '/a?b', 100], [port, path, 0], [port, path, NaN], [port, path, 2 ** 31]]) {
    assert.deepEqual(await readMarker(...args, idle()), failed('invalid'), String(args));
  }
  assert.equal(hits, 0);
});

test('proxy environment settings are ignored', async t => {
  let proxied = 0;
  const proxy = await serve(t, (_, res) => { proxied++; res.end(); });
  const port = await serve(t, (_, res) => json(res, marker));
  const code = `import { readMarker } from ${JSON.stringify(new URL('../dist/marker.js', import.meta.url).href)};
    console.log(JSON.stringify(await readMarker(${port}, '${path}', 5000, new AbortController().signal)));`;
  const url = `http://127.0.0.1:${proxy}`;
  const env = { ...process.env, NODE_USE_ENV_PROXY:'1', HTTP_PROXY:url, http_proxy:url, NO_PROXY:'', no_proxy:'' };
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { env, stdio:['ignore','pipe','inherit'] });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  const [status] = await once(child, 'close');
  assert.equal(status, 0);
  assert.deepEqual(JSON.parse(output), { ok:true, value:marker });
  assert.equal(proxied, 0);
});
