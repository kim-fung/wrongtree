// Local demonstration only. A compiled application should embed its build-time
// revision in the artifact; never substitute the latest HEAD on each request.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

const marker = {
  service: 'api',
  revision: execFileSync('git', ['rev-parse', 'HEAD'], {encoding:'utf8'}).trim(),
  build: 'checkout-1',
  instance: randomUUID(),
  requests: [],
};

createServer((req,res) => {
  res.setHeader('Content-Type','application/json');
  res.setHeader('Cache-Control','no-store');
  if (req.method === 'GET' && req.url === '/__build.json') return res.end(JSON.stringify(marker));
  if (req.method === 'GET' && req.url === '/checkout') {
    const id = randomUUID();
    marker.requests = [...marker.requests.slice(-15), id];
    return res.end(JSON.stringify({price:80,requestId:id}));
  }
  res.writeHead(404).end('{}');
}).listen(18473,'127.0.0.1',()=>console.log('Example API ready: http://127.0.0.1:18473/checkout'));
