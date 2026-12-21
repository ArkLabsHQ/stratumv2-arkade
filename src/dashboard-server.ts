import { createServer } from 'node:http';
import { parentPort, workerData } from 'node:worker_threads';

// Keep the dashboard reachable while the runner waits on synchronous Docker commands.
const port = parentPort!;
let state = workerData.state;
const server = createServer((req, res) => {
  const json = req.url === '/state.json';
  if (req.url !== '/' && !json) {
    res.writeHead(404).end();
    return;
  }
  const body = JSON.stringify(state);
  res.writeHead(200, {
    'Content-Type': (json ? 'application/json' : 'text/html') + '; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(json ? body : workerData.html.replace('__STATE__', () => body.replace(/</g, '\\u003c')));
});
server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  if (address && typeof address === 'object') port.postMessage(`http://127.0.0.1:${address.port}/`);
});
port.on('message', data => {
  if (data === null) server.close(() => port.close());
  else state = data;
});
