// Durable job queue + scheduler.
// * Scheduled jobs are keyed UNIQUE(brand, schedule_version, slot_key); overlapping workers cannot double-insert.
// * Claims use an atomic UPDATE with a lease; expired leases are reclaimable (crash recovery).
// * After downtime, missed slots are coalesced: only the newest due slot runs, older ones are recorded as 'missed'.
import os from 'node:os';
import { q, j, tx } from '../db.js';
import { config } from '../config.js';
import { clock, log, redact } from '../lib/util.js';
import { slotAt, lastDueIndex } from '../lib/schedule.js';
import { getBrand, currentSchedule } from './brands.js';
import { generateDraft, regenerate, createRun, event, enqueueFailure } from './pipeline.js';
import { dispatchDue } from './notify.js';
import { expireReservations } from './rotation.js';

export const workerId = () => `${os.hostname()}:${process.pid}`;

export function enqueueJob(brandId, kind, payload = {}) {
  const r = q.run('INSERT INTO jobs (brand_id, kind, payload, status, created_at, not_before) VALUES (?, ?, ?, ?, ?, ?)', brandId, kind, JSON.stringify(payload), 'pending', clock.iso(), clock.iso());
  return Number(r.lastInsertRowid);
}

/** Create jobs for due slots of active brands. Returns the number of newly scheduled jobs. */
export function scheduleDue(now = clock.now()) {
  let created = 0;
  for (const b of q.all("SELECT id, options FROM brands WHERE status = 'active'")) {
    const s = currentSchedule(b.id);
    if (!s) continue;
    const opts = j(b.options, {});
    const due = lastDueIndex(s, now);
    if (due < 0) continue;
    // Lower bound: slots before this schedule version existed (or before the last resume) are never "missed".
    const floor = [s.created_at, opts.resumed_at].filter(Boolean).sort().at(-1);
    const lastJob = q.get("SELECT slot_key FROM jobs WHERE brand_id = ? AND kind = 'scheduled' AND schedule_version = ? ORDER BY slot_key DESC LIMIT 1", b.id, s.version);
    const candidates = [];
    for (let n = due; n >= 0 && candidates.length < 60; n--) {
      const slot = slotAt(s, n);
      if (lastJob && slot.key <= lastJob.slot_key) break;
      // A schedule edit (new version) must not produce a second scheduled post for a day that already has one.
      if (q.get("SELECT 1 FROM jobs WHERE brand_id = ? AND kind = 'scheduled' AND slot_key = ? AND status NOT IN ('cancelled') AND schedule_version <> ?", b.id, slot.key, s.version)) break;
      if (slot.utc < floor && n !== due) break;
      if (slot.utc < floor) break;
      candidates.push(slot);
    }
    if (!candidates.length) continue;
    tx(() => {
      const [newest, ...older] = candidates;
      const r = q.run(`INSERT OR IGNORE INTO jobs (brand_id, kind, schedule_version, slot_key, slot_utc, status, created_at, not_before)
        VALUES (?, 'scheduled', ?, ?, ?, 'pending', ?, ?)`, b.id, s.version, newest.key, newest.utc, clock.iso(), clock.iso());
      created += r.changes;
      for (const m of older) {
        q.run(`INSERT OR IGNORE INTO jobs (brand_id, kind, schedule_version, slot_key, slot_utc, status, last_error, created_at, finished_at)
          VALUES (?, 'scheduled', ?, ?, ?, 'missed', ?, ?, ?)`, b.id, s.version, m.key, m.utc, `Coalesced after downtime into slot ${newest.key}`, clock.iso(), clock.iso());
      }
    });
  }
  return created;
}

/** Atomically claim one runnable job (pending, or running with an expired lease). */
export function claimJob(owner = workerId(), now = clock.now()) {
  const nowIso = now.toISOString();
  const leaseUntil = new Date(now.getTime() + config.leaseMs).toISOString();
  const candidates = q.all(`SELECT id FROM jobs WHERE (status = 'pending' AND (not_before IS NULL OR not_before <= ?))
      OR (status = 'running' AND lease_expires_at < ?) ORDER BY CASE kind WHEN 'regenerate' THEN 0 WHEN 'manual' THEN 1 WHEN 'test' THEN 1 ELSE 2 END, id LIMIT 5`, nowIso, nowIso);
  for (const { id } of candidates) {
    // One generation run per brand at a time (regenerations excepted): picking the next item and committing its
    // reservation/coverage happen minutes apart, so overlapping runs for one brand could choose the same item.
    const r = q.run(`UPDATE jobs SET status = 'running', lease_owner = ?, lease_expires_at = ?, attempts = attempts + 1, started_at = COALESCE(started_at, ?)
      WHERE id = ? AND ((status = 'pending' AND (not_before IS NULL OR not_before <= ?)) OR (status = 'running' AND lease_expires_at < ?))
        AND (kind = 'regenerate' OR NOT EXISTS (SELECT 1 FROM jobs o WHERE o.brand_id = jobs.brand_id AND o.id <> jobs.id
          AND o.kind <> 'regenerate' AND o.status = 'running' AND o.lease_expires_at >= ?))`, owner, leaseUntil, nowIso, id, nowIso, nowIso, nowIso);
    if (r.changes) return q.get('SELECT * FROM jobs WHERE id = ?', id);
  }
  return null;
}

