# Evidence checks for misleading passes

Use these controls in trusted local projects. They narrow the evidence needed for a successful check. They do not establish that an assertion used a particular response or that application-provided labels are truthful.

## Require the action that matters

Suppose the client requests `/health` but displays a cached total of 80. A price assertion can pass and the API can have a matching service hit. To also require checkout, add `requiredRequests` to a managed check in `wrongtree.json`:

```json
{
  "services": {
    "web": {"entry":"web.mjs","port":4100},
    "api": {"entry":"api.mjs","port":4200}
  },
  "checks": {
    "checkout": {
      "services": ["web", "api"],
      "command": ["node", "checkout.mjs"],
      "routes": [{"service":"api","path":"/health","services":["api"]}],
      "requiredRequests": [{"service":"web","path":"/checkout","method":"GET"}]
    }
  }
}
```

`routes` narrows which services must participate in an individual request. `requiredRequests` specifies which top-level requests must occur at least once. In the example, the test may call the API health endpoint directly. It must also call the web checkout endpoint, which still needs both services. Repeating `/health` cannot satisfy `/checkout`. A call from web to API is a downstream hop and cannot substitute for a direct test call to API.

- Choose 1–64 distinct combinations of selected service, path and method. Use `/` or simple absolute paths of at most 256 characters with letters, digits, dots, underscores and hyphens in nonempty segments. No query string, fragment, escape or traversal in the configured path. Matching ignores query parameters in the actual request. Methods are uppercase `GET` (default), `POST`, `PUT`, `PATCH` or `DELETE`. The Python helper supports `GET` only.
- Use [Node fetch](../README.md#evidence-boundaries) or the [Python helper](python.md). The observer requires a direct 2xx response other than 206, without recognized cache or partial-response signals, and a matching service hit for that request ID. Redirects in either direction do not count for this requirement. Other requests still undergo normal coverage checks. Assert the response body and business outcome in the test itself.
- `wrongtree run checkout --agent --save` returns `requiredRequests: {total, missing}`. Receipts keep counts only. A missing requirement yields `runtime: UNKNOWN` and exit 22 unless a failed test, mismatch or source change takes precedence. The agent claim is `NONE`. The option does not make an endpoint mandatory on existing checks that omit it.

## Tie a compiled entry to build inputs

Use the private built package as a local dependency. After a successful build in a stable checkout, run a build step like this from the config directory:

```js
import { writeFileSync } from 'node:fs';
import { buildRecord } from 'wrongtree/artifact';

const record = buildRecord({
  entry: 'dist/server.mjs',
  inputs: ['src/server.ts', 'src/price.ts', 'dist/price.mjs', 'tsconfig.json']
});
writeFileSync('dist/build.json', JSON.stringify(record));
```

Configure the corresponding service:

```json
{
  "entry": "dist/server.mjs",
  "port": 4200,
  "artifact": {
    "record": "dist/build.json",
    "inputs": ["src/server.ts", "src/price.ts", "dist/price.mjs", "tsconfig.json"]
  }
}
```

The helper returns a version and combined SHA-256 digest of names and bytes. It never writes a file itself. Include the sources, build settings and every first-party chunk the service can load. The entry is included automatically. Use 1–64 distinct input files, at most 8 MiB each and 32 MiB in total including the entry. The record is at most 1 KiB. Use ordinary, unlinked files below the config directory and forward-slash relative paths without `.` or `..` segments. Keep the record separate from the entry and inputs.

`doctor` and `run` check the record. A missing, malformed or inconsistent record stops setup with exit 2. During `run`, the record, entry and listed inputs join normal source monitoring. An observed edit, including a detected restoration, can yield `CHANGED`/21. An observed first-party module outside this service's record blocks a match, normally `UNKNOWN`/22. A known worktree mismatch still takes precedence. When adding a chunk, update the input list and rebuild.

**Generate the record as part of the trusted build.** Generating it later from whatever files are on disk can record an already stale combination. It cannot prove how the compiler produced the bytes, discover every dependency, cover changes that escape observation or authenticate the build. A record is not a signature. Use separate service definitions for existing and browser checks; they cannot enforce a managed artifact record. `check` also rejects managed request requirements.

## Cached responses, participation and history

Marker reads, explicit managed endpoint requirements and browser observations reject recognized signs of stale or incomplete evidence, including a positive or malformed `Age`, HTTP warning codes 110–113, common cache-hit headers and `Content-Range`. A response without those signals can still be cached. Existing `check --request` requires the requested ID exactly once in each sample from the same stable instance. This is a service claim about an earlier request.

The browser check requires usable network timing and completed responses. A cached API response can have a matching build label but cannot prove participation. A known conflicting API label still yields `DIFFERENT` when the request ID is missing. To exercise these cases, add `--hardening` after the channel in the [browser walkthrough](browser.md), for example `node scripts/check-browser.mjs PLAYWRIGHT_LAB msedge --hardening`.

CLI and MCP receipt readers check mode-specific facts and exit precedence in addition to the storage checksum. A contradictory record is refused. A matching source comparison does not renew the recorded outcome. Stale build bytes can give `STALE`; unavailable or ignored inputs can leave `recheck` at `UNKNOWN`. See [receipt limits](receipts.md).
