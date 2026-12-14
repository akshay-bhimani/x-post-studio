import './support/env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { initDb } from './support/helpers.js';
import { q } from '../src/db.js';
import { clock } from '../src/lib/util.js';
import { seedDemo } from '../src/demo/seed.js';
import { tick, scheduleDue } from '../src/services/jobs.js';
import { updateBrandJson } from '../src/services/brands.js';
import { reject } from '../src/services/pipeline.js';
import { addSignal } from '../src/services/context.js';

initDb();
const DAY = 86400000;

async function runSlot(at) {
  clock.set(at);
  const r = await tick('w-test');
  return r;
}
const scheduledDrafts = (brandId) => q.all(`SELECT d.*, i.ext_id FROM drafts d JOIN items i ON i.id = d.item_id WHERE d.brand_id = ? AND d.kind = 'scheduled' ORDER BY d.id`, brandId);

test('five products every two days: A→E in catalog order, then A again with a different angle', async () => {
  clock.set('2026-12-01T08:00:00Z');
  const b = await seedDemo({ name: 'Rotation Five', schedule: { interval_days: 2, local_time: '09:00', timezone: 'UTC', start_date: '2026-12-01' } });
  updateBrandJson(b.id, 'options', { combo_posts: false }); // the spec scenario: plain round-robin
  const start = Date.parse('2026-12-01T09:00:30Z');
  for (let i = 0; i < 6; i++) {
    const r = await runSlot(new Date(start + i * 2 * DAY).toISOString());
    assert.ok(r.job, `slot ${i} produced a job`);
    assert.equal(r.result.status, 'Ready', `slot ${i}: ${JSON.stringify(r.result)}`);
  }
  const drafts = scheduledDrafts(b.id);
  assert.deepEqual(drafts.map((d) => d.ext_id), ['TIDE-30', 'RIDGE-SHELL', 'EMBER-MUG', 'TRAIL-LAMP', 'SVC-REPAIR', 'TIDE-30']);
  assert.notEqual(drafts[5].angle, drafts[0].angle, 'second visit uses a different angle');
  assert.notEqual(drafts[0].angle, 'feature_in_context', 'angle already used in imported history is avoided');
  assert.deepEqual(drafts.map((d) => d.slot_key), ['2026-12-01', '2026-12-03', '2026-12-05', '2026-12-07', '2026-12-09', '2026-12-11']);
  const cov = q.all('SELECT cycle, COUNT(*) n FROM rotation_coverage WHERE brand_id = ? GROUP BY cycle', b.id);
  assert.deepEqual(cov.map((c) => [c.cycle, c.n]), [[1, 5], [2, 1]]);
  // Each slot yields at most one scheduled draft; a non-slot day does nothing.
  const extra = await runSlot(new Date(start + 11 * DAY).toISOString());
  assert.equal(extra.job, null);
  clock.set(null);
});

test('combo rounds: after A–E singles, relevant items are paired (A+B, C+D) and an unrelated item gets a single post', async () => {
  clock.set('2026-12-01T08:00:00Z');
  const b = await seedDemo({ name: 'Rotation Combo', withClip: false, schedule: { interval_days: 1, local_time: '09:00', timezone: 'UTC', start_date: '2026-12-01' } });
  const ext = (id) => q.get('SELECT ext_id FROM items WHERE id = ?', id)?.ext_id;
  const out = [];
  for (let i = 0; i < 8; i++) {
    const r = await runSlot(new Date(Date.parse('2026-12-01T09:00:30Z') + i * DAY).toISOString());
    assert.equal(r.result.status, 'Ready', JSON.stringify(r.result));
    const d = q.get('SELECT * FROM drafts WHERE id = ?', r.result.draftId);
    out.push([ext(d.item_id), ...JSON.parse(d.extra_item_ids).map(ext)].join('+') + ':' + d.post_type);
  }
  assert.deepEqual(out, ['TIDE-30:single', 'RIDGE-SHELL:single', 'EMBER-MUG:single', 'TRAIL-LAMP:single', 'SVC-REPAIR:single',
    'TIDE-30+RIDGE-SHELL:combo', 'EMBER-MUG+TRAIL-LAMP:combo', 'SVC-REPAIR:single']);
  const pair = q.get("SELECT * FROM drafts WHERE brand_id = ? AND post_type = 'combo' ORDER BY id LIMIT 1", b.id);
  const rev = q.get('SELECT * FROM draft_revisions WHERE draft_id = ?', pair.id);
  assert.match(rev.caption, /Tidewater/); assert.match(rev.caption, /Ridgeline/);
  assert.equal(JSON.parse(rev.media).primary.design, 'pair');
  assert.equal(q.get("SELECT mode FROM rotation_cycles WHERE brand_id = ? AND cycle = 2", b.id).mode, 'combo');
  assert.equal(q.get('SELECT COUNT(*) n FROM rotation_coverage WHERE brand_id = ? AND cycle = 2', b.id).n, 5, 'a pair covers both of its items');
  clock.set(null);
});

