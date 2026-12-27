# Measure WrongTree locally

Run the engineering suite from a trusted source checkout after installing the development dependencies. The npm command builds first. The runner generates temporary applications and Git worktrees, exercises the real CLI and removes its fixtures. It never opens the current project's `wrongtree.json` or runs its tests. All services listen on local loopback. No accounts, models, publication or changes to installed agents are involved.

```sh
npm run benchmark
npm run --silent benchmark -- --rounds 4 --json > results.json
```

Use `--silent` so npm's banners stay out of the JSON file. An already built checkout can use `node scripts/bench/run.mjs --rounds 4 --json`. Rebuild after changing `src`. Run comparisons on the same host with other workloads quiet. Keep the reports from unsuccessful runs too.

| Option | Effect |
| --- | --- |
| `--rounds N` | 1–20, default 3. Use an even count to balance direct-first and managed-first samples. |
| `--json` | Emit one JSON report with environment, skips, per-case summaries, raw samples and exit code. |
| `--profile` | With `--json`, instrument the generated managed and discovery CLI processes. Use for diagnosis only. |
| `--skip-python` | Omit mixed-language controls. Otherwise use CPython 3.10+ from PATH if present. |
| `--stress` | Change workspace discovery from 10/100 members to 20/180. The separate microbenchmark has different options. |
| `--browser LAB` | Run the 13 browser cases once after all rounds, using a separate trusted Playwright project. |
| `--channel msedge` or `--channel chrome` | Select an installed browser for that lab. Omit for Playwright's Chromium. |

Use the temporary lab preparation in the [browser guide](browser.md). For example, run `node scripts/bench/run.mjs --rounds 4 --json --browser PATH_TO_LAB --channel msedge`. The browser controls use fresh headless processes. The lab and its dependencies are retained. A missing optional suite appears in `skipped`; a requested browser suite that fails is an error. Exit 0 means all included controls met expectations, 1 means a control or suite failed, and 2 indicates invalid arguments or a runner setup failure. A benchmark is not a verification receipt for your own project.

## Diagnose a slow run

```sh
node scripts/bench/run.mjs --profile --json --rounds 1 --skip-python > profile.json
```

`profiled: true` distinguishes these runs. `profiles` contains one record per CLI invocation in the accuracy and performance workloads. `timeline` contains millisecond timestamps relative to process start. `serviceStart` precedes the first service launch, `testStart` precedes test launch, `testClose` is the test process close event and `exit` is recorded at CLI exit. `cleanupStart` and `cleanupClose` refer to a separate cleanup command where one is used. `serviceClose` is the last observed service close. Missing events are omitted. The interval from service launch to test launch includes readiness and preflight checks; test duration includes test process startup and network activity.

`calls` gives aggregate counts and elapsed milliseconds for selected synchronous filesystem operations and Git commands. It never records file paths, command arguments or contents. These counts cover the CLI, not its children. Operations can overlap the timeline intervals; do not add them together. The preload itself costs time, and the direct baseline is not instrumented. Profiled reports omit paired deltas and ratios. Use ordinary unprofiled runs for performance comparisons.

For a same-host comparison, build the current checkout and keep a separate **trusted** previous build with its original package manifest. Run:

```sh
node scripts/bench/compare.mjs PATH_TO_PREVIOUS/dist/cli.js > comparison.json
```

This runs both builds on identical temporary inputs, alternating which goes first for eight rounds. It compares CLI version output, discovery of 100 workspace members, and a one-request managed check. The builds must have the same package version and output contract. Each pair requires matching JSON bytes, correct output and successful exits. The report retains failed pairs, excludes them from timing medians and exits nonzero if any pair fails. These are end-to-end CLI times, not overhead relative to a direct application. Use the regular benchmark to measure that overhead.

## Accuracy and recovery

Two Git checkouts return the same price of 80. One computes a discount and the other uses a constant. The runner checks both the exit and the underlying report: request count, participants, modules, source and coverage. It runs each control once per round. No verdict is retried or dropped to improve the result.

| Case | Expected outcome |
| --- | --- |
| Intended Node service and Python WSGI service | Passing checkout, matching worktree and stable declared inputs, exit 0 |
| Sibling Node entry, sibling imported price module, sibling Python entry | Same price, different code, exit 20 |
| Price checked locally without a request | Passing test, unknown participation, exit 22 |
| Intentionally wrong price assertion | Failed test, exit 1 |
| Hanging test and the following clean run | Exit 124 with cleanup, then a new check succeeds on the same ports |
| Edit and restore; lasting edit | Exit 21, changed module and distinct drift diagnostics |
| Optional browser | Correct builds, stale page or asset, mismatched API, missing or reused evidence, local-only result, pre-existing result, failed assertion and terminal rendering |

After each managed accuracy check the runner attempts to bind both ports and looks for new evidence directories. The timeout control also checks the client PID has exited. These checks do not establish the absence of every possible detached descendant.

`summary.accuracy` covers only accuracy and browser cases. `byRuntime` separates Node, mixed Python and browser cases. `falseAlarms` counts clean controls returning 20 or 21; clean 22s are `cleanUnknown`. `missedMismatches` counts exit 0 on wrong-code controls. Exact detections and unresolved mismatches are separate. `falsePasses` includes every exit 0 where a nonzero outcome was expected, including failures, missing evidence and timeouts. Each rate includes numerator and denominator; an empty denominator gives `null`. Look at `summary.failures` as well: a malformed report or a failed setup is not a correct detection. Infrastructure failures are reported outside the accuracy denominator.

## Costs and isolation

- **Paired execution:** the same Node server and client perform 1 or 50 sequential requests directly and through `wrongtree run`. Both timings include process startup, readiness, testing and shutdown. The managed side includes Git, input observation, evidence collection, CLI output and measurement instrumentation. The npm build and fixture creation are outside the timer. Median overhead is the median of individual paired differences. The ratio is managed/direct within each pair. Only valid pairs contribute, and `paired.n` gives the count.
- **Memory:** `rssKiB` is the CLI process's peak resident set from Node's `process.resourceUsage().maxRSS`. It excludes the runner, Git, application services, test processes and browser children. It is neither total system memory nor incremental memory overhead. Missing measurements are null.
- **Concurrency:** clients signal readiness to each other before issuing their distinct three- and seven-request workloads. Reports must match each check's own service and count. `overlapMs` measures overlapping CLI lifetimes. No claim is made about the precise overlap of individual requests.
- **Repository size:** the discovery cases generate workspace packages with a manifest and entry file each. Counts exclude the root. This measures inventory scaling, not build time or source analysis of arbitrary large repositories.
- **Setup effort:** `init --dry-run` must leave the fixture unchanged. The runner measures preview time and the proposed configuration's bytes and lines. These are automated proxies; actual developer effort and comprehension still need human study.
- **Browser:** each case includes a fresh CLI/browser launch; some cases also save receipts. The browser suite runs once per command. Its observations are not paired with a browser-only baseline.

Case `ms` and `rssKiB` distributions use successful controls. `allMs` includes recorded failure timings. All measurements are in `samples`. The median averages the two middle values for even counts. The nearest-rank p95 is the maximum for fewer than 20 samples. Do not interpret a small sample as a production tail-latency estimate.

These are controlled development workloads. Repeated runs of related fixtures are not independent real-world projects. Differences in Node versions, filesystems, hardware and background activity can materially affect timings. A successful run does not close unrelated regression or release gates. The [Python framework matrix](python.md) and [JavaScript integration checks](../README.md#javascript-and-typescript-integrations-development-preview) are separate compatibility controls.
