import './support/env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb } from './support/helpers.js';
import { fakeChat } from './support/servers.js';
import http from 'node:http';
import { q } from '../src/db.js';
import { clock } from '../src/lib/util.js';
import { config } from '../src/config.js';
import { seedDemo } from '../src/demo/seed.js';
import { setSecret, updateBrandJson, validateWebhookUrl } from '../src/services/brands.js';
import { tick, enqueueJob } from '../src/services/jobs.js';
import { dispatchDue, manualRetry, sendTest, claudeLink, enqueueReadySync } from '../src/services/notify.js';

initDb();
const origLog = console.log; const origErr = console.error;
const chat = await fakeChat();
test.after(async () => { console.log = origLog; console.error = origErr; await chat.close(); });
clock.set('2026-12-01T08:00:00Z');
const brand = await seedDemo({ name: 'Notify Co', withClip: false });
setSecret(brand.id, 'chat_webhook', chat.webhook);
const captured = [];
console.log = (...a) => { captured.push(a.join(' ')); }; console.error = (...a) => { captured.push(a.join(' ')); };
process.env.XPS_QUIET = '';

async function readyDraft() {
  enqueueJob(brand.id, 'manual', {});
  const r = await tick('w');
  assert.equal(r.result.status, 'Ready', JSON.stringify(r.result));
  return r.result.draftId;
}

test('Ready delivery: one notification with brand, item, format, caption, first reply and the authenticated draft link', async () => {
  chat.state.received.length = 0;
  const id = await readyDraft();
  assert.equal(chat.state.received.length, 1);
  const msg = chat.state.received[0].body.text;
  assert.match(msg, /^\*📅 [A-Z][a-z]{2}, \d{1,2} [A-Z][a-z]{2} 2026 · Notify Co\*/, 'opens with the post date and brand');
  const d = q.get('SELECT * FROM drafts WHERE id = ?', id);
  assert.ok(msg.split('\n')[1] === `*${d.title}*`, 'second line is the post heading');
  assert.match(msg, /Product\/service post · Tidewater 30L Roll-Top Pack · IMAGE/);
  const rev = q.get('SELECT * FROM draft_revisions WHERE draft_id = ?', id);
  assert.ok(msg.includes(rev.caption) && msg.includes(rev.first_reply));
  assert.ok(msg.includes(`<https://studio.example.test/drafts/${id}|Open preview & downloads>`));
  assert.doesNotMatch(msg, /claude\.ai/, 'no Claude link without a real integration');
  // Default is one Ready notification per package: re-enqueueing is a no-op.
  const again = enqueueReadySync(q.get('SELECT * FROM drafts WHERE id = ?', id));
  assert.equal(again.duplicate, true);
  await dispatchDue();
  assert.equal(chat.state.received.length, 1);
  // User-requested resend of a later revision is allowed.
  const manual = enqueueReadySync(q.get('SELECT * FROM drafts WHERE id = ?', id), null, { manual: true });
  assert.ok(manual.id);
  await dispatchDue();
  assert.equal(chat.state.received.length, 2);
});

test('webhook failure: draft stays accessible, bounded retry with backoff, status recorded', async () => {
  chat.state.mode = 'error500';
  chat.state.received.length = 0;
  const id = await readyDraft();
  const n = q.get("SELECT * FROM notifications WHERE draft_id = ? AND kind = 'ready'", id);
  assert.equal(n.status, 'pending');
  assert.equal(n.attempts, 1);
  assert.match(n.last_error, /HTTP 500/);
  assert.ok(Date.parse(n.next_attempt_at) > clock.now().getTime(), 'next attempt is backed off');
  assert.equal(q.get('SELECT status FROM drafts WHERE id = ?', id).status, 'Ready');
  for (let i = 0; i < config.chatMaxAttempts + 2; i++) { clock.advance(2 * 3600000); await dispatchDue(); }
  const done = q.get('SELECT * FROM notifications WHERE id = ?', n.id);
  assert.equal(done.status, 'failed');
  assert.equal(done.attempts, config.chatMaxAttempts, 'retries are bounded');
  chat.state.mode = 'ok';
  assert.equal(manualRetry(n.id, null), true);
  await dispatchDue();
  assert.equal(q.get('SELECT status FROM notifications WHERE id = ?', n.id).status, 'sent');
});

