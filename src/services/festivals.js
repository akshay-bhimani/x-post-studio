// Festival / holiday calendar posts. Source: Google's public holiday calendars (ICS, no key needed).
// Public holidays are used by default; observances only when listed by the brand. Solemn days never get a
// celebratory post. Tentative dates are flagged for review. At most one post per festival per brand.
import { DateTime } from 'luxon';
import { q, tx } from '../db.js';
import { clock, log } from '../lib/util.js';
import { safeFetch } from '../lib/safeurl.js';
import { config } from '../config.js';

export const CALENDARS = {
  IN: { id: 'en.indian', label: 'India' }, US: { id: 'en.usa', label: 'United States' }, GB: { id: 'en.uk', label: 'United Kingdom' },
  AU: { id: 'en.australian', label: 'Australia' }, CA: { id: 'en.canadian', label: 'Canada' }, AE: { id: 'en.ae', label: 'United Arab Emirates' },
  SA: { id: 'en.sa', label: 'Saudi Arabia' }, SG: { id: 'en.singapore', label: 'Singapore' }, DE: { id: 'en.german', label: 'Germany' },
  FR: { id: 'en.french', label: 'France' }, JP: { id: 'en.japanese', label: 'Japan' }, MY: { id: 'en.malaysia', label: 'Malaysia' },
  NZ: { id: 'en.new_zealand', label: 'New Zealand' }, IE: { id: 'en.irish', label: 'Ireland' }, PH: { id: 'en.philippines', label: 'Philippines' },
  ID: { id: 'en.indonesian', label: 'Indonesia' }, PK: { id: 'en.pk', label: 'Pakistan' }, BD: { id: 'en.bd', label: 'Bangladesh' },
  LK: { id: 'en.lk', label: 'Sri Lanka' }, NP: { id: 'en.np', label: 'Nepal' },
  HINDU: { id: 'en.hinduism', label: 'Hindu festivals' }, ISLAMIC: { id: 'en.islamic', label: 'Islamic holidays' }, CHRISTIAN: { id: 'en.christian', label: 'Christian holidays' },
};

// Days of mourning/remembrance: never a "Happy …" promotional post.
const SOLEMN = /good friday|holy saturday|ash wednesday|muharram|ashura|remembrance|memorial|martyrs|anzac|veterans|holocaust|day of mourning|shaheed|death anniversary|punyatithi|all souls|yom kippur|tisha|national day of mourning|armistice|9\/11|patriot day/i;
const FEED_TTL_DAYS = 7;

export function parseIcs(text) {
  const out = [];
  const unfolded = String(text).replace(/\r?\n[ \t]/g, '');
  for (const block of unfolded.split('BEGIN:VEVENT').slice(1)) {
    const get = (k) => (block.match(new RegExp(`^${k}[^:\\n]*:(.*)$`, 'm')) || [])[1]?.trim() || '';
    const d = get('DTSTART').match(/(\d{4})(\d{2})(\d{2})/);
    const name = get('SUMMARY').replace(/\\,/g, ',').replace(/\\;/g, ';').replace(/\\n/g, ' ').trim();
    if (!d || !name || name.length > 120) continue;
    const desc = get('DESCRIPTION');
    out.push({ date: `${d[1]}-${d[2]}-${d[3]}`, name, kind: /public holiday/i.test(desc) ? 'public' : 'observance', tentative: /tentative/i.test(desc) ? 1 : 0 });
  }
  return out;
}

export async function refreshCalendar(calId, { force = false } = {}) {
  if (config.festivalIcsBase === 'off') return { skipped: 'calendar fetching disabled' };
  const last = q.get('SELECT * FROM festival_fetches WHERE calendar = ?', calId);
  if (!force && last?.status === 'ok' && Date.parse(last.fetched_at) > clock.now().getTime() - FEED_TTL_DAYS * 86400000) return { cached: true };
  // After a failure, wait an hour before trying again (cached dates keep working meanwhile).
  if (!force && last?.status === 'error' && Date.parse(last.fetched_at) > clock.now().getTime() - 3600000) return { error: last.error, cached: true };
  try {
    const base = config.festivalIcsBase.replace(/\/$/, '');
    const url = `${base}/${encodeURIComponent(`${calId}#holiday@group.v.calendar.google.com`)}/public/basic.ics`;
    const host = new URL(base).hostname;
    const r = await safeFetch(url, { allowHttp: base.startsWith('http://'), allowedHosts: [host], maxBytes: 2 * 1024 * 1024, timeoutMs: 15000 });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const events = parseIcs(r.text());
    tx(() => {
      for (const e of events) q.run('INSERT OR REPLACE INTO festivals (calendar, date, name, kind, tentative, fetched_at) VALUES (?, ?, ?, ?, ?, ?)', calId, e.date, e.name, e.kind, e.tentative, clock.iso());
      q.run('INSERT OR REPLACE INTO festival_fetches (calendar, fetched_at, status, error) VALUES (?, ?, ?, NULL)', calId, clock.iso(), 'ok');
    });
    return { added: events.length };
  } catch (e) {
    q.run('INSERT OR REPLACE INTO festival_fetches (calendar, fetched_at, status, error) VALUES (?, ?, ?, ?)', calId, clock.iso(), 'error', e.message.slice(0, 200));
    log('warn', `festival calendar ${calId} unavailable: ${e.message}`);
    return { error: e.message };
  }
}

