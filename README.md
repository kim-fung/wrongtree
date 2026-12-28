<h1>
  <picture>
    <source media="(prefers-reduced-motion: no-preference)" srcset="assets/demo.svg#play">
    <img src="assets/demo.svg" width="100%" alt="WrongTree — Your tests passed. Did they hit the right code? The checkout on feature got the expected price of 80 from main. WrongTree reports DIFFERENT and exits 20.">
  </picture>
</h1>

**WrongTree shows which Git worktree handled your test.** It follows supported local HTTP requests through Node.js and Python services and checks whether your declared files changed during the run.

[Download v0.1.0 preview](https://github.com/kim-fung/wrongtree/releases/tag/v0.1.0) · [Try the demo](#try-the-local-demo) · [Check your project](#check-an-existing-project) · [Coding agents](#for-coding-agents) · [CLI reference](docs/reference.md)

## Try the local demo

Imagine you’re working in `feature`, but yesterday’s API is still running from `main`. Both return the same price. Your test passes either way.

From the WrongTree source checkout, with **Node.js 22.14+**, **Git 2.28+** and npm:

```sh
npm ci
npm run demo
```

The demo starts temporary services in two worktrees at the same commit, runs three checks, then cleans up. **All three price tests pass.** Only the first request reaches the expected API.

| Who answered? | Runtime | Exit |
| --- | --- | ---: |
| `feature` API | `MATCH` | 0 |
| `main` API | `DIFFERENT` | 20 |
| No API evidence | `UNKNOWN` | 22 |

The table shows individual exits. The full demo exits `0` when all three scenarios behave as expected. To reproduce the mismatch alone, run `node dist/cli.js demo misrouted`. For an offline illustration, open `site/index.html` from the source checkout.

<details>
<summary>Install the GitHub preview without building from source</summary>

Download `wrongtree-0.1.0.tgz` from the [GitHub prerelease](https://github.com/kim-fung/wrongtree/releases/tag/v0.1.0) and compare its SHA-256 with `SHA256SUMS`. Choose the `.tgz` asset, which includes the compiled CLI. In an empty folder, substitute the path to that file:

```sh
npm install --offline --ignore-scripts --no-audit --no-fund --no-save /path/to/wrongtree-0.1.0.tgz
node ./node_modules/wrongtree/dist/cli.js demo --json
```

</details>

## Check an existing project

In your application’s Git worktree, use `wrongtree` if it’s on your PATH. Otherwise substitute `node /absolute/path/to/wrongtree/dist/cli.js` from the built checkout or installed package.

```sh
wrongtree discover
wrongtree init --interactive
wrongtree doctor --all
```

`discover` reads project metadata without starting the application. `init` previews `wrongtree.json` before you confirm. `doctor --all` checks the configuration without opening ports. None of these steps verifies a request.

For a managed check, review the services, inputs and test command first. **`run` executes project code with your permissions.** Use the check name from `wrongtree list`, for example:

```sh
wrongtree run checkout
```

```text
Tests: PASS   Runtime: MATCH   Source: STABLE
1 tracked request · 5 inputs
```

This is the result to look for in the [checkout example](docs/reference.md#try-the-configured-example). If the runtime differs, check the service entry and routing. If evidence is missing, check request coverage before trusting the result.

**Windows: `PASS` with exit 21?** New files can show a metadata-only change (`ctime`) even when their bytes match. Review the files and check for background writers. Once activity stops, rerun once. Exit 21 never counts as a verified pass. [Troubleshoot source changes](docs/onboarding.md#a-new-checkout-reports-changed).

## For coding agents

WrongTree runs locally without an account, telemetry or model calls. Use `wrongtree run checkout --agent` for an approved named check. A successful managed run can report `OBSERVED_RUN`. A claim of `NONE` means the agent must withhold verification. Saved receipts describe earlier runs.

[Claude Code, Codex, OpenCode, Cursor and Copilot setup](docs/agents.md) · [Completion checks](docs/completion.md) · [Read-only MCP tools](docs/agents.md#read-only-mcp-tools)

## Guides

| Goal | Start here |
| --- | --- |
| Configure your first request | [Onboarding](docs/onboarding.md) · [Configuration and exit codes](docs/reference.md) |
| Verify an application | [Node and TypeScript](docs/typescript.md) · [Python](docs/python.md) · [Browser](docs/browser.md) |
| Inspect a running service | [Identity markers](docs/reference.md#inspect-an-already-running-application) · [Framework adapters](docs/adapters.md) |
| Track changes | [Watch mode](docs/watch.md) · [Receipts](docs/receipts.md) · [Build evidence](docs/evidence.md) |
| Check compatibility | [Tested frameworks](docs/compatibility.md) · [Compose hints](docs/containers.md) · [Other languages](docs/ecosystems.md) |

## Evidence boundaries

A `MATCH` covers observed participation. It cannot establish which response determined the assertion, what a database stored or whether a background job finished. File watching can miss transient edits. An existing service’s identity marker is a self-report, and `check` runs no test. [Coverage limits](docs/reference.md#evidence-boundaries) · [Workers, queues and caches](docs/extended-evidence.md)

[Contributing](CONTRIBUTING.md) · [MIT license](LICENSE) · The source checkout’s Bricolage Grotesque fonts use SIL OFL 1.1 (`assets/fonts/OFL.txt`).
