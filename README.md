<h1>
  <picture>
    <source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme:dark)" srcset="assets/demo-dark.svg">
    <source media="(prefers-reduced-motion: reduce)" srcset="assets/demo.svg">
    <source media="(prefers-color-scheme: dark)" srcset="assets/demo-dark.svg#play">
    <source media="(prefers-reduced-motion: no-preference)" srcset="assets/demo.svg#play">
    <img src="assets/demo.svg" width="100%" alt="WrongTree. Your tests passed. Did they hit the right code? A request from feature reached api/main instead of api/feature. Test: PASS. Runtime: DIFFERENT. Exit 20.">
  </picture>
</h1>

**WrongTree shows which Git worktree handled your test.** It follows supported local HTTP requests through Node.js and Python services, and checks whether your declared files changed during the run.

[Interactive walkthrough](https://kim-fung.github.io/wrongtree/) · [Try it](#try-the-local-demo) · [Use it on your project](#check-your-project) · [Coding agents](#for-coding-agents) · [Downloads](https://github.com/kim-fung/wrongtree/releases) · [Reference](docs/reference.md)

## Try the local demo

You’re testing `feature`, but the API that answers comes from `main`. Both return the same price, so your test passes either way.

<p>
  <picture>
    <source media="(prefers-reduced-motion: no-preference)" srcset="assets/terminal.svg#play">
    <img src="assets/terminal.svg" width="100%" alt="Shortened output from npm run demo. correct: runtime MATCH. misrouted: runtime DIFFERENT. missing: runtime UNKNOWN. All three price tests passed. Only the first route matched.">
  </picture>
</p>

With **Node.js 22.14+**, **Git 2.28+** and npm:

```sh
git clone https://github.com/kim-fung/wrongtree.git
cd wrongtree
npm ci
npm run demo
```

The demo starts temporary services in two worktrees, runs three checks and cleans up.

<details>
<summary>Install the preview without building from source</summary>

Download `wrongtree-0.2.1.tgz` from the [v0.2.1 release](https://github.com/kim-fung/wrongtree/releases/tag/v0.2.1) and compare its SHA-256 with `SHA256SUMS`. Then, in an empty folder:

```sh
npm install --offline --ignore-scripts --no-audit --no-fund --no-save /path/to/wrongtree-0.2.1.tgz
node ./node_modules/wrongtree/dist/cli.js demo
```

</details>

## Read the result

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/verdicts-dark.svg">
    <img src="assets/verdicts.svg" width="100%" alt="MATCH, exit 0: the expected worktree answered. DIFFERENT, exit 20: another worktree answered. UNKNOWN, exit 22: not enough evidence to tell.">
  </picture>
</p>

These are the exits for each check. The full demo exits `0` when all three behave as expected. To see the mismatch alone, run `node dist/cli.js demo misrouted`.

**What about an old server I left running?** WrongTree can name the wrong worktree for services it starts. It won’t guess about a server it isn’t watching: you get `UNKNOWN`, or a busy-port message if that server holds a port you configured. To inspect a server you started yourself, add an [identity marker](docs/reference.md#inspect-an-already-running-application).

## Check your project

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/setup-dark.svg">
    <img src="assets/setup.svg" width="100%" alt="Four steps: discover reads the project, init saves a config, doctor checks the setup, run executes the test.">
  </picture>
</p>

WrongTree isn’t added to your PATH, so first give this terminal a shortcut to the CLI you built or installed:

```sh
# macOS and Linux
alias wrongtree='node "/path/to/wrongtree/dist/cli.js"'
```

```powershell
# Windows PowerShell
function wrongtree { node "C:\path\to\wrongtree\dist\cli.js" @args }
```

**1. Set it up.** In your application’s worktree:

```sh
wrongtree init --interactive
```

Tell it which command runs your test, which server the test calls first, and any servers that one calls, such as a web app and its API. You review the setup before it’s saved. Nothing starts yet.

**2. Run it.** Stop any copies of those servers, then:

```sh
wrongtree doctor
wrongtree run
```

WrongTree starts each server and gives it its port as `PORT`. Your code still needs to call the ports you chose, using Node’s built-in `fetch` or [the Python helper](docs/python.md).

Look for `PASS`, `MATCH`, `STABLE` and exit `0`. **`run` executes project code with your permissions**, so review the config first. [Full setup guide](docs/onboarding.md) · [All settings](docs/reference.md#configure-your-own-check)

<details>
<summary>Write the config yourself: a web app that calls an API</summary>

Save this as `wrongtree.json`. Your test calls port 3101, and the web app calls port 3100.

```json
{
  "services": {
    "api": { "entry": "api.mjs", "port": 3100 },
    "web": { "entry": "web.mjs", "port": 3101 }
  },
  "checks": {
    "default": {
      "services": ["api", "web"],
      "inputs": ["checkout.test.mjs"],
      "command": ["node", "--test", "checkout.test.mjs"]
    }
  }
}
```

</details>

<details>
<summary>My test passed, but the exit was 21</summary>

WrongTree saw file activity while the test ran, so it won’t call the run verified. Review the files, check for background writers, then rerun once. On Windows, security software can also mark a file when it’s first opened. [Troubleshoot source changes](docs/onboarding.md#a-new-checkout-reports-changed)

</details>

## For coding agents

<p>
  <picture>
    <source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme:dark)" srcset="assets/agents-dark.svg">
    <source media="(prefers-reduced-motion: reduce)" srcset="assets/agents.svg">
    <source media="(prefers-color-scheme: dark)" srcset="assets/agents-dark.svg#play">
    <source media="(prefers-reduced-motion: no-preference)" srcset="assets/agents.svg#play">
    <img src="assets/agents.svg" width="100%" alt="Illustration. A coding agent says: Tests pass. All done! WrongTree reports runtime DIFFERENT, claim NONE, exit 20. The agent then says: Not verified yet. The API ran from main.">
  </picture>
</p>

```sh
wrongtree run default --agent
```

A verified run reports `OBSERVED_RUN`. `NONE` means the agent must not claim success. There’s no account, telemetry or model call.

[Set up Claude Code, Codex, OpenCode, Cursor or Copilot](docs/agents.md) · [Let an agent write the config](docs/agents.md#let-an-agent-set-up-a-check) · [Completion checks](docs/completion.md) · [Read-only MCP tools](docs/agents.md#read-only-mcp-tools)

## Guides

| Goal | Start here |
| --- | --- |
| Configure a check | [Onboarding](docs/onboarding.md) · [Configuration and exit codes](docs/reference.md) |
| Verify an application | [Node and TypeScript](docs/typescript.md) · [Python](docs/python.md) · [Browser](docs/browser.md) |
| Inspect a running service | [Identity markers](docs/reference.md#inspect-an-already-running-application) · [Framework adapters](docs/adapters.md) |
| Track changes | [Watch mode](docs/watch.md) · [Receipts](docs/receipts.md) · [Build evidence](docs/evidence.md) |
| Check compatibility | [Tested frameworks](docs/compatibility.md) · [Compose hints](docs/containers.md) · [Other languages](docs/ecosystems.md) |

## Evidence boundaries

A `MATCH` covers the requests WrongTree observed. It can’t tell which response decided the assertion, what a database stored or whether a background job finished. File watching can miss brief edits. An existing service’s identity marker is a self-report, and `check` runs no test.

[Coverage limits](docs/reference.md#evidence-boundaries) · [Workers, queues and caches](docs/extended-evidence.md)

---

[Contributing](CONTRIBUTING.md) · [MIT license](LICENSE) · Illustrations and source fonts use Bricolage Grotesque (SIL OFL 1.1)
