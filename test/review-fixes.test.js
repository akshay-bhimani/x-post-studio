// Regression tests for issues found in the independent code review.
import './support/env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { initDb } from './support/helpers.js';
import { q } from '../src/db.js';
import { clock } from '../src/lib/util.js';
import { isPrivateIp, safeFetch } from '../src/lib/safeurl.js';
import { tokensContain, checkClaims } from '../src/services/checks.js';
import { seedDemo } from '../src/demo/seed.js';
import { tick, enqueueJob, claimJob, scheduleDue } from '../src/services/jobs.js';
import { updateBrandJson, saveSchedule } from '../src/services/brands.js';
import { reject, saveEdit, approve, markPublished, regenerate } from '../src/services/pipeline.js';
import { addSignal } from '../src/services/context.js';

initDb();

test('SSRF: IPv4 hidden in IPv6 (mapped, compatible, NAT64, 6to4) and other reserved v6 ranges are private', async () => {
  for (const ip of ['::ffff:7f00:1', '::ffff:127.0.0.1', '::127.0.0.1', '64:ff9b::7f00:1', '2002:a9fe:a9fe::1', 'fec0::1', 'fe80::1%eth0', '2001::1', '::ffff:a9fe:a9fe']) {
    assert.equal(isPrivateIp(ip), true, ip);
  }
  for (const ip of ['2606:4700::1111', '2001:4860:4860::8888', '93.184.216.34']) assert.equal(isPrivateIp(ip), false, ip);
  const srv = await new Promise((r) => { const s = http.createServer((q2, res) => res.end('internal')); s.listen(0, '127.0.0.1', () => r(s)); });
  await assert.rejects(safeFetch(`http://[::ffff:127.0.0.1]:${srv.address().port}/`), /private or reserved|Non-standard ports/);
  await assert.rejects(safeFetch('http://[::ffff:127.0.0.1]/'), /private or reserved/);
  srv.close();
});

test('claims: numbers must match whole tokens ("5 bar" is not supported by "15 bar")', () => {
  assert.equal(tokensContain('Rated 15 bar', '5 bar'), false);
  assert.equal(tokensContain('Cuts fatigue by 25%', '5%'), false);
  assert.equal(tokensContain('Now $50', '$5'), false);
  assert.equal(tokensContain('Rated for 110 kV', '10 kV'), false);
  assert.equal(tokensContain('Rated IP 67', 'IP67'), true);
  assert.equal(tokensContain('Certified to EN ISO 11612 A1 B3 C4', 'EN ISO 11612'), true);
});

test('lifecycle guards: reject releases coverage; no edit/regenerate/reject after a final decision; new review flags demote Ready', async () => {
  clock.set('2026-12-01T08:00:00Z');
  const b = await seedDemo({ name: 'Guards Co', withClip: false, schedule: { interval_days: 1, local_time: '09:00', timezone: 'UTC', start_date: '2026-12-01' } });
  clock.set('2026-12-01T09:01:00Z');
  const r1 = await tick('w');
  assert.equal(r1.result.status, 'Ready');
  assert.equal(q.get('SELECT COUNT(*) n FROM rotation_coverage WHERE draft_id = ?', r1.result.draftId).n, 1);
  // Edit that adds an @mention → new review flag → Ready drops to Needs review, flag is stored.
  const rev = q.get('SELECT * FROM draft_revisions WHERE draft_id = ?', r1.result.draftId);
  saveEdit(r1.result.draftId, { caption: `${rev.caption.split(' See ')[0]} Thanks @someone`, first_reply: rev.first_reply, alt_text: rev.alt_text }, null);
  const d1 = q.get('SELECT * FROM drafts WHERE id = ?', r1.result.draftId);
  assert.equal(d1.status, 'Needs review');
  const checks = JSON.parse(q.get('SELECT checks FROM draft_revisions WHERE draft_id = ? AND rev = ?', d1.id, d1.current_rev).checks);
  assert.ok(checks.review.some((x) => x.code === 'manipulative_mentions'), 'mention flag is stored');
  // Reject a draft: its rotation coverage is released so the item is due again.
  assert.equal(reject(d1.id, null, 'off').ok, true);
  assert.equal(q.get('SELECT COUNT(*) n FROM rotation_coverage WHERE draft_id = ?', d1.id).n, 0);
  // Final decisions are final.
  assert.equal(reject(d1.id, null, 'again').ok, false);
  assert.equal(saveEdit(d1.id, { caption: 'changed' }, null).ok, false);
  await assert.rejects(regenerate({ draftId: d1.id, part: 'caption', runId: null }), /only Ready or Needs review/);
  // Next slot posts the same item again (it is due), then publish it and confirm it cannot be edited afterwards.
  clock.set('2026-12-02T09:01:00Z');
  const r2 = await tick('w');
  assert.equal(q.get('SELECT item_id FROM drafts WHERE id = ?', r2.result.draftId).item_id, d1.item_id);
  assert.equal(markPublished(r2.result.draftId, { url: 'https://x.com/h/status/1866000000000000009', date: '2026-12-02' }, null).ok, true);
  assert.equal(saveEdit(r2.result.draftId, { caption: 'rewrite history' }, null).ok, false);
  clock.set(null);
});

