import http from 'node:http';
import { Readable } from 'node:stream';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { root, privateDir } from './lab.mjs';
import { createGateway } from '../../functions/_lib/failover.js';
export const env = { PRIMARY_BACKEND: 'http://127.0.0.1:5193', SECONDARY_BACKEND: 'http://127.0.0.1:5192', FAILOVER_LOCAL_LAB: 'true', ORIGIN_PROXY_SECRET: readFileSync(path.join(privateDir, 'proxy_secret'), 'utf8') };
export const faults = { delayPath: null, committed: 0, sends: 0 };
export async function startServers() {
  // Controlled local primary proxy: delays only the reply AFTER real DB commit.
  const faultProxy = http.createServer(async (req, res) => {
    try {
      const headers = new Headers(req.headers);
      for (const name of ['host', 'connection', 'transfer-encoding', 'content-length']) headers.delete(name);
      const r = await fetch(`http://127.0.0.1:5191${req.url}`, { method: req.method, headers, ...(req.method !== 'GET' && req.method !== 'HEAD' ? { body: req, duplex: 'half' } : {}), redirect: 'manual', signal: AbortSignal.timeout(60000) });
      const body = Buffer.from(await r.arrayBuffer());
      if (req.url === faults.delayPath && req.method === 'POST') { faults.sends++; if (r.ok) faults.committed++; await new Promise(resolve => setTimeout(resolve, 4300)); }
      if (!res.destroyed) { res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(body); }
    } catch { if (!res.destroyed) { res.writeHead(502); res.end('{}'); } }
  });
  const gateway = createGateway();
  const server = http.createServer(async (req, res) => {
    try {
      if (req.url.startsWith('/api/')) {
        const incomingHeaders = new Headers(req.headers);
        for (const name of ['connection', 'transfer-encoding', 'content-length']) incomingHeaders.delete(name);
        const request = new Request(`http://127.0.0.1:5173${req.url}`, { method: req.method, headers: incomingHeaders, ...(req.method !== 'GET' && req.method !== 'HEAD' ? { body: req, duplex: 'half' } : {}) });
        const result = await gateway({ request, env, params: { path: new URL(request.url).pathname.slice(5).split('/') } });
        res.writeHead(result.status, Object.fromEntries(result.headers));
        if (result.body) Readable.fromWeb(result.body).pipe(res); else res.end();
        return;
      }
      let pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      let file = path.resolve(root, 'dist', '.' + pathname);
      if (!file.startsWith(path.join(root, 'dist') + path.sep)) file = path.join(root, 'dist/index.html');
      if (!existsSync(file)) file = path.join(root, 'dist/index.html');
      const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };
      res.setHeader('Content-Type', types[path.extname(file)] || 'application/octet-stream'); res.end(readFileSync(file));
    } catch { if (!res.headersSent) res.writeHead(500); res.end('{}'); }
  });
  await new Promise((resolve, reject) => { faultProxy.once('error', reject); faultProxy.listen(5193, '127.0.0.1', resolve); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(5173, '127.0.0.1', resolve); });
  return () => { server.closeAllConnections(); server.close(); faultProxy.closeAllConnections(); faultProxy.close(); };
}
if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1')) await startServers();
