// Google Chat notifications via a durable outbox. One Ready notification per package (dedupe key);
// later revisions only on explicit user request. Ambiguous timeouts are marked "uncertain" and are NOT
// auto-resent (incoming webhooks have no documented idempotency key); a reviewer can retry manually.
import { DateTime } from 'luxon';
import { q, j, tx } from '../db.js';
import { config } from '../config.js';
import { clock, sha256, redact, log, truncate } from '../lib/util.js';
import { safeFetch, validateUrlShape } from '../lib/safeurl.js';
import { getSecret, getBrand } from './brands.js';
import { coverage } from './history.js';
import { ANGLE_LABELS } from './planner.js';

export function draftLink(draftId) {
  const base = (config.publicBaseUrl || `http://${config.host}:${config.port}`).replace(/\/$/, '');
  return `${base}/drafts/${draftId}`;
}

/** Optional Claude session-link integration. Only a link RETURNED by the configured integration is used. */
export async function claudeLink(brand, draft) {
  if (!brand.options.include_claude_link || !config.claudeLinkEndpoint) return null;
  try {
    const r = await safeFetch(config.claudeLinkEndpoint, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ draft_id: draft.id, brand_id: brand.id }), timeoutMs: 8000,
    });
    if (!r.ok) return null;
    const url = r.json()?.url;
    if (typeof url !== 'string') return null;
    const u = validateUrlShape(url, { allowHttp: false, allowedHosts: config.claudeLinkAllowedHosts });
    if (!/^\/code\/(session_|cse_)[A-Za-z0-9_-]+\/?$/.test(u.pathname)) return null;
    return u.toString();
  } catch (e) {
    log('warn', `claude link integration failed: ${e.message}`);
    return null;
  }
}

export function buildReadyPayload({ brand, draft, rev, item, claude = null }) {
  const cov = coverage(brand.id);
  const link = draftLink(draft.id);
  const minimal = brand.options.minimize_chat_content;
  // Post date: the scheduled slot's local date, otherwise today in the brand's timezone.
  const tz = brand.profile.timezone || 'UTC';
  const dateLabel = (draft.slot_key ? DateTime.fromISO(draft.slot_key, { zone: tz }) : DateTime.fromJSDate(clock.now(), { zone: tz })).toFormat('ccc, d LLL yyyy');
  const extras = j(draft.extra_item_ids, []).map((id) => q.get('SELECT name FROM items WHERE id = ?', id)?.name).filter(Boolean);
  const typeLabel = { single: 'Product/service post', combo: 'Combo post', festival: 'Festival post', topic: 'Topic post' }[draft.post_type || 'single'] || 'Post';
  const title = draft.title || rev.headline || item?.name || 'New post';
  const lines = [
    `*📅 ${dateLabel} · ${brand.name}*`,
    `*${title}*`,
    `${typeLabel} · ${[item?.name, ...extras].filter(Boolean).join(' + ') || brand.name} · ${draft.format.toUpperCase()}${draft.angle && draft.post_type !== 'festival' ? ` · ${ANGLE_LABELS[draft.angle] || draft.angle}` : ''}`,
  ];
  if (!minimal) {
    lines.push('', '*Caption*', '```' + rev.caption + '```');
    if (!rev.skip_reply && rev.first_reply) lines.push('*First reply*', '```' + rev.first_reply + '```');
  } else lines.push('', 'Caption and first reply are in the preview (minimized notification).');
  if (cov.confidence !== 'normal') lines.push(`_History coverage: ${cov.confidence}. ${truncate(cov.notes[0] || '', 160)}_`);
  lines.push('', `<${link}|Open preview & downloads>`);
  if (claude) lines.push(`<${claude}|Claude session>`);
  return { text: lines.join('\n') };
}

function backoff(attempt) { return Math.min(60 * 60, 30 * 2 ** (attempt - 1)); } // 30s, 60s, 120s … max 1h

