"""Opt-in WrongTree helpers. Only managed Python checks observe connections."""

import json
import os
import re
import sys
from contextvars import ContextVar, copy_context
from http.client import HTTPConnection
from ipaddress import ip_address
from pathlib import Path
from threading import Lock
from uuid import uuid4


_UUID = re.compile(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}')
_HEADER = 'x-wrongtree-request'
_current = ContextVar('wrongtree_request', default=None)
_connecting = ContextVar('wrongtree_connecting', default=None)


def _port(value):
    return bool(re.fullmatch(r'[1-9][0-9]{0,4}', value)) and int(value) <= 65535


def _marker(directory, name):
    with (Path(directory) / name).open('xb'):
        pass


def _observe_connections(directory):
    # No URLs, addresses or headers are retained. A plain Python client in the
    # same process must not borrow evidence from an unrelated tracked GET.
    service = 'WRONGTREE_SERVICE' in os.environ

    def audit(event, args):
        if event != 'socket.connect':
            return
        # Match the Node service boundary. Framework startup (including the
        # Windows asyncio socket pair) is outside a correlated request.
        if service and not getattr(_current.get(), 'value', None):
            return
        address = args[1]
        if not isinstance(address, tuple) or len(address) < 2:
            return
        host, port = address[:2]
        if host == '127.0.0.1' and port == _connecting.get():
            return
        try:
            ip = ip_address(host)
            local = (getattr(ip, 'ipv4_mapped', None) or ip).is_loopback
        except ValueError:
            local = str(host).lower().rstrip('.') == 'localhost'
        if local:
            _marker(directory, f'unobserved-{uuid4()}')

    sys.addaudithook(audit)


def _observe_test_modules(directory):
    # Only folder names reach the private run directory, which is removed after the check.
    # Each one is saved at once, so a child process or an abrupt exit can't lose it.
    output = Path(directory) / f'python-tests-{uuid4()}'
    seen = set()

    def record(path):
        try:
            if not isinstance(path, str) or path.startswith('<'):
                return
            folder = os.path.dirname(path)
            if folder in seen and os.path.isabs(folder):
                return
            seen.add(folder)
            if os.path.isfile(path):
                with output.open('a', encoding='utf-8') as lines:
                    lines.write(json.dumps(os.path.dirname(os.path.realpath(path))) + '\n')
        except Exception:
            pass  # Missing evidence must never break a test.

    # Imports, runpy and file loaders all execute a code object that names its file.
    def audit(event, args):
        if event == 'exec':
            record(getattr(args[0], 'co_filename', None))

    for module in list(sys.modules.values()):
        record(getattr(module, '__dict__', {}).get('__file__'))
    frame = sys._getframe()
    while frame:
        record(frame.f_code.co_filename)
        frame = frame.f_back
    sys.addaudithook(audit)


if (os.getenv('WRONGTREE_PYTHON') == '1' and _UUID.fullmatch(os.getenv('WRONGTREE_ID', ''))
        and os.getenv('WRONGTREE_DIR')):
    _observe_connections(os.environ['WRONGTREE_DIR'])
    if 'WRONGTREE_SERVICE' not in os.environ:
        _observe_test_modules(os.environ['WRONGTREE_DIR'])


class _Request:
    def __init__(self, value, local_port):
        self.value = None
        self.directory = os.getenv('WRONGTREE_DIR')
        self.service = os.getenv('WRONGTREE_SERVICE', '')
        check = os.getenv('WRONGTREE_ID', '')
        port = os.getenv('WRONGTREE_PORT', '')
        if (not self.directory or not _UUID.fullmatch(check)
                or not re.fullmatch(r'[A-Za-z0-9_.-]+', self.service)
                or not _port(port) or str(local_port) != port
                or not isinstance(value, str) or not value.startswith(check + ':')):
            return
        self.id = value[len(check) + 1:]
        if _UUID.fullmatch(self.id):
            self.value = value

    def finish(self, complete):
        # Child tasks may retain a copy of the context after the app returns.
        observed = self.value
        self.value = None
        if observed and complete:
            try:
                _marker(self.directory, f'{self.service}.{self.id}.hit')
            except (OSError, ValueError):
                pass  # Missing evidence must never break a service response.


