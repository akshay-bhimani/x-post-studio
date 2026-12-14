// Local context signals (weather, holidays, events, news, incidents). Only verified, unexpired signals for the
// brand's markets that are relevant to the item can change the angle. Every decision is logged with a reason.
import { DateTime } from 'luxon';
import { q, j } from '../db.js';
import { config } from '../config.js';
import { clock, log } from '../lib/util.js';
import { safeFetch } from '../lib/safeurl.js';

export function addSignal(brandId, s) {
  const r = q.run(`INSERT INTO context_signals (brand_id, market, kind, title, detail, tags, source_name, source_url, observed_at, expires_at, verified, sensitive, provider, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, brandId, s.market, s.kind, s.title, s.detail || null, JSON.stringify(s.tags || []),
  s.source_name || null, s.source_url || null, s.observed_at || clock.iso(), s.expires_at, s.verified ? 1 : 0, s.sensitive ? 1 : 0, s.provider || 'manual', clock.iso());
  return Number(r.lastInsertRowid);
}

/** Optional weather provider (Open-Meteo forecast) for markets with coordinates. Failure never blocks a run. */
export async function refreshWeather(brand, counter) {
  if (!config.enableWeatherContext) return { skipped: 'weather provider disabled' };
  const geo = brand.profile.market_geo || [];
  const out = [];
  for (const m of geo.slice(0, 3)) {
    try {
      const url = `${config.weatherApiBase}/v1/forecast?latitude=${Number(m.lat)}&longitude=${Number(m.lon)}&daily=precipitation_probability_max,temperature_2m_max,temperature_2m_min&forecast_days=2&timezone=auto`;
      const r = await safeFetch(url, { counter, allowHttp: config.weatherApiBase.startsWith('http://') });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = r.json().daily || {};
      const exp = clock.now().getTime() + 36 * 3600000;
      const rain = Math.max(...(d.precipitation_probability_max || [0]));
      const hot = Math.max(...(d.temperature_2m_max || [-99]));
      const cold = Math.min(...(d.temperature_2m_min || [99]));
      const base = { market: m.name, kind: 'weather', source_name: 'Open-Meteo forecast', source_url: url, verified: true, provider: 'open-meteo', expires_at: new Date(exp).toISOString() };
      if (rain >= 60) out.push(addSignal(brand.id, { ...base, title: `Rain likely in ${m.name} (${rain}% max probability)`, tags: ['rain', 'wet'] }));
      if (hot >= 35) out.push(addSignal(brand.id, { ...base, title: `High heat in ${m.name} (${hot}°C forecast)`, tags: ['heat'] }));
      if (cold <= 0) out.push(addSignal(brand.id, { ...base, title: `Freezing temperatures in ${m.name} (${cold}°C)`, tags: ['cold', 'winter'] }));
    } catch (e) {
      log('warn', `weather provider failed for ${m.name}: ${e.message}`);
      return { error: e.message, added: out.length };
    }
  }
  return { added: out.length };
}

function inBlackout(brand, now) {
  const tz = brand.profile.timezone || 'UTC';
  const today = DateTime.fromJSDate(now, { zone: tz }).toFormat('yyyy-MM-dd');
  const md = today.slice(5);
  return (brand.prefs.blackout_dates || []).some((d) => {
    const s = String(d).trim();
    if (/^\d{4}-\d{2}-\d{2}\.\.\d{4}-\d{2}-\d{2}$/.test(s)) { const [a, b] = s.split('..'); return today >= a && today <= b; }
    return s === today || s === md;
  });
}

/**
 * Evaluate signals for a brand + item. Returns { used, excluded, sensitive, blackout }.
 * maxAgeHours bounds how old an observation may be even if its expiry is later (stale bulletins).
 */
export function evaluateSignals(brand, item, { now = clock.now(), maxAgeHours = 72 } = {}) {
  const markets = (brand.profile.markets || []).map((m) => String(m).toLowerCase().trim());
  const itemTags = j(item?.tags, []).map((t) => String(t).toLowerCase());
  const used = []; const excluded = []; let sensitive = false;
  for (const s of q.all('SELECT * FROM context_signals WHERE brand_id = ? ORDER BY observed_at DESC LIMIT 100', brand.id)) {
    const tags = j(s.tags, []).map((t) => String(t).toLowerCase());
    const ref = { id: s.id, market: s.market, kind: s.kind, title: s.title, source: s.source_name, url: s.source_url, observed_at: s.observed_at, expires_at: s.expires_at };
    const marketOk = !markets.length || markets.includes(String(s.market).toLowerCase()) || s.market === '*';
    if (!marketOk) { excluded.push({ ...ref, reason: `Market "${s.market}" is not served by this brand` }); continue; }
    if (Date.parse(s.expires_at) <= now.getTime()) { excluded.push({ ...ref, reason: 'Expired' }); continue; }
    if (now.getTime() - Date.parse(s.observed_at) > maxAgeHours * 3600000) { excluded.push({ ...ref, reason: `Stale: observed more than ${maxAgeHours}h ago` }); continue; }
    if (!s.verified) { excluded.push({ ...ref, reason: 'Unverified source' }); continue; }
    if (s.sensitive) { sensitive = true; excluded.push({ ...ref, reason: 'Sensitive local incident: promotional treatment paused, not used as an angle' }); continue; }
    const overlap = tags.filter((t) => itemTags.includes(t));
    if (!overlap.length) { excluded.push({ ...ref, reason: `Not relevant to ${item?.name || 'this item'} (no shared need: ${tags.join(', ') || 'untagged'})` }); continue; }
    used.push({ ...ref, reason: `Relevant to ${item.name} via ${overlap.join(', ')}`, hoursLeft: Math.round((Date.parse(s.expires_at) - now.getTime()) / 3600000) });
  }
  return { used, excluded, sensitive, blackout: inBlackout(brand, now) };
}
