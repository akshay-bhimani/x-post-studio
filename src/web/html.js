// Auto-escaping HTML templating for server-rendered pages.
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';

// Cache-busting version for static assets (changes whenever the files change).
const ASSET_V = ['app.css', 'app.js'].map((f) => { try { return fs.statSync(path.join(config.root, 'public', f)).mtimeMs.toString(36); } catch { return '0'; } }).join('');
export class Raw { constructor(s) { this.s = String(s); } toString() { return this.s; } }
export const raw = (s) => new Raw(s);

export function esc(v) {
  return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function render(v) {
  if (v === null || v === undefined || v === false) return '';
  if (v instanceof Raw) return v.s;
  if (Array.isArray(v)) return v.map(render).join('');
  return esc(v);
}

export function html(strings, ...vals) {
  let out = '';
  strings.forEach((s, i) => { out += s + (i < vals.length ? render(vals[i]) : ''); });
  return new Raw(out);
}

export const FOOTER_TEXT = 'Built by Akshay Bhimani - Senior SEO Strategist.';

const STATUS_CLASS = {
  Scheduled: 'st-sched', Researching: 'st-work', Rendering: 'st-work', 'Needs review': 'st-review', Ready: 'st-ready', Failed: 'st-fail',
  'Published manually': 'st-pub', Blocked: 'st-fail', Rejected: 'st-muted', Expired: 'st-muted', pending: 'st-sched', running: 'st-work', done: 'st-ready',
  failed: 'st-fail', missed: 'st-muted', cancelled: 'st-muted', sent: 'st-ready', uncertain: 'st-review', sending: 'st-work',
  approved: 'st-ready', proposed: 'st-review', rejected: 'st-muted', stale: 'st-fail', conflict: 'st-fail', disabled: 'st-muted', setup: 'st-review', active: 'st-ready', paused: 'st-muted',
  suggested: 'st-review', confirmed: 'st-ready',
};
export const badge = (s) => html`<span class="badge ${STATUS_CLASS[s] || 'st-muted'}">${s}</span>`;

export function csrfField(req) { return html`<input type="hidden" name="_csrf" value="${req.session?.csrf || ''}">`; }

export function layout(req, { title, body, active = '', brands = [], brandId = null, flash = null }) {
  const user = req.user;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · X Post Studio</title><link rel="stylesheet" href="/static/app.css?v=${ASSET_V}"><script src="/static/app.js?v=${ASSET_V}" defer></script></head>
<body><header class="top"><div class="wrap topbar"><a class="logo" href="/">X Post Studio</a>
${user ? html`<nav class="nav">${['Setup', 'Brands', 'Drafts', 'Runs'].map((n) => html`<a href="/${n.toLowerCase()}${brandId ? `?brand=${brandId}` : ''}" class="${active === n ? 'on' : ''}">${n}</a>`)}</nav>
<form class="brandsel" method="get" action="/${(active || 'drafts').toLowerCase()}"><label for="brandsel" class="sr">Brand</label>
<select id="brandsel" name="brand" data-autosubmit><option value="">All brands</option>${brands.map((b) => html`<option value="${b.id}" ${String(b.id) === String(brandId) ? raw('selected') : ''}>${b.name}${b.is_demo ? ' (demo)' : ''}</option>`)}</select><noscript><button>Go</button></noscript></form>
<form method="post" action="/logout" class="logout">${csrfField(req)}<button class="link">Sign out ${user.username}</button></form>` : ''}
</div></header>
${req.plannerBanner ? html`<div class="banner fixture wrap">${req.plannerBanner}</div>` : ''}
<main class="wrap">${flash ? html`<div class="flash ${flash.type || 'info'}" role="status">${flash.msg}</div>` : ''}${body}</main>
<footer class="foot"><div class="wrap"><strong>${FOOTER_TEXT}</strong></div></footer></body></html>`;
}
