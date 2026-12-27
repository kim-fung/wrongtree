# Framework adapters

Serve the identity marker that `wrongtree check` reads from an application you already run. Each adapter is an explicit, development-only opt-in with no runtime dependencies. Import from `wrongtree/adapters`. The package is private during development.

| Export | Use with |
| --- | --- |
| `express(options)` | `app.use()` in Express |
| `fastify(options)` | `app.register()` in Fastify |
| `nest(options)` | `app.use()` in NestJS on the Express platform |
| `vite(options)` | `plugins` in a Vite config, development server only |
| `nextApp(options)` | `GET` in a Next.js App Router `route.ts` |
| `nextPages(options)` | The default export of a Next.js Pages API route |

## Options

```ts
import type { AdapterOptions } from 'wrongtree/adapters';

export const identity: AdapterOptions = {
  service: 'api',                          // name in wrongtree.json
  revision: process.env.APP_REVISION ?? '', // full lowercase Git commit ID
  build: process.env.APP_BUILD ?? '',       // non-secret build identifier
  path: '/__build.json',                   // optional, this is the default
};
```

Nothing is inferred. Missing or malformed values throw a `TypeError` during registration. Values are copied then and never refreshed. Each registration gets a random `instance`.

Capture `revision` when the running code is built or started, for example in the script that launches it. **Do not read the latest Git HEAD on each request**: it can name a commit the process never loaded. For compiled applications, embed the revision in the artifact.

Set the same path and build in `wrongtree.json`:

```json
"identity": { "path": "/__build.json", "build": "checkout-1" }
```

## Express

```ts
import expressApp from 'express';
import { express as marker } from 'wrongtree/adapters';
import { identity } from './identity.js';

const app = expressApp();
app.use(marker(identity));
```

Register it at the application root, before authentication and catch-all handlers. Inside a mounted router, `path` is relative to the mount point.

## Fastify

```ts
import Fastify from 'fastify';
import { fastify as marker } from 'wrongtree/adapters';
import { identity } from './identity.js';

const app = Fastify();
await app.register(marker(identity));
```

A `prefix` passed to `register` is added to `path`. Hooks on the parent instance still apply.

## NestJS

```ts
import { NestFactory } from '@nestjs/core';
import { nest as marker } from 'wrongtree/adapters';
import { AppModule } from './app.module.js';
import { identity } from './identity.js';

const app = await NestFactory.create(AppModule);
app.use(marker(identity));
await app.listen(3000, '127.0.0.1');
```

`setGlobalPrefix()` does not change the marker path. The Nest Fastify platform is not supported by this adapter.

## Vite

```ts
import { defineConfig } from 'vite';
import { vite as marker } from 'wrongtree/adapters';
import { identity } from './identity.js';

export default defineConfig({ plugins: [marker(identity)] });
```

After a watched file is added, changed or removed, the endpoint returns HTTP 503. Even rewriting a file with the same bytes can produce a change event. A running browser can show new content through hot module replacement (HMR) while the old build label is no longer reliable. `wrongtree check` reports `UNKNOWN` for this missing identity unless a stronger finding takes precedence. The first reason is retained in `services[].issues` and explained by the terminal report.

| Issue | What to check |
| --- | --- |
| `vite-change`, `vite-add`, `vite-remove` | A watcher reported activity. Review source edits and generated output, including startup scripts that rewrite files. |
| `vite-watch-error` | The watcher failed. Restore reliable watching before checking again. |
| `vite-unwatched` | Watching is disabled or experimental bundled development is enabled. |
| `vite-replaced` | A newer server registration superseded the one answering the request. Check which port is active. |
| `http` | The response didn't supply a recognized refusal code. Check the route, port and HTTP status. No specific watcher cause was established. |

For recovery, stop the affected dev server, finish any code generation, update the expected revision and build, and start Vite with a **new plugin object**. Calling `server.restart()` with the same invalidated plugin cannot restore evidence. On a healthy restart the instance changes and request history clears. Both old and new watchers can invalidate identity during a restart. Create a separate plugin for each server. Environment variables set by the launcher may keep old values through a config reload.

Files excluded from the watcher cannot invalidate the marker. The plugin is inactive in `vite build` and `vite preview`. The [compatibility checks](compatibility.md) include real browser HMR, a concurrent edit and a Git revision change.

## Next.js

The route file decides the URL. `path` is validated but does not create or move a route. Set `identity.path` in `wrongtree.json` to the actual URL, including any `basePath`.

**App Router.** Folders starting with `_` are private, so encode the first underscore: `app/%5F_build.json/route.ts` serves `/__build.json`.

```ts
import { nextApp } from 'wrongtree/adapters';
import { identity } from '../../identity';

export const { GET } = nextApp(identity);
```

Use the default Node.js runtime. The Edge runtime is not supported.

**Pages Router.** `pages/api/build-marker.ts` serves `/api/build-marker`:

```ts
import { nextPages } from 'wrongtree/adapters';
import { identity } from '../../identity';

export default nextPages(identity);
```

Next.js can reload a route module during development. That creates a new `instance` and clears reported requests, which a check may show as a change. Neither adapter detects source edits. Set the revision and build before starting `next dev`, and restart after changing code.

## Report handled requests

Every adapter returns a `report(id)` method for `wrongtree check --request ID`. Keep the returned value and call it from the handler that did the work:

```ts
const buildMarker = marker(identity);
app.use(buildMarker);

app.get('/checkout', (req, res) => {
  const id = req.get('x-request-id');
  if (id) buildMarker.report(id);
  res.json({ price: 80 });
});
```

`report` returns `true` when it records the ID. It returns `false` for an invalid ID, in production, or after Vite invalidation. IDs use 1–128 ASCII letters, numbers, dots, underscores or hyphens and start with a letter or number. Use fresh, non-secret IDs. The marker keeps up to 128 recent unique IDs, fewer when long IDs would exceed the 16 KiB response limit.

In Next.js, keep the adapter in a shared module and call `report` from other routes. Routes can be bundled separately and hold separate copies, so a handled request may be missing from the marker. Treat a missing ID as unknown.

## What the endpoint exposes

- It answers `GET` only when the `Host` header is `localhost`, `127.0.0.1` or `[::1]`. All adapters except `nextApp` also require a loopback connection. App Router handlers cannot see the peer address, so bind Next.js to loopback with `next dev -H 127.0.0.1`.
- It is disabled when `NODE_ENV` is `production`. An unset `NODE_ENV` counts as development. Keep the registration out of production entry points as well.
- A local proxy or tunnel can make remote traffic look local. Do not expose the development server through one. Containers usually see non-loopback peers and are refused.
- Responses contain only the marker fields, with `Cache-Control: no-store`. Never put secrets in them.

## What a match means

The marker is a claim made by your application. It does not prove which bytes were loaded, that the process is current or that a test ran. Except for Vite's watcher, adapters do not notice edits, and hot reload can change running code without changing the marker. `wrongtree check` separately compares Git HEAD and source cleanliness. Use `wrongtree run` when WrongTree should observe the test traffic itself.
