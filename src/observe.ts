// Preload for one check: node --import <file URL of this module> <entry>.
// Covers global fetch() to http://127.0.0.1:<declared port> and node:http servers.
// Check each redirect before sending correlation or application headers again.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { unreliableHeaders } from './response-evidence.js';

const header = 'x-wrongtree-request';
const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const { WRONGTREE_ID: check = '', WRONGTREE_DIR: dir = '', WRONGTREE_PORTS = '',
  WRONGTREE_SERVICE: service, WRONGTREE_PORT } = process.env;
const ports = new Set(WRONGTREE_PORTS.split(',').map(Number));
const port = Number(WRONGTREE_PORT);
const validPort = (value: number) => Number.isInteger(value) && value > 0 && value < 65536;
if (!uuid.test(check) || !dir || ![...ports].every(validPort)
  || (service !== undefined && (!/^[\w.-]+$/.test(service) || !validPort(port)))) {
  throw new Error('Invalid WrongTree observation settings');
}

const current = new AsyncLocalStorage<string | undefined>();
const originalFetch = globalThis.fetch;

type Route = { port: number; path: string; services: string[] };
const routes: Route[] = service === undefined ? JSON.parse(process.env.WRONGTREE_ROUTES ?? '[]') : [];
const routeIndices = new Map(routes.map(({port,path},index)=>[`${port}:${path}`,index]));
const goals: {port:number;path:string;method:string}[]=service===undefined?JSON.parse(process.env.WRONGTREE_REQUIRED??'[]'):[];
const requiredIndices=new Map(goals.map(({method,port,path},i)=>[`${method}:${port}:${path}`,i]));

function marker(name: string) {
  writeFileSync(join(dir, name), '', { flag: 'wx' });
}

function loopback(url: URL) {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  // URL normalizes shortened IPv4, expanded IPv6 and IPv4-mapped IPv6.
  const host = url.hostname.replace(/\.$/, '');
  return host === 'localhost' || host.endsWith('.localhost') || host === '[::1]'
    || /^127(?:\.\d{1,3}){3}$/.test(host) || /^\[::ffff:7f[\da-f]{2}:[\da-f]{1,4}\]$/.test(host);
}

const redirects = new Set([301, 302, 303, 307, 308]);

async function send(request: Request, origin: string, transport: RequestInit, rootId?: string) {
  let hops = 0;
  try {
    while (true) {
      const response = await originalFetch(request, transport);
      const location = response.headers.get('location');
      if (!redirects.has(response.status) || request.redirect === 'manual'
        || (location === null && request.redirect === 'follow')) {
        if (hops) Object.defineProperty(response, 'redirected', { value: true, configurable: true });
        return response;
      }
      hops++;
      await response.body?.cancel();
      request.signal.throwIfAborted();
      const next = location === null ? null : URL.parse(location, request.url);
      if (request.redirect !== 'follow' || hops > 20 || !['GET', 'HEAD'].includes(request.method)
        || !next || next.protocol !== 'http:' || next.origin !== origin || next.username || next.password) {
        throw new TypeError('fetch failed');
      }
      request = new Request(next, request);
      // Preserve the logical request but require fresh participation on the final
      // top-level hop. A health handler's API hit cannot prove checkout ran it.
      if (rootId) {
        const nextId = randomUUID();
        marker(`hop-${rootId}-${hops}-${nextId}`);
        request.headers.set(header, `${check}:${nextId}`);
      }
    }
  } catch (error) {
    if (hops) marker(`redirect-${randomUUID()}`);
    throw error;
  }
}

globalThis.fetch = async (input, init) => {
  let id = current.getStore();
  if (service !== undefined && !id) return originalFetch(input, init);
  // Read the native Request URL without consuming a body or trusting subclass labels.
  const url = URL.parse(input instanceof Request ? Reflect.get(Request.prototype,'url',input) : String(input));
  if (!url || !loopback(url)) return originalFetch(input, init);
  const target = Number(url.port || 80);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !ports.has(target)) {
    marker(`unobserved-${randomUUID()}`);
    return originalFetch(input, init);
  }
  let rootId: string | undefined;
  if (service === undefined) {
    const request = randomUUID();
    rootId = request;
    // Recorded before sending, so a request without complete evidence stays visible.
    marker(`request-${request}`);
    const index = routeIndices.size ? routeIndices.get(`${target}:${url.pathname}`) : undefined;
    if (index!==undefined) marker(`scope-${request}-${index}`);
    id = `${check}:${request}`;
  }
  const request = new Request(input instanceof Request ? input : url.href, init);
  request.headers.set(header, id!);
  const transport = { redirect: 'manual' as const, dispatcher: init && 'dispatcher' in init ? init.dispatcher : undefined };
  const response=await send(request, url.origin, transport, rootId);
  if (rootId && requiredIndices.size && response.ok && response.status!==206 && !response.redirected &&
      !unreliableHeaders.some(([name,invalid])=>{
        const value=response.headers.get(name);
        return value!==null && invalid(value);
      })) {
    const goal=requiredIndices.get(`${request.method}:${target}:${url.pathname}`);
    if (goal!==undefined) marker(`required-${rootId}-${goal}`);
  }
  return response;
};

// A failed write means missing evidence, never a broken service.
function record(name: string) {
  try { writeFileSync(join(dir, name), ''); } catch {}
}

function correlation(request: IncomingMessage) {
  const value = request.headers[header];
  if (value === undefined) return;
  // Hide the header so services that forward all headers cannot export it.
  delete request.headers[header];
  const raw = request.rawHeaders;
  for (let i = raw.length - 2; i >= 0; i -= 2) {
    if (raw[i]!.toLowerCase() === header) raw.splice(i, 2);
  }
  if (typeof value !== 'string' || request.socket.localPort !== port) return;
  const [prefix, id, extra] = value.split(':');
  return prefix === check && id && uuid.test(id) && extra === undefined ? id : undefined;
}

if (service === undefined && process.env.WRONGTREE_TEST_ROOTS) {
  const { installTestObserver } = await import('./modules.js');
  installTestObserver(JSON.parse(process.env.WRONGTREE_TEST_ROOTS), () => record(`foreign-test-${randomUUID()}`));
}

if (service !== undefined) {
  if (service && process.env.WRONGTREE_ROOT) {
    const { installModuleObserver } = await import('./modules.js');
    await installModuleObserver();
  }
  const emit = Server.prototype.emit as (this: Server, event: string | symbol, ...args: unknown[]) => boolean;
  Server.prototype.emit = function (this: Server, event: string | symbol, ...args: unknown[]) {
    if (event === 'listening') {
      const address = this.address();
      // Wildcard listeners also accept 127.0.0.1.
      if (address && typeof address === 'object' && address.port === port
        && ['127.0.0.1', '0.0.0.0', '::', '::ffff:127.0.0.1'].includes(address.address)) record(`${service}.ready`);
    }
    if (event !== 'request' && event !== 'checkContinue') return emit.call(this, event, ...args);
    const [request, response] = args as [IncomingMessage, ServerResponse];
    // checkContinue may re-emit the same request after its header was removed.
    const id = correlation(request);
    if (!id) return emit.call(this, event, ...args);
    response.once('finish', () => record(`${service}.${id}.hit`));
    const context = `${check}:${id}`;
    // Body events originate in the connection's context, not the request's.
    const requestEmit = request.emit;
    request.emit = function (this: IncomingMessage, ...values: Parameters<typeof requestEmit>) {
      return current.run(context, () => requestEmit.apply(this, values));
    } as typeof request.emit;
    return current.run(context, () => emit.call(this, event, ...args));
  } as typeof Server.prototype.emit;
}
