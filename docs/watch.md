# Watch a check

`wrongtree watch` tells you when an edit, restart or commit makes your last result out of date. By default it only observes. Existing-service observation sends GET requests to the configured local identity markers, so review those endpoints first. It runs your checks only if you add `--rerun` and name the check.

```sh
wrongtree watch                       # observe the default check
wrongtree watch checkout              # observe a named check
wrongtree watch checkout --rerun      # run it now, then after each settled edit
wrongtree watch checkout --rerun --once --json
```

| Option | Meaning |
| --- | --- |
| `--rerun` | Allow this named check to run repeatedly. Requires a check name. |
| `--once` | Stop after one result, or after one observation without `--rerun`. |
| `--interval MS` | Time between observations, 100 to 60000. Default: 1000. |
| `--debounce MS` | Quiet time required before a recheck, 50 to 60000. Default: 500. |
| `--json` | Print one JSON object per line. |

Stop with Ctrl+C. An active check is cancelled and its processes are cleaned up before the command exits.

## What runs

The check's configuration selects its mode, as in `wrongtree doctor`.

| Mode | Default observation | With `--rerun` |
| --- | --- | --- |
| `run` | Watches declared inputs. No project code runs. | Starts your services and test command. |
| `check` | Also reads local identity markers with GET requests. | Compares those markers. No project code runs. |
| `browser` | Watches declared inputs. No browser opens. | Loads the project's Playwright and performs the configured click. |

**Only use `--rerun` with code you trust.** Later edits to your entry files, tests and their imports run without another prompt. WrongTree does not sandbox them.

The approved plan is fixed at startup. If `wrongtree.json` changes or disappears, the session ends with exit 2 before starting another check. The same happens if an entry or Git root resolves somewhere else. Review the change and start again. A change made during a check can't undo code that has already started, but its result is withheld.

## When rechecks wait

- Edits restart the debounce period. After 30 seconds without a quiet period, watch prints one `deferred` event and keeps waiting. With `--once`, it exits 21.
- Missing or unreadable inputs hold back rechecks until they return. With `--once`, watch exits 22.
- If inputs change during three checks in a row, rechecks pause until the next edit. This stops a test that writes its own inputs from looping.
- A failed check, a startup or test timeout, or an outdated build record is reported, and watching continues. If process cleanup can't be confirmed, the session ends.

## Restarts

Managed runs start fresh services each time. For `check` mode, watch compares each service's marker `instance` between observations and reports `RESTARTED` when it changes.

After an edit or Git change, a live service must show a new instance before its result can be `MATCH`. Until then a matching marker is reported as `UNKNOWN` with reason `restart-not-observed`, even if you reverted the edit. Restart the service to clear it.

An edit and a restart within the same interval can't be ordered. Restarts before the session, services without an identity marker, and services in `run` or `browser` mode are not tracked this way.

## JSON events

Each line has `schemaVersion`, `mode`, `sequence`, `event`, `check`, `checkMode` and `elapsedMs`.

| Event | Main fields |
| --- | --- |
| `ready` | `armed`, `inputs`, `intervalMs`, `debounceMs`, `restartAware` |
| `invalidated` | `reason`, `resultInvalidated` |
| `settled` | `verified: false`. Observation only. |
| `deferred`, `paused` | `reason` |
| `service` | `service`, `status` and sometimes `reason` |
| `checking` | A check is starting. |
| `result` | `verdict`, `test`, `verificationExitCode`, `exitCode` and sometimes `reason` |
| `summary` | `reason`, `armed`, `checks`, `changes`, `restarts`, `last`, `cleanupComplete`, `exitCode` |

`verificationExitCode` is the check's own result. `exitCode` can be stricter if evidence changed around the check. After a source edit, a previously observed instance cannot restore a match by disappearing and returning. WrongTree compares the identity from the successful check itself. A continuing session marks its last observation invalid when monitoring stops. Use an approved fresh check for a completion claim.

Events contain check and service names, but no file paths, revisions, build IDs, instance IDs, request data or test output. Setup errors go to stderr as `{schemaVersion, error}`. Without `--json`, your services and tests can print to stderr themselves, and WrongTree does not redact that output.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | `--rerun --once` completed with a match. No other session exits 0. |
| 1, 20, 21, 22, 124 | With `--rerun --once`: failed test, wrong worktree, changed, unknown or timed out. |
| 21, 22 | With `--once` alone: a change was seen, or nothing was verified. |
| 22 | A session limit was reached. |
| 2 | Invalid arguments, setup error, changed configuration or unconfirmed cleanup. |
| 130, 143 | Interrupted or terminated. |

## Limits

- One session covers up to 256 inputs and 32 MiB in total. It ends after 8 hours, 100 checks or 1,000 events.
- Only the config, entries and declared inputs are watched. Add helpers to `inputs`, or their edits won't trigger a recheck. In `check` mode, Git HEAD and cleanliness are also read about every two seconds.
- File watching is best effort. A short edit that leaves no observable trace can be missed. On Windows, delayed file metadata updates can cause an extra invalidation or recheck.
- Watch does not save receipts. Use `wrongtree run NAME --save` when you need one.
