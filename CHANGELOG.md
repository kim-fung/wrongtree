# Changelog

## v0.2.1 — Catch the wrong test code

- **Changed:** if the test process loads code from another worktree of the same repository, `run` now reports `Test code: DIFFERENT` and exits 20, even when the test passes and every service matches. This covers imports and was tried with Node's test runner, Vitest, Jest, Mocha, tsx and pytest.
- Paths into another worktree are now also found inside package scripts such as `npm test`, before anything starts.
- On managed Windows computers, new files no longer cause a false `CHANGED` (exit 21) just because security software marks them when first opened. Edits during a run are still caught. [What was happening](docs/onboarding.md#a-new-checkout-reports-changed)
- Coding agents and scripts can set up several services in one command with `init --service NAME=FILE:PORT`. Preview it with `--dry-run --json`. See [setup without prompts](docs/onboarding.md#set-up-several-services-without-prompts).
- Environment files such as `../main/.env` no longer count as test code, so sharing one between worktrees is allowed.
- `doctor` no longer suggests `run` while the test command has a known problem, and a wrong Python application name gives one clear message.
- If PowerShell drops an unquoted `--`, the error now says how to fix it.
- No finding is not proof. See [what WrongTree can't see](docs/onboarding.md#the-test-command-needs-attention).

## v0.2.0 — Set up more than one service

- `wrongtree init --interactive` now follows a test through every server it uses, such as a web app and its API, then shows the route and config before saving.
- You can type a server file that WrongTree didn't recognize, including plain WSGI and ASGI apps. Files from another worktree are refused.
- **Changed:** a check whose test command or inputs point into another worktree of the same repository now stops with exit 2 before anything starts. Such a test could previously earn a verified result. Installed packages, separate test repositories and inputs that belong to a service in the check still work.
- `doctor` warns when the test program or a named test file can't be found, and a wrong Python application name is explained without a traceback.
- At a terminal, a mistyped answer is explained and asked again. If input ends early, setup says so.
- Previewing setup in a folder with no server file no longer suggests saving the placeholder.
- Clearer README steps, quoted shortcut paths and a `(built from source)` label in `--version`.

## v0.1.1 — Easier first check

- Follow a complete two-service example and set up a terminal shortcut in [Check your project](README.md#check-your-project).
- `run` now stops before starting anything when a configured port is busy, and names the service and port.
- Mistyped commands suggest the closest match, such as `run` for `rnu`.
- The README explains what happens when a test reaches a server WrongTree is not watching.
- New sprout design with light and dark illustrations, and an [interactive walkthrough](https://kim-fung.github.io/wrongtree/).

## v0.1.0 — Developer preview

- Try the [local demo](README.md#try-the-local-demo) to see a passing price test with a matching API, an API from a different worktree, or missing evidence.
- Use `discover` to inventory a project, `init --dry-run` to preview `wrongtree.json`, and `doctor` to check setup.
- Use `run` to follow supported local HTTP requests through managed Node.js and Python services. Reports separate the test result, participating worktrees, observed modules and changes to declared files.
- Use `check` to compare identity markers from running services without running tests, or `browser` to check a visible result alongside build labels and reported API participation.
- Save optional [local receipts](docs/receipts.md), compare outcomes and review past results with [read-only MCP tools](docs/agents.md#read-only-mcp-tools).

### Preview limits

- Windows can report a metadata-only change (`ctime`), especially on new files. Check for background writers and rerun once after reviewing the files. Exit 21 never counts as a verified pass.

A runtime `MATCH` covers observed participation only. It cannot tell which response determined the result or whether a background job completed. File watching can miss transient edits. See [evidence boundaries](README.md#evidence-boundaries).
