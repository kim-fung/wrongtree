# Your first verified request

Run the examples from a trusted local Git worktree containing the application you want to check.

- **Package already installed:** Run `wrongtree doctor` if the executable is on your PATH. For a project-local installation, run `node ./node_modules/wrongtree/dist/cli.js doctor` from the application root and use that same CLI path below. No source build is needed.
- **Source checkout:** Run `npm run build` once in the WrongTree checkout. Return to your application and substitute `node /absolute/path/to/wrongtree/dist/cli.js` for `wrongtree` below. No global installation is required.

## 1. Find a starting point

If you know what you want to check, start with a goal. If you're unsure, choose a number or name in the guided menu:

```sh
wrongtree init --goal help --interactive
```

| Goal preview | What to confirm |
| --- | --- |
| `wrongtree init --goal service --dry-run` | You already started the service. Obtain its expected build ID independently and check the read-only marker path. |
| `wrongtree init --goal tests --dry-run` | Choose a Node or Python HTTP entry and review the generated test command. A filename alone cannot establish what it runs. |
| `wrongtree init --goal browser --dry-run` | Confirm both services, response labels, API history, click permissions and expected visible text. |
| `wrongtree init --goal pair --dry-run` | Compare possible frontend/API connections. Check the actual API URL and proxy rules. This goal only lists separate previews, even in interactive mode. To start both from one check, use `wrongtree init --interactive`. |

Without `--interactive`, every goal is read-only, even if you omit `--dry-run`. With one applicable starter you'll see a configuration preview. With several, choose an exact discovery path, for example `wrongtree init --goal tests --project services/orders --interactive`. If prompted, choose the launcher explicitly. Review the JSON and destination, then answer `yes` to create the file. Blank selections or end of input cancel; prompts with a displayed port or path default accept that default. Setup never starts the service or test. Use a separate `--template` command for `--set` fields.

For an inventory of this checkout:

```sh
wrongtree doctor
```

Without a configuration, `doctor` shows the same inventory as `discover`. It reads bounded project metadata and filenames. It does not run package scripts, import an application, inspect `.env` contents or install anything. If you already have `wrongtree.json`, run `wrongtree discover` to review the inventory, or `wrongtree doctor --all` to review configured checks.

| What you want to check | Template | Actual check | Prepare first |
| --- | --- | --- | --- |
| A Node or supported TypeScript HTTP server | `node` | `run` | A server entry, free port and test using Node's global fetch |
| Flask, Django or FastAPI | `python` | `run` | A WSGI or ASGI callable, interpreter and tests using the Python helper |
| A service you started yourself | `existing` | `check` | A read-only marker and an independently expected build ID |
| A visible result after a click | `browser` | `browser` | Playwright, running web and API services, labeled responses and request history |

Possible connections are suggestions from frontend and backend metadata. The report caps them at 16 pairs. It has no evidence of actual routing. Confirm service relationships and ports before combining configurations. A candidate filename does not establish that it exports a callable or listens on a port.

`discover` includes a likely project role in `classification`. Package distribution metadata or a CLI declaration can suppress automatic Node setup. Choose the consuming application, or use `init --template node --dry-run` if you have confirmed the package also serves HTTP. A frontend with Express only in development dependencies can list Express without being suggested as another project's API. TanStack Start is recognized through its React or Solid Start dependency.

If the preview flags a build or launcher, check whether the server needs compilation, a framework CLI or a TypeScript runner. WrongTree does not copy those commands. Review the executable entry and monitored build inputs before running.

## 2. Review a starter

```sh
wrongtree init --interactive
```

Choose a project and what to check. For a test, answer in the order a request travels:

1. **The test command.** It runs without a shell. Put pipes, `&&` or variables in a package script.
2. **Other files to watch**, such as tests, data and settings. Service files are included automatically.
3. **The server your test calls first**, and its port. Pick a number or type a path, even if discovery didn’t recognize the file. Python files also ask for the interface, application name and environment.
4. **Any other server it calls**, such as an API. Press Enter when there are no more.

Server, test and watched files must be in the same Git worktree. Services are named after their file or folder; rename them in the JSON if you like. Setup never edits your code, so check that each caller uses the port shown in the review. At a terminal, a mistake is explained and asked again. Piped answers stop at the first mistake.

