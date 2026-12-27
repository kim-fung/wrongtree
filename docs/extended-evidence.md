# Plan evidence beyond a request

If `POST /jobs` returns 202 and the price eventually reads 80, the handler might have accepted the job while an old worker computed the price. A previous job could also have left 80 in the database. Choose the claim you need before interpreting a passing test.

```sh
wrongtree evidence-plan
wrongtree evidence-plan job-worker
wrongtree evidence-plan build-provenance --json
```

`wrongtree evidence-plan [kind] [--json]` prints all eight plans or one exact selector below. It reads no project configuration, connects to nothing and runs no check. Exit 0 means the plan printed. Invalid selectors, extra arguments and repeated flags give usage on stderr and exit 2. Schema v1 JSON contains `mode: "planning"`, `verified: false` and `plans`. Each plan lists an `available` action, an `unsupported` claim and `required` steps for a hypothetical investigation. These steps are neither configuration keys nor observations. There is no trace import, agent claim or receipt.

## What the current observers can establish

This review follows the local implementation. It includes no live broker, database, transport or build experiments.

- Managed observation wraps Node global fetch for declared loopback services. Request requirements narrow a check to specific top-level requests. For example, add `"requiredRequests": [{"service":"api","method":"POST","path":"/jobs"}]` to a managed check selecting `api`. Send the request directly from the test using global fetch. Assert the expected status and returned handle yourself. See [eligible responses and route coverage](evidence.md#require-the-action-that-matters). A service hit alone cannot identify later asynchronous work.
- Browser setup blocks service workers and closes WebSockets. The response observer distinguishes script and fetch/XHR responses. The [browser assertion](browser.md) covers a constrained page interaction. An existing session, its cache and individual stream messages are outside that scope.
- Artifact records compare declared bytes. [Build record setup](evidence.md#tie-a-compiled-entry-to-build-inputs) describes the trusted build step, local file limits and managed checks. A build label or matching record alone cannot identify the process that created the bytes.

## Scope by selector

The last column describes evidence a future implementation would need. None of these stronger claims follows from printing a plan. Use disposable fixtures and separately authorize any test that changes state.

| Kind | Practical check today | Stronger claim and a control that should defeat it |
| --- | --- | --- |
| `job-worker` | Require `/jobs` as above. Poll the returned job's status in the test and assert its result. | Link submission to a specific worker checkout, attempt, completion and consumed result. Keep the output constant and substitute an older worker. A matching producer cannot identify the worker. |
| `queue` | Require the HTTP publish route. Assert the application's acceptance response. | Link the publication to broker acceptance, a delivery attempt, its consumer and acknowledgement. Redeliver after a lost acknowledgement. Never combine the first delivery with the second acknowledgement or infer exactly-once effects. |
| `database` | Write a unique fixture via a required route. Read it back independently and assert the value. | Bind the writer instance to a transaction, write, commit and isolated readback. Roll back the write with a matching old row already present. A read alone cannot attribute the commit. |
| `websocket` | If available, test a separate HTTP snapshot of the price. Keep the socket path outside that check. | Bind peer and connection generation to a sent, received and consumed frame. Reconnect and replay an old price. An upgrade or snapshot cannot identify the frame used. |
| `sse` | Check a finite snapshot endpoint separately. Test the event stream in the application's own suite. | Bind publisher and stream generation to event emission, receipt and consumption. Resume with a repeated event ID. Opening a stream cannot prove a fresh event arrived. |
| `http-client` | For an unsupported client, issue a separate managed global fetch to the same endpoint. Keep the original client's own tests. | Correlate each client attempt with its direct route, server instance, completed response and use. Retry against another instance. A matching fetch control cannot cover that retry. |
| `service-worker-cache` | Run the fresh [browser check](browser.md) with build labels on HTML and script. Exercise returning visitors separately. | Bind the active controller and cache generation to the lookup, response origin and consumed bytes. Seed an old cached script while the network serves a new one. A fresh context skips this condition. |
| `build-provenance` | Generate `buildRecord` during the trusted build, configure `artifact`, then use `doctor` and `run`. Include first-party chunks and build settings. | Bind complete inputs, builder identity, invocation and outputs to independently verified evidence. Generate a record after pairing old output with new source: the pair can agree with disk while its history is wrong. Reproducibility needs a separate rebuild comparison. |

## Synthetic completeness contract

The synthetic model checks one attempt at a time. Each plan names five ordered steps. A fixture supplies the exact step names, a shared positive safe integer `attempt` and `consistent: true` at each step. Missing, duplicated, extra, reordered, conflicting or mixed-attempt samples leave the chain incomplete. Tests exercise these cases using invented values only.

`complete` describes fixture structure. `verified` stays false even for a complete sequence. The fixture author supplies consistency; the model cannot detect a false label, observe a retry, authenticate a participant or decide whether an assertion depended on an event. A real collector would need independent identity checks, explicit retry and replay rules, bounded observation windows and a privacy review before collecting any identifiers or payloads. No runtime verdict changes here.
