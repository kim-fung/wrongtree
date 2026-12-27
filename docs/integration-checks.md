# Check the agent integrations locally

From a trusted source checkout with Git 2.28+, Node.js 22.14+ and a current `dist/cli.js`, run:

```sh
node scripts/check-integrations.mjs
```

The optional first argument is an existing temporary parent directory. The script creates a unique directory there (by default, in the system temp directory) and removes it on completion. It uses the existing build and executes the copied example code. It needs no agent, account, package install or model call.

## What a pass covers

**Project setup.** Each client gets a separate temporary Git project. The script uses the built `agent` command to preview, write and verify a second idempotent setup. It checks the [documented destinations](agents.md#optional-project-skill), installed template text and frontmatter. Codex also gets the policy file with `allow_implicit_invocation: false`.

| Project copy | Files checked |
| --- | --- |
| Claude Code | `.claude/skills/wrongtree/SKILL.md` |
| Codex | `.agents/skills/wrongtree/SKILL.md` and `.agents/skills/wrongtree/agents/openai.yaml` |
| OpenCode | `.opencode/skills/wrongtree/SKILL.md` |
| Cursor | `.cursor/rules/wrongtree.mdc` |
| GitHub Copilot | `.github/skills/wrongtree/SKILL.md` |

**Live WrongTree CLI.** For each copy, the script assigns two available loopback ports in the temporary `examples/checkout` files. It runs the built CLI directly with `list --json`, `doctor checkout --json` and `run checkout --agent --json`. It checks the name, service ports and expected roots before running the test, and requires `OBSERVED_RUN` on success. A port claimed between allocation and use can cause a setup failure.

| Command with `--json` | Exit | Test | Runtime | API | Web |
| --- | ---: | --- | --- | --- | --- |
| `run checkout` in each project | 0 | PASS | MATCH | MATCH | MATCH |
| `demo misrouted` once | 20 | PASS | DIFFERENT | DIFFERENT | MATCH |
| `demo missing` once | 22 | PASS | UNKNOWN | UNKNOWN | MATCH |

The named check must also report one request and `source.status: STABLE`. The two negative controls use the demo's own disposable worktrees and `results[0]`. Their expected nonzero exits count as successful assertions. The script exits 0 only when all checks pass.

## Test the MCP handoff

For an independent client, install the TypeScript SDK in a temporary lab outside this project. Example for PowerShell, after building:

```powershell
$lab = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ([guid]::NewGuid()))
npm install --prefix $lab.FullName --ignore-scripts --no-audit --no-fund @modelcontextprotocol/sdk@1.32.3
node scripts/check-mcp.mjs $lab.FullName
```

Installing the test client requires access to its packages. The exercise itself runs offline and removes its temporary Git project. It leaves the SDK lab for reuse. Two producer processes save incomplete evidence. An independent stdio consumer reads the receipts, compares them, detects a local source change and rejects attempts to trigger execution or change projects. The fixture checks for unexpected server listeners, connections and project command execution. The SDK is not a WrongTree dependency.

## Host discovery is a separate check

The script never launches an agent. Staging alone cannot confirm that a client discovered the skill, enforced its invocation policy or followed its instructions. To record discovery, use a fresh temporary project with only that client's copy, isolate the client's home and settings, and confirm the host lists `wrongtree` from that project path without sending a prompt. Record the client version and evidence separately. If discovery requires credentials or a model call, leave it unverified.

Record each attempt separately. An exit of 21 with passing tests and matching services still means source inputs changed during observation. An empty Git diff afterward cannot establish that the inputs stayed stable throughout the run.
