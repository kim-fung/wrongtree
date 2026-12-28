# Framework compatibility

These are observed results from disposable local projects. A passing row means the expected positive and negative outcomes were observed. It does not certify every version, plugin, deployment mode or surrounding application. The earlier Windows source timestamp investigation is still on hold.

## Tested combinations

The live matrices ran on Windows x64 with Node 26.15.1. The two JavaScript labs used different Vite and Nest versions. Each ran both Next.js routers in development mode with webpack. Playwright 1.66.1 launched fresh headless browsers for HMR.

| Component | Tested version(s) | What passed |
| --- | --- | --- |
| Vite | 7.3.8 with Edge 159; 8.4.4 with Chrome 159 | Initial identity, changed instance across restart, same-byte rewriting, edit between samples, stale plugin restart, fresh registration, Git revision switch and actual hot module update |
| Express | 5.3.0 | A real request was reported, a stale build was rejected and an absent request was unknown |
| Fastify | 5.12.10 | Same three controls through a registered plugin |
| NestJS | 11.2.14 and 12.7.3 | Same three controls with the Express platform and a controller |
| Next.js | 16.5.3 | App Router and Pages Router each matched the intended build and rejected an incorrect expected build |
| Jest, Vitest | 30.5.2, 4.1.12 | One observed Node fetch per run; an empty Node command yielded UNKNOWN |
| npm, pnpm, Yarn Classic, Bun | 11.21.3, 10.34.10, 1.22.22, 1.5.0 | Each launched a Node test with one matching request |
| Flask | 3.1.3 | Direct pytest → Node → WSGI, stable and edited helper |
| Django | 6.1.4 | uv 0.14.0 → pytest → Node → WSGI, stable and edited helper |
| FastAPI | 0.168.3 with Uvicorn 0.58.0 | Poetry 2.5.3 → pytest → Node → ASGI, stable and edited helper |

The Python lab used CPython 3.13.17 and pytest 9.2.0. The negative cases modified the imported price helper after the API returned 80 and before Node completed the outer response. The price test still passed, both services participated, the helper changed on disk, and WrongTree withheld the success claim with exit 21.

## Reproduce the checks

Build with `npm run build` in the source checkout. Use trusted temporary labs. The harnesses run third-party code, bind local ports, exercise disposable Git projects and remove those projects. They leave the supplied dependency installations in place.

1. Prepare a JavaScript lab using the [integration setup commands](reference.md#javascript-and-typescript-integrations-development-preview). For the second lab substitute `vite@8` and version 12 of `@nestjs/core`, `@nestjs/common` and `@nestjs/platform-express`. With `--servers-only`, the runner and package-manager dependencies can be omitted.
2. Prepare a separate Playwright lab as described in [browser verification](browser.md). Use an installed browser channel, or omit the channel for Playwright Chromium. Omit the lab to skip the browser case explicitly.
3. For Python, prepare the [Python matrix environment](python.md#reproduce-the-framework-matrix) and make `uv` available on PATH.

```powershell
node scripts/check-frameworks.mjs PATH_TO_JS_LAB PATH_TO_PLAYWRIGHT_LAB msedge
node scripts/check-frameworks.mjs PATH_TO_SECOND_JS_LAB PATH_TO_PLAYWRIGHT_LAB chrome --servers-only
$env:WT_TEST_SETTLE = '1'
node scripts/check-python.mjs PATH_TO_VENV
```

Each harness reports cases separately and exits nonzero if any attempted case fails. Read `SKIP` lines as missing coverage. A failed assertion in one case does not stop unrelated cases. A missing prerequisite or failed shared setup can prevent a group from running. The Windows setup pauses are before observation; no failed verdict is retried. For the JS harness, the original 2.5-second fixture pause applies before the first runner and each identity check. Python uses the opt-in fixture preparation shown above.

## Interpret a Vite refusal

The original intermittent failure returned a generic HTTP error. The clean fixture later returned two HTTP 200 responses without any watcher event. Rewriting identical HTML produced `change:html`, then HTTP 503. This demonstrates one way to produce the symptom. The historical trigger is still unknown.

The harness logs event categories and response statuses. The live CLI accepts only fixed refusal codes from a 503 response. Other response text and watcher paths are not included in its diagnostics. See [Vite recovery instructions](adapters.md#vite).

The HMR case verifies a module value changing from 80 to 99 in the same browser document. It uses a dedicated Playwright page with Vite's development WebSocket and checks the marker separately with `wrongtree check`. The normal `wrongtree browser` command still blocks WebSockets. A marker match cannot prove that the browser executed a particular asset. Use a built, labeled application for that command's response checks. The Next.js cases do not establish per-request correlation across route bundles, production compatibility or Edge runtime support.