export function enqueue({ brandId, draftId = null, runId = null, rev = null, kind, payload, manual = false, userId = null }) {
  const webhook = getSecret(brandId, 'chat_webhook');
  if (!webhook) return { skipped: 'No Google Chat webhook configured' };
  const dest = sha256(webhook).slice(0, 16);
  const key = manual ? `${kind}:${draftId || runId}:${dest}:manual:${Date.now()}` : `${kind}:${draftId || runId}:${dest}`;
  const r = q.run(`INSERT OR IGNORE INTO notifications (brand_id, draft_id, run_id, rev, kind, dedupe_key, destination_hash, payload, status, next_attempt_at, requested_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`, brandId, draftId, runId, rev, kind, key, dest, JSON.stringify(payload), clock.iso(), userId, clock.iso());
  return r.changes ? { id: Number(r.lastInsertRowid) } : { duplicate: true };
}

/** Deliver due notifications. Safe to call from several workers: each row is claimed atomically. */
export async function dispatchDue(limit = 10) {
  // A row left in 'sending' by a crashed worker may or may not have been delivered: mark it uncertain (manual retry).
  q.run("UPDATE notifications SET status = 'uncertain', last_error = 'Worker stopped while sending; check Chat and use Retry if it did not arrive' WHERE status = 'sending' AND next_attempt_at < ?", new Date(clock.now().getTime() - 10 * 60000).toISOString());
  const due = q.all("SELECT id FROM notifications WHERE status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?) ORDER BY id LIMIT ?", clock.iso(), limit);
  const results = [];
  for (const { id } of due) {
    const claimed = q.run("UPDATE notifications SET status = 'sending', attempts = attempts + 1, next_attempt_at = ? WHERE id = ? AND status = 'pending'", clock.iso(), id);
    if (!claimed.changes) continue;
    results.push(await deliver(q.get('SELECT * FROM notifications WHERE id = ?', id)));
  }
  return results;
}

/** Deliver one specific notification now (used by "Send test" and manual retries). */
export async function dispatchOne(id) {
  const claimed = q.run("UPDATE notifications SET status = 'sending', attempts = attempts + 1, next_attempt_at = ? WHERE id = ? AND status = 'pending'", clock.iso(), id);
  if (!claimed.changes) return { id, status: q.get('SELECT status FROM notifications WHERE id = ?', id)?.status };
  return deliver(q.get('SELECT * FROM notifications WHERE id = ?', id));
}

async function deliver(n) {
  const webhook = getSecret(n.brand_id, 'chat_webhook');
  const fail = (status, error, retry) => {
    const next = retry && n.attempts < config.chatMaxAttempts ? new Date(clock.now().getTime() + backoff(n.attempts) * 1000).toISOString() : null;
    q.run('UPDATE notifications SET status = ?, last_error = ?, next_attempt_at = ? WHERE id = ?', next ? 'pending' : status, redact(error).slice(0, 300), next, n.id);
    return { id: n.id, status: next ? 'retrying' : status, error: redact(error) };
  };
  if (!webhook || sha256(webhook).slice(0, 16) !== n.destination_hash) return fail('failed', 'Destination changed or removed since the notification was queued', false);
  if (n.kind === 'ready' && n.draft_id) {
    // The optional Claude link is resolved at send time and only added if the integration returned a real link.
    const brand = getBrand(n.brand_id);
    const claude = await claudeLink(brand, { id: n.draft_id });
    if (claude) {
      const body = JSON.parse(n.payload);
      if (!body.text.includes(claude)) { body.text += `
<${claude}|Claude session>`; n.payload = JSON.stringify(body); q.run('UPDATE notifications SET payload = ? WHERE id = ?', n.payload, n.id); }
    }
  }
  let u;
  try { u = validateUrlShape(webhook, { allowHttp: config.chatAllowedHosts.some((h) => /^(127\.|localhost)/.test(h)), allowedHosts: config.chatAllowedHosts }); } catch (e) { return fail('failed', e.message, false); }
  try {
    const r = await safeFetch(u.toString(), {
      method: 'POST', headers: { 'content-type': 'application/json; charset=UTF-8' }, body: n.payload, timeoutMs: config.chatTimeoutMs,
      allowedHosts: config.chatAllowedHosts, allowHttp: u.protocol === 'http:', maxRedirects: 0,
    });
    if (r.ok) {
      q.run("UPDATE notifications SET status = 'sent', sent_at = ?, last_error = NULL, next_attempt_at = NULL WHERE id = ?", clock.iso(), n.id);
      return { id: n.id, status: 'sent' };
    }
    const retry = r.status === 429 || r.status >= 500;
    return fail('failed', `HTTP ${r.status}`, retry);
  } catch (e) {
    // A timeout may have happened after Chat accepted the message: mark uncertain, never auto-resend.
    if (e.code === 'TIMEOUT') {
      q.run("UPDATE notifications SET status = 'uncertain', last_error = ?, next_attempt_at = NULL WHERE id = ?", 'Timed out waiting for Google Chat; the message may or may not have been posted. Use Retry if it did not arrive.', n.id);
      return { id: n.id, status: 'uncertain' };
    }
    // Connection refused / DNS failures happen before delivery → safe to retry with backoff.
    return fail('failed', e.message, true);
  }
}