export function brandCalendars(brand) {
  const keys = brand.profile.festival_calendars?.length ? brand.profile.festival_calendars : [brand.profile.country].filter(Boolean);
  return keys.map((k) => CALENDARS[String(k).toUpperCase()]?.id || (/^en\.[a-z_]+$/.test(k) ? k : null)).filter(Boolean);
}

const keyOf = (f) => `${f.calendar}:${f.date}:${f.name}`.toLowerCase();

/**
 * Festival this slot should celebrate, if any: date within [slotDate, slotDate + lead days], public holiday (or an
 * observance the brand opted into), not solemn, not excluded, not already posted. Returns null otherwise.
 */
export function festivalForSlot(brand, slotDate, { nextSlot = null } = {}) {
  if (!brand.options.festival_posts) return null;
  const cals = brandCalendars(brand);
  if (!cals.length) return null;
  const lead = Math.max(0, Math.min(7, Number(brand.prefs.festival_lead_days ?? 1)));
  const end = DateTime.fromISO(slotDate).plus({ days: lead }).toFormat('yyyy-MM-dd');
  const include = (brand.prefs.festival_include || []).map((s) => s.toLowerCase());
  const exclude = (brand.prefs.festival_exclude || []).map((s) => s.toLowerCase());
  const rows = q.all(`SELECT * FROM festivals WHERE calendar IN (${cals.map(() => '?').join(',')}) AND date >= ? AND date <= ? ORDER BY date, kind DESC`, ...cals, slotDate, end);
  const seen = new Set();
  for (const f of rows) {
    const lname = f.name.toLowerCase();
    if (seen.has(lname + f.date)) continue;
    seen.add(lname + f.date);
    if (SOLEMN.test(f.name)) continue;
    if (exclude.some((x) => lname.includes(x))) continue;
    const opted = include.some((x) => lname.includes(x));
    if (f.kind !== 'public' && !opted) continue;
    // Post ON the day when a later slot still falls on/before it; use the lead window only when this slot is the last chance.
    if (f.date > slotDate && nextSlot && nextSlot <= f.date) continue;
    const key = keyOf(f);
    const nameKey = `%:${f.date.slice(0, 4)}-%:${lname}`;
    if (q.get('SELECT 1 FROM drafts WHERE brand_id = ? AND (festival_key = ? OR festival_key LIKE ?) AND status NOT IN (\'Rejected\',\'Expired\')', brand.id, key, nameKey)) continue;
    return { ...f, key, daysAway: Math.round(DateTime.fromISO(f.date).diff(DateTime.fromISO(slotDate), 'days').days) };
  }
  return null;
}

export function upcomingFestivals(brand, fromDate, days = 60) {
  const cals = brandCalendars(brand);
  if (!cals.length) return [];
  const end = DateTime.fromISO(fromDate).plus({ days }).toFormat('yyyy-MM-dd');
  const include = (brand.prefs.festival_include || []).map((s) => s.toLowerCase());
  return q.all(`SELECT date, name, kind, tentative FROM festivals WHERE calendar IN (${cals.map(() => '?').join(',')}) AND date >= ? AND date <= ? GROUP BY date, name ORDER BY date`, ...cals, fromDate, end)
    .map((f) => ({ ...f, solemn: SOLEMN.test(f.name), willPost: !!brand.options.festival_posts && !SOLEMN.test(f.name) && (f.kind === 'public' || include.some((x) => f.name.toLowerCase().includes(x))) }));
}
