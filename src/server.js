import { createServer } from 'node:http';
import { authorizePayment } from './gateway.js';

// A stand-in provider so the service runs locally: usually fast, sometimes very slow.
const demoProvider = {
  async authorize(order) {
    const slow = Math.random() < 0.05;
    await new Promise((resolve) => setTimeout(resolve, slow ? 4000 : 40));
    return { approved: true, reference: `auth-${order.id}` };
  },
};

const readJson = async (req) => {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 10_000) throw new Error('body too large');
  }
  return JSON.parse(body || '{}');
};

export const server = createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/healthz') {
    res.writeHead(200).end('ok');
    return;
  }
  if (req.method === 'POST' && req.url === '/payments') {
    try {
      const order = await readJson(req);
      const result = await authorizePayment(order, demoProvider);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
    } catch (error) {
      const status = error instanceof TypeError || error instanceof SyntaxError ? 400 : 502;
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: status === 400 ? 'bad request' : 'payment provider unavailable' }));
    }
    return;
  }
  res.writeHead(404).end();
});

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT ?? 8080);
  server.listen(port, () => process.stdout.write(`payments-api listening on ${port}\n`));
}
