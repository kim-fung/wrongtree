# Verify a local browser action

Use this check when two builds can display the same result. A checkout can show `Price: 80` while loading yesterday's script. WrongTree reports the visible assertion separately from the evidence about each response.

## Try it in the WrongTree checkout

These PowerShell commands build the CLI and install Playwright in a new temporary directory. They use an installed Microsoft Edge browser. Substitute `chrome` for Google Chrome. No personal browser profile is attached.

```powershell
npm run build
$lab = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ([guid]::NewGuid()))
npm install --prefix $lab.FullName --ignore-scripts --no-audit --no-fund playwright@1.66.1
node scripts/check-browser.mjs $lab.FullName msedge
```

The script creates two temporary Git worktrees, serves the same price from different artifacts, checks individual CLI exit codes and removes its checkouts. It leaves the temporary Playwright installation available for reruns. Look for `correct PASS MATCH 0`, `stale-script PASS DIFFERENT 20`, `local-result PASS UNKNOWN 22` and `failure FAIL MATCH 1`. The script itself exits zero only when the controls behave as expected.

## Configure a trusted application

Start the web and API servers yourself. Install `playwright` in the project or its workspace and supply an available Chromium browser. The CLI resolves Playwright from the config directory. No automatic installation, browser extension or global WrongTree installation is required. For a local build, use `node /path/to/wrongtree/dist/cli.js` in place of `wrongtree`.

Example `wrongtree.json`:

```json
{
  "services": {
    "web": { "port": 4100 },
    "api": {
      "port": 4200,
      "identity": { "path": "/__build.json", "build": "orders-12" }
    }
  },
  "checks": {
    "checkout": {
      "browser": {
        "web": "web", "api": "api",
        "page": "/", "script": "/app.js", "request": "/checkout",
        "webBuild": "shop-42",
        "revision": "0123456789abcdef0123456789abcdef01234567",
        "click": "buy", "result": "price", "text": "Price: 80",
        "channel": "msedge", "timeoutMs": 10000
      }
    }
  }
}
```

Replace both build IDs and the full **API** revision with independently expected values. The CLI compares these configured expectations. It does not inspect the local Git tree or monitor source files in browser mode. A browser check has its own name and contains only `browser`; keep existing `run` and `check` definitions separate. Use `default` to omit the name. `channel` accepts `msedge` or `chrome`; omit it for the project's Playwright Chromium. `timeoutMs` is a per-operation budget (1–60000 ms, default 10000), not an overall deadline.

### Web application

Serve both the main HTML and `/app.js` with the HTTP response header `X-WrongTree-Build: shop-42`. Attach the build identifier to **each artifact when it is built**, so stale files keep their old identifier. Stamping every response with the latest value makes stale artifacts indistinguishable. Use exact paths without queries or fragments.

```html
<button data-testid="buy">Checkout</button>
<output data-testid="price"></output>
<script src="/app.js"></script>
```

```js
// app.js
document.querySelector('button').onclick = async () => {
  const response = await fetch('http://127.0.0.1:4200/checkout');
  if (response.ok) document.querySelector('output').textContent = await response.text();
};
```

The result should be absent or different before the click. WrongTree uses `data-testid`, waits for a visible result and compares trimmed text exactly. Use a simple text element. One click should cause one main-frame GET via fetch or XHR to the configured API path. Avoid redirects, polling, retries, WebSockets and extra windows during this check.

### API

Return the [identity marker](reference.md#inspect-an-already-running-application) with a stable instance ID and an explicit `requests` list, even when empty. The checkout response needs `X-WrongTree-Build` and a fresh `X-WrongTree-Request-Id`. Record the same non-secret ID in the marker when the work completes. The browser's origin must be allowed by the API. With the [Express adapter](adapters.md), a local development handler can use:

```js
import { randomUUID } from 'node:crypto';
import { express as marker } from 'wrongtree/adapters';

const build = process.env.APP_BUILD;
const identity = marker({service:'api', build, revision:process.env.APP_REVISION, reportRequests:true});
app.use(identity);
app.get('/checkout', (req, res) => {
  const id = randomUUID();
  res.set('Access-Control-Allow-Origin', 'http://127.0.0.1:4100');
  res.set('X-WrongTree-Build', build);
  res.set('X-WrongTree-Request-Id', id);
  res.set('Cache-Control', 'no-store');
  identity.report(id);
  res.send('Price: 80');
});
```

Run `wrongtree browser checkout --json`. Check `test` for the assertion, `document`, `script` and `api` for actual response labels, `identity` and `instance` for the two API samples, and `participation` for a newly reported response ID. A missing initial history, previously present ID, absent final ID or unstable instance cannot establish fresh participation.

| Exit | Meaning |
| --- | --- |
| 0 | Assertion passed and all required evidence matched |
| 1 | Click or assertion failed, even if the evidence matched |
| 2 | Setup, configuration or browser infrastructure failed |
| 20 | Observed build or identity differs |
| 21 | API instance changed |
| 22 | Incomplete evidence or action not run, including a result already visible |

## Evidence and privacy limits

- The check observes a completed script response, not which instructions ran. It compares labels supplied by trusted applications. A fresh reported ID and click timing show that a request occurred during the action; they cannot prove the response caused the displayed text. Two worktrees with identical labels can be indistinguishable.
- The fresh context blocks service workers and uses request routing, which disables normal HTTP caching. The replay control checks a reused ID. This does not reproduce a user's existing browser cache. No cookies, bodies, screenshots, URLs, raw IDs, build labels or expected text are included in WrongTree reports.
- The CLI uses HTTP on `127.0.0.1` at two configured ports. It blocks directly routed requests to other origins and marks observed off-origin activity incomplete. Redirects can leave the declared origins before detection. These controls are not a network sandbox. Use only trusted projects, Playwright dependencies and local pages with no external redirects. Use disposable application data; the click can have side effects. Disable debug logging before running the check.
