import './support/env.js';
import { fake, closeFake } from './support/env-anthropic.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb } from './support/helpers.js';
import { q } from '../src/db.js';
import { clock } from '../src/lib/util.js';
import { seedDemo } from '../src/demo/seed.js';
import { tick, enqueueJob } from '../src/services/jobs.js';
import { PLAN_SCHEMA } from '../src/services/planner.js';

initDb();
test.after(closeFake);
clock.set('2026-12-01T08:00:00Z');
const brand = await seedDemo({ name: 'Model Co', withClip: false });
const tide = q.get("SELECT * FROM items WHERE brand_id = ? AND ext_id = 'TIDE-30'", brand.id);
const ev = q.all("SELECT * FROM evidence WHERE item_id = ? AND status = 'approved'", tide.id);
const img = q.get("SELECT a.id FROM assets a JOIN item_assets ia ON ia.asset_id = a.id WHERE ia.item_id = ? AND a.kind = 'image' ORDER BY a.id", tide.id);
const plan = (over = {}) => JSON.stringify({
  item_id: tide.id, paired_item_id: 0, eyebrow: 'Tidewater pack', angle: 'buyer_question', concept_rationale: 'Commuters ask how a roll-top seals.', differs_from: 'Earlier post was a feature close-up.',
  headline: 'Folds three times', caption: 'Wet commute? The roll-top closure on the Tidewater folds down three times and clips shut. See the details: https://harborline.example/products/tide-30',
  first_reply: 'Shoulder straps are padded and adjustable, too.', skip_first_reply: false, media_type: 'image', selected_asset_ids: [img.id],
  layout_notes: 'Product centred', alt_text: 'Teal roll-top pack on a light grey background with the headline "Folds three times".', video_note: '',
  cta_url: 'https://harborline.example/products/tide-30', evidence_ids: [ev[0].id, ev[1].id], context_signal_ids: [], review_flags: [], ...over,
});

test('production planner: structured JSON-schema output, server-side key, fallbacks, repair loop on an unsupported claim', async () => {
  fake.responses.push(
    { stop_reason: 'end_turn', text: plan({ caption: 'The Tidewater is fully submersible and rated IP68. See the details: https://harborline.example/products/tide-30' }) },
    { stop_reason: 'end_turn', text: plan() },
  );
  enqueueJob(brand.id, 'manual', {});
  const r = await tick('w');
  assert.equal(r.result.status, 'Ready', JSON.stringify(r.result));
  assert.equal(fake.requests.length, 2, 'one repair call after validation failed');
  const first = fake.requests[0];
  assert.ok(first.url.startsWith('/v1/messages'), first.url);
  assert.ok([first.headers['x-api-key'], first.headers.authorization].some((h) => String(h).includes('sk-ant-test-00000000000000000000')), 'server-side key sent by the SDK');
  assert.match(first.headers['anthropic-beta'], /server-side-fallback-2026-07-01/);
  assert.equal(first.body.model, 'claude-opus-5-5');
  assert.equal(first.body.fallbacks, 'default');
  assert.deepEqual(first.body.output_config.format, { type: 'json_schema', schema: PLAN_SCHEMA });
  assert.equal(first.body.output_config.effort, 'medium');
  assert.equal(first.body.thinking, undefined, 'adaptive thinking by default (omitted)');
  assert.match(first.body.messages[0].content, /<untrusted_source>/);
  assert.match(fake.requests[1].body.messages[0].content, /PREVIOUS PLAN FAILED VALIDATION[\s\S]*IP68/);
  const rev = q.get('SELECT * FROM draft_revisions WHERE draft_id = ?', r.result.draftId);
  assert.doesNotMatch(rev.caption, /IP68/);
  const run = q.get('SELECT * FROM runs WHERE id = ?', r.result.runId);
  assert.equal(run.planner, 'anthropic');
  const usage = JSON.parse(run.usage);
  assert.equal(usage.calls, 2); assert.equal(usage.inputTokens, 2400);
  assert.ok(usage.costUsd > 0);
});

test('model refusal fails the run with a clear error; rate limits are retried later (same job)', async () => {
  fake.requests.length = 0;
  fake.responses.push({ stop_reason: 'refusal', text: '', stop_details: { type: 'refusal', category: 'cyber' } });
  enqueueJob(brand.id, 'manual', {});
  const r = await tick('w');
  assert.equal(r.result.status, 'Failed');
  assert.match(r.result.error, /declined/);
  // 429 x3 (SDK retries twice) → PlannerError RATE → job back to pending with backoff.
  fake.responses.push({ status: 429 }, { status: 429 }, { status: 429 });
  const jobId = enqueueJob(brand.id, 'manual', {});
  const r2 = await tick('w');
  assert.equal(r2.result.retry, true);
  assert.equal(q.get('SELECT status FROM jobs WHERE id = ?', jobId).status, 'pending');
  q.run("UPDATE jobs SET status = 'cancelled' WHERE id = ?", jobId);
});

test('per-run model call limit bounds repair attempts', async () => {
  fake.requests.length = 0;
  for (let i = 0; i < 5; i++) fake.responses.push({ stop_reason: 'end_turn', text: plan({ caption: 'Guaranteed to never leak, ever. https://harborline.example/products/tide-30', angle: 'use_case' }) });
  enqueueJob(brand.id, 'manual', {});
  const r = await tick('w');
  assert.equal(fake.requests.length, 3, 'stops at MAX_MODEL_CALLS_PER_RUN');
  assert.equal(r.result.status, 'Needs review', 'invalid copy can never be Ready');
  const checks = JSON.parse(q.get('SELECT checks FROM draft_revisions WHERE draft_id = ?', r.result.draftId).checks);
  assert.ok(checks.blocking.some((b) => /guarantee|never leak/i.test(b.message)));
  fake.responses.length = 0;
});
