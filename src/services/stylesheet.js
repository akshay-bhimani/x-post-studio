// Versioned brand stylesheet with per-field provenance, tentative markers and conflict flags.
import sharp from 'sharp';
import fs from 'node:fs';
import { q, j } from '../db.js';
import { clock } from '../lib/util.js';
import { normHex } from './research.js';
import { logoAssets } from './media.js';
import { audit } from './brands.js';

export const FALLBACK = { primary: '#1f2937', accent: '#2563eb', background: '#f8fafc', text: '#111827', onPrimary: '#ffffff' };

export function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(normHex(hex).slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
export function contrast(a, b) {
  const [l1, l2] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
}
export function readableOn(bg) { return contrast(bg, '#ffffff') >= contrast(bg, '#111111') ? '#ffffff' : '#111111'; }

async function dominantColors(file) {
  try {
    const { data, info } = await sharp(fs.readFileSync(file)).resize(48, 48, { fit: 'inside' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const counts = new Map();
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 128) continue;
      const [r, g, b] = [data[i], data[i + 1], data[i + 2]].map((c) => Math.round(c / 32) * 32 > 255 ? 255 : Math.round(c / 32) * 32);
      const max = Math.max(r, g, b); const min = Math.min(r, g, b);
      if (max - min < 24 && (max > 225 || max < 40)) continue; // skip near-white/near-black
      const hex = '#' + [r, g, b].map((c) => c.toString(16).padStart(2, '0')).join('');
      counts.set(hex, (counts.get(hex) || 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([hex]) => hex);
  } catch { return []; }
}

/** Parse brand guideline text (approved copy/guidelines sources) for explicit colors and fonts. */
export function parseGuidelines(text) {
  const out = { colors: {}, fonts: {}, terms_use: [], terms_avoid: [] };
  for (const m of String(text).matchAll(/\b(primary|secondary|accent|background|text)\b[^#\n]{0,30}(#[0-9a-f]{6}|#[0-9a-f]{3})\b/gi)) out.colors[m[1].toLowerCase()] = normHex(m[2]);
  for (const m of String(text).matchAll(/\b(heading|headline|display|body)\s*(?:font|typeface)?\s*[:=-]\s*([A-Z][\w ]{2,40})/g)) out.fonts[/body/i.test(m[1]) ? 'body' : 'heading'] = m[2].trim();
  for (const m of String(text).matchAll(/\b(?:avoid|do not use|never use)\s*[:-]\s*([^\n]+)/gi)) out.terms_avoid.push(...m[1].split(/[,;]/).map((s) => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean));
  for (const m of String(text).matchAll(/\b(?:use|preferred terms?)\s*[:-]\s*([^\n]+)/gi)) out.terms_use.push(...m[1].split(/[,;]/).map((s) => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean));
  return out;
}

/** Build a proposed stylesheet from guidelines (authoritative), official logo and site (tentative), else defaults. */
export async function proposeStylesheet(brandId, userId = null) {
  const brand = q.get('SELECT * FROM brands WHERE id = ?', brandId);
  const profile = j(brand.profile, {});
  const prefs = j(brand.prefs, {});
  const research = profile.research || {};
  const guideText = q.all(`SELECT sv.text FROM sources s JOIN source_versions sv ON sv.id = (SELECT MAX(id) FROM source_versions WHERE source_id = s.id)
    WHERE s.brand_id = ? AND s.enabled = 1 AND s.kind IN ('guidelines','approved_copy')`, brandId).map((r) => r.text).join('\n');
  const guide = parseGuidelines(guideText);
  const logos = logoAssets(brandId).filter((l) => !l.restricted);
  const logoColors = logos[0] ? await dominantColors(logos[0].stored_path) : [];
  const prov = {}; const conflicts = [];
  const pick = (field, candidates) => {
    const present = candidates.filter((c) => c.value);
    if (!present.length) return null;
    const chosen = present[0];
    prov[field] = { source: chosen.source, ref: chosen.ref || null, tentative: chosen.source !== 'brand guidelines' && chosen.source !== 'user' };
    const distinct = [...new Set(present.filter((c) => c.authoritative).map((c) => String(c.value).toLowerCase()))];
    if (distinct.length > 1) conflicts.push({ field, values: present.filter((c) => c.authoritative).map((c) => ({ value: c.value, source: c.source })), note: 'Sources disagree; rule withheld until resolved' });
    return chosen.value;
  };
  const siteVarPrimary = Object.entries(research.colors?.vars || {}).find(([k]) => /primary|brand/i.test(k))?.[1];
  const siteVarAccent = Object.entries(research.colors?.vars || {}).find(([k]) => /accent|secondary/i.test(k))?.[1];
  const primary = pick('colors.primary', [
    { value: guide.colors.primary, source: 'brand guidelines', authoritative: true },
    { value: profile.brand_colors?.primary, source: 'user', authoritative: true },
    { value: siteVarPrimary, source: 'website CSS variable', ref: research.website, authoritative: !guide.colors.primary },
    { value: logoColors[0], source: 'official logo (dominant color)' },
    { value: research.colors?.themeColor, source: 'website theme-color' },
    { value: research.colors?.frequent?.[0]?.hex, source: 'website CSS (most frequent)' },
  ]);
  const accent = pick('colors.accent', [
    { value: guide.colors.accent || guide.colors.secondary, source: 'brand guidelines', authoritative: true },
    { value: profile.brand_colors?.accent, source: 'user', authoritative: true },
    { value: siteVarAccent, source: 'website CSS variable', ref: research.website },
    { value: logoColors[1], source: 'official logo (secondary color)' },
    { value: research.colors?.frequent?.[1]?.hex, source: 'website CSS' },
  ]);
  const background = pick('colors.background', [{ value: guide.colors.background, source: 'brand guidelines', authoritative: true }, { value: FALLBACK.background, source: 'default' }]);
  const textColor = pick('colors.text', [{ value: guide.colors.text, source: 'brand guidelines', authoritative: true }, { value: FALLBACK.text, source: 'default' }]);
  const heading = pick('typography.heading', [
    { value: guide.fonts.heading, source: 'brand guidelines', authoritative: true },
    { value: profile.fonts?.heading, source: 'user', authoritative: true },
    { value: research.fonts?.[0], source: 'website CSS', ref: research.website },
    { value: 'Arial', source: 'default' },
  ]);
  const body = pick('typography.body', [
    { value: guide.fonts.body, source: 'brand guidelines', authoritative: true },
    { value: profile.fonts?.body, source: 'user', authoritative: true },
    { value: research.fonts?.[1] || research.fonts?.[0], source: 'website CSS', ref: research.website },
    { value: 'Arial', source: 'default' },
  ]);
  const examples = q.all("SELECT text, url FROM history_posts WHERE brand_id = ? AND text <> '' ORDER BY posted_at DESC LIMIT 3", brandId).map((h) => ({ text: h.text, source: h.url || 'imported history' }));
  const data = {
    logo: {
      primary_asset_id: logos.find((l) => l.variant !== 'dark' && l.variant !== 'light')?.id || logos[0]?.id || null,
      light_asset_id: logos.find((l) => l.variant === 'light')?.id || null,
      dark_asset_id: logos.find((l) => l.variant === 'dark')?.id || null,
      clear_space_ratio: 0.5, placement: 'bottom-right', max_width_ratio: 0.2, min_width_px: 96,
      text_signature: !logos.length,
    },
    colors: [
      { role: 'primary', hex: primary || FALLBACK.primary },
      { role: 'accent', hex: accent || FALLBACK.accent },
      { role: 'background', hex: background },
      { role: 'text', hex: textColor },
    ],
    typography: { heading: { family: heading, weight: 700 }, body: { family: body, weight: 400 }, fallbacks: ['Segoe UI', 'Helvetica Neue', 'Arial', 'Noto Sans', 'sans-serif'] },
    image_treatment: { fit: 'contain', no_color_filters: true, no_distortion: true, background: 'brand panel', notes: 'Keep product proportions, colors and markings exactly as photographed.' },
    layout: { still: { width: 1080, height: 1350 }, landscape: { width: 1280, height: 720 }, margin_ratio: 0.06, headline_max_lines: 3, grid: '12-column, 6% outer margin', safe_zone: 'Keep text and logo out of the outer 6% on all sides' },
    voice: {
      tone: profile.voice || '', language: profile.language || 'en',
      hooks: ['A specific buyer question', 'A practical selection tip', 'One verified feature shown in use'],
      ctas: [profile.cta].filter(Boolean),
      terms_use: guide.terms_use,
      terms_avoid: [...new Set([...(guide.terms_avoid || []), ...(prefs.prohibited_terms || [])])],
    },
    examples,
    provenance: prov,
    conflicts,
  };
  for (const c of conflicts) {
    // Withhold conflicting rules: renderer falls back to neutral values for these.
    if (c.field === 'colors.primary') data.colors[0].hex = FALLBACK.primary, data.colors[0].withheld = true;
    if (c.field === 'colors.accent') data.colors[1].hex = FALLBACK.accent, data.colors[1].withheld = true;
  }
  return saveStylesheet(brandId, data, userId, 'proposed');
}

export function saveStylesheet(brandId, data, userId, status = 'proposed') {
  const version = (q.get('SELECT MAX(version) v FROM stylesheets WHERE brand_id = ?', brandId)?.v || 0) + 1;
  q.run('INSERT INTO stylesheets (brand_id, version, data, status, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)', brandId, version, JSON.stringify(data), status, userId, clock.iso());
  audit(userId, brandId, 'stylesheet.save', `v${version}`, { status });
  return currentStylesheet(brandId, { includeProposed: true });
}

export function approveStylesheet(brandId, version, userId) {
  q.run("UPDATE stylesheets SET status = 'superseded' WHERE brand_id = ? AND status = 'approved'", brandId);
  q.run("UPDATE stylesheets SET status = 'approved' WHERE brand_id = ? AND version = ?", brandId, version);
  audit(userId, brandId, 'stylesheet.approve', `v${version}`);
}

export function currentStylesheet(brandId, { includeProposed = true } = {}) {
  const row = q.get("SELECT * FROM stylesheets WHERE brand_id = ? AND status = 'approved' ORDER BY version DESC LIMIT 1", brandId)
    || (includeProposed ? q.get('SELECT * FROM stylesheets WHERE brand_id = ? ORDER BY version DESC LIMIT 1', brandId) : null);
  if (!row) return null;
  return { ...row, data: j(row.data, {}) };
}

export function colorOf(style, role) {
  return style?.data?.colors?.find((c) => c.role === role)?.hex || FALLBACK[role] || FALLBACK.primary;
}
