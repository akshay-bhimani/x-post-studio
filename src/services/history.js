// X history: read-only API sync with pagination & rate-limit handling, CSV/JSON/manual imports, coverage.
import { parse as parseCsv } from 'csv-parse/sync';
import { q, j, tx } from '../db.js';
import { config } from '../config.js';
import { clock, log, redact } from '../lib/util.js';
import { safeFetch } from '../lib/safeurl.js';
import { getSecret, getBrand } from './brands.js';

const METRIC_KEYS = ['impressions', 'likes', 'replies', 'reposts', 'quotes', 'bookmarks', 'clicks', 'engagements'];

function num(v) {
  if (v === undefined || v === null || String(v).trim() === '') return undefined; // missing ≠ zero
  const n = Number(String(v).replace(/,/g, ''));
  return Number.isFinite(n) ? n : undefined;
}

function postIdFromUrl(url) { return String(url || '').match(/status(?:es)?\/(\d+)/)?.[1] || null; }

export function upsertPost(brandId, p) {
  const postId = String(p.post_id || postIdFromUrl(p.url) || '').trim();
  if (!postId) return false;
  const metrics = {};
  for (const k of METRIC_KEYS) { const v = num(p.metrics?.[k]); if (v !== undefined) metrics[k] = v; }
  const existing = q.get('SELECT * FROM history_posts WHERE brand_id = ? AND post_id = ?', brandId, postId);
  if (existing) {
    const merged = { ...j(existing.metrics, {}), ...metrics };
    q.run('UPDATE history_posts SET text = CASE WHEN ? <> \'\' THEN ? ELSE text END, url = COALESCE(?, url), posted_at = COALESCE(?, posted_at), metrics = ? WHERE id = ?',
      p.text || '', p.text || '', p.url || null, p.posted_at || null, JSON.stringify(merged), existing.id);
    return false;
  }
  q.run(`INSERT INTO history_posts (brand_id, post_id, text, url, posted_at, source, draft_id, item_id, angle, media_hashes, metrics, imported_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, brandId, postId, p.text || '', p.url || null, p.posted_at ? new Date(p.posted_at).toISOString() : null,
  p.source, p.draft_id || null, p.item_id || null, p.angle || null, JSON.stringify(p.media_hashes || []), JSON.stringify(metrics), clock.iso());
  return true;
}

function recordSync(brandId, source, status, added, error) {
  const cov = q.get('SELECT MIN(posted_at) s, MAX(posted_at) e FROM history_posts WHERE brand_id = ?', brandId);
  q.run('INSERT INTO history_syncs (brand_id, source, started_at, finished_at, status, posts_added, coverage_start, coverage_end, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    brandId, source, clock.iso(), clock.iso(), status, added, cov?.s, cov?.e, error ? redact(error).slice(0, 500) : null);
}

export function importCsv(brandId, text) {
  const rows = parseCsv(String(text), { columns: (h) => h.map((c) => c.trim().toLowerCase()), skip_empty_lines: true, relax_column_count: true, bom: true });
  let added = 0; const errors = [];
  tx(() => {
    rows.forEach((r, i) => {
      const rec = {
        post_id: r.post_id || r.id || r['tweet id'] || r.tweet_id, url: r.url || r.permalink || r['tweet permalink'],
        text: r.text || r.caption || r['tweet text'], posted_at: r.posted_at || r.created_at || r.date || r.time, source: 'csv',
        metrics: { impressions: r.impressions, likes: r.likes, replies: r.replies, reposts: r.reposts || r.retweets, quotes: r.quotes, bookmarks: r.bookmarks, clicks: r.clicks || r['url clicks'], engagements: r.engagements },
      };
      if (rec.posted_at && Number.isNaN(Date.parse(rec.posted_at))) { errors.push(`row ${i + 2}: unreadable date`); rec.posted_at = null; }
      if (!(rec.post_id || postIdFromUrl(rec.url))) { errors.push(`row ${i + 2}: no post ID or status URL`); return; }
      if (upsertPost(brandId, rec)) added++;
    });
  });
  recordSync(brandId, 'csv', errors.length ? 'partial' : 'ok', added, errors.slice(0, 5).join('; '));
  return { added, errors };
}

export function importJson(brandId, text) {
  let data = JSON.parse(String(text));
  if (data.data && Array.isArray(data.data)) data = data.data;
  if (!Array.isArray(data)) data = [data];
  let added = 0;
  tx(() => {
    for (const r0 of data) {
      const r = r0.tweet || r0;
      const pm = r.public_metrics || {};
      if (upsertPost(brandId, {
        post_id: r.id || r.id_str || r.post_id, url: r.url, text: r.text || r.full_text || '', posted_at: r.created_at || r.posted_at, source: 'json',
        metrics: { impressions: pm.impression_count ?? r.impressions, likes: pm.like_count ?? r.favorite_count ?? r.likes, replies: pm.reply_count ?? r.replies, reposts: pm.retweet_count ?? r.retweet_count ?? r.reposts, quotes: pm.quote_count, bookmarks: pm.bookmark_count, clicks: r.non_public_metrics?.url_link_clicks ?? r.clicks },
      })) added++;
    }
  });
  recordSync(brandId, 'json', 'ok', added);
  return { added };
}

/** Manual paste: one post per block "URL | YYYY-MM-DD | caption" (caption may continue on following lines). */
export function importManual(brandId, text) {
  let added = 0; const errors = [];
  const blocks = String(text).split(/\n\s*\n|\n(?=https?:\/\/)/).map((b) => b.trim()).filter(Boolean);
  tx(() => {
    for (const b of blocks) {
      const [url, date, ...rest] = b.split('|').map((s) => s.trim());
      const id = postIdFromUrl(url);
      if (!id) { errors.push(`Could not find a post ID in "${url.slice(0, 60)}"`); continue; }
      if (upsertPost(brandId, { post_id: id, url, posted_at: date && !Number.isNaN(Date.parse(date)) ? date : null, text: rest.join(' | '), source: 'manual' })) added++;
    }
  });
  recordSync(brandId, 'manual', errors.length ? 'partial' : 'ok', added, errors.join('; '));
  return { added, errors };
}

/** Read-only X API v2 sync (bearer token). Never writes to X. */
export async function syncFromXApi(brandId, { maxPages = 5 } = {}) {
  const brand = getBrand(brandId);
  const token = getSecret(brandId, 'x_bearer');
  const handle = String(brand.x_handle || '').replace(/^@/, '').replace(/^https?:\/\/(www\.)?(x|twitter)\.com\//i, '').split(/[/?]/)[0];
  if (!token || !brand.options.x_api_enabled) { recordSync(brandId, 'api', 'skipped', 0, 'X API access not configured; using imported/cached history'); return { status: 'skipped' }; }
  if (!/^[A-Za-z0-9_]{1,15}$/.test(handle)) { recordSync(brandId, 'api', 'error', 0, 'Invalid X handle'); return { status: 'error', error: 'Invalid X handle' }; }
  const headers = { authorization: `Bearer ${token}` };
  const base = config.xApiBase.replace(/\/$/, '');
  let added = 0;
  try {
    const u = await safeFetch(`${base}/2/users/by/username/${handle}`, { headers, allowHttp: base.startsWith('http://') });
    if (u.status === 429) throw Object.assign(new Error('rate limited'), { code: 'RATE' , reset: u.headers.get('x-rate-limit-reset') });
    if (!u.ok) throw new Error(`user lookup HTTP ${u.status}`);
    const userId = u.json().data?.id;
    const newest = q.get("SELECT post_id FROM history_posts WHERE brand_id = ? AND source = 'api' ORDER BY CAST(post_id AS INTEGER) DESC LIMIT 1", brandId)?.post_id;
    let token2 = null; let fieldsParam = 'tweet.fields';
    for (let page = 0; page < maxPages; page++) {
      const params = new URLSearchParams({ max_results: '100', exclude: 'retweets,replies', [fieldsParam]: 'created_at,public_metrics' });
      if (token2) params.set('pagination_token', token2);
      if (newest && !token2) params.set('since_id', newest);
      const r = await safeFetch(`${base}/2/users/${userId}/tweets?${params}`, { headers, allowHttp: base.startsWith('http://') });
      if (r.status === 400 && fieldsParam === 'tweet.fields' && /field/i.test(r.text())) { fieldsParam = 'post.fields'; page--; continue; }
      if (r.status === 429) throw Object.assign(new Error('rate limited'), { code: 'RATE', reset: r.headers.get('x-rate-limit-reset') });
      if (!r.ok) throw new Error(`timeline HTTP ${r.status}`);
      const body = r.json();
      tx(() => {
        for (const t of body.data || []) {
          const pm = t.public_metrics || {};
          if (upsertPost(brandId, { post_id: t.id, text: t.text, posted_at: t.created_at, url: `https://x.com/${handle}/status/${t.id}`, source: 'api',
            metrics: { impressions: pm.impression_count, likes: pm.like_count, replies: pm.reply_count, reposts: pm.retweet_count ?? pm.repost_count, quotes: pm.quote_count, bookmarks: pm.bookmark_count } })) added++;
        }
      });
      token2 = body.meta?.next_token;
      if (!token2) break;
    }
    recordSync(brandId, 'api', 'ok', added);
    return { status: 'ok', added };
  } catch (e) {
    const status = e.code === 'RATE' ? 'rate_limited' : 'error';
    const msg = e.code === 'RATE' ? `Rate limited until ${e.reset ? new Date(Number(e.reset) * 1000).toISOString() : 'reset'}; using cached history` : e.message;
    recordSync(brandId, 'api', added ? 'partial' : status, added, msg);
    log('warn', `history sync brand=${brandId}: ${msg}`);
    return { status, added, error: msg };
  }
}

