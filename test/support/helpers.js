// Shared test helpers (import AFTER ./env.js).
import { openDb, q } from '../../src/db.js';
import { syncRulesRecord } from '../../src/services/checks.js';
import { hashPassword, clock } from '../../src/lib/util.js';

export function initDb() {
  openDb();
  syncRulesRecord();
}

export function makeUser(username = 'reviewer', password = 'correct horse battery', admin = true) {
  q.run('INSERT INTO users (username, password_hash, is_admin, created_at) VALUES (?, ?, ?, ?)', username, hashPassword(password), admin ? 1 : 0, clock.iso());
  return q.get('SELECT * FROM users WHERE username = ?', username);
}

/** Tiny cookie-keeping HTTP client against an in-process app. */
export function client(base) {
  let cookie = '';
  let csrf = '';
  const req = async (method, path, { form = null, multipart = null, redirect = 'manual' } = {}) => {
    const headers = { cookie };
    let body;
    if (form) { headers['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams({ _csrf: csrf, ...form }).toString(); }
    if (multipart) { const fd = new FormData(); fd.set('_csrf', csrf); for (const [k, v] of Object.entries(multipart)) { if (Array.isArray(v)) v.forEach((x) => fd.append(k, x.blob, x.name)); else if (v && v.blob) fd.append(k, v.blob, v.name); else fd.set(k, v); } body = fd; }
    const res = await fetch(base + path, { method, headers, body, redirect });
    const sc = res.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    const text = res.headers.get('content-type')?.includes('text/html') ? await res.text() : null;
    if (text) { const m = text.match(/name="_csrf" value="([^"]+)"/); if (m) csrf = m[1]; }
    return { status: res.status, location: res.headers.get('location'), text, res };
  };
  return {
    get: (p) => req('GET', p),
    post: (p, form) => req('POST', p, { form }),
    upload: (p, fields) => req('POST', p, { multipart: fields }),
    async login(username, password) {
      await req('GET', '/login');
      const r = await fetch(base + '/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ username, password }).toString(), redirect: 'manual' });
      cookie = (r.headers.get('set-cookie') || '').split(';')[0];
      const page = await req('GET', '/setup');
      return { status: r.status, page };
    },
    async refreshCsrf(p = '/setup') { await req('GET', p); return csrf; },
    get cookie() { return cookie; },
  };
}

export function listenApp(app) {
  return new Promise((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve({ srv, base: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }) }));
  });
}
