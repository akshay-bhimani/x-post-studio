import './support/env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { initDb } from './support/helpers.js';
import { fakeChat } from './support/servers.js';
import { q } from '../src/db.js';
import { clock } from '../src/lib/util.js';
import { seedDemo } from '../src/demo/seed.js';
import { tick } from '../src/services/jobs.js';
import { setSecret, updateBrandJson, getBrand } from '../src/services/brands.js';
import { parseIcs, festivalForSlot } from '../src/services/festivals.js';

initDb();
const chat = await fakeChat();
test.after(() => chat.close());

// Calendar rows as the Google public holiday feed would provide them (fetching is disabled in tests).
function seedCalendar(rows) {
  for (const r of rows) q.run('INSERT OR REPLACE INTO festivals (calendar, date, name, kind, tentative, fetched_at) VALUES (?, ?, ?, ?, ?, ?)', 'en.usa', r.date, r.name, r.kind || 'public', r.tentative ? 1 : 0, clock.iso());
  q.run("INSERT OR REPLACE INTO festival_fetches (calendar, fetched_at, status) VALUES ('en.usa', ?, 'ok')", clock.iso());
}

test('ICS parsing: public holiday vs observance vs tentative', () => {
  const ics = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nDTSTART;VALUE=DATE:20261108\r\nDESCRIPTION:Public holiday\r\nSUMMARY:Diwali/Deepavali\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nDTSTART;VALUE=DATE:20260214\r\nDESCRIPTION:Observance\\nTo hide observances\\, go to Google Calendar Settings\r\nSUMMARY:Valentine\'s Day\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nDTSTART;VALUE=DATE:20260320\r\nDESCRIPTION:Public holiday\\nDate is tentative and may change.\r\nSUMMARY:Eid al-Fitr\r\nEND:VEVENT\r\nEND:VCALENDAR';
  assert.deepEqual(parseIcs(ics), [
    { date: '2026-11-08', name: 'Diwali/Deepavali', kind: 'public', tentative: 0 },
    { date: '2026-02-14', name: "Valentine's Day", kind: 'observance', tentative: 0 },
    { date: '2026-03-20', name: 'Eid al-Fitr', kind: 'public', tentative: 1 },
  ]);
});

test('festival slot: greeting post on the day, rotation untouched, dated Chat heading, never twice', async () => {
  clock.set('2026-11-24T08:00:00Z');
  seedCalendar([{ date: '2026-11-26', name: 'Thanksgiving Day' }, { date: '2026-11-11', name: 'Veterans Day' }, { date: '2026-12-01', name: 'Some Observance', kind: 'observance' }]);
  const b = await seedDemo({ name: 'Festival Co', withClip: false, schedule: { interval_days: 1, local_time: '09:00', timezone: 'UTC', start_date: '2026-11-24' } });
  setSecret(b.id, 'chat_webhook', chat.webhook);
  const types = [];
  for (let i = 0; i < 4; i++) {
    clock.set(new Date(Date.parse('2026-11-24T09:00:30Z') + i * 86400000).toISOString());
    const r = await tick('w');
    const d = q.get('SELECT * FROM drafts WHERE id = ?', r.result.draftId);
    types.push(`${d.slot_key}:${d.post_type}`);
  }
  assert.deepEqual(types, ['2026-11-24:single', '2026-11-25:single', '2026-11-26:festival', '2026-11-27:single'], 'posted ON Thanksgiving, not the day before');
  const fest = q.get("SELECT * FROM drafts WHERE brand_id = ? AND post_type = 'festival'", b.id);
  assert.equal(fest.status, 'Ready');
  assert.equal(fest.item_id, null);
  const rev = q.get('SELECT * FROM draft_revisions WHERE draft_id = ?', fest.id);
  assert.match(rev.caption, /Happy Thanksgiving/);
  assert.equal(JSON.parse(rev.media).primary.design, 'festival');
  // Rotation continued where it left off (3rd single = EMBER-MUG on 11-27).
  const third = q.get("SELECT i.ext_id FROM drafts d JOIN items i ON i.id = d.item_id WHERE d.brand_id = ? AND d.slot_key = '2026-11-27'", b.id);
  assert.equal(third.ext_id, 'EMBER-MUG');
  assert.equal(q.get('SELECT COUNT(*) n FROM rotation_coverage WHERE brand_id = ?', b.id).n, 3);
  // Chat message: date + heading first.
  const m = chat.state.received.map((x) => x.body.text).find((t) => /Thanksgiving/.test(t));
  assert.match(m, /^\*📅 Thu, 26 Nov 2026 · Festival Co\*\n\*Happy Thanksgiving — Thanksgiving Day\*/);
  assert.match(m, /Festival post/);
  // Never twice for the same festival.
  assert.equal(festivalForSlot(getBrand(b.id), '2026-11-26'), null);
  clock.set(null);
});

test('solemn days and unlisted observances get no greeting; opted-in observances and lead days work; tentative dates need review', async () => {
  clock.set('2026-05-20T08:00:00Z');
  seedCalendar([
    { date: '2026-05-25', name: 'Memorial Day' },
    { date: '2026-05-26', name: 'Random Observance', kind: 'observance' },
    { date: '2026-05-10', name: "Mother's Day", kind: 'observance' },
    { date: '2026-05-28', name: 'Founders Festival', tentative: true },
  ]);
  const b = await seedDemo({ name: 'Solemn Co', withClip: false, activate: false });
  const brand = getBrand(b.id);
  assert.equal(festivalForSlot(brand, '2026-05-25'), null, 'Memorial Day: no celebratory post');
  assert.equal(festivalForSlot(brand, '2026-05-26'), null, 'observances need opting in');
  updateBrandJson(b.id, 'prefs', { festival_include: ['mother'] });
  assert.equal(festivalForSlot(getBrand(b.id), '2026-05-10').name, "Mother's Day");
  // Lead window: with a 3-day schedule, the 27th slot is the last chance before the 28th.
  assert.equal(festivalForSlot(getBrand(b.id), '2026-05-27', { nextSlot: '2026-05-30' }).name, 'Founders Festival');
  assert.equal(festivalForSlot(getBrand(b.id), '2026-05-27', { nextSlot: '2026-05-28' }), null, 'a slot ON the day exists, so wait for it');
  updateBrandJson(b.id, 'options', { festival_posts: false });
  assert.equal(festivalForSlot(getBrand(b.id), '2026-05-28'), null, 'switch off works');
  clock.set(null);
});
