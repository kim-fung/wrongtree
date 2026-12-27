import { Agent, request } from 'node:http';
import { unreliableHeaders } from './response-evidence.js';

export type Marker = { service: string; revision: string; build: string; instance: string; requests?: string[] };
const viteReasons = ['vite-change','vite-add','vite-remove','vite-watch-error','vite-unwatched','vite-replaced'] as const;
export type ViteReason = typeof viteReasons[number];
export type MarkerResult =
  | { ok: true; value: Marker }
  | { ok: false; reason: 'unavailable' | 'timeout' | 'http' | 'invalid' | 'oversize' | 'cached-or-partial' | ViteReason };

const maxBytes = 16 * 1024;
const maxRequests = 128;
const maxTimeout = 2 ** 31 - 1;

export function isMarkerId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
}

export function isMarkerPath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 256 && /^(?:\/[A-Za-z0-9._-]+)+$/.test(value)
    && !value.split('/').some(segment => segment === '.' || segment === '..');
}

function parse(body: Buffer): MarkerResult {
  try {
    const data: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
    if (typeof data !== 'object' || data === null) return { ok: false, reason: 'invalid' };
    const { service, revision, build, instance, requests } = data as Record<string, unknown>;
    if (!isMarkerId(service) || !isMarkerId(build) || !isMarkerId(instance)
      || typeof revision !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision)) return { ok: false, reason: 'invalid' };
    const value: Marker = { service, revision, build, instance };
    if (requests !== undefined) {
      if (!Array.isArray(requests) || requests.length > maxRequests || !requests.every(isMarkerId)) return { ok: false, reason: 'invalid' };
      value.requests = requests;
    }
    return { ok: true, value };
  } catch {
    return { ok: false, reason: 'invalid' };
  }
}

export async function readMarker(port: number, path: string, timeoutMs: number, signal: AbortSignal): Promise<MarkerResult> {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !isMarkerPath(path)
    || !Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > maxTimeout) return { ok: false, reason: 'invalid' };
  if (signal.aborted) return { ok: false, reason: 'unavailable' };

  return new Promise(resolve => {
    // Newer Node versions apply NODE_USE_ENV_PROXY to agents unless proxyEnv is null.
    const agentOptions = { keepAlive: false, proxyEnv: null };
    const req = request({
      host: '127.0.0.1', port, path, method: 'GET', agent: new Agent(agentOptions),
      headers: { accept: 'application/json', 'cache-control': 'no-cache, no-store' },
    });
    const finish = (result: MarkerResult) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      resolve(result);
      req.destroy();
    };
    const fail = (reason: Extract<MarkerResult, { ok: false }>['reason']) => finish({ ok: false, reason });
    const abort = () => fail('unavailable');
    const timer = setTimeout(() => fail('timeout'), timeoutMs);
    signal.addEventListener('abort', abort, { once: true });

    let responded = false;
    req.on('error', () => fail('unavailable'));
    req.on('close', () => { if (!responded) fail('unavailable'); });
    req.on('response', res => {
      responded = true;
      res.on('error', () => fail('unavailable'));
      res.on('close', () => fail('unavailable'));
      if (res.statusCode !== 200) {
        // A refusal can explain missing evidence but can never supply identity.
        // Only copy fixed codes from the adapter, never header or body text.
        const reason=res.statusCode===503 && viteReasons.find(code=>code===res.headers['x-wrongtree-marker-state']);
        return fail(reason||'http');
      }
      if (unreliableHeaders.some(([name,invalid])=>{
        const value=res.headers[name];
        return value!==undefined && (typeof value!=='string'||invalid(value));
      })) return fail('cached-or-partial');
      const type = res.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
      const encoding = res.headers['content-encoding']?.trim().toLowerCase();
      if (type !== 'application/json' || (encoding && encoding !== 'identity')) return fail('invalid');
      if (Number(res.headers['content-length']) > maxBytes) return fail('oversize');

      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) return fail('oversize');
        chunks.push(chunk);
      });
      res.on('end', () => finish(parse(Buffer.concat(chunks))));
    });
    req.end();
  });
}
