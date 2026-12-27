// This compiled fixture runs from inside each temporary Git checkout.
import { execFileSync } from 'node:child_process';
import { subscribe } from 'node:diagnostics_channel';
import { realpathSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';

const [, , upstream, mode] = process.argv;
const root = realpathSync.native(execFileSync('git', ['rev-parse', '--show-toplevel'], {
  encoding: 'utf8',
}).trim());
const seen = new Set<string>();
if (mode === 'observe') {
  subscribe('http.server.response.finish', message => {
    const { request } = message as { request: IncomingMessage };
    const id = request.headers['x-wrongtree-request'];
    if (typeof id === 'string') seen.add(id);
  });
}

const server = createServer(async (request, response) => {
  const id = request.headers['x-wrongtree-request'];
  if (request.url !== '/checkout' || typeof id !== 'string') {
    response.writeHead(404).end();
    return;
  }
  if (!upstream) {
    response.end('80');
    return;
  }
  try {
    const result = await fetch(`${upstream}/checkout`, {
      headers: { 'x-wrongtree-request': id }, signal: AbortSignal.timeout(3000),
    });
    response.writeHead(result.status).end(await result.text());
  } catch {
    response.writeHead(502).end();
  }
});

process.on('disconnect', () => process.exit(0));
process.on('message', id => {
  process.send?.({ type: 'evidence', root, observed: typeof id === 'string' && seen.has(id) });
});
server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  if (address && typeof address !== 'string') process.send?.({ type: 'ready', port: address.port });
});