Review the exact JSON before answering `y`. A blank answer or end of input cancels. The destination is relative to the discovery root, normally the Git root. When using `--template` directly, the target is the current folder unless `--project` is supplied.

For a small Node example, use a fresh disposable Git directory with two files and a free port 3100. In `server.mjs`:

```js
import { createServer } from 'node:http';
createServer((req, res) => res.end('80')).listen(Number(process.env.PORT), '127.0.0.1');
```

In `checkout.test.mjs`:

```js
import assert from 'node:assert/strict';
const response = await fetch('http://127.0.0.1:3100/checkout');
assert.equal(response.status, 200);
assert.equal(await response.text(), '80');
```

```sh
wrongtree init --template node --dry-run
wrongtree init --template node
wrongtree doctor
wrongtree run
```

Check for `PASS`, `MATCH`, `STABLE`, one tracked request and exit 0. No WrongTree import is needed in the application. If you change the port with `--set apiPort=4512`, change the test URL as well. If the test goes through a second service, use `wrongtree init --interactive` or [name each service](#set-up-several-services-without-prompts). To prevent an unrelated health check from satisfying the test's traffic requirements, add a [required endpoint](evidence.md).

### Set up several services without prompts

Coding agents and scripts can name every service in one command. List them in the order a request travels, starting with the one your test calls:

```sh
wrongtree init --service web=web.mjs:3101 --service api=api.mjs:3100 --watch prices.json --dry-run --json '--' node --test checkout.test.mjs
```

| Part | Meaning |
| --- | --- |
| `--service NAME=FILE:PORT` | One per server. `FILE` is relative to the project folder. |
| `--service NAME=FILE.py:PORT:wsgi:APP` | A Python server. Use `wsgi` or `asgi`, then the application’s name. Add `:VENV` to choose an environment folder. |
| `--watch FILE` | Another file to watch for edits. Files named in the test command are included. |
| `'--' COMMAND` | The test command. Quote `'--'` in PowerShell, which otherwise drops it. |

The preview writes nothing. Review `config`, confirm every line in `notes` against the code, and fix anything in `problems`. Repeat without `--dry-run` to create the file. An existing `wrongtree.json` is never replaced. Files from another worktree, repeated ports and unclear Python settings stop with exit 2.

## 3. Choose settings explicitly

```sh
wrongtree init --template python --project services/orders --dry-run --json
wrongtree init --template python --project services/orders --set candidate=2 --set apiPort=4500 --dry-run
wrongtree init --template existing --set apiBuild=orders-12 --set apiPort=4200 --dry-run
wrongtree init --template browser --interactive
```

| Template | `--set` fields |
| --- | --- |
| `node`, `python` | `candidate` (one-based when multiple entries exist), `apiPort` (3100) |
| `python` only | `framework` (`fastapi`, `flask`, `django`), `entry` (relative `.py` path instead of `candidate`), `app` (callable name, requires `entry`) |
| `existing` | `apiBuild` (required), `marker` (`/__build.json`), `apiPort` (4200) |
| `browser` | All existing fields, plus required `webBuild`, `revision`, `click`, `result`, `text`; optional `webPort` (4100), `page` (`/`), `script` (`/app.js`), `request` (`/checkout`), `channel` (`chrome` or `msedge`) |

Supply settings once each, as separate `--set key=value` pairs, without `--interactive`. Quote an entire argument containing spaces, for example `--set "text=Price: 80"`. Use non-secret values: supplied fields appear in the preview and may remain in shell history. The browser prompt defaults to Playwright Chromium. Choose another channel with a noninteractive template or by editing the reviewed config. Use a full lowercase 40- or 64-digit expected API commit ID. `click` and `result` are data-testid values. The [browser guide](browser.md) describes the required instrumentation and click side effects.

### Check a service you started yourself

For a service on port 4200 with a read-only `/__build.json` marker, replace `orders-12` with the build ID you expect independently of the endpoint:

```sh
wrongtree init --template existing --set apiBuild=orders-12 --dry-run
wrongtree init --template existing --set apiBuild=orders-12
wrongtree doctor
git status --short --untracked-files=all
```

The starter expects `service: "api"`. If your intended service is `orders`, rename the `api` key under `services` to `orders` and change `checks.default.services` from `["api"]` to `["orders"]`. Verify the port and path before changing names: a mismatch (exit 20) can mean you reached the wrong service.

**The whole Git worktree must be clean**, including files outside the service folder. With an otherwise matching marker, `?? wrongtree.json` alone gives `CHANGED` (exit 21). Staging is not enough. Review the config and other changes, commit only intended files, and confirm Git status is empty. If HEAD changed, rebuild and restart from the new commit and confirm the expected build ID still applies. Then run `wrongtree check`. A stable matching marker and clean source give `MATCH` (exit 0); no test runs.

### When Python discovery needs help

`discover --json` reports `pythonStatus` for each project. `framework-missing` means the available dependencies do not identify a supported framework. `entry-missing` means no supported launcher was found. `ambiguous` means multiple choices need review. `candidate` means there is one tentative entry. `package` indicates distribution metadata without a recognized application entry. Non-Python projects have `null`. None of these states verifies the callable.

If you know the framework, preview it explicitly. If you know the module that exports the application, select that file directly:

```sh
wrongtree init --template python --project backend --set framework=fastapi --dry-run
wrongtree init --template python --project backend --set framework=fastapi --set entry=app/api.py --set app=app --dry-run --json
```

Use paths relative to the selected project. An explicit entry bypasses launcher inference. It must be a regular local file with at most eight identifier components separated by `/`. Linked files, linked parents, nested repositories, dependency directories, environments and build outputs are excluded. Supply `framework` when zero or multiple supported frameworks were detected. Use `app` for a module-level instance, never a factory expression. Flask defaults to WSGI and FastAPI to ASGI, both with `app`. Django defaults to `application` and WSGI unless the filename is `asgi.py`. Review unusual interfaces manually. Repeat without `--dry-run` only after reviewing the generated config.

Root discovery also checks `src` for its own `requirements.txt`, `pyproject.toml` or eligible `package.json`. A source filename by itself does not make `src` a project. Requirements discovery starts from `requirements.txt`, `requirements-dev.txt` and `requirements-test.txt`. It follows local `-r` and `--requirement` references to conventional names such as `requirements-base.txt` or `requirements/common.txt`. Inside `requirements/`, references resolve to siblings. Discovery limits include traversal to four levels, 16 additional files, 64 references, 256 KiB per file and 512 KiB of included metadata. URLs, environment substitutions, parent paths, links, quoted paths, constraints and arbitrary filenames are unsupported. Evidence names the referring root file. This is a limited metadata scan; it never invokes pip.

Automatic Django detection requires a recognized dependency declaration. Its package search is one level below `manage.py`, bounded to 2,000 root entries, 100 package directories and 20 candidates. With Flask and `app/__init__.py`, `manage.py` may instead be a Flask launcher. Flask and FastAPI check deeper layouts such as `src/interfaces/main.py`. A project-name match alone is omitted when packaging metadata suggests a distribution. For a package with no recognizable Python launcher, select the consuming service or explicitly supply the application entry.

A regular, unlinked `Procfile` up to 16 KiB can put a local module first. WrongTree recognizes one direct `web:` Gunicorn or Uvicorn launcher with `module:callable` and limited flags. It ignores shell chains, factory calls and unsupported options. It never runs the command or transfers its flags into the starter. Check the callable, interface, imports and environment yourself. Discovery identifies `.venv` by its files without running the interpreter. The generated pytest command is platform-specific and may be a placeholder. Review [Python setup](python.md) before running. A plain Python preview requires explicit `--template python` or guided confirmation before creation.

## 4. Diagnose configuration mistakes

```sh
wrongtree doctor --all --json
wrongtree doctor default
```

`--all` requires an existing configuration. It reports each check's inferred mode, validation status, guidance and next command for up to 64 checks. Invalid entries do not hide valid ones. A structurally invalid configuration can prevent the whole review. Exit 2 means review is required. Static review does not reserve ports, send requests, load Playwright, run application code or test the installed dependencies. It can read configured files, build records and Git metadata.

For a managed check, ordinary `doctor NAME` also checks the Git root and briefly binds each port. If a port is occupied, `doctor NAME` and `run` both stop and name the service and port. Review what owns it; use a separate existing-service check when appropriate. For a browser check or a marker check without a test command, `doctor NAME` performs static validation. If a check defines a command as well as an identity endpoint, the default diagnostic is managed. Use `list` to find the names. For `UNKNOWN`, review the request coverage or missing marker before trusting the result. For `CHANGED`, inspect source and build changes. No repair is applied automatically.

### The test command needs attention

`doctor` also reads the test command without running it. It warns if the program or a named test file can’t be found. Correct the command before you run the check.

If the command, a package script it runs or an input points into another worktree of the same repository, `doctor` and `run` stop with exit 2 before starting anything. The services could match while the test itself came from the wrong checkout. Use the copy in this worktree. That includes data files, because the wrong data can also make a test pass. Environment files, installed packages, virtual environments, separate test repositories and inputs from the same worktree as a service in the check are allowed. If that service is in the wrong worktree, `run` still reports `DIFFERENT` (exit 20).

`run` also watches what the test process loads. If it loads code from another worktree, including through an import, the result is `Test code: DIFFERENT`, exit 20 and no claim, even when the test passes and every service matches. This was tried with Node’s test runner, Vitest, Jest, Mocha, tsx and pytest. Reading a file or importing JSON doesn’t count. A package linked or installed in editable mode counts as the worktree its source is in.

**No finding is not proof.** WrongTree can’t see test code that runs in a browser, in another language or in a Python process that never imports `wrongtree`. In Python, it sees code that runs after that import and modules loaded before it. With Node.js before 22.15, it can miss ES module imports. Shell scripts and workspace selections such as `npm test --workspace` aren’t followed before the run.

### A new checkout reports CHANGED

On managed Windows computers, security software such as Microsoft Purview Endpoint DLP can mark a file the first time it’s opened. That changes its metadata (`ctime`) but not its contents. WrongTree opens every input once before it starts observing, so this no longer affects most new files. It can still happen if a test tool is given a new file’s absolute path. To check, run `fsutil file queryEA FILE` and look for `$KERNEL.SEC.ENDPOINTDLP` or `$KERNEL.PURGE.SEC.FILEHASH`. Any change after observation starts still counts.

Read the diagnostic to distinguish a content difference, a metadata difference and activity with matching snapshots. Check the declared files, pause background writers and run `doctor NAME` again. A setup check with unstable inputs exits 22. A passing managed test with matching services and changed inputs exits 21. Keep that result. Exit 21 never counts as a verified pass. After reviewing the cause, rerun once. If it recurs, investigate; waiting alone cannot establish stability. A clean Git diff cannot rule out an edit that was undone.

## Automating the review

For a goal-specific starting point, run `wrongtree init --goal help --json`. Each `goals[].preview` is an argument array for a read-only goal report. For example, `wrongtree init --goal tests --dry-run --json` returns `mode: "goal"`, `verified: false`, `wouldCreate: false`, `notes` and `choices`. Review each choice's `project`, `reason`, `needs` and `preview`. An empty list means stop and review the notes; multiple choices need a decision. `pair` reports possible connections only. Never infer approval from a single suggestion. Use the selected `choices[].preview` like the template previews in step 2 below.

If you already know the services, use [`init --service`](#set-up-several-services-without-prompts) and continue from step 3.

1. Run `wrongtree discover --json`. Require `mode: "discovery"` and `verified: false`. Inspect `projects[].recommendations`, `needs`, `python.candidates` and `relationships.pairs`.
2. Treat `recommendations[].preview` as an argument array. Replace its first element with the trusted executable or Node plus the absolute CLI path. Pass arguments individually without shell evaluation. Use `--template` explicitly to get `missing`, `wouldCreate` and `verified: false` in the preview.
3. Stop if values are missing, the target is occupied or the proposed entry is uncertain. Supply reviewed values, preview again, then obtain consent for the exact configuration. Only then repeat without `--dry-run`. An existing file is never overwritten. Compare the resulting JSON with the approved preview.
4. Run `doctor --all --json` in the selected directory. Require exit 0 and `mode: "setup"`. Review the selected check. Only with separate permission, invoke the actual named check using `--agent`. A successful preview or validation does not establish runtime participation. See [agent guidance](agents.md).
