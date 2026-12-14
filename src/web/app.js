// Authenticated server-rendered UI. Tenant permission checks on every brand-scoped read, edit, preview and download.
import express from 'express';
import multer from 'multer';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { q, j, tx } from '../db.js';
import { config, brandDir, plannerModeEffective } from '../config.js';
import { clock, sha256, randomToken, verifyPassword, redact, log } from '../lib/util.js';
import { layout, html } from './html.js';
import * as V from './views.js';
import {
  brandsForUser, requireBrand, createBrand, updateBrandJson, setSecret, secretHint, validateWebhookUrl, saveSchedule, currentSchedule,
  upcoming, readiness, setStatus, audit, getBrand, ForbiddenError,
} from '../services/brands.js';
import { supportedIntegrations, ingestBuffer, ingestMountedFolder, ingestUrl, ingestDriveFolder, setMatch, resuggestAll } from '../services/media.js';
import { researchWebsite, addSourceVersion, addEvidenceCandidate, extractPage } from '../services/research.js';
import { proposeStylesheet, saveStylesheet, approveStylesheet, currentStylesheet } from '../services/stylesheet.js';
import { importCsv, importJson, importManual, syncFromXApi, coverage } from '../services/history.js';
import { addSignal } from '../services/context.js';
import { rotationReport } from '../services/rotation.js';
import { saveEdit, approve, reject, markPublished, currentRevision } from '../services/pipeline.js';
import { enqueueJob } from '../services/jobs.js';
import { sendTest, manualRetry, notificationsFor, enqueueReadySync, dispatchDue, dispatchOne } from '../services/notify.js';
import { loadRules, classifyClaim, detectInjection } from '../services/checks.js';
import { reportFor } from './report.js';
import { IANAZone } from 'luxon';
const isValidZone = (z) => IANAZone.isValidZone(z);
import { approvedHosts } from '../services/brands.js';
import { isApprovedDestination } from '../lib/xtext.js';
import { CALENDARS, refreshCalendar, upcomingFestivals } from '../services/festivals.js';

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: config.mediaMaxBytes, files: 25 } });
const SESSION_DAYS = 7;
const split = (s) => String(s || '').split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
const on = (v) => v === '1' || v === 'on' || v === true;
// Dropdown answers: "__other" means the user typed their own answer in the companion box.
const pick = (f, k) => String((f[k] === '__other' ? f[`${k}_other`] : f[k]) ?? '').trim();

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');
  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; media-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY',
    });
    next();
  });
  app.use('/static', express.static(path.join(config.root, 'public'), { maxAge: '1h' }));
  app.use(express.urlencoded({ extended: false, limit: '2mb' }));

  // ---- sessions ----
  app.use((req, res, next) => {
    const cookie = String(req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith('xps_session='));
    const token = cookie ? decodeURIComponent(cookie.slice(12)) : null;
    if (token) {
      const s = q.get('SELECT * FROM sessions WHERE id = ? AND expires_at > ?', sha256(token), clock.iso());
      if (s) { req.session = s; req.user = q.get('SELECT id, username, is_admin FROM users WHERE id = ?', s.user_id); }
    }
    req.plannerBanner = plannerModeEffective() === 'fixture' ? 'Built-in writer mode: no ANTHROPIC_API_KEY configured — posts are written from your approved facts by templates, not by AI.' : null;
    next();
  });
  const attempts = new Map();
  app.get('/login', (req, res) => res.send(layout(req, { title: 'Sign in', body: V.loginPage() })));
  app.post('/login', (req, res) => {
    const ip = req.ip;
    const a = attempts.get(ip) || { n: 0, t: Date.now() };
    if (Date.now() - a.t > 15 * 60000) { a.n = 0; a.t = Date.now(); }
    if (a.n >= 10) return res.status(429).send(layout(req, { title: 'Sign in', body: V.loginPage('Too many attempts. Try again in 15 minutes.') }));
    const u = q.get('SELECT * FROM users WHERE username = ?', String(req.body.username || ''));
    if (!u || !verifyPassword(String(req.body.password || ''), u.password_hash)) {
      a.n += 1; attempts.set(ip, a);
      return res.status(401).send(layout(req, { title: 'Sign in', body: V.loginPage('Invalid username or password.') }));
    }
    attempts.delete(ip);
    const token = randomToken();
    q.run('INSERT INTO sessions (id, user_id, csrf, created_at, expires_at) VALUES (?, ?, ?, ?, ?)', sha256(token), u.id, randomToken(18), clock.iso(), new Date(Date.now() + SESSION_DAYS * 86400000).toISOString());
    res.set('Set-Cookie', `xps_session=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${config.cookieSecure ? '; Secure' : ''}`);
    audit(u.id, null, 'login');
    res.redirect(303, String(req.query.next || '/').startsWith('/') && !String(req.query.next || '').startsWith('//') ? String(req.query.next || '/') : '/');
  });

  // Everything below requires a signed-in user.
  app.use((req, res, next) => {
    if (!req.user) return req.method === 'GET' ? res.redirect(303, `/login?next=${encodeURIComponent(req.originalUrl)}`) : res.status(401).send('Sign in required');
    next();
  });
  const csrf = (req, res, next) => {
    if (!req.body || req.body._csrf !== req.session.csrf) return res.status(403).send(layout(req, { title: 'Forbidden', body: html`<h1>Form expired</h1><p>Please go back, reload the page and try again.</p>` }));
    next();
  };
  // POST helper: optional multipart parsing, then CSRF validation.
  // Uploads are parsed only after the user is known to have edit rights (brand in the URL, or on at least one brand),
  // so a read-only user cannot make the server buffer large files.
  const canUpload = (req, res, next) => {
    const ok = req.params.id ? roleRank(req, req.params.id) >= 3 : (req.user.is_admin || q.get("SELECT 1 FROM user_brands WHERE user_id = ? AND role = 'editor'", req.user.id));
    if (!ok) return res.status(403).send(layout(req, { title: 'Not allowed', body: html`<h1>Not allowed</h1><p>You need edit access to upload files.</p>` }));
    next();
  };
  const post = (route, ...handlers) => app.post(route, ...(handlers[0] === 'multipart' ? [canUpload, upload.any(), csrf, ...handlers.slice(1)] : [csrf, ...handlers]));
  app.post('/logout', csrf, (req, res) => { q.run('DELETE FROM sessions WHERE id = ?', req.session.id); res.set('Set-Cookie', 'xps_session=; Path=/; Max-Age=0'); res.redirect(303, '/login'); });

  const flashOf = (req) => (req.query.ok ? { type: 'ok', msg: String(req.query.ok) } : req.query.err ? { type: 'error', msg: String(req.query.err) } : null);
  const page = (req, res, { title, body, active, brandId = null }) => res.send(layout(req, { title, body, active, brands: brandsForUser(req.user), brandId, flash: flashOf(req) }));
  const back = (res, url, msg, isErr = false) => res.redirect(303, `${url}${url.includes('?') ? '&' : '?'}${isErr ? 'err' : 'ok'}=${encodeURIComponent(redact(msg)).slice(0, 600)}`);
  const wrap = (fn) => async (req, res, next) => { try { await fn(req, res, next); } catch (e) { next(e); } };
  const B = (req, need = 'view') => requireBrand(req.user, req.params.id, need);

  app.get('/', (req, res) => res.redirect(303, brandsForUser(req.user).length ? '/drafts' : '/setup'));

  // ---------------- Setup ----------------
  app.get('/setup', wrap(async (req, res) => {
    const brands = brandsForUser(req.user);
    const id = req.query.brand || brands[0]?.id;
    if (!id) return page(req, res, { title: 'Setup', active: 'Setup', body: V.setupPage(req, {}) });
    const b = requireBrand(req.user, id, 'view');
    const items = catalogRows(b.id);
    const style = currentStylesheet(b.id);
    const ev = q.get("SELECT SUM(status = 'pending') pending FROM evidence WHERE brand_id = ?", b.id);
    const research = b.profile.research;
    const suggestions = [];
    if (research && !b.profile.industry && items[0]) suggestions.push(`Industry: ${items[0].kind === 'service' ? 'services' : 'products'} (${items.length} item pages found)`);
    if (research?.fonts?.length && !b.profile.fonts) suggestions.push(`Site fonts: ${research.fonts.join(', ')}`);
    page(req, res, {
      title: 'Setup', active: 'Setup', brandId: b.id, body: V.setupPage(req, {
        brand: b, readiness: readiness(b.id), integrations: supportedIntegrations(), catalog: items, assets: q.all('SELECT * FROM assets WHERE brand_id = ?', b.id), style,
        coverage: coverage(b.id), schedule: currentSchedule(b.id), upcoming: upcoming(b.id, 3), chatHint: secretHint(b.id, 'chat_webhook'), xHint: secretHint(b.id, 'x_bearer'),
        sources: q.all('SELECT id FROM sources WHERE brand_id = ?', b.id), evidence: { pending: ev?.pending || 0 }, rulesVersion: loadRules().version,
        publicBaseUrl: config.publicBaseUrl, claudeIntegration: !!config.claudeLinkEndpoint, crawlMax: config.crawlMaxPages, suggestions,
        festivals: upcomingFestivals(b, new Date().toISOString().slice(0, 10), 60).slice(0, 14),
      }),
    });
  }));

  post('/brands', (req, res) => {
    const name = String(req.body.name || '').trim();
    if (!name) return back(res, '/setup', 'Brand name is required', true);
    const b = createBrand({ name, userId: req.user.id });
    back(res, `/setup?brand=${b.id}`, `Created ${b.name}. Work through the checklist below; every section saves on its own.`);
  });

  post('/brands/:id/profile', wrap(async (req, res) => {
    const b = B(req, 'edit');
    const f = req.body;
    const geo = String(f.market_geo || '').split('\n').map((l) => l.split('|').map((s) => s.trim())).filter((p) => p.length === 3 && !Number.isNaN(+p[1]) && !Number.isNaN(+p[2])).map(([name, lat, lon]) => ({ name, lat: +lat, lon: +lon }));
    let website = String(f.website || '').trim();
    if (website && !/^https?:\/\//i.test(website)) website = `https://${website}`;
    const cals = [].concat(f.festival_calendars || []).filter((k) => CALENDARS[k]);
    const tzIn = pick(f, 'timezone');
    if (tzIn && !isValidZone(tzIn)) return back(res, `/setup?brand=${b.id}`, `"${tzIn}" is not a time zone we recognise. Pick one from the list or use a name like Asia/Kathmandu.`, true);
    updateBrandJson(b.id, 'profile', { name: f.name || b.name, industry: pick(f, 'industry'), website, offerings: f.offerings, audience: pick(f, 'audience'), markets: split(f.markets), language: pick(f, 'language'), timezone: tzIn, voice: pick(f, 'voice'), campaign_goal: pick(f, 'campaign_goal'), cta: pick(f, 'cta'), market_geo: geo, festival_calendars: cals, country: cals.find((k) => k.length === 2) || b.profile.country || null }, req.user.id);
    for (const k of cals) await refreshCalendar(CALENDARS[k].id);
    back(res, `/setup?brand=${b.id}`, 'Brand & campaign saved');
  }));

  post('/brands/:id/research', wrap(async (req, res) => {
    const b = B(req, 'edit');
    if (!b.profile.website) return back(res, `/setup?brand=${b.id}`, 'Add the website first', true);
    const s = await researchWebsite(b.id, b.profile.website);
    resuggestAll(b.id);
    if (!currentStylesheet(b.id)) await proposeStylesheet(b.id, req.user.id); // one-time setup: stylesheet from site + logo
    back(res, `/setup?brand=${b.id}`, `Read ${s.pages} page(s): ${s.items.filter((i) => i.kind !== 'topic').length} product/service item(s), ${s.items.filter((i) => i.kind === 'topic').length} blog topic(s), ${s.evidence} fact(s) found (ordinary own-site facts auto-approved; risky claims wait for you)${s.flagged.length ? `; ignored instruction-like text on ${s.flagged.length} page(s)` : ''}${s.errors.length ? `; ${s.errors.length} warning(s)` : ''}.`);
  }));

  // ---- assets ----
  const metaFrom = (f) => ({ commercial_ok: on(f.commercial_ok), audio_authorized: on(f.audio_authorized), contains_people: on(f.contains_people), release_on_file: on(f.release_on_file), restricted: on(f.restricted), description: f.description || null });
  post('/brands/:id/assets/upload', 'multipart', wrap(async (req, res) => {
    const b = B(req, 'edit');
    const out = [];
    for (const file of req.files || []) {
      if (/\.srt$/i.test(file.originalname)) { out.push(attachTranscript(b.id, file)); continue; }
      const r = await ingestBuffer(b.id, file.buffer, { filename: file.originalname, origin: 'upload', kind: req.body.kind === 'logo' ? 'logo' : null, variant: req.body.kind === 'logo' ? (['primary', 'dark', 'light'].includes(req.body.variant) ? req.body.variant : 'primary') : null, meta: metaFrom(req.body) });
      out.push(r.error || `${file.originalname}: ${r.created ? 'added' : 'already on file'}`);
    }
    audit(req.user.id, b.id, 'assets.upload', null, { count: out.length });
    back(res, req.body.kind === 'logo' ? `/setup?brand=${b.id}` : `/brands/${b.id}?tab=assets`, out.join(' · ') || 'No files received', out.some((o) => /unsupported|exceeds|SVG/.test(o)));
  }));
  post('/brands/:id/assets/mount', wrap(async (req, res) => {
    const b = B(req, 'edit');
    try {
      const r = await ingestMountedFolder(b.id, String(req.body.folder || ''), metaFrom(req.body));
      back(res, `/brands/${b.id}?tab=assets`, `Imported ${r.filter((x) => x.created).length} new file(s); ${r.filter((x) => x.error).length} rejected`);
    } catch (e) { back(res, `/setup?brand=${b.id}`, e.message, true); }
  }));
  post('/brands/:id/assets/url', wrap(async (req, res) => {
    const b = B(req, 'edit');
    try {
      const url = String(req.body.url || '');
      if (/drive\.google\.com\/drive\/folders\//.test(url)) {
        const r = await ingestDriveFolder(b.id, url, metaFrom(req.body));
        return back(res, `/brands/${b.id}?tab=assets`, `Drive: ${r.filter((x) => x.created).length} new file(s)`);
      }
      const r = await ingestUrl(b.id, url, metaFrom(req.body));
      back(res, `/brands/${b.id}?tab=assets`, r.error || 'File imported', !!r.error);
    } catch (e) { back(res, `/setup?brand=${b.id}`, e.message, true); }
  }));
  post('/brands/:id/assets/:aid', (req, res) => {
    const b = B(req, 'edit');
    const f = req.body;
    q.run(`UPDATE assets SET commercial_ok = ?, restricted = ?, audio_authorized = ?, contains_people = ?, release_on_file = ?, has_speech = ?, description = ?, variant = COALESCE(?, variant),
      restriction_note = CASE WHEN ? = 0 THEN NULL ELSE restriction_note END WHERE id = ? AND brand_id = ?`,
    on(f.commercial_ok) ? 1 : 0, on(f.restricted) ? 1 : 0, on(f.audio_authorized) ? 1 : 0, on(f.contains_people) ? 1 : 0, on(f.release_on_file) ? 1 : 0, on(f.has_speech) ? 1 : 0, f.description || null, f.variant || null, on(f.restricted) ? 1 : 0, Number(req.params.aid), b.id);
    audit(req.user.id, b.id, 'asset.update', req.params.aid);
    back(res, `/brands/${b.id}?tab=assets`, 'Asset saved');
  });
  app.get('/assets/:aid/preview', wrap(async (req, res) => {
    const a = q.get('SELECT * FROM assets WHERE id = ?', Number(req.params.aid));
    if (!a) return res.sendStatus(404);
    requireBrand(req.user, a.brand_id, 'view');
    if (!['image', 'logo'].includes(a.kind)) return res.sendStatus(404);
    const buf = await sharp(a.stored_path, { density: 96 }).resize(160, 160, { fit: 'inside' }).png().toBuffer();
    res.type('png').set('Cache-Control', 'private, max-age=300').send(buf);
  }));

  // ---- catalog / evidence / sources ----
  post('/brands/:id/items', (req, res) => {
    const b = B(req, 'edit');
    const ext = String(req.body.ext_id || '').trim().toUpperCase(); const name = String(req.body.name || '').trim();
    if (!ext || !name) return back(res, `/brands/${b.id}?tab=catalog`, 'ID and name are required', true);
    const pos = (q.get('SELECT MAX(position) m FROM items WHERE brand_id = ?', b.id)?.m ?? -1) + 1;
    try {
      q.run('INSERT INTO items (brand_id, ext_id, name, kind, status, page_url, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', b.id, ext, name, req.body.kind === 'service' ? 'service' : 'product', 'proposed', req.body.page_url || null, pos, clock.iso(), clock.iso());
    } catch { return back(res, `/brands/${b.id}?tab=catalog`, 'That ID already exists', true); }
    resuggestAll(b.id);
    back(res, `/brands/${b.id}?tab=catalog`, 'Item added (proposed)');
  });
  post('/brands/:id/items/:iid', (req, res) => {
    const b = B(req, 'edit');
    const it = q.get('SELECT * FROM items WHERE id = ? AND brand_id = ?', Number(req.params.iid), b.id);
    if (!it) throw new ForbiddenError();
    const f = req.body;
    if (f.action === 'approve' || f.action === 'disable') q.run('UPDATE items SET status = ?, updated_at = ? WHERE id = ?', f.action === 'approve' ? 'approved' : 'disabled', clock.iso(), it.id);
    else {
      tx(() => {
        const newPos = Math.max(0, Number(f.position || it.position + 1) - 1);
        if (newPos !== it.position) {
          const others = q.all('SELECT id FROM items WHERE brand_id = ? AND id <> ? ORDER BY position, id', b.id, it.id).map((r) => r.id);
          others.splice(Math.min(newPos, others.length), 0, it.id);
          others.forEach((id, i) => q.run('UPDATE items SET position = ? WHERE id = ?', i, id));
        }
        q.run(`UPDATE items SET name = ?, ext_id = ?, aliases = ?, page_url = ?, kind = ?, audience = ?, tags = ?, priority = ?, status = ?, excluded = ?, regulated = ?, updated_at = ? WHERE id = ?`,
          f.name || it.name, String(f.ext_id || it.ext_id).toUpperCase(), JSON.stringify(split(f.aliases)), f.page_url || null, f.kind === 'service' ? 'service' : 'product', f.audience || null,
          JSON.stringify(split(f.tags).map((t) => t.toLowerCase())), Number(f.priority) || 0, ['proposed', 'approved', 'disabled'].includes(f.status) ? f.status : it.status, on(f.excluded) ? 1 : 0, on(f.regulated) ? 1 : 0, clock.iso(), it.id);
      });
    }
    audit(req.user.id, b.id, 'item.update', it.ext_id, { action: f.action });
    back(res, f.action === 'update' ? `/brands/${b.id}?tab=catalog` : `/setup?brand=${b.id}`, 'Item saved');
  });
  post('/brands/:id/items/:iid/assets/:aid', (req, res) => {
    const b = B(req, 'edit');
    const it = q.get('SELECT * FROM items WHERE id = ? AND brand_id = ?', Number(req.params.iid), b.id);
    const aid = Number(req.params.aid) || Number(req.body.asset_id);
    const a = q.get('SELECT * FROM assets WHERE id = ? AND brand_id = ?', aid, b.id);
    if (!it || !a) throw new ForbiddenError();
    setMatch(it.id, a.id, req.body.status === 'confirmed' ? 'confirmed' : 'rejected', req.user.id);
    audit(req.user.id, b.id, 'item.asset', `${it.ext_id}:${a.id}`, { status: req.body.status });
    back(res, `/brands/${b.id}?tab=catalog`, `Media ${req.body.status}`);
  });
  post('/brands/:id/evidence', (req, res) => {
    const b = B(req, 'edit');
    const f = req.body;
    const itemId = f.item_id ? Number(f.item_id) : null;
    if (itemId && !q.get('SELECT 1 FROM items WHERE id = ? AND brand_id = ?', itemId, b.id)) throw new ForbiddenError();
    if (!f.claim || !f.excerpt || !f.source_ref) return back(res, `/brands/${b.id}?tab=evidence`, 'Claim, excerpt and source are required', true);
    const src = { id: null, url: f.source_ref };
    const r = addEvidenceCandidate(b.id, { itemId, claim: f.claim, excerpt: f.excerpt, scope: ['model', 'category', 'brand'].includes(f.scope) ? f.scope : 'model', source: src, validUntil: f.valid_until || null });
    back(res, `/brands/${b.id}?tab=evidence`, r.skipped ? 'Rejected: excerpt contains instruction-like text' : 'Evidence added for review', !!r.skipped);
  });
  post('/brands/:id/evidence/:eid', (req, res) => {
    const b = B(req, 'edit');
    const e = q.get('SELECT * FROM evidence WHERE id = ? AND brand_id = ?', Number(req.params.eid), b.id);
    if (!e) throw new ForbiddenError();
    const f = req.body;
    const itemId = f.item_id ? Number(f.item_id) : null;
    if (itemId && !q.get('SELECT 1 FROM items WHERE id = ? AND brand_id = ?', itemId, b.id)) throw new ForbiddenError();
    const scope = ['model', 'category', 'brand'].includes(f.scope) ? f.scope : e.scope;
    if (f.action === 'approve' && scope === 'model' && !itemId) return back(res, `/brands/${b.id}?tab=evidence`, 'Model-specific evidence must name its exact item', true);
    const status = { approve: 'approved', reject: 'rejected', conflict: 'conflict', pending: 'pending' }[f.action] || e.status;
    const changedScope = itemId !== e.item_id || scope !== e.scope;
    q.run('UPDATE evidence SET status = ?, item_id = ?, scope = ?, approved_at = ?, approved_by = ?, version = version + ?, model_ref = CASE WHEN ? IS NOT NULL THEN (SELECT name FROM items WHERE id = ?) ELSE model_ref END WHERE id = ?',
      status, itemId, scope, status === 'approved' ? clock.iso() : null, status === 'approved' ? req.user.id : null, changedScope ? 1 : 0, itemId, itemId, e.id);
    audit(req.user.id, b.id, `evidence.${f.action}`, String(e.id), { scope, itemId });
    back(res, `/brands/${b.id}?tab=evidence`, `Evidence #${e.id} ${status}`);
  });
  post('/brands/:id/sources', (req, res) => {
    const b = B(req, 'edit');
    const f = req.body;
    const kind = ['guidelines', 'page', 'brochure', 'approved_copy', 'spec', 'certification', 'case_study', 'pricing', 'asset_note'].includes(f.kind) ? f.kind : 'approved_copy';
    const text = String(f.text || '').trim();
    if (!text && !f.url) return back(res, `/setup?brand=${b.id}`, 'Paste the text or give a URL', true);
    const r = q.run('INSERT INTO sources (brand_id, kind, title, url, enabled, discovered, status, valid_until, created_at) VALUES (?, ?, ?, ?, 1, 0, ?, ?, ?)', b.id, kind, f.title || kind, f.url || null, text ? 'fetched' : 'new', f.valid_until || null, clock.iso());
    const sid = Number(r.lastInsertRowid);
    const flags = detectInjection(text);
    if (text) addSourceVersion(sid, text, { manual: true, injection_flags: flags });
    if (text && kind !== 'guidelines') {
      const source = q.get('SELECT * FROM sources WHERE id = ?', sid);
      const version = q.get('SELECT * FROM source_versions WHERE source_id = ? ORDER BY id DESC LIMIT 1', sid);
      for (const line of text.split(/\n+/).map((l) => l.trim()).filter((l) => l.length > 8).slice(0, 40)) {
        addEvidenceCandidate(b.id, { claim: line, excerpt: line, scope: 'category', source: { ...source, url: f.url || `${kind}:${f.title || sid}` }, version, validUntil: f.valid_until || null, claimType: kind === 'pricing' ? 'pricing' : kind === 'case_study' ? 'case_study' : null });
      }
    }
    audit(req.user.id, b.id, 'source.add', kind);
    back(res, kind === 'guidelines' ? `/setup?brand=${b.id}` : `/brands/${b.id}?tab=evidence`, `Source saved${flags.length ? ' — instruction-like text was ignored' : ''}. Assign evidence lines to items and approve them.`);
  });

  // ---- stylesheet ----
  post('/brands/:id/stylesheet/propose', wrap(async (req, res) => { const b = B(req, 'edit'); const s = await proposeStylesheet(b.id, req.user.id); back(res, `/setup?brand=${b.id}`, `Stylesheet v${s.version} proposed${s.data.conflicts.length ? ` with ${s.data.conflicts.length} conflict(s)` : ''}`); }));
  post('/brands/:id/stylesheet/approve', (req, res) => { const b = B(req, 'edit'); approveStylesheet(b.id, Number(req.body.version), req.user.id); back(res, `/setup?brand=${b.id}`, 'Stylesheet approved'); });
  post('/brands/:id/stylesheet', (req, res) => {
    const b = B(req, 'edit');
    let data;
    try { data = JSON.parse(req.body.data); } catch { return back(res, `/brands/${b.id}?tab=stylesheet`, 'Stylesheet must be valid JSON', true); }
    if (!Array.isArray(data.colors) || data.colors.some((c) => !/^#[0-9a-f]{6}$/i.test(c.hex))) return back(res, `/brands/${b.id}?tab=stylesheet`, 'Colors must be #rrggbb hex values', true);
    for (const c of data.colors) (data.provenance ||= {})[`colors.${c.role}`] = { source: 'user', tentative: false };
    const s = saveStylesheet(b.id, data, req.user.id, 'proposed');
    back(res, `/brands/${b.id}?tab=stylesheet`, `Saved as v${s.version} (proposed)`);
  });

  // ---- history / X ----
  post('/brands/:id/x', (req, res) => {
    const b = B(req, 'edit');
    const handle = String(req.body.x_handle || '').trim().replace(/^https?:\/\/(www\.)?(x|twitter)\.com\//i, '').replace(/^@/, '').split(/[/?]/)[0];
    if (handle && !/^[A-Za-z0-9_]{1,15}$/.test(handle)) return back(res, `/setup?brand=${b.id}`, 'Handle must be 1–15 letters, numbers or underscores', true);
    q.run('UPDATE brands SET x_handle = ? WHERE id = ?', handle || null, b.id);
    if (req.body.x_bearer) setSecret(b.id, 'x_bearer', String(req.body.x_bearer).trim());
    updateBrandJson(b.id, 'options', { x_api_enabled: on(req.body.x_api_enabled) }, req.user.id);
    back(res, `/setup?brand=${b.id}`, 'X settings saved');
  });
  post('/brands/:id/history/import', 'multipart', (req, res) => {
    const b = B(req, 'edit');
    const file = (req.files || [])[0];
    if (!file) return back(res, `/setup?brand=${b.id}`, 'Choose a CSV or JSON file', true);
    try {
      const text = file.buffer.toString('utf8');
      const r = /^\s*[[{]/.test(text) ? importJson(b.id, text) : importCsv(b.id, text);
      back(res, `/setup?brand=${b.id}`, `Imported ${r.added} post(s)${r.errors?.length ? `; ${r.errors.length} row(s) skipped` : ''}`);
    } catch (e) { back(res, `/setup?brand=${b.id}`, `Import failed: ${e.message}`, true); }
  });
  post('/brands/:id/history/manual', (req, res) => { const b = B(req, 'edit'); const r = importManual(b.id, req.body.text); back(res, `/setup?brand=${b.id}`, `Added ${r.added} post(s)${r.errors.length ? `; ${r.errors.join('; ')}` : ''}`, !!r.errors.length && !r.added); });
  post('/brands/:id/history/sync', wrap(async (req, res) => { const b = B(req, 'edit'); const r = await syncFromXApi(b.id); back(res, `/setup?brand=${b.id}`, `X sync: ${r.status}${r.added ? ` (+${r.added})` : ''}${r.error ? ` — ${r.error}` : ''}`, ['error', 'rate_limited'].includes(r.status)); }));

  // ---- schedule & status ----
  post('/brands/:id/schedule', (req, res) => {
    const b = B(req, 'edit');
    const interval = Number(pick(req.body, 'interval_preset'));
    const r = saveSchedule(b.id, { interval_days: interval, local_time: req.body.local_time, timezone: pick(req.body, 'timezone'), start_date: req.body.start_date }, req.user.id);
    back(res, `/setup?brand=${b.id}`, r.errors.length ? r.errors.join(' ') : 'Schedule saved — check the next three run times', !!r.errors.length);
  });
  post('/brands/:id/status', (req, res) => {
    const b = B(req, 'edit');
    const status = req.body.status === 'active' ? 'active' : 'paused';
    const r = setStatus(b.id, status, req.user.id);
    if (r.ok && status === 'active' && b.status === 'paused') updateBrandJson(b.id, 'options', { resumed_at: clock.iso() }, req.user.id);
    back(res, `/setup?brand=${b.id}`, r.ok ? (status === 'active' ? 'Schedule active' : 'Schedule paused') : r.error, !r.ok);
  });
  post('/brands/:id/run', (req, res) => {
    const b = B(req, 'edit');
    const kind = req.body.kind === 'test' ? 'test' : 'manual';
    const id = enqueueJob(b.id, kind, req.body.item_id ? { item_id: Number(req.body.item_id) } : {});
    audit(req.user.id, b.id, `run.${kind}`, String(id));
    back(res, `/runs?brand=${b.id}`, `${kind === 'test' ? 'Draft-only test' : 'Manual run'} queued (job ${id}). The worker will pick it up shortly.`);
  });

  // ---- chat ----
  post('/brands/:id/chat', (req, res) => {
    const b = B(req, 'edit');
    if (on(req.body.clear_webhook)) setSecret(b.id, 'chat_webhook', null);
    else if (req.body.webhook) {
      try { validateWebhookUrl(String(req.body.webhook).trim()); } catch (e) { return back(res, `/setup?brand=${b.id}`, e.message, true); }
      setSecret(b.id, 'chat_webhook', String(req.body.webhook).trim());
    }
    updateBrandJson(b.id, 'options', { minimize_chat_content: on(req.body.minimize_chat_content), notify_failures: on(req.body.notify_failures), include_claude_link: on(req.body.include_claude_link) }, req.user.id);
    back(res, `/setup?brand=${b.id}`, 'Chat settings saved');
  });
  post('/brands/:id/chat/test', wrap(async (req, res) => { const b = B(req, 'edit'); const r = await sendTest(b.id, req.user.id); back(res, `/setup?brand=${b.id}`, r.ok ? 'Test message delivered' : `Test not delivered: ${r.error || r.status}`, !r.ok); }));

  // ---- prefs / options / context ----
  post('/brands/:id/prefs', (req, res) => {
    const b = B(req, 'edit');
    const f = req.body;
    updateBrandJson(b.id, 'prefs', {
      content_pillars: split(f.content_pillars), prohibited_terms: split(f.prohibited_terms), prohibited_topics: split(f.prohibited_topics), approved_hashtags: split(f.approved_hashtags).map((h) => h.replace(/^#/, '')),
      max_hashtags: Math.min(Math.max(Number(pick(f, 'max_hashtags')) || 0, 0), 2), product_priority: split(f.product_priority), product_exclusions: split(f.product_exclusions), market_sensitivity: f.market_sensitivity,
      blackout_dates: split(f.blackout_dates), format_preferences: [].concat(f.format_preferences || []).flatMap((x) => split(x)).filter((x) => ['image', 'video', 'gif'].includes(x)), approved_link_hosts: split(f.approved_link_hosts),
      use_utm: on(f.use_utm), utm_campaign: f.utm_campaign, asset_restrictions: f.asset_restrictions, caption_style: 'standard',
      festival_include: split(f.festival_include), festival_exclude: split(f.festival_exclude),
    }, req.user.id);
    updateBrandJson(b.id, 'options', { rotation_exceptions: on(f.rotation_exceptions), manual_runs_count_for_rotation: on(f.manual_runs_count_for_rotation), require_approval: on(f.require_approval), allow_generated_backgrounds: on(f.allow_generated_backgrounds),
      combo_posts: on(f.combo_posts), festival_posts: on(f.festival_posts), video_from_photos: on(f.video_from_photos), auto_approve_site_facts: on(f.auto_approve_site_facts), use_site_images: on(f.use_site_images) }, req.user.id);
    for (const ext of split(f.product_priority)) q.run('UPDATE items SET priority = MAX(priority, 1) WHERE brand_id = ? AND ext_id = ?', b.id, ext.toUpperCase());
    back(res, `/setup?brand=${b.id}`, 'Editorial preferences saved');
  });
  post('/brands/:id/options', (req, res) => {
    const b = B(req, 'edit');
    const keys = split(req.body._keys).filter((k) => ['allow_text_signature', 'limited_history_ack', 'draft_with_zero_history'].includes(k));
    const patch = Object.fromEntries(keys.map((k) => [k, on(req.body[k])]));
    // "Start anyway without old posts" also lets drafts become Ready (no separate history-check step for the user).
    if (keys.includes('limited_history_ack')) patch.draft_with_zero_history = patch.limited_history_ack;
    updateBrandJson(b.id, 'options', patch, req.user.id);
    back(res, `/setup?brand=${b.id}`, 'Saved');
  });
  post('/brands/:id/context', (req, res) => {
    const b = B(req, 'edit');
    const f = req.body;
    if (!f.market || !f.title || !f.expires_at || Number.isNaN(Date.parse(f.expires_at))) return back(res, `/brands/${b.id}?tab=context`, 'Market, title and expiry are required', true);
    if (f.source_url && !/^https?:\/\//.test(f.source_url)) return back(res, `/brands/${b.id}?tab=context`, 'Source URL must be http(s)', true);
    addSignal(b.id, { market: f.market, kind: f.kind, title: f.title, tags: split(f.tags).map((t) => t.toLowerCase()), source_name: f.source_name, source_url: f.source_url || null, observed_at: f.observed_at ? new Date(f.observed_at).toISOString() : clock.iso(), expires_at: new Date(f.expires_at).toISOString(), verified: on(f.verified), sensitive: on(f.sensitive) });
    back(res, `/brands/${b.id}?tab=context`, 'Signal recorded');
  });

  // ---------------- Brands ----------------
  app.get('/brands', (req, res) => {
    const brands = brandsForUser(req.user).map((b) => ({ ...b, items: q.get("SELECT COUNT(*) n FROM items WHERE brand_id = ? AND status = 'approved'", b.id).n, drafts: q.get('SELECT COUNT(*) n FROM drafts WHERE brand_id = ?', b.id).n, next: b.status === 'active' ? upcoming(b.id, 1)[0]?.local : null }));
    page(req, res, { title: 'Brands', active: 'Brands', brandId: req.query.brand, body: V.brandsList(req, brands) });
  });
  app.get('/brands/:id', (req, res) => {
    const b = B(req);
    const tab = String(req.query.tab || 'catalog');
    const items = catalogRows(b.id);
    const d = { brand: b, tab, items, assets: q.all('SELECT * FROM assets WHERE brand_id = ? ORDER BY kind, id', b.id) };
    if (tab === 'evidence') { d.filter = req.query.status || ''; d.evidence = q.all(`SELECT * FROM evidence WHERE brand_id = ? ${d.filter ? 'AND status = ?' : ''} ORDER BY item_id IS NULL, item_id, id`, ...(d.filter ? [b.id, d.filter] : [b.id])); }
    if (tab === 'stylesheet') { d.style = currentStylesheet(b.id); d.styleVersions = q.all('SELECT version, status, created_at FROM stylesheets WHERE brand_id = ? ORDER BY version DESC', b.id); }
    if (tab === 'history') { d.coverage = coverage(b.id); d.syncs = q.all('SELECT * FROM history_syncs WHERE brand_id = ? ORDER BY id DESC LIMIT 20', b.id); d.posts = q.all('SELECT * FROM history_posts WHERE brand_id = ? ORDER BY posted_at DESC LIMIT 200', b.id).map((p) => ({ ...p, metrics_obj: j(p.metrics, {}) })); }
    if (tab === 'context') d.signals = q.all('SELECT * FROM context_signals WHERE brand_id = ? ORDER BY observed_at DESC LIMIT 100', b.id);
    if (tab === 'rotation') { d.rotation = rotationReport(b); d.ttl = config.reservationTtlHours; }
    if (tab === 'reports') d.report = reportFor(b);
    if (tab === 'audit') d.audit = q.all('SELECT a.*, u.username FROM audit_log a LEFT JOIN users u ON u.id = a.user_id WHERE a.brand_id = ? ORDER BY a.id DESC LIMIT 200', b.id);
    page(req, res, { title: b.name, active: 'Brands', brandId: b.id, body: V.brandPage(req, d) });
  });

  // ---------------- Drafts ----------------
  app.get('/drafts', (req, res) => {
    const brands = brandsForUser(req.user);
    const ids = brands.map((b) => b.id);
    const f = { brand: req.query.brand || '', item: req.query.item || '', status: req.query.status || '', format: req.query.format || '', from: req.query.from || '', to: req.query.to || '', q: req.query.q || '' };
    const where = [`d.brand_id IN (${ids.map(() => '?').join(',') || 'NULL'})`]; const params = [...ids];
    if (f.brand) { requireBrand(req.user, f.brand); where.push('d.brand_id = ?'); params.push(Number(f.brand)); }
    if (f.item) { where.push('d.item_id = ?'); params.push(Number(f.item)); }
    if (f.status) { where.push('d.status = ?'); params.push(f.status); }
    if (f.format) { where.push('d.format = ?'); params.push(f.format); }
    if (f.from) { where.push('d.created_at >= ?'); params.push(f.from); }
    if (f.to) { where.push('d.created_at < ?'); params.push(`${f.to}T23:59:59.999Z`); }
    if (f.q) { where.push('r.caption LIKE ?'); params.push(`%${f.q}%`); }
    const drafts = q.all(`SELECT d.*, b.name brand_name, i.name item_name, r.caption FROM drafts d JOIN brands b ON b.id = d.brand_id LEFT JOIN items i ON i.id = d.item_id
      LEFT JOIN draft_revisions r ON r.draft_id = d.id AND r.rev = d.current_rev WHERE ${where.join(' AND ')} AND d.status <> 'Rendering' ORDER BY d.id DESC LIMIT 200`, ...params);
    const items = f.brand ? q.all('SELECT id, name FROM items WHERE brand_id = ? ORDER BY position', Number(f.brand)) : [];
    page(req, res, { title: 'Drafts', active: 'Drafts', brandId: f.brand, body: V.draftsList(req, { drafts, brands, items, filters: f, openTopic: req.query.topic === '1' }) });
  });
  const loadDraft = (req, need = 'view') => {
    const d = q.get('SELECT * FROM drafts WHERE id = ?', Number(req.params.id));
    if (!d) throw Object.assign(new Error('Draft not found'), { status: 404 });
    requireBrand(req.user, d.brand_id, need);
    return d;
  };
  const roleRank = (req, brandId) => ({ viewer: 1, reviewer: 2, editor: 3, admin: 4 })[req.user.is_admin ? 'admin' : q.get('SELECT role FROM user_brands WHERE user_id = ? AND brand_id = ?', req.user.id, brandId)?.role] || 0;
  app.get('/drafts/:id', (req, res) => {
    const x = loadDraft(req);
    const rev = currentRevision(x);
    if (!rev) return page(req, res, { title: `Draft #${x.id}`, active: 'Drafts', brandId: x.brand_id, body: html`<h1>Draft #${x.id}</h1><div class="card"><p>This post is still being prepared (${x.status}). Refresh in a minute.</p><p><a href="/runs?brand=${x.brand_id}">See progress on the Runs page</a></p></div>` });
    const rank = roleRank(req, x.brand_id);
    page(req, res, {
      title: `Draft #${x.id}`, active: 'Drafts', brandId: x.brand_id, body: V.draftPage(req, {
        draft: x, rev, brand: getBrand(x.brand_id), item: q.get('SELECT * FROM items WHERE id = ?', x.item_id),
        revisions: q.all('SELECT r.rev, r.reason, r.created_at, u.username FROM draft_revisions r LEFT JOIN users u ON u.id = r.created_by WHERE draft_id = ? ORDER BY rev', x.id),
        notifications: notificationsFor(x.id), canEdit: rank >= 2, canReview: rank >= 2,
        hasClip: !!q.get("SELECT 1 FROM item_assets ia JOIN assets a ON a.id = ia.asset_id WHERE ia.item_id = ? AND ia.match_status = 'confirmed' AND a.kind = 'video' AND a.status = 'active' AND a.commercial_ok = 1 AND a.restricted = 0", x.item_id),
        pendingJobs: q.get("SELECT COUNT(*) n FROM jobs WHERE kind = 'regenerate' AND status IN ('pending','running') AND json_extract(payload, '$.draft_id') = ?", x.id).n,
        approvedBy: x.approved_by ? q.get('SELECT username FROM users WHERE id = ?', x.approved_by)?.username : null,
        publishedBy: x.published_by ? q.get('SELECT username FROM users WHERE id = ?', x.published_by)?.username : null,
      }),
    });
  });
  app.get('/drafts/:id/accessibility.txt', (req, res) => {
    const x = loadDraft(req);
    const rev = currentRevision(x);
    if (!rev) return res.sendStatus(404);
    const text = x.format === 'video'
      ? [`Video accessibility notes — draft #${x.id} rev ${x.current_rev}`, '', `On-screen text: ${rev.headline || '(none)'}`, `Audio: ${rev.media.primary?.audio || 'n/a'}`, rev.media.primary?.srt ? 'Captions: see captions.srt' : 'Captions: none (no speech or no approved transcript)', '', rev.review.cut_note || ''].join('\n')
      : rev.alt_text || '';
    res.type('text/plain; charset=utf-8').set('Content-Disposition', `attachment; filename="draft-${x.id}-${x.format === 'video' ? 'accessibility' : 'alt-text'}.txt"`).send(text + '\n');
  });
  app.get(/^\/media\/(\d+)\/(r\d+\/[A-Za-z0-9_.-]+)$/, (req, res) => {
    req.params.id = req.params[0];
    const x = loadDraft(req);
    const base = path.join(brandDir(x.brand_id), 'drafts', String(x.id));
    const file = path.resolve(base, req.params[1]);
    if (!file.startsWith(base + path.sep) || !fs.existsSync(file) || path.basename(file).startsWith('_')) return res.sendStatus(404);
    if (req.query.download) res.attachment(`${getBrand(x.brand_id).slug}-draft-${x.id}-${path.basename(file)}`);
    res.set('Cache-Control', 'private, max-age=60').sendFile(file);
  });
  post('/drafts/:id/edit', (req, res) => {
    const x = loadDraft(req, 'review');
    let r;
    try { r = saveEdit(x.id, { caption: req.body.caption, first_reply: req.body.first_reply, skip_reply: on(req.body.skip_reply), alt_text: req.body.alt_text }, req.user.id); } catch (e) { r = { ok: false, error: e.message }; }
    if (r.error) return back(res, `/drafts/${x.id}`, r.error, true);
    back(res, `/drafts/${x.id}`, r.ok ? 'Saved and re-validated' : `Saved with issues: ${r.check.blocking.map((b) => b.message).join('; ')}`, !r.ok);
  });
  post('/drafts/:id/approve', (req, res) => { const x = loadDraft(req, 'review'); const r = approve(x.id, req.user.id); back(res, `/drafts/${x.id}`, r.ok ? 'Marked Ready' : r.error, !r.ok); });
  post('/drafts/:id/reject', (req, res) => { const x = loadDraft(req, 'review'); const r = reject(x.id, req.user.id, req.body.reason); back(res, `/drafts/${x.id}`, r.ok ? 'Rejected; the item is due again' : r.error, !r.ok); });
  post('/drafts/:id/publish', (req, res) => { const x = loadDraft(req, 'review'); const r = markPublished(x.id, { url: req.body.url, date: req.body.date }, req.user.id); back(res, `/drafts/${x.id}`, r.ok ? 'Marked published manually' : r.error, !r.ok); });
  post('/drafts/:id/regenerate', (req, res) => {
    const x = loadDraft(req, 'review');
    const part = ['caption', 'media', 'angle', 'alternate_video'].includes(req.body.part) ? req.body.part : 'caption';
    if (!['Ready', 'Needs review'].includes(x.status)) return back(res, `/drafts/${x.id}`, `This draft is ${x.status}; only Ready or Needs review drafts can be regenerated.`, true);
    const id = enqueueJob(x.brand_id, 'regenerate', { draft_id: x.id, part, user_id: req.user.id });
    back(res, `/drafts/${x.id}`, `Regenerating ${part} (job ${id}); it does not use a scheduled slot. Refresh in a moment.`);
  });
  post('/drafts/:id/notify', wrap(async (req, res) => {
    const x = loadDraft(req, 'review');
    if (x.status !== 'Ready') return back(res, `/drafts/${x.id}`, 'Only Ready drafts can be sent', true);
    const r = enqueueReadySync(x, req.user.id, { manual: true });
    if (r.id) await dispatchOne(r.id);
    back(res, `/drafts/${x.id}`, r.skipped || 'Notification queued for the current revision', !!r.skipped);
  }));
  post('/notifications/:nid/retry', wrap(async (req, res) => {
    const n = q.get('SELECT * FROM notifications WHERE id = ?', Number(req.params.nid));
    if (!n) return res.sendStatus(404);
    requireBrand(req.user, n.brand_id, 'review');
    manualRetry(n.id, req.user.id);
    await dispatchOne(n.id);
    back(res, n.draft_id ? `/drafts/${n.draft_id}` : '/runs', 'Retry attempted');
  }));

  // Manual "post about this topic" — the user's own points become approved facts for a one-off topic item.
  post('/topic-post', 'multipart', wrap(async (req, res) => {
    const b = requireBrand(req.user, req.body.brand_id, 'edit');
    const title = String(req.body.title || '').trim().slice(0, 120);
    const points = String(req.body.points || '').split(/\n+/).map((l) => l.trim()).filter((l) => l.length >= 3).slice(0, 8);
    if (!title) return back(res, '/drafts?topic=1', 'Give the topic a heading', true);
    let link = String(req.body.link || '').trim() || null;
    if (link && !isApprovedDestination(link, approvedHosts(b))) return back(res, '/drafts?topic=1', 'The link must point to your own website (or an approved link domain in preferences)', true);
    const now = clock.iso();
    const pos = (q.get('SELECT MAX(position) m FROM items WHERE brand_id = ?', b.id)?.m ?? -1) + 1;
    const itemId = Number(q.run(`INSERT INTO items (brand_id, ext_id, name, kind, status, page_url, position, manual_only, created_at, updated_at) VALUES (?, ?, ?, 'topic', 'approved', ?, ?, 1, ?, ?)`,
      b.id, `TOPIC-${Date.now().toString(36).toUpperCase()}`, title, link, pos, now, now).lastInsertRowid);
    for (const p of [title, ...points]) {
      const r = addEvidenceCandidate(b.id, { itemId, claim: p, excerpt: p, scope: 'model', modelRef: title, source: { id: null, url: `manual topic by ${req.user.username}` } });
      if (r.id) q.run("UPDATE evidence SET status = 'approved', approved_at = ?, approved_by = ?, status_note = 'Entered by the user for a manual topic post' WHERE id = ? AND risk = 'low'", now, req.user.id, r.id);
    }
    // Any number of photos/videos (up to 20); each is signature-checked, broken or unsupported files are skipped.
    const skipped = [];
    for (const file of (req.files || []).filter((x) => x.fieldname === 'media').slice(0, 20)) {
      const r = await ingestBuffer(b.id, file.buffer, { filename: file.originalname, origin: 'upload', meta: { commercial_ok: true, audio_authorized: on(req.body.audio_ok), description: title } });
      if (r.asset && r.asset.status === 'active' && ['image', 'video'].includes(r.asset.kind)) setMatch(itemId, r.asset.id, 'confirmed', req.user.id);
      else skipped.push(file.originalname);
    }
    const id = enqueueJob(b.id, 'manual', { item_id: itemId });
    audit(req.user.id, b.id, 'topic.create', title);
    back(res, `/runs?brand=${b.id}`, `Topic post "${title}" queued (job ${id}).${skipped.length ? ` Skipped unsupported or broken file(s): ${skipped.join(', ')}.` : ''} Risky claims in your points are flagged for review rather than published.`);
  }));

  // ---------------- Runs ----------------
  app.get('/runs', (req, res) => {
    const brands = brandsForUser(req.user);
    const ids = req.query.brand ? [requireBrand(req.user, req.query.brand).id] : brands.map((b) => b.id);
    const ph = ids.map(() => '?').join(',') || 'NULL';
    const runs = q.all(`SELECT r.*, b.name brand_name, i.name item_name, jb.slot_key FROM runs r JOIN brands b ON b.id = r.brand_id LEFT JOIN items i ON i.id = r.item_id LEFT JOIN jobs jb ON jb.id = r.job_id
      WHERE r.brand_id IN (${ph}) ${req.query.status ? 'AND r.status = ?' : ''} ORDER BY r.id DESC LIMIT 150`, ...ids, ...(req.query.status ? [req.query.status] : []));
    const jobs = q.all(`SELECT jb.*, b.name brand_name FROM jobs jb JOIN brands b ON b.id = jb.brand_id WHERE jb.brand_id IN (${ph}) ORDER BY jb.id DESC LIMIT 60`, ...ids);
    const up = brands.filter((b) => ids.includes(b.id) && b.status === 'active').flatMap((b) => upcoming(b.id, 1).map((u) => ({ brand: b.name, local: u.local })));
    page(req, res, { title: 'Runs', active: 'Runs', brandId: req.query.brand, body: V.runsList(req, { runs, jobs, upcoming: up }) });
  });
  app.get('/runs/:id', (req, res) => {
    const r = q.get('SELECT * FROM runs WHERE id = ?', Number(req.params.id));
    if (!r) return res.sendStatus(404);
    const b = requireBrand(req.user, r.brand_id);
    page(req, res, { title: `Run #${r.id}`, active: 'Runs', brandId: b.id, body: V.runPage(req, { run: r, brandName: b.name, events: q.all('SELECT * FROM run_events WHERE run_id = ? ORDER BY id', r.id) }) });
  });

  // ---- errors ----
  app.use((err, req, res, _next) => {
    const status = err.status || (err instanceof ForbiddenError ? 403 : 500);
    if (status >= 500) log('error', `${req.method} ${req.path}: ${err.stack || err.message}`);
    const msg = status === 500 ? 'Something went wrong. The error was logged.' : err.message;
    res.status(status).send(layout(req, { title: 'Error', body: html`<h1>${status === 403 ? 'Not allowed' : status === 404 ? 'Not found' : 'Error'}</h1><p>${redact(msg)}</p>`, brands: req.user ? brandsForUser(req.user) : [] }));
  });
  return app;
}

function catalogRows(brandId) {
  return q.all('SELECT * FROM items WHERE brand_id = ? ORDER BY position, id', brandId).map((it) => ({
    ...it, aliases_list: j(it.aliases, []), tags_list: j(it.tags, []),
    ev_total: q.get('SELECT COUNT(*) n FROM evidence WHERE item_id = ?', it.id).n,
    ev_approved: q.get("SELECT COUNT(*) n FROM evidence WHERE item_id = ? AND status = 'approved'", it.id).n,
    media_confirmed: q.get("SELECT COUNT(*) n FROM item_assets WHERE item_id = ? AND match_status = 'confirmed'", it.id).n,
    media_suggested: q.get("SELECT COUNT(*) n FROM item_assets WHERE item_id = ? AND match_status = 'suggested'", it.id).n,
    matches: q.all("SELECT a.*, ia.match_status, ia.match_reason FROM item_assets ia JOIN assets a ON a.id = ia.asset_id WHERE ia.item_id = ? AND ia.match_status <> 'rejected'", it.id),
  }));
}

function attachTranscript(brandId, file) {
  // An .srt uploaded alongside a clip (same base name) becomes that clip's approved transcript.
  const base = file.originalname.replace(/\.srt$/i, '').toLowerCase();
  const clip = q.all("SELECT * FROM assets WHERE brand_id = ? AND kind = 'video'", brandId).find((a) => a.filename.toLowerCase().replace(/\.[^.]+$/, '') === base);
  if (!clip) return `${file.originalname}: no clip with the same name to attach captions to`;
  if (!/-->/.test(file.buffer.toString('utf8'))) return `${file.originalname}: not an SRT file`;
  const p = path.join(brandDir(brandId), 'assets', `${clip.sha256.slice(0, 16)}.srt`);
  fs.writeFileSync(p, file.buffer);
  q.run('UPDATE assets SET transcript_path = ?, has_speech = 1 WHERE id = ?', p, clip.id);
  return `${file.originalname}: attached as transcript for ${clip.filename}`;
}

export { classifyClaim, extractPage };
