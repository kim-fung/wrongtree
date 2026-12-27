import { createServer } from 'node:http';

createServer(async (request, response) => {
  const api = await fetch('http://127.0.0.1:18471/price');
  const { price } = await api.json();
  response.end(`Total: ${price}`);
}).listen(Number(process.env.PORT), '127.0.0.1');
