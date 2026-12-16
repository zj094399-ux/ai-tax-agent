import http from 'node:http';
import https from 'node:https';
import next from 'next';

const port = Number(process.env.FRONTEND_PORT || process.env.PORT || 5173);
const host = process.env.FRONTEND_HOST || process.env.HOST || '127.0.0.1';
const backendOrigin = process.env.BACKEND_ORIGIN || 'http://127.0.0.1:3001';
const app = next({ dev: true, hostname: host, port });
const handle = app.getRequestHandler();

await app.prepare();

const server = http.createServer((request, response) => {
  if (request.url?.startsWith('/api/')) {
    proxyApiRequest(request, response);
    return;
  }
  void handle(request, response);
});

server.listen(port, host, () => {
  console.log(`Frontend ready at http://${host}:${port}`);
});

function proxyApiRequest(request, response) {
  const target = new URL(request.url || '/api', backendOrigin);
  const transport = target.protocol === 'https:' ? https : http;
  const proxyRequest = transport.request(target, {
    method: request.method,
    headers: {
      ...request.headers,
      host: target.host
    }
  }, (proxyResponse) => {
    response.writeHead(proxyResponse.statusCode || 502, proxyResponse.headers);
    proxyResponse.pipe(response);
  });

  proxyRequest.on('error', () => {
    if (!response.headersSent) response.writeHead(502, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: false, error: 'BACKEND_UNAVAILABLE' }));
  });
  request.pipe(proxyRequest);
}