test('blocked item stays due with its reason while another eligible item runs; all-blocked creates no draft', async () => {
  clock.set('2026-12-01T08:00:00Z');
  const b = await seedDemo({ name: 'Rotation Blocked', withClip: false, schedule: { interval_days: 1, local_time: '09:00', timezone: 'UTC', start_date: '2026-12-01' } });
  const ids = Object.fromEntries(q.all('SELECT id, ext_id FROM items WHERE brand_id = ?', b.id).map((r) => [r.ext_id, r.id]));
  // Block TIDE-30 (A): reject its media matches.
  q.run("UPDATE item_assets SET match_status = 'rejected' WHERE item_id = ?", ids['TIDE-30']);
  let r = await runSlot('2026-12-01T09:01:00Z');
  assert.equal(r.result.status, 'Ready');
  assert.equal(q.get('SELECT item_id FROM drafts WHERE id = ?', r.result.draftId).item_id, ids['RIDGE-SHELL']);
  const ev = q.get("SELECT message FROM run_events WHERE run_id = ? AND message LIKE 'Blocked:%'", r.result.runId);
  assert.match(ev.message, /Tidewater.*No confirmed commercial-use media/);
  // Unblock A: it is still due in this cycle and comes next (ahead of EMBER-MUG).
  q.run("UPDATE item_assets SET match_status = 'confirmed' WHERE item_id = ?", ids['TIDE-30']);
  r = await runSlot('2026-12-02T09:01:00Z');
  assert.equal(q.get('SELECT item_id FROM drafts WHERE id = ?', r.result.draftId).item_id, ids['TIDE-30']);
  // Block everything → Blocked run, no draft, needs recorded.
  q.run("UPDATE evidence SET status = 'rejected' WHERE brand_id = ?", b.id);
  const before = q.get('SELECT COUNT(*) n FROM drafts WHERE brand_id = ?', b.id).n;
  r = await runSlot('2026-12-03T09:01:00Z');
  assert.equal(r.result.status, 'Blocked');
  assert.equal(q.get('SELECT COUNT(*) n FROM drafts WHERE brand_id = ?', b.id).n, before);
  assert.match(q.get('SELECT summary FROM runs WHERE id = ?', r.result.runId).summary, /No approved evidence/);
  clock.set(null);
});

test('drafts needing review hold a reservation; rejection releases the item; rotation advances only on Ready', async () => {
  clock.set('2026-12-01T08:00:00Z');
  const b = await seedDemo({ name: 'Rotation Review', withClip: false, schedule: { interval_days: 1, local_time: '09:00', timezone: 'UTC', start_date: '2026-12-01' } });
  updateBrandJson(b.id, 'options', { require_approval: true });
  const r1 = await runSlot('2026-12-01T09:01:00Z');
  assert.equal(r1.result.status, 'Needs review');
  assert.equal(q.get('SELECT COUNT(*) n FROM rotation_coverage WHERE brand_id = ?', b.id).n, 0, 'no coverage advance for Needs review');
  assert.equal(q.get("SELECT status FROM reservations WHERE draft_id = ?", r1.result.draftId).status, 'pending');
  const r2 = await runSlot('2026-12-02T09:01:00Z');
  const item1 = q.get('SELECT item_id FROM drafts WHERE id = ?', r1.result.draftId).item_id;
  const item2 = q.get('SELECT item_id FROM drafts WHERE id = ?', r2.result.draftId).item_id;
  assert.notEqual(item1, item2, 'reserved item is skipped while awaiting review');
  reject(r1.result.draftId, null, 'off-brand');
  assert.equal(q.get("SELECT status FROM reservations WHERE draft_id = ?", r1.result.draftId).status, 'released');
  updateBrandJson(b.id, 'options', { require_approval: false });
  const r3 = await runSlot('2026-12-03T09:01:00Z');
  assert.equal(q.get('SELECT item_id FROM drafts WHERE id = ?', r3.result.draftId).item_id, item1, 'released item is due again first');
  assert.equal(r3.result.status, 'Ready');
  assert.equal(q.get('SELECT COUNT(*) n FROM rotation_coverage WHERE brand_id = ?', b.id).n, 1);
  clock.set(null);
});

