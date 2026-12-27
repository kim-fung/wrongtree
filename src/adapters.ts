import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isMarkerId, isMarkerPath, type Marker, type ViteReason } from './marker.js';

export type AdapterOptions = {
  /** Service name from wrongtree.json. */
  service: string;
  /** Full lowercase Git commit ID of the running code. Never inferred. */
  revision: string;
  /** Identifier of the running build. */
  build: string;
  /** Endpoint path. Defaults to /__build.json. In Next.js the route file decides the URL. */
  path?: string;
  /** Include an empty request history before the first reported browser action. */
  reportRequests?: boolean;
};

export type Reporter = {
  /** Record a request the application handled. Returns false if the ID was not recorded. */
  report(id: string): boolean;
};

export type NodeMiddleware = ((req: IncomingMessage, res: ServerResponse, next: (error?: any) => void) => void) & Reporter;
export type FastifyMarkerPlugin = ((instance: { route(options: any): unknown }) => Promise<void>) & Reporter;
export type NextPagesHandler = ((req: IncomingMessage, res: ServerResponse) => void) & Reporter;
export type NextAppRoute = { GET(request: Request): Response } & Reporter;
export type ViteDevServerLike = {
  config: { server: { watch?: unknown }; experimental?: any };
  middlewares: { use(handler: (req: IncomingMessage, res: ServerResponse, next: (error?: any) => void) => void): unknown };
  watcher: { on(event: 'all' | 'error', listener: (...args: any[]) => void): unknown };
};
export type ViteMarkerPlugin = { name: string; apply: 'serve'; configureServer(server: ViteDevServerLike): void } & Reporter;

type FastifyRequestLike = { raw: IncomingMessage };
type FastifyReplyLike = {
  code(status: number): FastifyReplyLike;
  headers(values: Record<string, string>): FastifyReplyLike;
  send(body: string): unknown;
};

const maxBytes = 16 * 1024;
const maxRequests = 128;
const responseHeaders = { 'content-type': 'application/json', 'cache-control': 'no-store' };
const notFound = { status: 404, body: '{"error":"not_found"}' };

function identity(options: AdapterOptions) {
  const { service, revision, build, path = '/__build.json', reportRequests = false } = options;
  if (typeof reportRequests !== 'boolean') throw new TypeError('Use a boolean for reportRequests.');
  if (!isMarkerId(service)) throw new TypeError('Set service to the name used in wrongtree.json.');
  if (typeof revision !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision)) {
    throw new TypeError('Set revision to the full lowercase Git commit ID of the running code.');
  }
  if (!isMarkerId(build)) throw new TypeError('Set build to a non-secret identifier for the running build.');
  if (!isMarkerPath(path)) throw new TypeError('Set path to a simple absolute path such as /__build.json.');

  let instance: string = randomUUID();
  let requests: string[] = [];
  let stale: ViteReason | undefined;
  const body = () => {
    const marker: Marker = { service, revision, build, instance };
    if (requests.length || reportRequests) marker.requests = requests;
    return JSON.stringify(marker);
  };

  return {
    path,
    respond: () => stale ? refusal(stale) : { status: 200, body: body() },
    invalidate: (reason:ViteReason) => { stale ??= reason; },
    restart: () => {
      instance = randomUUID();
      requests = [];
    },
    report: (id: string) => {
      if (stale || !enabled() || !isMarkerId(id)) return false;
      requests = [...requests.filter(value => value !== id), id].slice(-maxRequests);
      // 128 IDs of maximum length would exceed the reader's response limit.
      while (body().length > maxBytes) requests.shift();
      return true;
    },
  };
}

function enabled() {
  return process.env.NODE_ENV !== 'production';
}

// Checking Host as well as the peer address stops DNS rebinding from a browser.
function localHost(host: string | null | undefined) {
  return typeof host === 'string' && /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(host);
}

function localRequest(req: IncomingMessage) {
  const address = req.socket.remoteAddress ?? '';
  return enabled() && localHost(req.headers.host) && (address === '::1' || /^(?:::ffff:)?127\./i.test(address));
}

function refusal(reason:ViteReason) {
  return {status:503,body:'{"error":"stale"}',reason};
}

function send(res: ServerResponse, { status, body, reason }: { status: number; body: string; reason?:ViteReason }) {
  res.writeHead(status, { ...responseHeaders, 'content-length': Buffer.byteLength(body),
    ...(reason?{'x-wrongtree-marker-state':reason}:{}) });
  res.end(body);
}

function middleware(marker: ReturnType<typeof identity>, active=()=>true): NodeMiddleware {
  return Object.assign((req: IncomingMessage, res: ServerResponse, next: (error?: any) => void) => {
    if (req.method !== 'GET' || req.url?.split('?')[0] !== marker.path || !localRequest(req)) return next();
    send(res, active()?marker.respond():refusal('vite-replaced'));
  }, { report: marker.report });
}

/** Express middleware. Register it at the application root before other handlers. */
export function express(options: AdapterOptions): NodeMiddleware {
  return middleware(identity(options));
}

/** Middleware for app.use() in NestJS applications on the Express platform. */
export function nest(options: AdapterOptions): NodeMiddleware {
  return middleware(identity(options));
}

/** Fastify plugin that registers one GET route. */
export function fastify(options: AdapterOptions): FastifyMarkerPlugin {
  const marker = identity(options);
  return Object.assign(async (instance: { route(options: any): unknown }) => {
    instance.route({
      method: 'GET',
      url: marker.path,
      exposeHeadRoute: false,
      handler(request: FastifyRequestLike, reply: FastifyReplyLike) {
        const { status, body } = localRequest(request.raw) ? marker.respond() : notFound;
        return reply.code(status).headers(responseHeaders).send(body);
      },
    });
  }, { report: marker.report });
}

/** Vite development server plugin. Stops reporting an identity after any watched file changes. */
export function vite(options: AdapterOptions): ViteMarkerPlugin {
  const marker = identity(options);
  let generation=0;
  return {
    name: 'wrongtree-marker',
    apply: 'serve',
    configureServer(server) {
      const current=++generation;
      const active=()=>current===generation;
      marker.restart();
      // Without a watcher on the project root, source changes would go unnoticed.
      if (server.config.server.watch === null || server.config.experimental?.bundledDev) marker.invalidate('vite-unwatched');
      // Vite can register the replacement before it closes the old watcher.
      // Either watcher may be the only one to see an edit during that overlap.
      server.watcher.on('all', event=>{
        marker.invalidate(event==='add'||event==='addDir'?'vite-add':
          event==='unlink'||event==='unlinkDir'?'vite-remove':'vite-change');
      });
      server.watcher.on('error',()=>marker.invalidate('vite-watch-error'));
      server.middlewares.use(middleware(marker,active));
    },
    report: marker.report,
  };
}

/** GET handler for a Next.js App Router route.ts file on the Node.js runtime. */
export function nextApp(options: AdapterOptions): NextAppRoute {
  const marker = identity(options);
  return {
    GET(request) {
      const { status, body } = enabled() && localHost(request.headers.get('host')) ? marker.respond() : notFound;
      return new Response(body, { status, headers: responseHeaders });
    },
    report: marker.report,
  };
}

/** Default export for a Next.js Pages Router API route. */
export function nextPages(options: AdapterOptions): NextPagesHandler {
  const marker = identity(options);
  return Object.assign((req: IncomingMessage, res: ServerResponse) => {
    send(res, req.method === 'GET' && localRequest(req) ? marker.respond() : notFound);
  }, { report: marker.report });
}