def wsgi(app):
    """Track a WSGI response through normal exhaustion of its iterable."""
    def wrapped(environ, start_response):
        request = _Request(environ.pop('HTTP_X_WRONGTREE_REQUEST', None), environ.get('SERVER_PORT'))
        started = False

        def start(*args, **kwargs):
            nonlocal started
            write = start_response(*args, **kwargs)
            started = True
            return write

        # Keep the application's context across chunks without leaving it set
        # in the server while it writes a chunk or handles another request.
        context = copy_context()
        context.run(_current.set, request)
        try:
            result = context.run(app, environ, start)
        except BaseException:
            request.finish(False)
            raise

        class Response:
            iterator = None

            def __len__(self):
                # WSGI servers can infer Content-Length for a one-item result.
                return context.run(len, result)

            def __iter__(self):
                return self

            def __next__(self):
                try:
                    if self.iterator is None:
                        self.iterator = context.run(iter, result)
                    return context.run(next, self.iterator)
                except StopIteration:
                    request.finish(started)
                    raise
                except BaseException:
                    request.finish(False)
                    raise

            def close(self):
                request.finish(False)
                close = getattr(result, 'close', None)
                if close is not None:
                    context.run(close)

        return Response()
    return wrapped


def asgi(app):
    """Track ASGI HTTP responses; pass lifespan and other protocols through."""
    async def wrapped(scope, receive, send):
        if scope['type'] != 'http':
            return await app(scope, receive, send)
        headers, values = [], []
        for key, value in scope.get('headers', []):
            if key.lower() == b'x-wrongtree-request':
                values.append(value.decode('latin1'))
            else:
                headers.append((key, value))
        server = scope.get('server')
        port = server[1] if server and len(server) == 2 else None
        request = _Request(values[0] if len(values) == 1 else None, port)
        started = trailers = ended = complete = disconnected = False

        async def incoming():
            nonlocal disconnected
            message = await receive()
            if message['type'] == 'http.disconnect' and not complete:
                disconnected = True
            return message

        async def outgoing(message):
            nonlocal started, trailers, ended, complete
            await send(message)
            if message['type'] == 'http.response.start':
                started = True
                trailers = message.get('trailers', False)
            elif started and message['type'] == 'http.response.body' and not message.get('more_body'):
                ended = True
                complete = not trailers
            elif ended and trailers and message['type'] == 'http.response.trailers':
                complete = not message.get('more_trailers')

        token = _current.set(request)
        try:
            result = await app(dict(scope, headers=headers), incoming, outgoing)
        except BaseException:
            request.finish(False)
            raise
        else:
            request.finish(complete and not disconnected)
            return result
        finally:
            _current.reset(token)
    return wrapped


def get(url, timeout=5):
    """Blocking managed GET. Return response bytes; never follow redirects."""
    check = os.getenv('WRONGTREE_ID', '')
    directory = os.getenv('WRONGTREE_DIR')
    ports = os.getenv('WRONGTREE_PORTS', '').split(',')
    if not _UUID.fullmatch(check) or not directory or not all(map(_port, ports)):
        raise RuntimeError('Missing or invalid WrongTree observation settings')

    match = re.fullmatch(r'http://127\.0\.0\.1:([1-9][0-9]{0,4})(/[^?#]*)?(\?[^#]*)?', url)
    if (not match or match[1] not in ports or not re.fullmatch(r'[!-~]+', url)
            or '\\' in url or re.search(r'%(?![0-9A-Fa-f]{2})', url)):
        raise ValueError('Expected a plain HTTP URL on a declared 127.0.0.1 port')
    port, path, query = int(match[1]), match[2] or '/', match[3] or ''
    if (path.startswith('//') or re.search(r'["<>`{}]', path)
            or any(re.fullmatch(r'(?:\.|%2[eE]){1,2}', part) for part in path.split('/'))):
        raise ValueError('Expected an unambiguous absolute path')

    request = _current.get()
    if request is not None or 'WRONGTREE_SERVICE' in os.environ:
        if (not request or not request.value or request.service != os.getenv('WRONGTREE_SERVICE')
                or request.directory != directory or not request.value.startswith(check + ':')):
            raise RuntimeError('No active WrongTree service request')
        value = request.value
    else:
        routes = json.loads(os.getenv('WRONGTREE_ROUTES', '[]'))
        if not isinstance(routes, list):
            raise ValueError('Invalid WrongTree routes')
        request_id = str(uuid4())
        _marker(directory, f'request-{request_id}')
        for index, route in enumerate(routes):
            if route['port'] == port and route['path'] == path:
                _marker(directory, f'scope-{request_id}-{index}')
        value = f'{check}:{request_id}'

    connection = HTTPConnection('127.0.0.1', port, timeout=timeout)
    try:
        token = _connecting.set(port)
        try:
            connection.connect()
        finally:
            _connecting.reset(token)
        connection.request('GET', path + query, headers={_HEADER: value})
        with connection.getresponse() as response:
            if response.status in (301, 302, 303, 307, 308):
                _marker(directory, f'redirect-{uuid4()}')
                raise ValueError('WrongTree GET does not follow redirects')
            body = response.read()
            if (request is None and 200 <= response.status < 300 and response.status != 206
                    and response.getheader('Content-Range') is None
                    and re.fullmatch('0+', response.getheader('Age', '0').strip())
                    and not re.search(r'(?:^|,)\s*11[0-3](?:\s|$)', response.getheader('Warning', ''))
                    and not re.search(r';\s*hit\b', response.getheader('Cache-Status', ''), re.I)
                    and not re.search(r'(?:^|[^a-z0-9])hit(?:$|[^a-z0-9])', response.getheader('X-Cache', ''), re.I)):
                for index, goal in enumerate(json.loads(os.getenv('WRONGTREE_REQUIRED', '[]'))):
                    if goal['method'] == 'GET' and goal['port'] == port and goal['path'] == path:
                        _marker(directory, f'required-{request_id}-{index}')
            return body
    finally:
        connection.close()


_ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,127}')
_HOST = re.compile(r'(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?', re.I | re.ASCII)


class _Identity:
    def __init__(self, service, revision, build, path, report_requests):
        if (not isinstance(report_requests, bool) or not all(isinstance(v, str) for v in (service, revision, build, path))
                or not _ID.fullmatch(service) or not _ID.fullmatch(build)
                or not re.fullmatch(r'(?:[0-9a-f]{40}|[0-9a-f]{64})', revision)
                or len(path) > 256 or not re.fullmatch(r'(/[A-Za-z0-9._-]+)+', path)
                or any(part in ('.', '..') for part in path.split('/'))):
            raise ValueError('Invalid WrongTree identity settings')
        self.data = dict(service=service, revision=revision, build=build, instance=str(uuid4()))
        if report_requests:
            self.data['requests'] = []
        self.lock = Lock()

    def _encode(self):
        return json.dumps(self.data, separators=(',', ':')).encode('ascii')

    def report(self, id):
        if not isinstance(id, str) or not _ID.fullmatch(id):
            return False
        with self.lock:
            requests = self.data.setdefault('requests', [])
            if id in requests:
                requests.remove(id)
            requests.append(id)
            while len(requests) > 128 or len(self._encode()) > 16384:
                requests.pop(0)
        return True

    def response(self, peer, host):
        if peer in ('127.0.0.1', '::1', '::ffff:127.0.0.1') and host and _HOST.fullmatch(host):
            with self.lock:
                return self._encode()


def identity_wsgi(app, *, service, revision, build, path='/__build.json', report_requests=False):
    """Opt in to a local marker. Call wrapped.report(id) explicitly to report work."""
    marker = _Identity(service, revision, build, path, report_requests)

    def wrapped(environ, start_response):
        if environ.get('REQUEST_METHOD') == 'GET' and environ.get('PATH_INFO') == path:
            body = marker.response(environ.get('REMOTE_ADDR'), environ.get('HTTP_HOST'))
            if body:
                start_response('200 OK', [('Content-Type', 'application/json'), ('Cache-Control', 'no-store'),
                                          ('Content-Length', str(len(body)))])
                return [body]
        return app(environ, start_response)

    wrapped.report = marker.report
    return wrapped


def identity_asgi(app, *, service, revision, build, path='/__build.json', report_requests=False):
    """Opt in to a local marker. Call wrapped.report(id) explicitly to report work."""
    marker = _Identity(service, revision, build, path, report_requests)

    async def wrapped(scope, receive, send):
        if scope['type'] == 'http' and scope.get('method') == 'GET' and scope.get('path') == path:
            peer = scope.get('client')
            hosts = [v.decode('latin1') for k, v in scope.get('headers', []) if k.lower() == b'host']
            body = marker.response(peer[0] if peer else None, hosts[0] if len(hosts) == 1 else None)
            if body:
                await send({'type': 'http.response.start', 'status': 200, 'headers': [
                    (b'content-type', b'application/json'), (b'cache-control', b'no-store'),
                    (b'content-length', str(len(body)).encode('ascii'))]})
                await send({'type': 'http.response.body', 'body': body})
                return
        return await app(scope, receive, send)

    wrapped.report = marker.report
    return wrapped