const RETRYABLE = new Set(['RATE', 'NETWORK', 'TIMEOUT', 'API', 'BUDGET', 'MISSING_BINARY', 'FFMPEG_ERROR', 'RENDER_FAILED', 'TRUNCATED', 'BAD_JSON']);

export async function processJob(job, owner = workerId()) {
  const brand = getBrand(job.brand_id);
  if (!brand) { q.run("UPDATE jobs SET status = 'cancelled', last_error = 'Brand removed' WHERE id = ?", job.id); return { status: 'cancelled' }; }
  if (job.kind === 'scheduled' && brand.status !== 'active') {
    q.run("UPDATE jobs SET status = 'cancelled', last_error = 'Brand paused or not active', finished_at = ? WHERE id = ?", clock.iso(), job.id);
    return { status: 'cancelled' };
  }
  const runId = createRun(brand.id, job, job.kind);
  event(runId, 'info', `${job.kind} run started by ${owner}${job.slot_key ? ` for slot ${job.slot_key}` : ''} (attempt ${job.attempts})`);
  // Heartbeat: keep the lease alive while model calls and FFmpeg run, so no other worker reclaims a live job.
  const beat = setInterval(() => {
    try { q.run('UPDATE jobs SET lease_expires_at = ? WHERE id = ? AND lease_owner = ? AND status = ?', new Date(Date.now() + config.leaseMs).toISOString(), job.id, owner, 'running'); } catch { /* next beat */ }
  }, Math.max(1000, Math.floor(config.leaseMs / 3)));
  beat.unref?.();
  try {
    const payload = j(job.payload, {});
    let res;
    try {
      res = job.kind === 'regenerate'
      ? await regenerate({ draftId: payload.draft_id, part: payload.part, userId: payload.user_id, runId })
      : await generateDraft({ job, runId });
    } finally { clearInterval(beat); }
    const owned = q.run("UPDATE jobs SET status = 'done', finished_at = ?, last_error = NULL WHERE id = ? AND lease_owner = ?", clock.iso(), job.id, owner);
    if (!owned.changes) event(runId, 'warn', 'Lease was lost during the run; result kept, job not re-marked');
    const run = q.get('SELECT * FROM runs WHERE id = ?', runId);
    if (run.status === 'Blocked') enqueueFailure(run);
    return { runId, ...res };
  } catch (e) {
    clearInterval(beat);
    const msg = redact(e.message || String(e));
    const retry = RETRYABLE.has(e.code) && job.attempts < config.jobMaxAttempts;
    const notBefore = new Date(clock.now().getTime() + 60000 * 2 ** (job.attempts - 1)).toISOString();
    q.run('UPDATE runs SET status = ?, error = ?, finished_at = ? WHERE id = ?', 'Failed', msg, clock.iso(), runId);
    event(runId, 'error', `Run failed: ${msg}${retry ? ` — will retry the same slot after ${notBefore}` : ''}`);
    // Only the current lease holder may change the job (a worker whose lease was lost must not clobber it).
    const own = q.run('UPDATE jobs SET status = ?, last_error = ?, not_before = ?, lease_owner = NULL, lease_expires_at = NULL WHERE id = ? AND lease_owner = ?', retry ? 'pending' : 'failed', msg, retry ? notBefore : null, job.id, owner);
    if (!retry && own.changes) enqueueFailure(q.get('SELECT * FROM runs WHERE id = ?', runId));
    log('error', `job ${job.id} failed: ${msg}`);
    return { runId, status: 'Failed', error: msg, retry };
  }
}

/** One worker iteration: schedule, run at most one job, deliver notifications. */
export async function tick(owner = workerId()) {
  expireReservations();
  scheduleDue();
  const job = claimJob(owner);
  let result = null;
  if (job) result = await processJob(job, owner);
  await dispatchDue(10);
  return { job, result };
}