/** Coverage summary shown in Setup, Drafts and notifications. */
export function coverage(brandId) {
  const rows = q.all('SELECT posted_at, source FROM history_posts WHERE brand_id = ? AND posted_at IS NOT NULL ORDER BY posted_at', brandId);
  const total = q.get('SELECT COUNT(*) n FROM history_posts WHERE brand_id = ?', brandId).n;
  const bySource = Object.fromEntries(q.all('SELECT source, COUNT(*) n FROM history_posts WHERE brand_id = ? GROUP BY source', brandId).map((r) => [r.source, r.n]));
  const lastSync = q.get("SELECT * FROM history_syncs WHERE brand_id = ? AND status IN ('ok','partial') ORDER BY id DESC LIMIT 1", brandId);
  const lastAttempt = q.get('SELECT * FROM history_syncs WHERE brand_id = ? ORDER BY id DESC LIMIT 1', brandId);
  const gaps = [];
  for (let i = 1; i < rows.length; i++) {
    const d = (Date.parse(rows[i].posted_at) - Date.parse(rows[i - 1].posted_at)) / 86400000;
    if (d > 30) gaps.push({ from: rows[i - 1].posted_at.slice(0, 10), to: rows[i].posted_at.slice(0, 10), days: Math.round(d) });
  }
  const brand = getBrand(brandId);
  let confidence = 'normal'; const notes = [];
  if (total === 0) { confidence = 'none'; notes.push('No X history on file: duplicate checks cover only drafts prepared here.'); }
  else if (!bySource.api) { confidence = 'reduced'; notes.push('History comes from imports/manual records only; posts made outside these records are not checked.'); }
  if (lastAttempt && ['rate_limited', 'error'].includes(lastAttempt.status)) { confidence = total ? 'reduced' : 'none'; notes.push(`Last X API sync ${lastAttempt.status.replace('_', ' ')} (${lastAttempt.error || ''}); cached history used.`); }
  if (bySource.api) notes.push('X API timelines return at most the ~3,200 most recent posts.');
  if (gaps.length) notes.push(`${gaps.length} gap(s) longer than 30 days in the covered period.`);
  return {
    total, bySource, start: rows[0]?.posted_at || null, end: rows.at(-1)?.posted_at || null, gaps, confidence, notes,
    lastSuccess: lastSync?.finished_at || null,
    needsHistoryCheck: total === 0 && !brand.options.draft_with_zero_history,
  };
}
