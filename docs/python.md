# Verify a Python web service

WrongTree can start a single-process Python application on a declared loopback port, follow a request into that application, and compare loaded Python source with the intended Git checkout. The CLI still requires Node and Git. Use a trusted project with CPython 3.10 or newer. Development testing used CPython 3.13. Python is optional for projects using only Node services.

## Minimal example

Create these files in a disposable Git worktree. This example uses only the Python standard library. Use `python3` instead of `python` in the command if needed.

`api.py`:

```python
def app(environ, start_response):
    start_response('200 OK', [('Content-Type', 'text/plain')])
    return [b'80']
```

`client.py`:

```python
from wrongtree import get

assert get('http://127.0.0.1:3100/checkout') == b'80'
```

`wrongtree.json`:

```json
{
  "services": {
    "api": {"entry": "api.py", "port": 3100, "python": {"interface": "wsgi"}}
  },
  "checks": {
    "default": {"services": ["api"], "command": ["python", "client.py"], "inputs": ["client.py"]}
  }
}
```

After building WrongTree, run from the example directory:

```sh
node /path/to/wrongtree/dist/cli.js doctor
node /path/to/wrongtree/dist/cli.js run --json
```

`doctor` checks files, Git roots and port availability. It reports the configured interface and interpreter selection without starting Python. `run` starts the app and executes the command with your permissions. Check `test`, `runtime`, `source`, `participants`, `modules`, `requests` and the process exit. The `python` array reports each managed Python service's version, environment (`system` or `venv`) and interface. `--save` retains these details in receipt facts. A later `recheck` compares source only; it does not compare installed environments.

## Choose an application and interpreter

| Application | Example service configuration |
| --- | --- |
| Flask | `{"entry":"app.py","port":3100,"python":{"interface":"wsgi","venv":".venv"}}` |
| Django | `{"entry":"shop/wsgi.py","port":3100,"python":{"interface":"wsgi","app":"application","venv":".venv"}}` |
| FastAPI | `{"entry":"main.py","port":3100,"python":{"interface":"asgi","app":"app","venv":".venv"}}` |

- The entry exports a callable named `app` by default. Set `python.app` to a single attribute name. Keep server startup out of module-level code. The launcher imports the file as a top-level module; use absolute imports inside the entry and package-relative imports in regular packages. The entry directory and config directory are on the import path.
- Choose `python.venv` for an existing environment directory, or `python.executable` for an interpreter file path. Paths resolve from the config directory. Omitting both selects `python` on Windows or `python3` on POSIX via PATH. A venv selection checks both the interpreter and active `sys.prefix`. Executable selection checks file identity only: symlinks to one interpreter may represent different environments. Pin the venv when it matters. No environment activation, package sync or dependency installation is performed by the launcher.
- The service runs with `-I -B`. User site packages and inherited `PYTHONPATH` are excluded from startup. WSGI uses the single-threaded reference server; do not make recursive requests to the same service. ASGI requires Uvicorn in the chosen environment and an ASGI 3 application. Both bind `127.0.0.1` and use the normal WrongTree timeouts and process cleanup. No reloaders or worker pools.
- The service interpreter and test command are independent. Use an explicit test executable for reproducibility, for example `[".venv/Scripts/python.exe","-m","pytest","-q"]` on Windows or `[".venv/bin/python","-m","pytest","-q"]` on Linux. A test can also use an already prepared `uv run --no-sync` or `poetry run` command. Review that command first: package managers can perform their own setup. Keep the provided environment, including `PYTHONPATH`, available to the test.

## Evidence boundaries

When a selected service uses Python, WrongTree adds its helper directory to the test command's `PYTHONPATH`. Import `wrongtree` before creating clients or making requests. Avoid shadowing the helper with a local `wrongtree.py`. Use `wrongtree.get(url, timeout=5)` for a synchronous GET returning bytes. Check your business result; the helper returns the response body even for HTTP errors. It accepts plain HTTP on declared `127.0.0.1` ports and refuses redirects. In an async handler use `await asyncio.to_thread(wrongtree.get, url)`.

For mixed checks, select both `web` and `api`. Send one request to `web` from the test. Have the frontend call the API through Node's global `fetch` or the Python helper during the same request. Every selected service must participate unless an explicit route narrows the scope. Ordinary requests from other HTTP clients do not propagate the correlation ID. No observed request yields `UNKNOWN` even when the price assertion passes.

In managed Python processes that imported the helper, a CPython audit hook flags ordinary loopback socket connections outside `get` in the test process and during correlated service requests. This can include unrelated local connections. It cannot see earlier connections, every reused socket, native transports or arbitrary other processes. The wrappers strip the reserved header and count completion of the WSGI iterable or ASGI HTTP response, not consumption by the end user.

For ordinary first-party imports the observer compiles the recorded source bytes directly instead of using cached bytecode. It checks the digest against disk at the end and reports worktree ownership separately. A loaded sibling-worktree import can yield `DIFFERENT` (20); changing the imported content can yield `CHANGED` (21). Missing or incomplete evidence can yield `UNKNOWN` (22). Python module fingerprints compare contents, so an edit restored before comparison may escape that check. Declare important helpers, templates, config and data in `inputs` for observation from startup.

Standard libraries and ordinary installed dependencies are outside first-party coverage. An imported non-editable local copy identified by `direct_url.json` is treated as incomplete. Distributions without origin metadata may be indistinguishable from third-party dependencies. Custom import hooks, project extensions, bytecode-only modules, zip imports, subprocesses and dynamically generated code are outside full coverage. The observer is for trusted development code, not enforcement against hostile programs.

If the dependency-free example reports matching requests but `UNKNOWN` modules, check for preloaded local packages. Some standalone Python 3.10 and 3.11 installations preload a file-origin copy of `setuptools`. Test the example in a new `python -m venv --without-pip .venv` environment with that interpreter selected. Keep origin metadata intact. An application with dependencies needs its own correctly provisioned environment.

## Existing Python services

For a development server you manage yourself, make `integrations/python/wrongtree.py` importable in that environment. Opt in explicitly and bind the service to loopback. For Flask, wrap `app.wsgi_app`; for Django wrap `application`; for FastAPI wrap the ASGI app with `identity_asgi`.

```python
import os
from wrongtree import identity_wsgi

marker = identity_wsgi(app.wsgi_app, service='api',
                       revision=os.environ['APP_REVISION'],
                       build=os.environ['APP_BUILD'], report_requests=True)
app.wsgi_app = marker
```

Supply the running artifact's build identifier and full lowercase revision at startup. Set `services.api.identity.path` to `/__build.json` and `identity.build` to the expected identifier. Call `marker.report(id)` with a fresh, non-secret ID when a request is handled. `report_requests=True` supplies explicit empty history for browser checks. See [existing checks](reference.md#inspect-an-already-running-application) and [browser response headers](browser.md). Keep wrappers out of production and off public proxies. These markers are application claims; `check` does not execute tests.

## Reproduce the framework matrix

Use an isolated venv with Flask, Django, FastAPI, Uvicorn, pytest and Poetry installed, plus `uv` on PATH. From a built source checkout run:

```sh
node scripts/check-python.mjs /absolute/path/to/venv
```

The script uses a disposable Git repository and runs pytest directly, through uv and through Poetry. Each case requires one correlated request from Python through Node into the Python API, matching modules, stable source, a matching virtual environment and an `OBSERVED_RUN` claim. It removes the fixture and preserves the supplied venv. The matrix uses installed tools only. The test suite also exercises a different worktree serving the same price, missing participation and edited helpers.
