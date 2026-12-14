import { TEST_DIR } from './support/env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initDb, makeUser, client, listenApp } from './support/helpers.js';
import { fakeSite, fakeChat } from './support/servers.js';
import { q } from '../src/db.js';
import { createApp } from '../src/web/app.js';
import { tick } from '../src/services/jobs.js';
import { productImage, logoSvg, productClip } from '../src/demo/fixtures.js';
import { FOOTER_TEXT } from '../src/web/html.js';

initDb();
// Record every outbound request the app makes during the whole flow.
const outbound = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init = {}) => { outbound.push({ url: String(input), method: (init.method || 'GET').toUpperCase() }); return realFetch(input, init); };

const site = await fakeSite();
const chat = await fakeChat();
const app = await listenApp(createApp());
test.after(async () => { await app.close(); await site.close(); await chat.close(); globalThis.fetch = realFetch; });

const FOOTER = `<strong>${FOOTER_TEXT}</strong>`;
const ok = (r, re) => { assert.ok([200, 303].includes(r.status), `status ${r.status} ${r.location || ''}`); if (re) assert.match(decodeURIComponent(r.location || ''), re); return r; };

test('reviewer flow: onboarding → research → approve → schedule → run → preview/edit/regenerate/copy/download → mark published', async () => {
  makeUser('akshay-test', 'a long test password 1');
  const c = client(app.base);
  const login = await c.login('akshay-test', 'a long test password 1');
  assert.equal(login.status, 303);
  assert.ok(login.page.text.includes(FOOTER), 'footer on Setup');
  assert.match(login.page.text, /Built-in writer mode/, 'non-AI writer is visibly labelled');

  // 1. Brand + campaign
  let r = ok(await c.post('/brands', { name: 'Emberline Protective' }), /Created/);
  const brandId = Number(r.location.match(/brand=(\d+)/)[1]);
  await c.refreshCsrf(`/setup?brand=${brandId}`);
  ok(await c.post(`/brands/${brandId}/profile`, { name: 'Emberline Protective', industry: 'Heat protective clothing', website: `${site.url}/`, audience: 'Foundry safety managers', markets: 'Pune, Mumbai', language: 'en', timezone: 'Asia/Kolkata', voice: 'Precise, safety-first', campaign_goal: 'Specification enquiries', cta: 'See the spec sheet' }), /saved/);
  // 2. Research
  r = ok(await c.post(`/brands/${brandId}/research`, {}), /item\(s\)/);
  let setup = await c.get(`/setup?brand=${brandId}`);
  assert.match(setup.text, /EMBER-GUARD/); assert.match(setup.text, /FORGEMASTER ALUMINISED SUIT/);
  assert.ok(setup.text.includes('<strong>One-time setup.</strong>'), 'one-time setup banner');
  assert.match(setup.text, /Other ways to add files/);
  assert.match(setup.text, /Server-mounted folder/);
  assert.ok(setup.text.includes('<span class="tag req">Required</span>'), 'required tags');
  assert.ok(setup.text.includes('<span class="tag opt">Optional but helps</span>'), 'optional-but-helps tags');
  assert.match(setup.text, /<option value="__other"[^>]*>Other…<\/option>/, 'dropdowns offer Other');
  assert.ok((setup.text.match(/class="why"/g) || []).length >= 15, 'every question explains why it is asked');
  // 3. Logo + media with rights
  const png = async (it) => new Blob([await productImage(it)], { type: 'image/png' });
  ok(await c.upload(`/brands/${brandId}/assets/upload`, { kind: 'logo', variant: 'dark', commercial_ok: '1', files: { blob: new Blob([logoSvg('#7c2d12')], { type: 'image/svg+xml' }), name: 'emberline-logo.svg' } }));
  ok(await c.upload(`/brands/${brandId}/assets/upload`, { commercial_ok: '1', description: 'EMBER-GUARD jacket on a grey studio background', files: [{ blob: await png({ ext_id: 'EMBER-GUARD', shape: 'jacket', color: '#9ca3af' }), name: 'ember-guard-front.png' }] }));
  const alu = q.get("SELECT * FROM items WHERE brand_id = ? AND ext_id = 'EMBER-GUARD'", brandId);
  const match = q.get("SELECT * FROM item_assets WHERE item_id = ?", alu.id);
  assert.equal(match.match_status, 'suggested', 'filename only suggests a match');
  ok(await c.post(`/brands/${brandId}/items/${alu.id}/assets/${match.asset_id}`, { status: 'confirmed' }));
  ok(await c.post(`/brands/${brandId}/items/${alu.id}`, { action: 'approve' }));
  for (const e of q.all("SELECT id FROM evidence WHERE item_id = ? AND risk = 'low'", alu.id)) ok(await c.post(`/brands/${brandId}/evidence/${e.id}`, { action: 'approve', item_id: String(alu.id), scope: 'model' }));
  // 4. History import + stylesheet
  ok(await c.upload(`/brands/${brandId}/history/import`, { file: { blob: new Blob(['post_id,text,posted_at\n555,"Radiant heat checklist for furnace crews",2026-10-01T09:00:00Z\n'], { type: 'text/csv' }), name: 'history.csv' } }), /Imported 1/);
  ok(await c.post(`/brands/${brandId}/stylesheet/propose`, {}), /proposed/);
  const sv = q.get('SELECT version FROM stylesheets WHERE brand_id = ? ORDER BY version DESC', brandId).version;
  ok(await c.post(`/brands/${brandId}/stylesheet/approve`, { version: String(sv) }));
  // 5. Schedule shows next three runs; Chat with test message; activate
  ok(await c.post(`/brands/${brandId}/schedule`, { interval_preset: '2', local_time: '09:00', timezone: 'Asia/Kolkata', start_date: '2026-12-01' }), /Schedule saved/);
  setup = await c.get(`/setup?brand=${brandId}`);
  assert.equal((setup.text.match(/<li>\d{4}-\d\d-\d\d 09:00 GMT\+5:30/g) || []).length, 3, 'next three local run times shown');
  ok(await c.post(`/brands/${brandId}/chat`, { webhook: chat.webhook }), /Chat settings saved/);
  ok(await c.post(`/brands/${brandId}/chat/test`, {}), /Test message delivered/);
  setup = await c.get(`/setup?brand=${brandId}`);
  assert.ok(!setup.text.includes('secrettoken987654') && !setup.text.includes('testkey123456'), 'webhook secret never rendered');
  ok(await c.post(`/brands/${brandId}/status`, { status: 'active' }), /Schedule active/);
  // 6. Run now → worker
  ok(await c.post(`/brands/${brandId}/run`, { kind: 'manual' }), /queued/);
  chat.state.received.length = 0;
  const run = await tick('e2e-worker');
  assert.equal(run.result.status, 'Ready', JSON.stringify(run.result));
  const draftId = run.result.draftId;
  assert.equal(chat.state.received.length, 1);
  assert.match(chat.state.received[0].body.text, new RegExp(`studio\\.example\\.test/drafts/${draftId}`));
  // 7. Drafts list + search + detail
  const list = await c.get(`/drafts?brand=${brandId}&status=Ready&format=image`);
  assert.match(list.text, new RegExp(`/drafts/${draftId}`));
  assert.ok(list.text.includes(FOOTER));
  const none = await c.get(`/drafts?brand=${brandId}&format=video`);
  assert.doesNotMatch(none.text, new RegExp(`/drafts/${draftId}"`));
  let page = await c.get(`/drafts/${draftId}`);
  for (const s of ['data-copy="cap"', 'data-copy="rep"', 'data-copy="alt"', 'Editorial checks', 'Publishable package', 'Download JPG', 'Mark published', 'Regenerate caption', FOOTER]) assert.ok(page.text.includes(s), `draft page has ${s}`);
  const rev1 = q.get('SELECT * FROM draft_revisions WHERE draft_id = ? AND rev = 1', draftId);
  assert.doesNotMatch(rev1.caption, /EN ISO 11612|1000°C|certified/i, 'category-level certification language never reaches EMBER-GUARD copy');
  const media = JSON.parse(rev1.media).primary.file;
  const dl = await realFetch(`${app.base}/media/${draftId}/${media}?download=1`, { headers: { cookie: c.cookie } });
  assert.equal(dl.status, 200); assert.equal(dl.headers.get('content-type'), 'image/jpeg');
  assert.match(dl.headers.get('content-disposition'), /attachment/);
  const alt = await realFetch(`${app.base}/drafts/${draftId}/accessibility.txt`, { headers: { cookie: c.cookie } });
  assert.equal(await alt.text(), rev1.alt_text + '\n');
  // 8. Edits are re-validated
  r = await c.post(`/drafts/${draftId}/edit`, { caption: 'z'.repeat(300), first_reply: rev1.first_reply, alt_text: rev1.alt_text });
  assert.match(decodeURIComponent(r.location), /err=.*weighted characters/);
  assert.equal(q.get('SELECT status FROM drafts WHERE id = ?', draftId).status, 'Needs review');
  ok(await c.post(`/drafts/${draftId}/edit`, { caption: `Furnace crews: the EMBER-GUARD has a Velcro storm flap over the front closure. See the spec sheet: ${site.url}/products/ember-guard`, first_reply: rev1.first_reply, alt_text: rev1.alt_text }), /Saved and re-validated/);
  ok(await c.post(`/drafts/${draftId}/approve`, {}), /Marked Ready/);
  // 9. Regenerate caption without consuming a scheduled slot
  const scheduledBefore = q.get("SELECT COUNT(*) n FROM jobs WHERE brand_id = ? AND kind = 'scheduled'", brandId).n;
  ok(await c.post(`/drafts/${draftId}/regenerate`, { part: 'caption' }), /Regenerating caption/);
  const regen = await tick('e2e-worker');
  assert.equal(regen.result.status, 'regenerated', JSON.stringify(regen.result));
  assert.equal(q.get('SELECT current_rev FROM drafts WHERE id = ?', draftId).current_rev, 4, 'rev1 generated, rev2 invalid edit, rev3 valid edit, rev4 regenerated');
  assert.equal(q.get("SELECT COUNT(*) n FROM jobs WHERE brand_id = ? AND kind = 'scheduled'", brandId).n, scheduledBefore);
  assert.equal(q.get("SELECT COUNT(*) n FROM drafts WHERE brand_id = ?", brandId).n, 1);
  // 10. Mark published closes the loop
  r = await c.post(`/drafts/${draftId}/publish`, { url: 'https://example.com/not-x', date: '2026-12-02' });
  assert.match(decodeURIComponent(r.location), /err=/);
  ok(await c.post(`/drafts/${draftId}/publish`, { url: 'https://x.com/emberline/status/1866000000000000001', date: '2026-12-02' }), /published/);
  const d = q.get('SELECT * FROM drafts WHERE id = ?', draftId);
  assert.equal(d.status, 'Published manually'); assert.ok(d.published_by);
  assert.equal(q.get("SELECT source FROM history_posts WHERE post_id = '1866000000000000001'").source, 'published_draft');
  page = await c.get(`/drafts/${draftId}`);
  assert.match(page.text, /Published: <a href="https:\/\/x\.com\/emberline\/status\/1866000000000000001"/);
  // 10b. Manual "post about a topic" between scheduled posts
  await c.refreshCsrf('/drafts');
  ok(await c.upload('/topic-post', { brand_id: String(brandId), title: 'Before a furnace shift: three quick checks', points: 'Check every jacket for cracks before the shift\nPlan water breaks every forty minutes\nGuaranteed zero heat stress', link: `${site.url}/blog/heat-stress-checklist` }), /Topic post/);
  const topicRun = await tick('e2e-worker');
  const tdraft = q.get('SELECT * FROM drafts WHERE id = ?', topicRun.result.draftId);
  assert.equal(tdraft.post_type, 'topic');
  const trev = q.get('SELECT * FROM draft_revisions WHERE draft_id = ?', tdraft.id);
  assert.doesNotMatch(trev.caption + trev.first_reply, /Guaranteed/i, 'a risky point the user typed is not auto-published');
  assert.equal(JSON.parse(trev.media).primary.design, 'text', 'no image → branded text card');
  assert.equal(q.get('SELECT manual_only FROM items WHERE id = ?', tdraft.item_id).manual_only, 1);
  // 10c. Topic post with several photos + a video: all are attached, a broken file is skipped, the clip becomes the MP4.
  const clipFile = await productClip(path.join(TEST_DIR, 'topic-clip.mp4'), await productImage({ ext_id: 'CLIP', shape: 'jacket', color: '#9ca3af' }));
  const r10 = await c.upload('/topic-post', {
    brand_id: String(brandId), title: 'Inside our test lab', points: 'Every batch of aluminised fabric is checked by hand\nOur lab team logs each check',
    media: [
      { blob: await png({ ext_id: 'LAB-1', shape: 'jacket', color: '#64748b' }), name: 'lab-1.png' },
      { blob: await png({ ext_id: 'LAB-2', shape: 'pack', color: '#0f766e' }), name: 'lab-2.png' },
      { blob: new Blob([fs.readFileSync(clipFile)], { type: 'video/mp4' }), name: 'lab-tour.mp4' },
      { blob: new Blob([Buffer.from('MZ not really a video')], { type: 'video/mp4' }), name: 'broken.mp4' },
    ],
  });
  assert.match(decodeURIComponent(r10.location), /Skipped unsupported or broken file\(s\): broken\.mp4/);
  const mRun = await tick('e2e-worker');
  const mDraft = q.get('SELECT * FROM drafts WHERE id = ?', mRun.result.draftId);
  assert.equal(q.get("SELECT COUNT(*) n FROM item_assets WHERE item_id = ? AND match_status = 'confirmed'", mDraft.item_id).n, 3, 'two photos + one video attached');
  assert.equal(mDraft.format, 'video', 'the supplied clip is used for the creative');
  assert.equal(JSON.parse(q.get('SELECT media FROM draft_revisions WHERE draft_id = ?', mDraft.id).media).primary.validation.ok, true);
  // 11. Every page carries the exact footer.
  for (const p of ['/setup', '/brands', `/brands/${brandId}?tab=evidence`, `/brands/${brandId}?tab=reports`, '/drafts', '/runs', `/runs/${run.result.runId}`]) {
    const pg = await c.get(p);
    assert.equal(pg.status, 200, p);
    assert.ok(pg.text.includes(FOOTER), `footer on ${p}`);
  }
  // 12. No X write calls happened anywhere in the flow.
  const xCalls = outbound.filter((o) => /(^|\.)(x|twitter)\.com/.test(new URL(o.url).hostname) || /api\.x\.com/.test(o.url));
  assert.equal(xCalls.filter((o) => o.method !== 'GET').length, 0);
  assert.equal(xCalls.length, 0);
});

