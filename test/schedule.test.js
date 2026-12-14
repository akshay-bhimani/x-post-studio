import './support/env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { slotAt, nextSlots, lastDueIndex, resolveLocal, validateSchedule } from '../src/lib/schedule.js';
import { initDb } from './support/helpers.js';
import { q } from '../src/db.js';
import { clock } from '../src/lib/util.js';
import { createBrand, saveSchedule, setStatus, updateBrandJson } from '../src/services/brands.js';
import { scheduleDue, claimJob } from '../src/services/jobs.js';

initDb();

test('1-, 2-, 3-day schedules land on local calendar days at the local time', () => {
  for (const n of [1, 2, 3]) {
    const s = { interval_days: n, local_time: '09:30', timezone: 'Asia/Kolkata', start_date: '2026-12-01' };
    const slots = [0, 1, 2].map((i) => slotAt(s, i));
    assert.deepEqual(slots.map((x) => x.key), [0, 1, 2].map((i) => `2026-12-${String(1 + i * n).padStart(2, '0')}`));
    for (const x of slots) assert.match(x.local, / 09:30 /);
    assert.equal(slots[0].utc, '2026-12-01T04:00:00.000Z'); // IST = UTC+5:30
  }
});

test('custom interval and validation', () => {
  assert.deepEqual(validateSchedule({ interval_days: 5, local_time: '07:05', timezone: 'Europe/London', start_date: '2026-12-01' }), []);
  assert.ok(validateSchedule({ interval_days: 0, local_time: '7:5', timezone: 'Mars/Base', start_date: 'x' }).length >= 3);
});

test('DST spring-forward: nonexistent 02:30 resolves forward to 03:30 on the same date', () => {
  const r = resolveLocal('2026-03-08', '02:30', 'America/New_York');
  assert.equal(r.utc.toISO(), '2026-03-08T07:30:00.000Z'); // 03:30 EDT
  assert.match(r.adjusted, /shifted to 03:30/);
});

test('DST fall-back: repeated 01:30 resolves to the first occurrence', () => {
  const r = resolveLocal('2026-11-01', '01:30', 'America/New_York');
  assert.equal(r.utc.toISO(), '2026-11-01T05:30:00.000Z'); // 01:30 EDT (UTC-4), not EST
  assert.equal(r.ambiguous, true);
});

test('wall time is preserved across DST: 09:00 local before and after the change', () => {
  const s = { interval_days: 1, local_time: '09:00', timezone: 'America/New_York', start_date: '2026-10-31' };
  assert.equal(slotAt(s, 0).utc, '2026-10-31T13:00:00.000Z');
  assert.equal(slotAt(s, 2).utc, '2026-11-02T14:00:00.000Z');
});

test('next three run times and due index', () => {
  const s = { interval_days: 2, local_time: '09:00', timezone: 'UTC', start_date: '2026-11-20' };
  const next = nextSlots(s, new Date('2026-11-23T10:00:00Z'), 3).map((x) => x.key);
  assert.deepEqual(next, ['2026-11-24', '2026-11-26', '2026-11-28']);
  assert.equal(lastDueIndex(s, new Date('2026-11-22T08:59:00Z')), 0);
  assert.equal(lastDueIndex(s, new Date('2026-11-22T09:00:00Z')), 1);
});

test('restart safety: re-running the scheduler never duplicates a slot; missed slots coalesce to the newest', () => {
  clock.set('2026-11-01T00:00:00Z');
  const b = createBrand({ name: 'Sched Co' });
  saveSchedule(b.id, { interval_days: 1, local_time: '09:00', timezone: 'UTC', start_date: '2026-11-01' });
  q.run("UPDATE brands SET status = 'active' WHERE id = ?", b.id);
  clock.set('2026-11-01T09:05:00Z');
  assert.equal(scheduleDue(), 1);
  assert.equal(scheduleDue(), 0, 'second scheduler pass (e.g. after restart) adds nothing');
  // Simulate the job running, then 4 days of downtime.
  const job = claimJob('w1');
  q.run("UPDATE jobs SET status = 'done' WHERE id = ?", job.id);
  clock.set('2026-11-05T12:00:00Z');
  scheduleDue();
  const rows = q.all("SELECT slot_key, status FROM jobs WHERE brand_id = ? ORDER BY slot_key", b.id);
  assert.deepEqual(rows.map((r) => `${r.slot_key}:${r.status}`), ['2026-11-01:done', '2026-11-02:missed', '2026-11-03:missed', '2026-11-04:missed', '2026-11-05:pending']);
  // Uniqueness constraint is the backstop even for direct inserts.
  assert.throws(() => q.run("INSERT INTO jobs (brand_id, kind, schedule_version, slot_key, status, created_at) VALUES (?, 'scheduled', 1, '2026-11-05', 'pending', 'x')", b.id), /UNIQUE/);
  clock.set(null);
});

test('timezone change creates a new schedule version and cancels pending slots of the old one', () => {
  clock.set('2026-11-10T00:00:00Z');
  const b = createBrand({ name: 'TZ Co' });
  saveSchedule(b.id, { interval_days: 1, local_time: '09:00', timezone: 'UTC', start_date: '2026-11-10' });
  q.run("UPDATE brands SET status = 'active' WHERE id = ?", b.id);
  clock.set('2026-11-10T09:01:00Z');
  scheduleDue();
  const r = saveSchedule(b.id, { interval_days: 1, local_time: '09:00', timezone: 'Asia/Tokyo', start_date: '2026-11-11' });
  assert.equal(r.schedule.version, 2);
  assert.equal(q.get("SELECT status FROM jobs WHERE brand_id = ? AND schedule_version = 1", b.id).status, 'cancelled');
  clock.set('2026-11-11T00:05:00Z'); // 09:05 in Tokyo
  scheduleDue();
  const j2 = q.get('SELECT * FROM jobs WHERE brand_id = ? AND schedule_version = 2', b.id);
  assert.equal(j2.slot_key, '2026-11-11');
  assert.equal(j2.slot_utc, '2026-11-11T00:00:00.000Z');
  clock.set(null);
});

test('pause stops new slots; resume does not back-fill the paused period', () => {
  clock.set('2026-11-12T00:00:00Z');
  const b = createBrand({ name: 'Pause Co' });
  saveSchedule(b.id, { interval_days: 1, local_time: '09:00', timezone: 'UTC', start_date: '2026-11-12' });
  q.run("UPDATE brands SET status = 'paused' WHERE id = ?", b.id);
  clock.set('2026-11-15T10:00:00Z');
  scheduleDue();
  assert.equal(q.get('SELECT COUNT(*) n FROM jobs WHERE brand_id = ?', b.id).n, 0);
  updateBrandJson(b.id, 'options', { resumed_at: clock.iso() });
  q.run("UPDATE brands SET status = 'active' WHERE id = ?", b.id);
  scheduleDue();
  assert.equal(q.get('SELECT COUNT(*) n FROM jobs WHERE brand_id = ?', b.id).n, 0, 'slots before the resume are not treated as missed');
  clock.set('2026-11-16T09:00:00Z');
  scheduleDue();
  assert.equal(q.get("SELECT COUNT(*) n FROM jobs WHERE brand_id = ? AND status = 'pending'", b.id).n, 1);
  clock.set(null);
});

test('activation is refused until required setup items are complete', () => {
  const b = createBrand({ name: 'Incomplete Co' });
  const r = setStatus(b.id, 'active');
  assert.equal(r.ok, false);
});
