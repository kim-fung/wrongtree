import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const python = ['python3', 'python'].find(command => spawnSync(command,
  ['-I', '-c', 'import sys; sys.exit(sys.version_info < (3,10))']).status === 0);

function check(name, code) {
  test(name, { skip: python ? false : 'requires Python 3.10+' }, () => {
    const result = spawnSync(python, ['-E', '-B', '-S', '-'], {
      cwd: new URL('../integrations/python/', import.meta.url), encoding: 'utf8', timeout: 15000,
      input: `
import asyncio, json, os, tempfile, wrongtree
from pathlib import Path
from unittest import TestCase
from uuid import uuid4
raises = TestCase().assertRaises
tmp = tempfile.TemporaryDirectory()
root = Path(tmp.name)
check, rid = str(uuid4()), str(uuid4())
header = check + ':' + rid
hit = root / ('api.' + rid + '.hit')
for key in list(os.environ):
    if key.startswith('WRONGTREE_'): del os.environ[key]
os.environ.update(WRONGTREE_DIR=str(root), WRONGTREE_ID=check, WRONGTREE_PORT='8000',
                  WRONGTREE_PORTS='8000', WRONGTREE_SERVICE='api')
def env(value=header, port='8000'):
    return dict(HTTP_X_WRONGTREE_REQUEST=value, SERVER_PORT=port)
def scope(value=header):
    return dict(type='http', server=('127.0.0.1',8000), headers=[(b'X-WrongTree-Request',value.encode())])
${code}
tmp.cleanup()
`,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  });
}

check('managed WSGI reaches readiness with numeric loopback metadata and no reverse DNS', `
import serve, socket, sys
from wsgiref.simple_server import WSGIServer
entry = root / 'api.py'
entry.write_text('def app(environ, respond): return []', encoding='utf8')
os.environ.update(WRONGTREE_ENTRY=str(entry), WRONGTREE_ROOT=str(root), WRONGTREE_PORT='0')
sys.argv = ['serve.py', 'wsgi', 'app', sys.executable, '']
def denied(*args):
    raise AssertionError('unexpected reverse DNS')
def check_ready(server):
    assert (root / 'api.ready').is_file()
    host, port = server.socket.getsockname()
    assert server.base_environ['SERVER_NAME'] == host == '127.0.0.1'
    assert port > 0 and server.base_environ['SERVER_PORT'] == str(port)
socket.getfqdn = socket.gethostbyaddr = denied
WSGIServer.serve_forever = check_ready
serve.main()
assert (root / 'api.ready').is_file()
`);

check('Python WSGI hides reserved headers and records only completed responses on the configured port', `
events = []
def start(status, headers): return events.append
simple = wrongtree.wsgi(lambda e, respond: [b'ok'])
assert len(simple(env(),start)) == 1
assert list(simple(env(),start)) == [b'ok'] and not hit.exists()
@wrongtree.wsgi
def app(e, respond):
    assert 'HTTP_X_WRONGTREE_REQUEST' not in e
    respond('200 OK', [])(b'write')
    try:
        yield b'chunk'
        if e.get('error'): raise LookupError()
    finally:
        events.append('closed')
for e in [env(port='9000'),env('other:'+rid),env(header+':'),env(header+'\\n'),env(check+':../bad')]:
    assert list(app(e,start)) == [b'chunk']
response = app(env(),start)
assert next(response) == b'chunk'
response.close()
assert events == [b'write','closed'] * 6
with raises(LookupError): list(app(dict(env(),error=True),start))
assert not list(root.iterdir())
response = app(env(),start)
assert next(response) == b'chunk' and not hit.exists()
assert list(response) == [] and hit.read_bytes() == b''
hit.unlink()
root.rmdir()
assert list(app(env(),start)) == [b'chunk']
`);

check('Python ASGI handles streaming, disconnects, errors, trailers and protocol passthrough', `
async def receive(): return {'type':'http.disconnect'}
async def send(msg):
    assert not hit.exists()
    if msg.get('fail'): raise OSError()
@wrongtree.asgi
async def app(s,recv,emit):
    if s['type'] != 'http': return s
    assert s['headers'] == []
    mode = s.get('mode')
    await emit(dict(type='http.response.start',status=200,trailers=mode in ('pending','trailers')))
    if mode == 'disconnect': await recv()
    await emit(dict(type='http.response.body',body=b'chunk',more_body=mode=='partial',fail=mode=='failed'))
    if mode == 'raise': raise LookupError()
    if mode == 'trailers': await emit(dict(type='http.response.trailers',headers=[]))
async def run():
    lifespan = dict(type='lifespan')
    assert await app(lifespan,receive,send) is lifespan
    for mode in ['pending','partial','disconnect']:
        await app(dict(scope(),mode=mode),receive,send)
    for s in [scope(header+':'),dict(scope(),server=None),dict(scope(),headers=scope()['headers']*2)]:
        await app(s,receive,send)
    with raises(OSError): await app(dict(scope(),mode='failed'),receive,send)
    with raises(LookupError): await app(dict(scope(),mode='raise'),receive,send)
    assert not list(root.iterdir())
    await app(dict(scope(),mode='trailers'),receive,send)
    assert hit.read_bytes() == b''
asyncio.run(run())
`);

check('Python GET scopes test requests, isolates concurrent service calls and refuses redirects and ambiguous URLs', `
from http.server import HTTPServer, BaseHTTPRequestHandler
from threading import Thread
seen = []
class Handler(BaseHTTPRequestHandler):
    def log_message(self,*args): pass
    def do_GET(self):
        value = self.headers['x-wrongtree-request']
        seen.append((self.path,value,set(root.iterdir())))
        self.send_response(302 if self.path == '/redirect' else 200)
        self.send_header('Location','/never')
        self.end_headers()
        self.wfile.write(value.encode())
with HTTPServer(('127.0.0.1',0),Handler) as server:
    Thread(target=server.serve_forever,daemon=True).start()
    port = server.server_port
    base = 'http://127.0.0.1:' + str(port)
    os.environ.update(WRONGTREE_PORTS=f'8000,{port}',HTTP_PROXY='http://127.0.0.1:1',NO_PROXY='',
        WRONGTREE_ROUTES=json.dumps([dict(port=8000,path='/buy'),dict(port=port,path='/buy')]))
    with raises(RuntimeError): wrongtree.get(base)
    @wrongtree.wsgi
    def service(e,start):
        start('200 OK',[])
        yield wrongtree.get(base)
    response = service(env(),lambda *args: None)
    assert next(response) == header.encode()
    with raises(RuntimeError): wrongtree.get(base)
    response.close()
    @wrongtree.asgi
    async def downstream(s,recv,send):
        await asyncio.sleep(0)
        assert await asyncio.to_thread(wrongtree.get,base) == s['want'].encode()
    async def run():
        await asyncio.gather(*(downstream(dict(scope(v),want=v),None,None)
            for v in (header,check+':'+str(uuid4()))))
    asyncio.run(run())
    assert len(seen) == 3 and not list(root.iterdir())
    del os.environ['WRONGTREE_SERVICE']
    for bad in [base.replace('http:', 'https:'),base.replace('127.0.0.1','localhost'),
                base.replace('127.0.0.1','a@127.0.0.1'),'http://127.0.0.1:1','http://127.0.0.1',
                base+'/#x',base+'//other',base+'/../x',base+'/%2e./x',base+'/x\\n',base+'/x\\\\y']:
        with raises(ValueError): wrongtree.get(bad)
    assert len(seen) == 3 and not list(root.iterdir())
    value = wrongtree.get(base+'/buy?private',timeout=2).decode()
    assert value.startswith(check+':') and value != header
    request = value.split(':')[1]
    files = {root/('request-'+request),root/('scope-'+request+'-1')}
    assert seen[-1] == ('/buy?private',value,files)
    assert set(root.iterdir()) == files and all(p.read_bytes()==b'' for p in files)
    with raises(ValueError): wrongtree.get(base+'/redirect')
    assert len(seen) == 5 and len(list(root.glob('redirect-*'))) == 1
    del os.environ['WRONGTREE_ID']
    with raises(RuntimeError): wrongtree.get(base)
    server.shutdown()
`);

check('Python identity wrappers are explicit, local, validated and keep bounded reported IDs', `
options = dict(service='api',revision='a'*40,build='dev')
for factory in [wrongtree.identity_wsgi, wrongtree.identity_asgi]:
    for bad in [dict(service='/'),dict(build=''),dict(revision='a'*39),dict(path='/../file')]:
        with raises(ValueError): factory(None,**(options|bad))
app = wrongtree.identity_wsgi(lambda *args: [b'fallback'],**options)
e = dict(REQUEST_METHOD='GET',PATH_INFO='/__build.json',HTTP_HOST='127.0.0.1:8000',REMOTE_ADDR='127.0.0.1')
def start(status,headers):
    assert status == '200 OK' and dict(headers)['Content-Type'] == 'application/json'
for bad in [dict(HTTP_HOST='example.com'),dict(REMOTE_ADDR='192.0.2.1'),dict(REQUEST_METHOD='POST')]:
    assert app(e|bad,start) == [b'fallback']
first = json.loads(app(e,start)[0])
assert first == dict(options,instance=first['instance'])
empty = wrongtree.identity_wsgi(None,report_requests=True,**options)
assert json.loads(empty(e,start)[0])['requests'] == []
assert not app.report('raw/path')
for i in range(150): assert app.report(str(i).zfill(128))
body = app(e,start)[0]
assert len(body) <= 16384 and json.loads(body)['instance'] == first['instance']
assert len(json.loads(body)['requests']) <= 128 and json.loads(body)['requests'][-1] == '149'.zfill(128)
async def fallback(*args): return 'fallback'
async def run():
    messages = []
    async def send(message): messages.append(message)
    app = wrongtree.identity_asgi(fallback,path='/id',**options)
    s = dict(type='http',method='GET',path='/id',headers=[(b'host',b'localhost')],client=('::1',1234))
    assert await app(dict(s,client=None),None,send) == 'fallback'
    assert await app(dict(s,headers=s['headers']*2),None,send) == 'fallback'
    assert app.report('action') and app.report('action')
    await app(s,None,send)
    assert messages[0]['status'] == 200 and json.loads(messages[1]['body'])['requests'] == ['action']
asyncio.run(run())
`);
