import './support/env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initDb } from './support/helpers.js';
import { q } from '../src/db.js';
import { clock } from '../src/lib/util.js';
import { seedDemo } from '../src/demo/seed.js';
import { claimJob, processJob, enqueueJob } from '../src/services/jobs.js';
import { config } from '../src/config.js';

initDb();
const here = path.dirname(fileURLToPath(import.meta.url));

function child() {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(here, 'support', 'worker-child.js')], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('exit', (code) => (code === 0 ? resolve(JSON.parse(out || '[]')) : reject(new Error(`child exited ${code}: ${err}`))));
  });
}

test('three concurrent worker processes on one due slot produce exactly one scheduled draft and one rotation advance', async () => {
  const today = new Date().toISOString().slice(0, 10);
  const b = await seedDemo({ name: 'Concurrent Co', withClip: false, schedule: { interval_days: 1, local_time: '00:00', timezone: 'UTC', start_date: today } });
  q.run("UPDATE schedules SET created_at = '2000-01-01T00:00:00.000Z' WHERE brand_id = ?", b.id);
  const results = (await Promise.all([child(), child(), child()])).flat();
  const scheduledJobs = q.all("SELECT * FROM jobs WHERE brand_id = ? AND kind = 'scheduled'", b.id);
  assert.equal(scheduledJobs.length, 1, 'one job per (brand, schedule version, slot)');
  assert.equal(results.filter((r) => r.job === scheduledJobs[0].id).length, 1, 'exactly one worker ran the slot');
  assert.equal(q.get("SELECT COUNT(*) n FROM drafts WHERE brand_id = ? AND kind = 'scheduled'", b.id).n, 1);
  assert.equal(q.get('SELECT COUNT(*) n FROM rotation_coverage WHERE brand_id = ?', b.id).n, 1);
});

test('a stale lease is reclaimable, and re-processing the same scheduled job never creates a second draft', async () => {
  clock.set('2026-12-01T08:00:00Z');
  const b = await seedDemo({ name: 'Lease Co', withClip: false, activate: false });
  const id = enqueueJob(b.id, 'manual', {});
  const j1 = claimJob('w1', new Date('2026-12-01T08:00:00Z'));
  assert.equal(j1.id, id);
  assert.equal(claimJob('w2', new Date('2026-12-01T08:01:00Z')), null, 'live lease blocks a second worker');
  const j2 = claimJob('w2', new Date(Date.parse('2026-12-01T08:00:00Z') + config.leaseMs + 1000));
  assert.equal(j2.id, id, 'expired lease is reclaimed after a crash');
  // Scheduled job processed twice (e.g. two workers after a lease expiry) → one draft.
  q.run("UPDATE brands SET status = 'active' WHERE id = ?", b.id);
  q.run("INSERT INTO jobs (brand_id, kind, schedule_version, slot_key, slot_utc, status, attempts, lease_owner, created_at) VALUES (?, 'scheduled', 1, '2026-12-01', '2026-12-01T09:00:00Z', 'running', 1, 'wA', ?)", b.id, clock.iso());
  const job = q.get("SELECT * FROM jobs WHERE brand_id = ? AND kind = 'scheduled'", b.id);
  const r1 = await processJob(job, 'wA');
  const r2 = await processJob(job, 'wB');
  assert.equal(r1.status, 'Ready');
  assert.equal(r2.duplicateSlot, true);
  assert.equal(q.get("SELECT COUNT(*) n FROM drafts WHERE job_id = ?", job.id).n, 1);
  assert.equal(q.get('SELECT COUNT(*) n FROM rotation_coverage WHERE brand_id = ?', b.id).n, 1);
  clock.set(null);
});