test('rotation: the next round waits while a post from this round is still in review', async () => {
  clock.set('2026-12-01T08:00:00Z');
  const b = await seedDemo({ name: 'Round Co', withClip: false, schedule: { interval_days: 1, local_time: '09:00', timezone: 'UTC', start_date: '2026-12-01' } });
  q.run("UPDATE brands SET status = 'paused' WHERE id <> ?", b.id); // isolate this test's brand
  q.run("UPDATE items SET status = 'disabled' WHERE brand_id = ? AND ext_id NOT IN ('TIDE-30','RIDGE-SHELL')", b.id);
  updateBrandJson(b.id, 'options', { require_approval: true });
  clock.set('2026-12-01T09:01:00Z');
  const a = await tick('w'); // A → Needs review (reserved)
  updateBrandJson(b.id, 'options', { require_approval: false });
  clock.set('2026-12-02T09:01:00Z');
  const bb = await tick('w'); // B → Ready
  assert.equal(bb.result.status, 'Ready');
  clock.set('2026-12-03T09:01:00Z');
  const c = await tick('w');
  assert.equal(c.result.status, 'Blocked', 'B is not posted again while A awaits review');
  assert.match(q.get('SELECT summary FROM runs WHERE id = ?', c.result.runId).summary, /waiting for your review/);
  assert.equal(approve(a.result.draftId, null).ok, true);
  clock.set('2026-12-04T09:01:00Z');
  const d = await tick('w');
  assert.equal(d.result.status, 'Ready', 'after review the next round starts');
  clock.set(null);
});

test('one generation run per brand at a time (no two runs picking the same item)', async () => {
  clock.set('2026-12-01T08:00:00Z');
  const b = await seedDemo({ name: 'Serial Co', withClip: false, activate: false });
  const j1 = enqueueJob(b.id, 'manual', {});
  const j2 = enqueueJob(b.id, 'manual', {});
  const first = claimJob('w1', new Date('2026-12-01T08:00:00Z'));
  assert.equal(first.id, j1);
  assert.equal(claimJob('w2', new Date('2026-12-01T08:00:01Z')), null, 'second run for the same brand waits');
  q.run("UPDATE jobs SET status = 'done' WHERE id = ?", j1);
  assert.equal(claimJob('w2', new Date('2026-12-01T08:00:02Z')).id, j2);
  q.run("UPDATE jobs SET status = 'cancelled' WHERE id = ?", j2);
  clock.set(null);
});

test('festival greeting during a sensitive local incident needs review', async () => {
  clock.set('2026-11-26T08:00:00Z');
  q.run("INSERT OR REPLACE INTO festivals (calendar, date, name, kind, tentative, fetched_at) VALUES ('en.usa', '2026-11-26', 'Thanksgiving Day', 'public', 0, ?)", clock.iso());
  q.run("INSERT OR REPLACE INTO festival_fetches (calendar, fetched_at, status) VALUES ('en.usa', ?, 'ok')", clock.iso());
  const b = await seedDemo({ name: 'Sensitive Co', withClip: false, schedule: { interval_days: 1, local_time: '09:00', timezone: 'UTC', start_date: '2026-11-26' } });
  q.run("UPDATE brands SET status = 'paused' WHERE id <> ?", b.id); // isolate this test's brand
  addSignal(b.id, { market: 'Seattle', kind: 'incident', title: 'Major incident', tags: [], verified: true, sensitive: true, observed_at: '2026-11-26T06:00:00Z', expires_at: '2026-11-27T06:00:00Z' });
  clock.set('2026-11-26T09:01:00Z');
  const r = await tick('w');
  const d = q.get('SELECT * FROM drafts WHERE id = ?', r.result.draftId);
  assert.equal(d.post_type, 'festival');
  assert.equal(d.status, 'Needs review');
  clock.set(null);
});

test('changing the schedule time later the same day does not create a second post for that day', async () => {
  clock.set('2026-12-05T08:00:00Z');
  const b = await seedDemo({ name: 'Reschedule Co', withClip: false, schedule: { interval_days: 1, local_time: '09:00', timezone: 'UTC', start_date: '2026-12-05' } });
  q.run("UPDATE brands SET status = 'paused' WHERE id <> ?", b.id); // isolate this test's brand
  clock.set('2026-12-05T09:01:00Z');
  await tick('w');
  saveSchedule(b.id, { interval_days: 1, local_time: '15:00', timezone: 'UTC', start_date: '2026-12-05' });
  clock.set('2026-12-05T15:01:00Z');
  scheduleDue();
  assert.equal(q.get("SELECT COUNT(*) n FROM jobs WHERE brand_id = ? AND kind = 'scheduled' AND slot_key = '2026-12-05' AND status <> 'cancelled'", b.id).n, 1);
  clock.set(null);
});

test('combo claims are still checked across both items', () => {
  const r = checkClaims({ texts: { Caption: 'Both are rated IP68.' }, itemIds: [], brandId: 1 });
  assert.equal(r.ok, false);
});
