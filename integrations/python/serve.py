"""Single-process, loopback-only development launcher for managed checks."""
import json
import os
from pathlib import Path
import sys


def _wsgi_server_factory():
    from functools import partial
    from socketserver import TCPServer
    from wsgiref.simple_server import WSGIServer, make_server

    class LoopbackServer(WSGIServer):
        def server_bind(self):
            # HTTPServer resolves the host before listening. Our address is fixed.
            TCPServer.server_bind(self)
            self.server_name, self.server_port = self.server_address
            self.setup_environ()

    return partial(make_server, '127.0.0.1', server_class=LoopbackServer)


def main():
    if sys.version_info < (3, 10) or sys.implementation.name != 'cpython':
        raise RuntimeError('Use CPython 3.10 or newer')
    kind, attribute, executable, prefix = sys.argv[1:]
    if os.path.isabs(executable) and not os.path.samefile(sys.executable, executable):
        raise RuntimeError('Unexpected Python executable')
    virtual = sys.prefix != sys.base_prefix
    if prefix and (not virtual or not os.path.samefile(sys.prefix, prefix)):
        raise RuntimeError('Unexpected virtual environment')

    # -I keeps user site, inherited PYTHONPATH and the application directory
    # out of the bootstrap imports. Only then admit the trusted application.
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import wrongtree
    import wt_imports
    if kind == 'asgi':
        import uvicorn
    else:
        make_server = _wsgi_server_factory()
    port = int(os.environ['WRONGTREE_PORT'])
    service = os.environ['WRONGTREE_SERVICE']
    work = Path(os.environ['WRONGTREE_DIR'])
    entry = Path(os.environ['WRONGTREE_ENTRY'])
    identity = {'version': '.'.join(map(str, sys.version_info[:3])),
                'environment': 'venv' if virtual else 'system'}
    with (work / (service + '.interpreter')).open('x', encoding='utf-8') as output:
        json.dump(identity, output)
    ready = work / (service + '.ready')
    sys.path[:0] = [str(entry.parent), os.getcwd()]
    wt_imports.install()
    module = wt_imports.load_entry('__wrongtree_app__')
    app = getattr(module, attribute, None)
    if not callable(app):
        sys.exit(f'{entry.name} has no {kind.upper()} application named {attribute}. '
                 'Set python.app in wrongtree.json to its name.')
    if kind == 'asgi':
        class Server(uvicorn.Server):
            async def startup(self, sockets=None):
                await super().startup(sockets=sockets)
                if self.started and not self.should_exit:
                    ready.touch(exist_ok=False)

        config = uvicorn.Config(wrongtree.asgi(app), host='127.0.0.1', port=port,
                                workers=1, interface='asgi3', proxy_headers=False,
                                access_log=False, log_level='warning', loop='asyncio')
        Server(config).run()
    else:
        with make_server(port, wrongtree.wsgi(app)) as server:
            ready.touch(exist_ok=False)
            server.serve_forever()


if __name__ == '__main__':
    main()
