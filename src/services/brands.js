// Brands, permissions, secrets, schedules and activation readiness.
import fs from 'node:fs';
import { q, j, tx } from '../db.js';
import { brandDir, config } from '../config.js';
import { clock, encryptSecret, decryptSecret, maskHint, registerSecret, slugify } from '../lib/util.js';
import { validateSchedule, nextSlots } from '../lib/schedule.js';
import { validateUrlShape } from '../lib/safeurl.js';

export const DEFAULT_PREFS = {
  content_pillars: [], prohibited_terms: [], prohibited_topics: [], approved_hashtags: [], max_hashtags: 2,
  product_priority: [], product_exclusions: [], market_sensitivity: '', blackout_dates: [],
  format_preferences: ['image', 'video', 'gif'], caption_style: 'standard', use_utm: false,
  utm_campaign: '', link_preference: 'item_page', approved_link_hosts: [], asset_restrictions: '', allowed_mentions: [],
  festival_include: [], festival_exclude: [], festival_lead_days: 1,
};
export const DEFAULT_OPTIONS = {
  allow_text_signature: false, limited_history_ack: false, draft_with_zero_history: false,
  rotation_exceptions: false, manual_runs_count_for_rotation: false, require_approval: false,
  notify_failures: false, minimize_chat_content: false, allow_generated_backgrounds: false,
  x_api_enabled: false, include_claude_link: false, retention_days: null,
  // One-time-setup defaults: pairs after each single round, festival posts, own-site facts & images used directly.
  combo_posts: true, festival_posts: true, auto_approve_site_facts: true, use_site_images: true, video_from_photos: true,
};

export function audit(userId, brandId, action, target, detail) {
  q.run('INSERT INTO audit_log (ts, user_id, brand_id, action, target, detail) VALUES (?, ?, ?, ?, ?, ?)',
    clock.iso(), userId ?? null, brandId ?? null, action, target ?? null, detail ? JSON.stringify(detail) : null);
}

export function hydrate(b) {
  if (!b) return null;
  return { ...b, profile: j(b.profile, {}), prefs: { ...DEFAULT_PREFS, ...j(b.prefs, {}) }, options: { ...DEFAULT_OPTIONS, ...j(b.options, {}) } };
}

export function getBrand(id) { return hydrate(q.get('SELECT * FROM brands WHERE id = ?', Number(id))); }

// ---- Tenant permissions: every read/edit/preview/download goes through these ----
export function brandsForUser(user) {
  if (user.is_admin) return q.all('SELECT * FROM brands ORDER BY name').map(hydrate);
  return q.all('SELECT b.* FROM brands b JOIN user_brands ub ON ub.brand_id = b.id WHERE ub.user_id = ? ORDER BY b.name', user.id).map(hydrate);
}
export function roleFor(user, brandId) {
  if (!user) return null;
  if (user.is_admin) return 'admin';
  return q.get('SELECT role FROM user_brands WHERE user_id = ? AND brand_id = ?', user.id, Number(brandId))?.role || null;
}
export class ForbiddenError extends Error { constructor() { super('You do not have access to this brand.'); this.status = 403; } }
export function requireBrand(user, brandId, need = 'view') {
  const role = roleFor(user, brandId);
  const rank = { viewer: 1, reviewer: 2, editor: 3, admin: 4 };
  const needRank = { view: 1, review: 2, edit: 3 }[need] || 1;
  if (!role || rank[role] < needRank) throw new ForbiddenError();
  const b = getBrand(brandId);
  if (!b) throw new ForbiddenError();
  return b;
}

