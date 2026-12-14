// Seeds the fictional demo brand with synthetic assets. Used by `npm run seed:demo` and by tests.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { q } from '../db.js';
import { clock } from '../lib/util.js';
import { createBrand, updateBrandJson, saveSchedule, setStatus } from '../services/brands.js';
import { ingestBuffer, setMatch } from '../services/media.js';
import { addEvidenceCandidate } from '../services/research.js';
import { proposeStylesheet, approveStylesheet } from '../services/stylesheet.js';
import { importCsv } from '../services/history.js';
import { DEMO_BRAND, DEMO_ITEMS, productImage, logoSvg, productClip, DEMO_HISTORY_CSV } from './fixtures.js';

export async function seedDemo({ userId = null, items = DEMO_ITEMS, withClip = true, withHistory = true, schedule = null, activate = true, name = DEMO_BRAND.name } = {}) {
  const brand = createBrand({ name, userId, isDemo: true });
  updateBrandJson(brand.id, 'profile', { ...DEMO_BRAND.profile, name }, userId);
  updateBrandJson(brand.id, 'prefs', { approved_hashtags: ['PNWgear'], max_hashtags: 1, prohibited_terms: ['cheap', 'best-in-class'], content_pillars: ['Wet-weather know-how', 'Gear care'] }, userId);
  const src = { id: null, url: 'demo://harborline-approved-copy.pdf' };
  // Logos (dark mark for light panels, light mark for dark panels)
  await ingestBuffer(brand.id, logoSvg('#0b2545'), { filename: 'harborline-logo-dark.svg', origin: 'fixture', kind: 'logo', variant: 'dark', meta: { commercial_ok: true } });
  await ingestBuffer(brand.id, logoSvg('#ffffff'), { filename: 'harborline-logo-light.svg', origin: 'fixture', kind: 'logo', variant: 'light', meta: { commercial_ok: true } });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xps-fixture-'));
  let pos = 0;
  for (const it of items) {
    const now = clock.iso();
    const r = q.run(`INSERT INTO items (brand_id, ext_id, name, kind, aliases, status, page_url, audience, features, tags, position, created_at, updated_at)
      VALUES (?, ?, ?, ?, '[]', 'approved', ?, ?, '[]', ?, ?, ?, ?)`, brand.id, it.ext_id, it.name, it.kind, it.page_url, DEMO_BRAND.profile.audience, JSON.stringify(it.tags), pos++, now, now);
    const itemId = Number(r.lastInsertRowid);
    for (const ev of it.evidence) {
      const e = addEvidenceCandidate(brand.id, { itemId, claim: ev.claim, excerpt: ev.claim, scope: 'model', modelRef: it.name, source: { ...src, url: `${it.page_url}` }, claimType: ev.type, risk: ev.risk || 'low' });
      if (e.id) q.run("UPDATE evidence SET status = 'approved', approved_at = ?, approved_by = ? WHERE id = ?", clock.iso(), userId, e.id);
    }
    const variants = it.ext_id === 'TIDE-30' ? [0, 1] : [0];
    for (const v of variants) {
      const res = await ingestBuffer(brand.id, await productImage(it, v), { filename: `${it.ext_id.toLowerCase()}-${v ? 'angle' : 'front'}.png`, origin: 'fixture', meta: { commercial_ok: true, description: `${it.name} on a plain light-grey studio background${v ? ', slightly angled' : ''}` } });
      setMatch(itemId, res.asset.id, 'confirmed', userId);
    }
    if (withClip && (it.ext_id === 'TIDE-30' || it.ext_id === 'TRAIL-LAMP')) {
      const clip = await productClip(path.join(tmp, `${it.ext_id.toLowerCase()}-clip.mp4`), await productImage(it, 0));
      const res = await ingestBuffer(brand.id, fs.readFileSync(clip), { filename: `${it.ext_id.toLowerCase()}-clip.mp4`, origin: 'fixture', meta: { commercial_ok: true, audio_authorized: true, description: `Slow push-in on the ${it.name}` } });
      setMatch(itemId, res.asset.id, 'confirmed', userId);
    }
  }
  // Category-level statement: describes the range, never a specific model.
  const cat = addEvidenceCandidate(brand.id, { claim: 'Harborline packs are certified waterproof to EN ISO 811', excerpt: 'Harborline packs are certified waterproof to EN ISO 811', scope: 'category', source: { id: null, url: 'https://harborline.example/' }, claimType: 'certification', risk: 'high' });
  if (cat.id) q.run("UPDATE evidence SET status = 'approved', approved_at = ? WHERE id = ?", clock.iso(), cat.id);
  if (withHistory) importCsv(brand.id, DEMO_HISTORY_CSV);
  else updateBrandJson(brand.id, 'options', { limited_history_ack: true }, userId);
  // Tag history posts with the items/angles they covered (as a reviewer would via "Mark published").
  const tide = q.get('SELECT id FROM items WHERE brand_id = ? AND ext_id = ?', brand.id, 'TIDE-30');
  if (withHistory && tide) q.run("UPDATE history_posts SET item_id = ?, angle = 'feature_in_context' WHERE brand_id = ? AND post_id = '1790000000000000001'", tide.id, brand.id);
  const style = await proposeStylesheet(brand.id, userId);
  approveStylesheet(brand.id, style.version, userId);
  const today = clock.now().toISOString().slice(0, 10);
  saveSchedule(brand.id, schedule || { interval_days: 2, local_time: '09:00', timezone: 'America/Los_Angeles', start_date: today }, userId);
  if (activate) setStatus(brand.id, 'active', userId);
  fs.rmSync(tmp, { recursive: true, force: true });
  return q.get('SELECT * FROM brands WHERE id = ?', brand.id);
}
