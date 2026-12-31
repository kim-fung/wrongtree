# Before an agent claims completion

`wrongtree completion` tells a developer or agent what still needs checking. It reads the configuration, local Git state and saved receipts. It never runs a test, starts a service, opens a port or browser, saves a receipt or grants a claim.

```sh
wrongtree completion
wrongtree completion checkout --json
```

In a source checkout, substitute `node /absolute/path/to/wrongtree/dist/cli.js` for `wrongtree`, including in the suggested commands. Without a name, the command covers up to 64 checks and compares source for the first 16 saved results. Name a check to compare one beyond that limit.

## Read the result

JSON always contains `verified: false`, `claim: "NONE"` and `executed: false`. Each check includes:

| Field | Meaning |
| --- | --- |
| `mode`, `setup` | `run`, `check` or `browser`, and whether static validation passed. |
| `requirements` | What to review and approve first. |
| `possibleClaim` | The only claim a fresh, successful run in this mode could support, and its limit. It is not a result. |
| `preflight` | Setup command as an argument array. For managed runs, `doctor` briefly binds the configured ports. |
| `verify` | Verification command as an argument array, or `null` if setup is invalid. |
| `requiresApproval` | Always `true`. A suggested command is not permission to run it. |
| `evidence` | Freshness and outcome of the newest receipt for this check and mode. |
| `remediation` | Items with a stable `code` and fixed `action` text. Some include `argv`, a related command as an argument array. Commands that run a check still need approval. |

Pass argument arrays directly to a process. The output leaves out paths, test commands and script output. It includes check names, receipt IDs and times.

### Saved evidence

The newest receipt is used even if it failed and an older one passed.

| `evidence.status` | Meaning |
| --- | --- |
| `UNCHANGED` | Sampled source matches the receipt. The result is still historical. |
| `STALE` | Source changed. Discard the result as current evidence. |
| `UNKNOWN` | Source could not be compared. |
| `NOT_CHECKED` | Setup is invalid or the comparison limit was reached. |
| `MISSING` | No receipt exists for this check and mode. |
| `UNREADABLE` | The receipt history could not be read. |

### Exit codes

There is no exit 0, so this command cannot satisfy a completion gate by accident.

| Exit | Meaning |
| ---: | --- |
| 2 | Invalid usage or at least one invalid check. |
| 21 | Setup is valid, but at least one saved result is stale. |
| 22 | Setup is valid. A fresh check is still required, even if saved source is unchanged. |

## Use it with an agent

1. Ask the agent to run `completion NAME --json` in the intended project directory.
2. Review the check and its requirements.
3. Explicitly approve one check in one mode. Approval for `completion` does not cover `verify`.
4. The agent runs the approved command once and reads the live `agent.claim`, `exitCode` and process exit.
5. If the claim is `NONE`, the agent reports `agent.remediation` and stops. Another run needs new approval.

If code changes after a passing run, the claim no longer describes the current source. Request a fresh check.

These steps work with each [project integration](agents.md#optional-project-skill). Invoke it, then make the request:

| Client | Invocation |
| --- | --- |
| Claude Code | `/wrongtree` |
| OpenCode | `@wrongtree` |
| Codex | `$wrongtree` |
| Cursor | `@wrongtree` |
| GitHub Copilot in VS Code | `/wrongtree` |

Example: “Show completion guidance for `checkout` using this trusted CLI. Don't run the check until I approve it.”

WrongTree installs no completion hook. The instructions rely on the agent following them. For enforcement, have your own trusted tooling run the approved check and test its live result.

### MCP

The MCP server still has five read-only tools and no completion tool. A connected client can call `wrongtree_list`, then `wrongtree_history`, and pass the newest matching ID to `wrongtree_recheck`. Treat anything other than `UNCHANGED` as unusable, and `UNCHANGED` as historical. Use the CLI for requirements and suggested commands.

## Remediation in live results

`--agent` output adds `agent.remediation` beside the existing `mode`, `claim` and `scope`. It is empty when a claim is supported. Otherwise each item has a `code`, an `action` and, where relevant, `services`.

| Code | Finding |
| --- | --- |
| `TEST_FAILED`, `TEST_NOT_RUN` | The test failed or the browser interaction did not complete. |
| `WRONG_TEST` | The test process loaded code from another worktree of this repository. |
| `WRONG_TARGET` | A service, module, build or identity differs from the expected one. |
| `SOURCE_CHANGED`, `SOURCE_UNKNOWN` | Source changed, has local edits or could not be read. |
| `INSTANCE_CHANGED`, `IDENTITY_UNKNOWN` | The service identity changed or was incomplete. |
| `REQUESTS_MISSING`, `PARTICIPATION_UNKNOWN` | Required request evidence is missing. |
| `TRAFFIC_UNOBSERVED`, `REDIRECT_BLOCKED` | Some traffic could not be tracked. |
| `MODULES_UNKNOWN`, `RESPONSE_UNKNOWN` | Module or browser response evidence is incomplete. |
| `SAVE_FAILED` | The requested receipt was not saved. |
| `OVERRIDE_USED` | A command override was used. |
| `EVIDENCE_INCOMPLETE` | The result does not support a claim for another reason. |

Setup errors and timeouts have no completed result, so they have no `agent` object. Treat them as unverified and read stderr. See [agent claims](agents.md#give-an-agent-a-limited-claim) and [receipt limits](receipts.md#what-recheck-measures).