export function createBrand({ name, userId, isDemo = false }) {
  const now = clock.iso();
  let slug = slugify(name);
  let i = 1;
  while (q.get('SELECT 1 FROM brands WHERE slug = ?', slug)) slug = `${slugify(name)}-${++i}`;
  const r = q.run('INSERT INTO brands (name, slug, is_demo, status, profile, prefs, options, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    name, slug, isDemo ? 1 : 0, 'setup', JSON.stringify({ name }), JSON.stringify(DEFAULT_PREFS), JSON.stringify(DEFAULT_OPTIONS), now, now);
  const id = Number(r.lastInsertRowid);
  if (userId) q.run('INSERT OR IGNORE INTO user_brands (user_id, brand_id, role) VALUES (?, ?, ?)', userId, id, 'editor');
  fs.mkdirSync(brandDir(id), { recursive: true });
  audit(userId, id, 'brand.create', name);
  return getBrand(id);
}

export function updateBrandJson(brandId, field, patch, userId) {
  if (!['profile', 'prefs', 'options'].includes(field)) throw new Error('bad field');
  const b = getBrand(brandId);
  const merged = { ...b[field], ...patch };
  q.run(`UPDATE brands SET ${field} = ?, updated_at = ? WHERE id = ?`, JSON.stringify(merged), clock.iso(), brandId);
  if (field === 'profile' && patch.name) q.run('UPDATE brands SET name = ? WHERE id = ?', patch.name, brandId);
  audit(userId, brandId, `brand.${field}.update`, null, Object.keys(patch));
  return getBrand(brandId);
}

// ---- Secrets (encrypted at rest, never rendered back) ----
export function setSecret(brandId, kind, value) {
  if (!value) { q.run('DELETE FROM brand_secrets WHERE brand_id = ? AND kind = ?', brandId, kind); return; }
  registerSecret(value);
  q.run(`INSERT INTO brand_secrets (brand_id, kind, ciphertext, hint, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(brand_id, kind) DO UPDATE SET ciphertext = excluded.ciphertext, hint = excluded.hint, updated_at = excluded.updated_at`,
  brandId, kind, encryptSecret(value), maskHint(value), clock.iso());
}
export function getSecret(brandId, kind) {
  const r = q.get('SELECT ciphertext FROM brand_secrets WHERE brand_id = ? AND kind = ?', brandId, kind);
  if (!r) return null;
  const v = decryptSecret(r.ciphertext);
  registerSecret(v);
  return v;
}
export function secretHint(brandId, kind) {
  return q.get('SELECT hint, updated_at FROM brand_secrets WHERE brand_id = ? AND kind = ?', brandId, kind) || null;
}

export function validateWebhookUrl(url) {
  const u = validateUrlShape(url, { allowHttp: config.chatAllowedHosts.some((h) => /^(127\.|localhost)/.test(h)), allowedHosts: config.chatAllowedHosts });
  if (u.hostname === 'chat.googleapis.com' && !/^\/v1\/spaces\/[^/]+\/messages$/.test(u.pathname)) throw new Error('Google Chat webhook URLs look like https://chat.googleapis.com/v1/spaces/…/messages?key=…&token=…');
  return u;
}

// ---- Schedules ----
export function currentSchedule(brandId) {
  return q.get('SELECT * FROM schedules WHERE brand_id = ? ORDER BY version DESC LIMIT 1', brandId) || null;
}
export function saveSchedule(brandId, s, userId) {
  const errors = validateSchedule(s);
  if (errors.length) return { errors };
  const cur = currentSchedule(brandId);
  const same = cur && cur.interval_days === Number(s.interval_days) && cur.local_time === s.local_time && cur.timezone === s.timezone && cur.start_date === s.start_date;
  if (same) return { schedule: cur, errors: [] };
  const version = (cur?.version || 0) + 1;
  q.run('INSERT INTO schedules (brand_id, version, interval_days, local_time, timezone, start_date, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    brandId, version, Number(s.interval_days), s.local_time, s.timezone, s.start_date, clock.iso());
  // Pending scheduled jobs from older versions are cancelled; new slots are computed from the new version.
  q.run("UPDATE jobs SET status = 'cancelled', last_error = 'Schedule changed' WHERE brand_id = ? AND kind = 'scheduled' AND status = 'pending' AND schedule_version < ?", brandId, version);
  audit(userId, brandId, 'schedule.save', `v${version}`, s);
  return { schedule: currentSchedule(brandId), errors: [] };
}
export function upcoming(brandId, count = 3) {
  const s = currentSchedule(brandId);
  return s ? nextSlots(s, clock.now(), count) : [];
}

// ---- Readiness / activation gate ----
export function readiness(brandId) {
  const b = getBrand(brandId);
  const p = b.profile;
  const items = q.all("SELECT * FROM items WHERE brand_id = ? AND status = 'approved' AND excluded = 0", brandId);
  const itemsWithEvidence = items.filter((it) => q.get("SELECT 1 FROM evidence WHERE item_id = ? AND status = 'approved'", it.id));
  const itemsWithMedia = itemsWithEvidence.filter((it) => q.get(`SELECT 1 FROM item_assets ia JOIN assets a ON a.id = ia.asset_id
     WHERE ia.item_id = ? AND ia.match_status = 'confirmed' AND a.status = 'active' AND a.commercial_ok = 1 AND a.restricted = 0`, it.id));
  const logo = q.get("SELECT 1 FROM assets WHERE brand_id = ? AND kind = 'logo' AND status = 'active' AND restricted = 0", brandId);
  const historyCount = q.get('SELECT COUNT(*) n FROM history_posts WHERE brand_id = ?', brandId).n;
  const sched = currentSchedule(brandId);
  const style = q.get("SELECT 1 FROM stylesheets WHERE brand_id = ? AND status = 'approved'", brandId);
  const checks = [
    { key: 'identity', label: 'Brand details (name, industry, customers, tone, language)', ok: !!(p.name && p.industry && p.audience && p.voice && p.language), required: true },
    { key: 'catalog', label: 'At least one product or service', ok: items.length > 0, required: true, detail: `${items.length} approved` },
    { key: 'evidence_media', label: 'At least one product with a fact and a photo', ok: itemsWithMedia.length > 0, required: true, detail: `${itemsWithMedia.length} item(s) ready` },
    { key: 'history', label: 'Past X posts added, or "start anyway" ticked', ok: historyCount > 0 || b.options.limited_history_ack, required: true, detail: `${historyCount} posts` },
    { key: 'schedule', label: 'How often to post', ok: !!sched, required: true },
    { key: 'logo', label: 'Logo uploaded (or brand name as text)', ok: !!logo || b.options.allow_text_signature, required: true, detail: logo ? 'uploaded' : (b.options.allow_text_signature ? 'text signature enabled' : 'missing') },
    { key: 'stylesheet', label: 'Design style approved', ok: !!style, required: false, detail: style ? 'approved' : 'a suggested style is used until you approve one' },
    { key: 'website', label: 'Website added', ok: !!q.get("SELECT 1 FROM sources WHERE brand_id = ? AND enabled = 1", brandId), required: false },
    { key: 'webhook', label: 'Google Chat notifications', ok: !!secretHint(brandId, 'chat_webhook'), required: false, detail: 'posts always stay available in the app' },
  ];
  return { brand: b, checks, canActivate: checks.filter((c) => c.required).every((c) => c.ok) };
}

export function setStatus(brandId, status, userId) {
  if (status === 'active') {
    const r = readiness(brandId);
    if (!r.canActivate) return { ok: false, error: 'Complete the required setup items before activating the schedule.' };
  }
  q.run('UPDATE brands SET status = ?, updated_at = ? WHERE id = ?', status, clock.iso(), brandId);
  audit(userId, brandId, `brand.${status}`);
  return { ok: true };
}

export function deleteBrand(brandId, userId) {
  tx(() => q.run('DELETE FROM brands WHERE id = ?', brandId));
  fs.rmSync(brandDir(brandId), { recursive: true, force: true });
  audit(userId, null, 'brand.delete', String(brandId));
}

export function approvedHosts(brand) {
  const hosts = new Set((brand.prefs.approved_link_hosts || []).map((h) => h.toLowerCase()));
  if (brand.profile.website) { try { hosts.add(new URL(brand.profile.website).hostname.replace(/^www\./, '')); } catch { /* ignore */ } }
  return [...hosts];
}