test('explicit exception: priority item with a time-sensitive verified signal runs early; deferred item stays first due', async () => {
  clock.set('2026-12-01T08:00:00Z');
  const b = await seedDemo({ name: 'Rotation Exception', withClip: false, schedule: { interval_days: 1, local_time: '09:00', timezone: 'UTC', start_date: '2026-12-01' } });
  updateBrandJson(b.id, 'options', { rotation_exceptions: true });
  const mug = q.get("SELECT id FROM items WHERE brand_id = ? AND ext_id = 'EMBER-MUG'", b.id).id;
  q.run('UPDATE items SET priority = 2 WHERE id = ?', mug);
  addSignal(b.id, { market: 'Seattle', kind: 'weather', title: 'Freezing overnight in Seattle', tags: ['cold'], source_name: 'NWS', source_url: 'https://www.weather.gov/sew/', observed_at: '2026-12-01T07:00:00Z', expires_at: '2026-12-02T07:00:00Z', verified: true });
  const r = await runSlot('2026-12-01T09:01:00Z');
  const d = q.get('SELECT * FROM drafts WHERE id = ?', r.result.draftId);
  assert.equal(d.item_id, mug);
  const cov = q.get('SELECT exception_reason FROM rotation_coverage WHERE draft_id = ?', d.id);
  assert.match(cov.exception_reason, /Priority item with time-sensitive signal/);
  updateBrandJson(b.id, 'options', { rotation_exceptions: false });
  const r2 = await runSlot('2026-12-02T09:01:00Z');
  assert.equal(q.get('SELECT i.ext_id FROM drafts d JOIN items i ON i.id = d.item_id WHERE d.id = ?', r2.result.draftId).ext_id, 'TIDE-30', 'deferred item keeps its place');
  clock.set(null);
});

test('failed render: no draft, no rotation advance; the same slot retries and yields exactly one draft', async () => {
  clock.set('2026-12-01T08:00:00Z');
  const b = await seedDemo({ name: 'Rotation Failure', withClip: false, schedule: { interval_days: 2, local_time: '09:00', timezone: 'UTC', start_date: '2026-12-01' } });
  const tideImgs = q.all("SELECT a.* FROM assets a JOIN item_assets ia ON ia.asset_id = a.id JOIN items i ON i.id = ia.item_id WHERE i.brand_id = ? AND i.ext_id = 'TIDE-30'", b.id);
  for (const a of tideImgs) fs.renameSync(a.stored_path, a.stored_path + '.gone');
  const r1 = await runSlot('2026-12-01T09:01:00Z');
  assert.equal(r1.result.status, 'Failed');
  assert.equal(r1.result.retry, true);
  assert.equal(q.get('SELECT COUNT(*) n FROM drafts WHERE brand_id = ?', b.id).n, 0);
  assert.equal(q.get('SELECT COUNT(*) n FROM rotation_coverage WHERE brand_id = ?', b.id).n, 0);
  const job = q.get('SELECT * FROM jobs WHERE id = ?', r1.job.id);
  assert.equal(job.status, 'pending');
  for (const a of tideImgs) fs.renameSync(a.stored_path + '.gone', a.stored_path);
  const r2 = await runSlot('2026-12-01T09:05:00Z');
  assert.equal(r2.job.id, r1.job.id, 'same slot job retried');
  assert.equal(r2.result.status, 'Ready');
  assert.equal(q.get("SELECT COUNT(*) n FROM drafts WHERE brand_id = ? AND kind = 'scheduled'", b.id).n, 1);
  scheduleDue();
  assert.equal(q.get("SELECT COUNT(*) n FROM jobs WHERE brand_id = ? AND kind = 'scheduled'", b.id).n, 1);
  clock.set(null);
});
