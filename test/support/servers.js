// Local fakes: Google Chat webhook, X API (read-only), brand website. No external network in tests.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

function listen(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port, url: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }) }));
  });
}

/** mode: 'ok' | 'error500' | 'hang' | 'refuse429'. Records every received message. */
export async function fakeChat() {
  const state = { mode: 'ok', received: [] };
  const s = await listen((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      state.received.push({ url: req.url, method: req.method, headers: req.headers, body: body ? JSON.parse(body) : null });
      if (state.mode === 'hang') return; // never respond → client timeout (ambiguous)
      if (state.mode === 'error500') { res.writeHead(500); return res.end('{"error":"boom"}'); }
      if (state.mode === 'refuse429') { res.writeHead(429); return res.end('{}'); }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ name: 'spaces/AAA/messages/BBB' }));
    });
  });
  return { ...s, state, webhook: `${s.url}/v1/spaces/AAA/messages?key=testkey123456&token=secrettoken987654` };
}

/** Minimal X API v2 fake with pagination and optional rate limiting. */
export async function fakeX({ posts = [], pageSize = 2, rateLimit = false } = {}) {
  const state = { calls: [], rateLimit };
  const s = await listen((req, res) => {
    state.calls.push({ method: req.method, url: req.url, auth: req.headers.authorization });
    if (req.method !== 'GET') { res.writeHead(405); return res.end(); }
    if (state.rateLimit) { res.writeHead(429, { 'x-rate-limit-reset': String(Math.floor(Date.now() / 1000) + 900) }); return res.end('{"errors":[{"code":88}]}'); }
    const u = new URL(req.url, 'http://x');
    if (u.pathname.startsWith('/2/users/by/username/')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: { id: '42', username: u.pathname.split('/').pop() } })); }
    if (u.pathname === '/2/users/42/tweets') {
      const start = Number(u.searchParams.get('pagination_token') || 0);
      const page = posts.slice(start, start + pageSize);
      const next = start + pageSize < posts.length ? String(start + pageSize) : undefined;
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: page, meta: { result_count: page.length, ...(next ? { next_token: next } : {}) } }));
    }
    res.writeHead(404); res.end();
  });
  return { ...s, state };
}

/** Serves test/fixtures/site with the given origin substituted into sitemap/robots. */
export async function fakeSite() {
  const root = path.join(here, '..', 'fixtures', 'site');
  let base = '';
  const s = await listen((req, res) => {
    const u = new URL(req.url, 'http://x');
    let p = path.join(root, decodeURIComponent(u.pathname));
    if (!p.startsWith(root)) { res.writeHead(403); return res.end(); }
    if (fs.existsSync(p) && fs.statSync(p).isDirectory()) p = path.join(p, 'index.html');
    if (!fs.existsSync(p)) { if (fs.existsSync(p + '.html')) p += '.html'; else { res.writeHead(404); return res.end('not found'); } }
    const ext = path.extname(p);
    const type = { '.html': 'text/html', '.xml': 'application/xml', '.txt': 'text/plain', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' }[ext] || 'application/octet-stream';
    let body = fs.readFileSync(p);
    if (['.xml', '.txt', '.html'].includes(ext)) body = Buffer.from(body.toString('utf8').replaceAll('{{BASE}}', base));
    res.writeHead(200, { 'content-type': type });
    res.end(body);
  });
  base = s.url;
  return s;
}
