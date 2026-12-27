# Local verification receipts

Use `--save` when another developer or agent working in the same checkout will need to understand a result later. Without it, WrongTree writes no history. Only use trusted local Git worktrees.

## Save an outcome

```sh
wrongtree run checkout --save
wrongtree check api --save --json
wrongtree browser purchase --save --json
```

Choose a configured check. These are independent examples. In a source checkout substitute `node /path/to/wrongtree/dist/cli.js` for `wrongtree`. A run can launch trusted code, and a browser click can change application data. Saving a receipt adds local source reads before and after the check. With command overrides, put `--save` before `--`.

Terminal output ends with `Receipt:` and a full UUID. JSON adds `receipt.saved`, `receipt.id` and `receipt.createdAt`. The original verdict and exit code are preserved on a successful save, including failure (1), mismatch (20), change (21) and insufficient evidence (22). No receipt is created for setup errors, interruptions, timeouts without a completed result or unconfirmed cleanup. Discovery, demo, doctor and history commands reject `--save`.

If saving fails after a completed check, JSON includes `receipt.saved: false`, a diagnostic, and `verificationExitCode`. The CLI returns 2 if the check passed; otherwise it keeps the original nonzero exit. Inspect both the result and the save status. A storage failure does not undo a test or browser action.

## Read and compare

Use the same configuration directory or one of its subdirectories. Replace `ID`, `FIRST` and `SECOND` with full lowercase receipt IDs.

| Command | Result |
| --- | --- |
| `wrongtree history` | Up to 100 saved summaries, newest first |
| `wrongtree inspect ID` | One recorded outcome with mode-specific evidence |
| `wrongtree compare FIRST SECOND` | Differences in status and counts, in the order supplied. Compares end snapshots only for the same mode and check name. |
| `wrongtree export ID` | One redacted JSON record on stdout. No file is written automatically. |
| `wrongtree recheck ID` | Current local source comparison. No project command, network request or browser launch. |

All support `--json`. Historical JSON carries `historical: true` and `verified: false`. Reading a record successfully returns 0 even when its original `receipt.exitCode` is nonzero. An invalid ID, unreadable receipt or invalid command returns 2. A successful comparison means the comparison ran; read `changes`, `sameCheck` and `sourceComparison` to understand the result.

For `run`, `verdict` is the runtime finding. Read `test`, `facts.source` and the stored exit code separately. For `check`, `test` is `NOT_RUN`. For `browser`, look for the assertion, actual document, script and API findings and reported request participation. An override is recorded as a boolean; two different override commands or request IDs can have identical summaries. Identical findings do not establish that two checks exercised identical code.

## What recheck measures

`sourceWindow` compares the saved before and after snapshots and includes observed source drift. `recheck` also compares the saved end state with the current state when that original window was stable. This can tell you that evidence has become stale. It cannot turn an old receipt into a new verification.

| Freshness | Exit | Meaning |
| --- | ---: | --- |
| `UNCHANGED` | 0 | The sampled revision and declared file contents match and Git reports a clean worktree. The earlier test may still have failed. |
| `STALE` | 21 | Observed change, different Git revision or declared content, or a previously clean worktree became dirty. |
| `UNKNOWN` | 22 | The comparison is incomplete, the original checkout was already dirty, or the scope is unsupported. |

Snapshots include `wrongtree.json`, declared inputs and configured entries for the selected mode. For browser mode the API revision must also agree with local HEAD. Untracked files anywhere in the worktree, including a new config, can prevent `UNCHANGED`. External service worktrees, ignored declared inputs, missing files, symbolic links and unsupported Git states can produce `UNKNOWN`. A managed service that loaded a first-party module outside the declared inputs also lacks a full before snapshot. List relevant helper files as inputs before the next run.

Limits: 256 distinct files, 8 MiB per file and 32 MiB total. Snapshots compare file contents and names plus Git state at observation boundaries. They are not continuous monitoring. Ignored files outside the selected scope, dynamic configuration, installed dependencies, browser assets, remote builds, application restarts and subsequent traffic can change independently. Re-run the check when those matter.

## Privacy and retention

- The storage location is `<git-dir>/wrongtree/receipts/<directory-key>/`. Git supplies the worktree-specific metadata directory. The key hashes the canonical config directory. A different worktree or nested config has separate history. Moving a checkout can hide earlier history. Removing a linked worktree can remove its records.
- Each local file includes the timestamp, receipt ID, check and service labels, mode, aggregate findings, counts, exit code, source digests and Git revisions when available. No raw paths, test command text, request IDs, response bodies, cookies, build strings, browser result text or environment dumps are copied into the receipt. Exports omit the source digests and commit IDs. Use non-secret names and review labels and timestamps before sharing. No upload is performed.
- Records are local JSON, without encryption or signing. POSIX directories and files request private permissions; Windows inherits local access controls. Checksums detect accidental damage. Anyone able to rewrite the store can manufacture records. A receipt is a history aid, not authenticated proof.
- The limit is 64 KiB per record. Successful saves attempt to retain the newest 100 valid records per directory, keeping the new record even after a clock change. Concurrent saves, damaged files or cleanup failures can leave extra files. Scans are capped at 1,024 directory entries. A damaged record can block history; other valid IDs remain directly inspectable. Read commands never repair or purge records. No global configuration is changed.