test('ambiguous timeout is marked uncertain and never auto-resent; manual retry is exposed', async () => {
  chat.state.mode = 'hang';
  chat.state.received.length = 0;
  const id = await readyDraft();
  const n = q.get("SELECT * FROM notifications WHERE draft_id = ? AND kind = 'ready'", id);
  assert.equal(n.status, 'uncertain');
  assert.equal(chat.state.received.length, 1);
  clock.advance(6 * 3600000);
  await dispatchDue();
  assert.equal(chat.state.received.length, 1, 'no blind resend');
  chat.state.mode = 'ok';
  manualRetry(n.id, null);
  await dispatchDue();
  assert.equal(q.get('SELECT status FROM notifications WHERE id = ?', n.id).status, 'sent');
});

test('a fabricated or non-Claude link from the integration never appears; a real one is included', async () => {
  const integ = await new Promise((resolve) => {
    let reply = { url: 'https://evil.example.com/code/session_abc' };
    const srv = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(reply)); });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, set: (r) => { reply = r; }, url: `http://127.0.0.1:${srv.address().port}/link` }));
  });
  config.claudeLinkEndpoint = integ.url;
  updateBrandJson(brand.id, 'options', { include_claude_link: true });
  const b = { id: brand.id, options: { include_claude_link: true } };
  assert.equal(await claudeLink(b, { id: 1 }), null, 'wrong host rejected');
  integ.set({ url: 'https://claude.ai/settings' });
  assert.equal(await claudeLink(b, { id: 1 }), null, 'not a session path');
  integ.set({});
  assert.equal(await claudeLink(b, { id: 1 }), null, 'no link returned');
  integ.set({ url: 'https://claude.ai/code/session_01ABCdef' });
  assert.equal(await claudeLink(b, { id: 1 }), 'https://claude.ai/code/session_01ABCdef');
  chat.state.received.length = 0;
  await readyDraft();
  assert.match(chat.state.received[0].body.text, /<https:\/\/claude\.ai\/code\/session_01ABCdef\|Claude session>/);
  assert.match(chat.state.received[0].body.text, /studio\.example\.test\/drafts\//, 'authenticated draft link is always present');
  config.claudeLinkEndpoint = '';
  updateBrandJson(brand.id, 'options', { include_claude_link: false });
  integ.srv.close();
});

test('minimized notifications keep the caption out of Chat; failure notifications are opt-in and distinct', async () => {
  updateBrandJson(brand.id, 'options', { minimize_chat_content: true });
  chat.state.received.length = 0;
  const id = await readyDraft();
  const text = chat.state.received[0].body.text;
  const rev = q.get('SELECT * FROM draft_revisions WHERE draft_id = ?', id);
  assert.ok(!text.includes(rev.caption));
  updateBrandJson(brand.id, 'options', { minimize_chat_content: false });
  // Blocked run without opt-in: no message.
  q.run("UPDATE items SET status = 'disabled' WHERE brand_id = ?", brand.id);
  chat.state.received.length = 0;
  enqueueJob(brand.id, 'manual', {});
  await tick('w');
  assert.equal(chat.state.received.length, 0);
  updateBrandJson(brand.id, 'options', { notify_failures: true });
  enqueueJob(brand.id, 'manual', {});
  await tick('w');
  assert.equal(chat.state.received.length, 1);
  assert.match(chat.state.received[0].body.text, /Run (blocked|failed).*not a Ready draft/);
  q.run("UPDATE items SET status = 'approved' WHERE brand_id = ?", brand.id);
});

test('secrets never appear in logs, notification rows or test sends; webhook host is restricted', async () => {
  const r = await sendTest(brand.id, null);
  assert.equal(r.ok, true);
  const rows = JSON.stringify(q.all('SELECT * FROM notifications')) + JSON.stringify(q.all('SELECT * FROM run_events')) + JSON.stringify(q.all('SELECT * FROM audit_log'));
  for (const s of ['secrettoken987654', 'testkey123456']) {
    assert.ok(!rows.includes(s), `secret ${s} leaked into the database`);
    assert.ok(!captured.join('\n').includes(s), `secret ${s} leaked into logs`);
  }
  const stored = q.get("SELECT ciphertext, hint FROM brand_secrets WHERE brand_id = ? AND kind = 'chat_webhook'", brand.id);
  assert.ok(!stored.ciphertext.includes('secrettoken'));
  assert.ok(!stored.hint.includes('secrettoken'));
  config.chatAllowedHosts = ['chat.googleapis.com'];
  assert.throws(() => validateWebhookUrl('https://hooks.evil.example/v1/spaces/x/messages?token=1'), /not an allowed destination/);
  assert.throws(() => validateWebhookUrl('https://chat.googleapis.com/v1/other'), /look like/);
  assert.ok(validateWebhookUrl('https://chat.googleapis.com/v1/spaces/AAAA/messages?key=k&token=t'));
  config.chatAllowedHosts = ['127.0.0.1'];
});
