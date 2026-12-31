# Check a passing test with WrongTree

Try this in a trusted WrongTree Git checkout with Node.js 22.14+, npm and Git 2.28+. The walkthrough runs locally without a global install, agent, account or model call.

## Reproduce a wrong checkout

From the repository root:

```sh
npm ci
npm run build
node dist/cli.js demo misrouted --json
```

**Expect exit 20.** Read `results[0]`: `test` is `PASS` and `runtime` is `DIFFERENT`. The web service matched, but the API served the right price from another Git worktree at the same commit. The demo cleans up its temporary worktrees.

Run `node dist/cli.js demo missing --json` separately. The price still passes, but the API lacks evidence (`UNKNOWN`, exit 22). The full `demo --json` exits 0 when all three controls behave as expected, including both of these cases.

## Let an agent set up a check

An agent can preview a check for several services in one command, without the step-by-step questions:

```sh
node CLI init --service web=web.mjs:3101 --service api=api.mjs:3100 --dry-run --json '--' node --test checkout.test.mjs
```

Keep the quotes around `'--'`: PowerShell can drop a bare one. The route in `notes` repeats what the agent supplied, so it still has to check each line against the code.

It writes nothing until you approve the preview and it repeats the command without `--dry-run`. Creating a check never runs it. [All the options](onboarding.md#set-up-several-services-without-prompts)

## Verify a named check

Review [the example config](../examples/checkout/wrongtree.json), its service entries and the test first. `run` executes project code with your permissions. Leave loopback ports 18471 and 18472 free. From the repository root:

```sh
cd examples/checkout
node ../../dist/cli.js list --json
node ../../dist/cli.js doctor checkout --json
```

Confirm `checkout` is listed and `doctor` exits 0. If setup fails, check the working directory, Git roots, file access and ports. Resolve the reported issue before continuing. Neither command verifies a request.

```sh
node ../../dist/cli.js run checkout --json
```

Expect exit 0 and a **top-level** schema v1 report: `check: checkout`, `test: PASS`, `runtime: MATCH`, `source.status: STABLE`, one tracked request, `api` and `web` both `MATCH`. Check module results and coverage counts as well. This covers observed requests, service modules and declared files only. It cannot establish which response determined the outcome, cache freshness or database state.

## Optional project skill

From the root of the intended Git worktree, preview the target files first. Substitute the absolute path of your trusted build for `CLI`. Choose one of `claude`, `codex`, `opencode`, `cursor` or `copilot`:

```sh
node CLI agent codex
node CLI agent codex --write
```

Review [the shared skill](../integrations/wrongtree/SKILL.md), [Codex policy](../integrations/wrongtree/agents/openai.yaml) and [Cursor rule](../integrations/cursor/wrongtree.mdc) before writing. The preview lists paths; `--json` includes `status` and `exitCode`. A matching installation returns `unchanged`. A different file, symlink or occupied path yields `conflict` (exit 2). Review partial files if installation is interrupted. Setup never updates a differing template. Codex installs `.agents/skills/wrongtree/agents/openai.yaml` first to disable implicit invocation. To opt out remove only the files you installed. No global settings, launch hooks, registrations or model calls are involved. Project files may affect Git cleanliness until you review and commit or ignore them.

| Client and documentation | Project destination | Explicit invocation |
| --- | --- | --- |
| [Claude Code](https://code.claude.com/docs/en/skills) | `.claude/skills/wrongtree/SKILL.md` | `/wrongtree` |
| [OpenCode](https://opencode.ai/docs/skills/) | `.opencode/skills/wrongtree/SKILL.md` | `@wrongtree` |
| [Codex](https://developers.openai.com/codex/skills/) | `.agents/skills/wrongtree/SKILL.md` | `$wrongtree` |
| [Cursor](https://cursor.com/docs/context/rules) | `.cursor/rules/wrongtree.mdc` | `@wrongtree` manual rule |
| [GitHub Copilot](https://code.visualstudio.com/docs/copilot/customization/agent-skills) | `.github/skills/wrongtree/SKILL.md` | `/wrongtree` in a compatible VS Code agent session |

OpenCode and Copilot can also discover `.claude/skills` and `.agents/skills`. Avoid duplicate copies. Agent versions and local permissions determine discovery. The files are instructions, not enforcement of agent behavior. Invoking an agent uses that client's model and privacy settings.

Example request after the invocation: “Use the built `dist/cli.js` from this WrongTree checkout. I reviewed `examples/checkout` and authorize one run of `checkout` there. Report the exit code, test, runtime, source and each service.” For another project, supply the trusted CLI's absolute path, config directory and approved check name.

## Give an agent a limited claim

For [read-only completion guidance](completion.md), ask for `node CLI completion NAME --json` first. Exit 22 means fresh evidence is required, 21 means saved evidence is stale and 2 means setup or usage needs attention. Check `executed: false`, `verified: false` and `claim: "NONE"`. The `verify` argument array is a suggestion that requires separate approval. Never let an agent infer permission to use `watch --rerun` from approval for one check. Live `--agent` reports include structured `agent.remediation` entries when the claim is withheld.

An explicitly authorized agent can choose **one** of these commands after reviewing the named check. `--agent` implies JSON, requires an explicit check name and rejects test command overrides. Add `--save` only when a local receipt is wanted. Require the actual process status to agree with the JSON `exitCode`. Treat missing or inconsistent output as unverified.

| Invocation | Only supported positive `agent.claim` | Meaning |
| --- | --- | --- |
| `node CLI run NAME --agent` | `OBSERVED_RUN` | Test passed, observed requests and modules matched, declared source stayed stable |
| `node CLI check NAME --agent` | `REPORTED_IDENTITY` | Existing application reported matching identity; `NOT_RUN` means no test ran |
| `node CLI browser NAME --agent` | `BROWSER_ASSERTION` | Visible assertion passed with matching response labels and reported API participation |

`NONE` blocks a positive claim. Setup, errors without completed evidence, demos and [historical receipts](receipts.md) cannot grant a live claim. A model could ignore instructions, so downstream systems should enforce these checks directly. Don't treat a single successful check as proof of task completion. Use trusted applications and disposable browser data. A click can change application state.

## Read-only MCP tools

Start `node CLI mcp` as a local stdio server in your MCP client. Set the client's executable to an absolute Node executable, arguments to the absolute `dist/cli.js` path and `mcp` as two separate arguments, and working directory to the chosen folder with `wrongtree.json`. Use a trusted checkout; the process uses local Git to inspect source. No automatic registration or HTTP listener. Restart the server if you move the project. Client configuration and model access remain your decision.

| Tool | Arguments | Result |
| --- | --- | --- |
| `wrongtree_list` | `{}` | Configured names only |
| `wrongtree_history` | `{}` | Up to 100 saved summaries |
| `wrongtree_inspect` | `{ "id": "FULL_ID" }` | One redacted outcome |
| `wrongtree_compare` | `{ "from": "FIRST_ID", "to": "SECOND_ID" }` | Differences between receipts |
| `wrongtree_recheck` | `{ "id": "FULL_ID" }` | Source-only comparison: `UNCHANGED`, `STALE` or `UNKNOWN` |

Replace placeholders with full lowercase receipt UUIDs. The tool result is JSON in a text content block. All successful tool responses include `verified: false`. No tool can install instructions, change directories, trigger a test, launch a browser or save a receipt. Historical records still contain check and service names. Only connect a client you trust with those names and results. Messages use newline-delimited JSON-RPC over stdio, with a 64 KiB request limit. No batch calls, remote transport or automatic project discovery beyond the current configuration search.

For a handoff, the first agent runs an approved named check with `--agent --save` and shares the receipt ID. The second agent inspects it in the same checkout, checks its recorded exit and calls `wrongtree_recheck`. Even `UNCHANGED` on an earlier failure means the failure is still historical. Request authorization for a fresh run if needed.

## Interpret a project run

| Exit | Action |
| --- | --- |
| 0 | Confirm the full success criteria in the skill before claiming verification. |
| 1 | Report the failed test, even if all services matched. |
| 2 | Check usage and setup diagnostics on stderr. |
| 20 | Inspect the differing service's route, entry and expected Git root. |
| 21 | `CHANGED`: let edits finish, then request a fresh run of that check. |
| 22 | `UNKNOWN`: check readable inputs, module evidence, unobserved loopback traffic, redirects and the services required for each route. |
| 124 | Timeout. Inspect stderr for `stage`, `timeoutMs` and `cleanupComplete`. Resolve hangs or stopped services before increasing a budget. |
| 130 / 143 | Interrupted; no completed verification. |

Test failure takes precedence over mismatch, then changed inputs, then unknown evidence. Report all fields even when one failure masks another in the exit code.