test('tenant permissions and CSRF: other users cannot read, preview or download a brand they were not granted', async () => {
  makeUser('outsider', 'another long password 2', false);
  const c = client(app.base);
  await c.login('outsider', 'another long password 2');
  const draft = q.get('SELECT * FROM drafts ORDER BY id LIMIT 1');
  const rev = q.get('SELECT media FROM draft_revisions WHERE draft_id = ? ORDER BY rev LIMIT 1', draft.id);
  assert.equal((await c.get(`/drafts/${draft.id}`)).status, 403);
  assert.equal((await c.get(`/media/${draft.id}/${JSON.parse(rev.media).primary.file}`)).status, 403);
  assert.equal((await c.get(`/brands/${draft.brand_id}`)).status, 403);
  assert.equal((await c.get(`/runs?brand=${draft.brand_id}`)).status, 403);
  const list = await c.get('/drafts');
  assert.doesNotMatch(list.text, new RegExp(`/drafts/${draft.id}"`));
  // Missing CSRF token is refused even for an authenticated user.
  const res = await realFetch(`${app.base}/brands`, { method: 'POST', headers: { cookie: c.cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: 'name=Sneaky', redirect: 'manual' });
  assert.equal(res.status, 403);
  // Unauthenticated access redirects to sign-in.
  const anon = await realFetch(`${app.base}/drafts/${draft.id}`, { redirect: 'manual' });
  assert.equal(anon.status, 303);
  assert.match(anon.headers.get('location'), /^\/login/);
  // Traversal in media paths is impossible.
  const trav = await realFetch(`${app.base}/media/${draft.id}/..%2f..%2fapp.sqlite`, { redirect: 'manual' });
  assert.ok([303, 404].includes(trav.status));
});
