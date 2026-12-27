import { createServer } from 'node:http';
import { price } from './price.mjs';

createServer((request, response) => {
  response.end(JSON.stringify({ price }));
}).listen(Number(process.env.PORT), '127.0.0.1');
