# WrongTree CLI reference

[Back to the README](../README.md) · [Your first verified request](onboarding.md) · [Contributing](../CONTRIBUTING.md)

- **Get started:** [Local demo](#try-the-local-demo), [project setup](#check-an-existing-project), [choosing evidence](#choose-the-evidence-you-need), [discovery](#what-discovery-can-tell-you)
- **Run a check:** [Configured example](#try-the-configured-example), [existing services and identity markers](#inspect-an-already-running-application), [browser checkout](#verify-a-browser-checkout)
- **Configure a check:** [Services, commands and inputs](#configure-your-own-check), [Python](#python-and-mixed-language-checks), [JavaScript, TypeScript and test tools](#javascript-and-typescript-integrations-development-preview)
- **Control a run:** [Timeouts and cleanup](#timeouts-and-cleanup), [required requests](#require-a-specific-request), [health probes and route exceptions](#health-probes-alongside-checkout)
- **Read results:** [Evidence boundaries](#evidence-boundaries), [local history](#keep-a-local-verification-history), [scripts and agents](#for-scripts-and-agents), [exit codes](#exit-codes)

## Try the local demo

**Development preview.** Use Git 2.28+, Node.js 22.14+ and npm. The demo starts temporary loopback services. Choose one way to run it:

**From source:** run these commands in the repository root. For an offline illustration, open `site/index.html` instead.

```sh
npm ci
npm run demo
```

**From a trusted local tarball:** in an empty folder, replace the path below with the archive you received. Skip the install if WrongTree is already installed locally. The compiled CLI is included.

```sh
npm install --offline --ignore-scripts --no-audit --no-fund --no-save /path/to/wrongtree-0.2.1.tgz
node ./node_modules/wrongtree/dist/cli.js demo --json
```

Expect these three results (in `results` for JSON):

```text
correct       price PASS   runtime MATCH
misrouted     price PASS   runtime DIFFERENT
missing       price PASS   runtime UNKNOWN
```

The demo creates a temporary Git repository with two `shop` worktrees at the same commit. It starts Node HTTP processes on loopback ports, sends a unique request ID through the web service to the API, then compares the responding processes’ canonical Git roots with the expected checkout. It stops the services and removes the fixture on completion. No accounts, telemetry or model calls.

**Windows: `PASS` with exit 21?** A tool, or security software opening a new file, can cause a metadata-only change (`ctime`) even when the bytes match. [See the known cause](onboarding.md#a-new-checkout-reports-changed). Check for background writers and review the files. Once activity stops, rerun the check once. Keep the original result: exit 21 never counts as a verified pass. If it recurs, investigate before trusting the result.

## Check an existing project

From any folder in a project, point Node at your built WrongTree CLI. No global installation is needed.

```sh
node /path/to/wrongtree/dist/cli.js doctor
node /path/to/wrongtree/dist/cli.js discover --json
```

Without a `wrongtree.json`, unnamed `doctor` shows a **read-only inventory**. `discover` always shows that inventory, including in configured repositories. Discovery runs no application, test or package scripts and binds no ports. Its exit 0 means the scan completed. The JSON has `mode: "discovery"` and `verified: false`; never treat this as a verification result. Named `doctor`, `list` and `run` still require configuration. A malformed config remains an error for `doctor`.

Start with [your first verified request](onboarding.md). The inventory suggests modes, explains their prerequisites and identifies possible frontend/API pairs. To choose a template and review its exact JSON before creating a file, use `wrongtree init --interactive`. To review an existing configuration without opening ports or contacting services, use `wrongtree doctor --all`.

### Choose the evidence you need

Replace `wrongtree` below with `node /absolute/path/to/wrongtree/dist/cli.js` from the build or the installed package. `run` executes the configured services and test with your permissions. Review the project and commands first.

| Question | Command | What to expect |
| --- | --- | --- |
| Where should I start? | `wrongtree init --goal help --json` | [Goal-based previews](onboarding.md) for service identity, tests, browser or pairing. No write. |
| Could a bind mount point elsewhere? | `wrongtree containers --json` | [Static Compose hints](containers.md), without a Docker connection. |
| Does this project need an existing-service check? | `wrongtree discover --json` | [Additional ecosystem hints](ecosystems.md) for .NET, Go, Java, PHP, Ruby and Rust. No native service launch. |
| Did an input change? | `wrongtree watch checkout` | [Watch a configured check](watch.md). Existing-service mode contacts its configured local markers. Only `--rerun` with a named check authorizes repeated checks. |
| Can an agent report a fresh result? | `wrongtree completion checkout --json` | [Completion requirements](completion.md), freshness and next actions. This read-only command always exits nonzero. |
| Does a passing request prove a job completed? | `wrongtree evidence-plan job-worker` | [Evidence boundaries](extended-evidence.md) for workers, queues, databases, transports, caches and builds. |

### What discovery can tell you

- **Repository:** the Git worktree root is the scan boundary, or the current directory when Git is unavailable. Only the number of registered worktrees is reported. Other checkouts are not scanned. Paths in `projects` are relative to this boundary.
- **Applications:** simple workspace declarations in `package.json` or `pnpm-workspace.yaml`, or common layouts such as `apps/*`, `services/*` and `packages/*`. Simple `*`, `**`, `?` and `!` patterns are supported. Exclusions win. The scan skips linked directories, dependencies and nested repositories. It stops at eight levels, 2,000 directories, 100,000 entries or 200 projects. Review `notes` for skipped or ambiguous cases.
- **Evidence:** JS/TS manifests, Python requirements and common `pyproject.toml` declarations, framework and test config filenames, package manager signals, and Compose filenames. Examples include React, Next.js, Vite, Vue, Express, NestJS, Django, FastAPI, Playwright, Vitest, Jest, Cypress and Pytest. These are static hints; a dependency can be unused. Complex YAML/TOML and arbitrary launch scripts are outside discovery scope.
- **Starter:** candidates use `server.*`, then a supported `package.json` main and common app entry filenames. Each suggestion includes `confidence` and labels port 3100 as a default. `packageManager` takes priority over lockfiles; a recognized workspace root can supply a missing manager hint. Conflicting lockfiles without a declaration require manual review. Verify that suggested npm, pnpm, Yarn or Bun commands are executable and run the tests under Node. Windows shell shims can require a direct Node command.

Discovery never starts a runtime. Configure [Python services](python.md) and [browser checks](browser.md) explicitly. A TypeScript entry requires a compatible Node runtime and syntax. If you use transpilation, point the service at compiled JavaScript and include original sources in `inputs`.

### Try the configured example

From the WrongTree source checkout, with ports 18471 and 18472 free:

```sh
npm run build
cd examples/checkout
node ../../dist/cli.js list
node ../../dist/cli.js doctor checkout
node ../../dist/cli.js run checkout
node ../../dist/cli.js run checkout --json
```

With a local installation, copy the entire `node_modules/wrongtree/examples/checkout` directory to a new `checkout` folder in a disposable Git worktree, outside `node_modules`. From that copy, use the absolute path to the installed `dist/cli.js` for `list`, `doctor checkout` and `run checkout --json`. This lets the CLI observe the example's local modules. The remaining development scripts and `examples/existing` require the source checkout.

```text
WrongTree  /  checkout
Tests: PASS   Runtime: MATCH   Source: STABLE
1 tracked request · 5 inputs

  api: MATCH
  web: MATCH
  api modules: MATCH (2 observed)
  web modules: MATCH (1 observed)

Rerun: wrongtree run checkout
```

`list` shows check names. For a managed check, `doctor` inspects the files and briefly binds each declared loopback port to check availability. It releases the ports without starting the application. `run` starts the selected services and executes the named check. The [example](../examples/checkout) uses plain HTTP servers and Node's global `fetch`. The application contains no WrongTree imports or request identifiers. Use `NO_COLOR=1` to disable terminal colors. Piped results and JSON are always plain.

### Inspect an already running application

`wrongtree check [name]` reads identity information from services you already started. It does not start or stop applications, bind their ports, run the configured test or send a test request. Use a trusted local project and a **side-effect-free** development endpoint. Only explicitly configured marker paths are queried.

Try the local source example after `npm run build`. In terminal one, from the repository root:

```sh
cd examples/existing
node server.mjs
```

In a second terminal, also from the root:

```sh
cd examples/existing
node ../../dist/cli.js check
node ../../dist/cli.js check default --json
```

Open `http://127.0.0.1:18473/checkout` once in a browser. Copy the returned `requestId` and replace `ID` below. Stop the example yourself with Ctrl+C when finished.

```sh
node ../../dist/cli.js check --request ID --json
```

Example `wrongtree.json` for an existing API. A named check can also have managed `entry` and `command` settings; `check` never executes them. For identity-only and browser checks, `doctor` performs static validation. If a check also declares a managed command, use `doctor --all` to avoid a port probe.

```json
{
  "services": {
    "api": {
      "port": 18473,
      "identity": { "path": "/__build.json", "build": "checkout-1", "inputs": ["server.mjs"] }
    }
  },
  "checks": {
    "default": { "services": ["api"], "existing": { "intervalMs": 100, "timeoutMs": 2000 } }
  }
}
```

The service must return HTTP 200 and uncompressed `application/json` (16 KiB maximum). Example response:

```json
{
  "service": "api",
  "revision": "0123456789abcdef0123456789abcdef01234567",
  "build": "checkout-1",
  "instance": "boot-7",
  "requests": ["order-123"]
}
```

- **Identity:** `service` must match the configured name. `revision` is the full lowercase 40- or 64-digit Git commit ID of the running code. `build` should identify the running artifact independently of Git. `instance` should change on restart. Use non-secret identifiers of 1–128 ASCII letters, numbers, dots, underscores or hyphens, starting with a letter or digit.
- **Sampling:** Two GETs per selected marker on `http://127.0.0.1` at the configured port, no redirects or credentials. Use simple absolute paths without queries, fragments, escapes, empty or traversal segments. The optional interval between rounds and timeout per GET default to 100 and 2,000 ms respectively (whole numbers, 1–30,000). Git checks add time. Missing `identity` means no GET and unknown evidence. A missing expected build cannot pass.
- **Local source:** Git HEAD and cleanliness are sampled before and after. By default the entire expected worktree (service `root` or config directory) must be clean, including untracked files such as an uncommitted config. Nonempty `identity.inputs` narrows Git comparison to those files plus the service `entry` and check-level `inputs`. Files are relative to the config folder, must belong to the expected worktree and must be visible to Git. For services in separate worktrees use per-service inputs. The configuration and declared files are also monitored during sampling.
- **Participation:** With `--request`, every service must report that ID in both samples on a stable instance. The optional `requests` array accepts up to 128 non-secret IDs. The CLI compares locally and never sends the requested ID. `REPORTED` is a service claim, not independent observation of a test. Use fresh IDs. Without the flag, the report says `NOT_REQUESTED`.
- **Result:** `mode: existing`, `test: NOT_RUN`. Exit 0 means all requested comparisons matched. Invalid setup exits 2. Identity mismatch (20) takes priority over dirty or changing evidence (21), then unavailable evidence (22). Inspect each service's `issues` and `advice`. A timeout reading a marker is missing evidence, not a managed test timeout. Raw marker values, request IDs and file paths stay out of reports.

These are two observations, not continuous monitoring or proof of the exact loaded bytes. Services can return outdated metadata. Two worktrees sharing a commit and build ID cannot be distinguished using those values alone. Use `run` when you need WrongTree to observe test traffic.

### Verify a browser checkout

`wrongtree browser [name]` uses the project's Playwright installation to open a fresh, headless browser, click one control and check the visible result. It compares build labels on the actual HTML document, named script and API response, then checks whether the API reported a new request ID. The servers must already be running. Only use trusted, local test applications with disposable data: the click can change application state.

```sh
wrongtree browser checkout
wrongtree browser checkout --json
```

A checkout showing the right price can still return `test: PASS`, `verdict: DIFFERENT` and exit 20. If the UI shows the price without fresh request evidence, expect `UNKNOWN` and exit 22. See the [browser setup and runnable example](browser.md) for the configuration, headers, privacy limitations and local smoke test.

### Configure your own check

For a source checkout, use `node /path/to/wrongtree/dist/cli.js` in place of `wrongtree` below. In a **trusted Git project**, start with a read-only preview:

```sh
wrongtree init --dry-run
wrongtree init --dry-run --json
wrongtree init --project apps/api --dry-run --json
wrongtree init --template python --dry-run
wrongtree init --template existing --interactive
wrongtree init --template browser --dry-run --json
wrongtree init --interactive
wrongtree init --service web=web.mjs:3101 --service api=api.mjs:3100 --dry-run '--' node --test
```

The default preview targets the current directory. To select a workspace project, pass its exact `projects[].path` from `discover`, such as `apps/api`. A preview shows a proposed starter, never the contents of an existing configuration. `wouldCreate: false` means the file already exists, a required choice is missing or the inferred Python template needs explicit selection. The legacy plain Node starter can still include a `server.mjs` placeholder. Review the notes before writing.

`init --interactive` lets you choose an unconfigured project and what to check. For a test, it asks for the command, extra files to watch, the first server and any other servers involved. It accepts files that discovery did not recognize, and refuses files from another worktree. It shows the proposed JSON before confirmation. Enter at the final question cancels. Scripts can use `--template` with repeated `--set key=value` options. Those starters cover one service; the browser starter describes an existing web server and API. For several services in a script, [name each one with `--service`](onboarding.md#set-up-several-services-without-prompts).

Once the preview is complete and approved, repeat the same command without `--dry-run`. It refuses to overwrite a file. Review the command, services and inputs before `wrongtree doctor` and `wrongtree run`: **a check executes local code with your permissions**. Other commands look for the nearest `wrongtree.json` up to the Git root.

```json
{
  "services": {
    "api": { "entry": "api.mjs", "port": 3100 }
  },
  "checks": {
    "default": {
      "services": ["api"],
      "command": ["node", "--test"],
      "inputs": ["src/pricing.js", "test/price.test.js"]
    }
  }
}
```

- Paths are relative to the config directory. Names use lowercase letters, digits, `_` and `-`, beginning with a letter. Only services in the selected check start. By default each runs under Node from the config directory with its declared `PORT`. A `.py` entry requires `python.interface`. Bind to `127.0.0.1` and use a free port for each service. Concurrent runs need separate ports.
- The expected Git root defaults to the project's worktree. The test command must stay in the project’s worktree; [other worktrees are refused](onboarding.md#the-test-command-needs-attention). For an intentionally shared API, set both `"entry": "../shared/api.mjs"` and `"root": "../shared"`. WrongTree resolves the actual worktree from the entry file's canonical location.
- `inputs` lists individual files, including ignored files where relevant. The config and selected entry files are included automatically. Declare build inputs, test files and important dependencies explicitly to watch them from startup. WrongTree checks the config again before launching services and the test command. Watchers are best effort: a transient edit leaving no observable change can be missed. If one input changes and another is unavailable, `source.status` is `CHANGED` and `source.incomplete` is true.
- The test command is an argument array, with no implicit shell. `wrongtree run` uses `default`; `wrongtree run checkout` reruns only `checkout`. Override the test with `wrongtree run checkout -- node checkout.mjs`. Put `--json` before the separator. Command arguments stay out of reports. Normal mode streams child output to stderr; JSON mode suppresses child logs.
- By default, every tracked top-level request must visit every selected service. No tracked requests means `UNKNOWN` even when tests pass.
- The observer reserves `x-wrongtree-request` and removes it before the server handler. Automatic GET and HEAD redirects within the same origin preserve the request ID for up to 20 hops. Automatic cross-origin redirects and methods requiring unsafe replay are blocked; use `redirect: 'manual'` for explicit handling. A blocked redirect can change application behavior and is reported separately. Avoid proxies, custom transports and process managers. Assert status and business outcomes in the test: an HTTP error response also counts as participation.

### Python and mixed-language checks

A managed service can expose a WSGI callable (Flask, Django) or an ASGI callable (FastAPI with Uvicorn). For example: `"api": {"entry":"api.py","port":3100,"python":{"interface":"asgi","venv":".venv"}}`. Keep your normal Node `fetch` calls or use `wrongtree.get` from a Python test. A Node frontend can forward the same request to a managed Python API.

See [Python setup, pytest, uv and Poetry](python.md) for a complete example and the limits of import and traffic observation. Python is optional for Node-only projects. WrongTree never creates environments or installs application dependencies during a check.

### JavaScript and TypeScript integrations (development preview)

- For a managed `.ts`, `.mts` or `.cts` server, see [native TypeScript](typescript.md). Use erasable syntax and explicit import extensions. Run your own type check separately.
- For an already running Express, Fastify, NestJS, Vite or Next.js development server, see [framework adapters](adapters.md). After building the source checkout, use a local project dependency on its directory to import `wrongtree/adapters`. Supply a revision and build ID captured when the code was built or started. `check` compares application claims and runs no tests.
- For managed Node tests, try `"command": ["vitest", "run", "--pool=forks"]` or `"command": ["jest", "--runInBand"]`. Use a Node test environment and global `fetch`. WrongTree looks for the installed Node entry of Vitest, Jest, pnpm or Yarn Classic in `node_modules` up to the Git root before falling back to normal executable lookup. Explicit paths bypass this lookup. No packages are installed by WrongTree.
- For package scripts, use `["npm", "test"]`, `["pnpm", "test"]`, `["yarn", "test"]` or `["bun", "run", "test"]`. The script must launch Node and preserve `NODE_OPTIONS`. Bun's own test runtime, browser clients, mocked fetch and custom transports are outside this coverage. Check the observed request count and participation even if the runner passes.

On Windows, a global `.cmd` shim alone is insufficient. Use a project-local pnpm or Yarn Classic installation, a native executable, or an explicit `["node", "path/to/cli.js", "test"]` command.

The development compatibility check uses a **separate temporary directory**. On Windows x64, after `npm run build`, run from the repository root:

```powershell
$lab = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ([guid]::NewGuid()))
npm install --prefix $lab.FullName --ignore-scripts --no-audit --no-fund express@5 fastify@5 @nestjs/core@11 @nestjs/common@11 @nestjs/platform-express@11 reflect-metadata rxjs vite@7 next@16 react@19 react-dom@19 jest@30 vitest@4 pnpm@10 yarn@1 @oven/bun-windows-x64
node scripts/check-frameworks.mjs $lab.FullName
```

This runs third-party code. The script creates and removes a disposable checkout inside the lab; the lab's installed tools remain available for reruns. Without a Playwright lab the browser hot-update check is explicitly skipped. See the [tested framework versions, full matrix commands and failure controls](compatibility.md).

On Windows hosts that update newly created files' `ctime` after a delay, `$env:WT_TEST_SETTLE = '1'` gives selected test fixtures 2.5 seconds after setup. TypeScript fixtures also read their generated files in a separate Node process before observation. This can reduce fixture noise but does not prevent all metadata changes. It doesn't change the CLI, ignore events or rerun failed checks. A metadata change during observation still counts as a change.

### Timeouts and cleanup

Each named check accepts an optional `timeouts` object. The example below shows the defaults in milliseconds. Omitted values inherit their defaults; use whole numbers from 1 to 2147483647.

```json
{
  "services": ["api"],
  "command": ["node", "--test"],
  "timeouts": { "startupMs": 10000, "testMs": 120000, "shutdownMs": 5000 }
}
```

Startup covers all selected services together. The test clock starts when the test command launches. Shutdown runs in parallel for owned processes. These are separate budgets for asynchronous waits; Git discovery, file snapshots, event-loop delays and removing temporary files can add time. On timeout the CLI exits 124 without a verification receipt. With `--json`, read `stage`, `timeoutMs`, `cleanupComplete` and `error` on **stderr**. A cleanup warning requires manual inspection before retrying.

Use foreground services. On POSIX WrongTree sends TERM to owned groups, then escalates to KILL. Windows uses `taskkill /T /F` against a live launcher. Detached descendants and Windows workers whose parent already exited may escape cleanup. Keep temporary storage and build output outside watched directories. On Windows, missing filenames during heavy directory activity produce `UNKNOWN` rather than a pass.

When cleanup cannot be confirmed after a completed check, exit 2 includes the observations under `evidence` on JSON stderr, without a successful receipt. An interrupted project check retains exit 130 or 143 and reports `cleanupComplete`. These flags refer to tracked processes and temporary evidence; they cannot attest to detached workers.

### Require a specific request

If a health probe can succeed without testing checkout, add `"requiredRequests": [{"service":"web","path":"/checkout","method":"GET"}]` to the managed check. A direct successful request from the test and a matching service response are both required. A health call, downstream-only request, redirect or visibly cached response cannot fill this requirement. Missing coverage prevents a success claim, even if the test passed.

For compiled applications, `services.<name>.artifact` can also bind the entry and selected sources to a record created by your build. See [endpoint and build evidence](evidence.md) for examples, limitations and the distinction between required requests and route exceptions. Both settings are opt-in.

### Health probes alongside checkout

Inside one check, allow a direct API health request while still requiring both services on checkout:

```json
{
  "services": ["web", "api"],
  "command": ["node", "checkout.mjs"],
  "routes": [{ "service": "api", "path": "/health", "services": ["api"] }]
}
```

Rules match the original destination service and exact URL pathname, ignoring query parameters. Each rule must include its target and can only name services selected for the check. `/healthier`, `/health/` and automatically followed redirects still require the entire stack. Every selected service must be required and observed at least once. A health probe cannot fill in missing checkout evidence.

### Evidence boundaries

Use Node's built-in `fetch` or the Python `wrongtree.get` helper with explicit `http://127.0.0.1:port` URLs and the declared ports. The runner loads an observer into the launched services and Node test processes. Use trusted test processes only. A `MATCH` describes observed participation. It cannot establish which response determined the final price, cached asset freshness, database effects or overall correctness.

`testCode: "DIFFERENT"` appears only when the test process [loaded code from another worktree](onboarding.md#the-test-command-needs-attention); its absence is not proof. `participants` describes entry worktrees. `modules` reports loaded service code separately. `coverage.unobservedLoopback` counts additional local fetches in the test or a correlated service request, including undeclared ports, `localhost`, IPv6 loopback and local HTTPS. They receive no WrongTree header. `coverage.blockedRedirects` counts interrupted redirect chains. Either count prevents a clean pass. Destinations are not included in the report. Arbitrary DNS aliases, other HTTP clients, browser requests and background queues are outside this coverage.

Module checks cover file-backed service imports observed by Node's module hooks (including CommonJS). Each service's count includes its entry. A sibling worktree of the same repository yields `DIFFERENT`; another repository or unavailable loader evidence yields `UNKNOWN`. The observer excludes dependencies in `node_modules` after resolving links. It compares fingerprints recorded at load time against disk at the end of the check. Hook-based transpilers, custom loaders and preloaded code can leave gaps. Explicitly declare important files read outside the module system, including templates and configuration. A module's worktree does not prove which lines ran or that a compiled artifact is fresh.

Each project participant's `missingRequests` counts requests that required it but lacked a matching observation. A `DIFFERENT` verdict can also have missing requests. Inspect both findings before rerunning.

## Keep a local verification history

Add `--save` to `run`, `check` or `browser` to save the completed outcome in the current worktree's Git metadata. Saving is optional. It keeps failed and incomplete outcomes too. Place the flag before any `--` separator.

```sh
wrongtree run checkout --save --json
wrongtree history
wrongtree inspect RECEIPT_ID
wrongtree compare FIRST_ID SECOND_ID
wrongtree recheck RECEIPT_ID --json
wrongtree export RECEIPT_ID
```

Replace the placeholders with full IDs from `history`. `recheck` compares local source snapshots without running anything from the project. `UNCHANGED` can describe a previously failed check. To verify the current runtime, run the original check again. `export` prints a redacted JSON summary that includes check and service names. See [receipt privacy, retention and exit codes](receipts.md).

## For scripts and agents

The [agent walkthrough](agents.md) covers Claude Code, Codex, OpenCode, Cursor and GitHub Copilot. Preview local project instructions from the Git worktree root with `wrongtree agent codex` (or `claude`, `opencode`, `cursor`, `copilot`). Add `--write` after reviewing the files. No hooks, global installs or live agent calls are required.

`wrongtree run checkout --agent` returns JSON with a limited `agent.claim`. Named `check` and `browser` actions have separate claims. `NONE` means no positive claim is supported. Add `--save` to share a result with another agent. `wrongtree mcp` provides five read-only local tools for check names and receipt review; none can execute a check. See [MCP setup and handoff](agents.md#read-only-mcp-tools).

### Exit codes

After `npm run build`:

```sh
node dist/cli.js demo --json
node dist/cli.js demo misrouted --json
```

The **full demo** exits 0 when all three controls behave as expected, including the deliberate mismatch and unknown. Select `correct`, `misrouted` or `missing` to receive the individual verification code. JSON schema version 1 separates the `test` outcome from `runtime` and lists each required participant. Setup and usage errors go to stderr.

| Exit | Meaning |
| --- | --- |
| 0 | All demo controls behaved as expected, or the selected test passed, matched and had stable declared inputs where applicable |
| 1 | Test failed or a demo control behaved unexpectedly |
| 2 | Invalid invocation or setup failure |
| 20 | Worktree, test code, service identity or build mismatch |
| 21 | Changes in a declared input, observed service module, source state or service instance |
| 22 | Evidence was insufficient to verify the services or source inputs |
| 124 | Service startup or the test command timed out; no completed verification |
| 130 / 143 | Interrupted by SIGINT / SIGTERM where the OS delivers these signals |

For `run`, failures take precedence in table order: test failure, worktree mismatch, changed inputs, then missing evidence. Inspect the separate fields even on a failing run. For example, `test: PASS`, `runtime: MATCH`, `source.status: CHANGED` exits 21. `doctor` only checks setup.

Exit 21 advice distinguishes content changes, metadata-only differences and watcher activity with matching snapshots. A clean Git diff cannot rule out a restored edit. Check for background writers before rerunning.

Run `npm test` for live and evaluator controls, `npm run check` for strict type checking, and `npm run integrations:check` after building for [isolated skill checks](integration-checks.md).

## License

WrongTree code is [MIT licensed](../LICENSE). The source checkout includes Bricolage Grotesque fonts under the SIL Open Font License 1.1 (`assets/fonts/OFL.txt`). The npm archive omits those fonts.