export function manualRetry(notificationId, userId) {
  const n = q.get('SELECT * FROM notifications WHERE id = ?', notificationId);
  if (!n || !['failed', 'uncertain'].includes(n.status)) return false;
  q.run("UPDATE notifications SET status = 'pending', next_attempt_at = ?, requested_by = ?, last_error = 'Manual retry requested' WHERE id = ?", clock.iso(), userId, notificationId);
  return true;
}

export async function sendTest(brandId, userId) {
  const brand = getBrand(brandId);
  const tz = brand.profile.timezone || 'UTC';
  const date = DateTime.fromJSDate(clock.now(), { zone: tz }).toFormat('ccc, d LLL yyyy');
  const text = [
    `*📅 ${date} · ${brand.name}*`,
    '*Test message — X Post Studio is connected*',
    'This is how each Ready post will arrive: date and brand, then the post heading, the post type, the caption and first reply to copy, and a link to the preview & downloads.',
    `Draft links will point to: ${config.publicBaseUrl || '(set PUBLIC_BASE_URL)'}`,
  ].join('\n');
  const r = enqueue({ brandId, kind: 'test', manual: true, userId, payload: { text } });
  if (r.skipped) return { ok: false, error: r.skipped };
  const res = await dispatchOne(r.id);
  return { ok: res?.status === 'sent', status: res?.status, error: res?.error };
}

/** Synchronous so it can run inside the transaction that marks the draft Ready (durable outbox). */
export function enqueueReadySync(draft, userId = null, { manual = false } = {}) {
  const brand = getBrand(draft.brand_id);
  const rev = q.get('SELECT * FROM draft_revisions WHERE draft_id = ? AND rev = ?', draft.id, draft.current_rev);
  const item = q.get('SELECT * FROM items WHERE id = ?', draft.item_id);
  return enqueue({ brandId: brand.id, draftId: draft.id, rev: draft.current_rev, kind: 'ready', manual, userId, payload: buildReadyPayload({ brand, draft, rev, item }) });
}

export function enqueueFailure(run) {
  const brand = getBrand(run.brand_id);
  if (!brand.options.notify_failures) return { skipped: 'Failure notifications not enabled' };
  const base = (config.publicBaseUrl || `http://${config.host}:${config.port}`).replace(/\/$/, '');
  return enqueue({ brandId: brand.id, runId: run.id, kind: 'failure', payload: { text: `*Run ${run.status.toLowerCase()} — ${brand.name}* (not a Ready draft)\n${truncate(redact(run.error || run.summary || ''), 300)}\n<${base}/runs/${run.id}|Open run details>` } });
}

export function notificationsFor(draftId) {
  return q.all('SELECT id, kind, rev, status, attempts, last_error, created_at, sent_at FROM notifications WHERE draft_id = ? ORDER BY id', draftId);
}

export { j, tx };
