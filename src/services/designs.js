// Brand card designs rendered from code (reproducible, no generative imagery of products):
//   product  – eyebrow chip, headline, product contained on a white card, domain + logo footer
//   pair     – two product cards side by side (combo posts)
//   festival – brand-colour greeting card with generated light bokeh (no product depiction)
//   text     – headline + lead line card for topic/blog posts without an image
import fs from 'node:fs';
import crypto from 'node:crypto';
import sharp from 'sharp';
import { colorOf, contrast, readableOn, luminance } from './stylesheet.js';
import { fitHeadline } from './render.js';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function fontStack(style) {
  const f = style?.data?.typography?.heading?.family;
  const fb = style?.data?.typography?.fallbacks || ['Segoe UI', 'Arial', 'sans-serif'];
  return [f, ...fb].filter(Boolean).map((x) => (/\s/.test(x) ? `'${x}'` : x)).join(', ');
}

export function mix(hex, toward = '#000000', amount = 0.35) {
  const p = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const a = p(hex); const b = p(toward);
  return '#' + a.map((v, i) => Math.round(v + (b[i] - v) * amount).toString(16).padStart(2, '0')).join('');
}

function rng(seed) {
  let h = parseInt(crypto.createHash('sha1').update(String(seed)).digest('hex').slice(0, 8), 16) || 1;
  return () => { h ^= h << 13; h ^= h >>> 17; h ^= h << 5; return ((h >>> 0) % 100000) / 100000; };
}

/** Colour of a photo's border when it is near-uniform (studio backdrop), so the card blends with the photo. */
async function edgeColor(file) {
  try {
    const { data, info } = await sharp(fs.readFileSync(file)).resize(32, 32, { fit: 'fill' }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const px = [];
    for (let y = 0; y < info.height; y++) for (let x = 0; x < info.width; x++) if (x === 0 || y === 0 || x === info.width - 1 || y === info.height - 1) { const i = (y * info.width + x) * 3; px.push([data[i], data[i + 1], data[i + 2]]); }
    const mean = [0, 1, 2].map((c) => px.reduce((a, p) => a + p[c], 0) / px.length);
    const spread = Math.max(...px.map((p) => Math.max(...p.map((v, c) => Math.abs(v - mean[c])))));
    if (spread > 18) return '#ffffff';
    return '#' + mean.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
  } catch { return '#ffffff'; }
}

async function logoLayer(logoPath, maxW, maxH) {
  if (!logoPath || !fs.existsSync(logoPath)) return null;
  const { data, info } = await sharp(fs.readFileSync(logoPath), { density: 300 }).resize({ width: maxW, height: maxH, fit: 'inside' }).png().toBuffer({ resolveWithObject: true });
  const raw = await sharp(data).ensureAlpha().raw().toBuffer();
  let r = 0; let g = 0; let b = 0; let wsum = 0;
  for (let i = 0; i < raw.length; i += 4) { const a = raw[i + 3] / 255; r += raw[i] * a; g += raw[i + 1] * a; b += raw[i + 2] * a; wsum += a; }
  const hex = '#' + [r, g, b].map((v) => Math.round(v / Math.max(wsum, 1)).toString(16).padStart(2, '0')).join('');
  return { data, w: info.width, h: info.height, hex };
}

function textLines(lines, { x, y, size, lh, color, weight = 800, anchor = 'start', family, opacity = 1, spacing = 0 }) {
  return lines.map((l, i) => `<text x="${x}" y="${y + size + i * lh - Math.round(size * 0.12)}" text-anchor="${anchor}" font-family="${esc(family)}" font-weight="${weight}" font-size="${size}" fill="${color}" fill-opacity="${opacity}" letter-spacing="${spacing}">${esc(l)}</text>`).join('');
}

function chip(text, { x, y, size, bg, fg, family }) {
  const t = String(text || '').toUpperCase();
  const w = Math.round(t.length * size * 0.74 + size * 1.9);
  const h = Math.round(size * 1.9);
  return { svg: `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${h / 2}" fill="${bg}"/><text x="${x + size * 0.9}" y="${y + h / 2 + size * 0.36}" font-family="${esc(family)}" font-weight="700" font-size="${size}" fill="${fg}" letter-spacing="${Math.round(size * 0.08)}">${esc(t)}</text>`, w, h };
}

/**
 * Compose a card. Returns { buffer (PNG), checks } where checks feed validateStill (contrast, logo geometry, margins).
 * images: [{ stored_path, label? }] — products are always fit "contain" (never cropped or distorted).
 */
export async function composeCard({ W = 1080, H = 1350, kind = 'product', style, eyebrow, headline, lead, images = [], logoPath, logoLightPath, brandName, textSignature, domain, seed = '' }) {
  const m = Math.round(Math.min(W, H) * 0.06);
  const fam = fontStack(style);
  const primary = colorOf(style, 'primary'); const accent = colorOf(style, 'accent');
  const bg = colorOf(style, 'background'); const ink = colorOf(style, 'text');
  const dark = kind === 'festival' || kind === 'text';
  const base = dark ? primary : bg;
  const onBase = dark ? readableOn(primary) : ink;
  const headColor = dark ? onBase : (contrast(primary, bg) >= 4.5 ? primary : ink);
  const svg = [];
  const comps = [];
  const checks = { margin: m, kind };
  // Background
  if (kind === 'festival') {
    const r = rng(`${seed}:${brandName}`);
    svg.push(`<defs><radialGradient id="g" cx="50%" cy="45%" r="70%"><stop offset="0" stop-color="${mix(primary, '#ffffff', 0.18)}"/><stop offset="1" stop-color="${mix(primary, '#000000', 0.35)}"/></radialGradient></defs><rect width="${W}" height="${H}" fill="url(#g)"/>`);
    const glow = ['#fbbf24', '#ffffff', accent, '#fde68a'];
    for (let i = 0, placed = 0; placed < 30 && i < 200; i++) {
      const cx = Math.round(r() * W); const cy = Math.round(r() * H); const rad = Math.round(12 + r() * 110);
      if (cy + rad > H * 0.28 && cy - rad < H * 0.66 && cx + rad > W * 0.1 && cx - rad < W * 0.9) continue; // keep the greeting clear
      placed++;
      svg.push(`<circle cx="${cx}" cy="${cy}" r="${rad}" fill="${glow[i % glow.length]}" fill-opacity="${(0.06 + r() * 0.22).toFixed(2)}"/>`);
    }
    for (let i = 0; i < 10; i++) {
      const cx = Math.round(m + r() * (W - 2 * m)); const cy = Math.round(m + r() * (H * 0.22)); const s = Math.round(8 + r() * 16);
      svg.push(`<path d="M${cx} ${cy - s} L${cx + s * 0.28} ${cy - s * 0.28} L${cx + s} ${cy} L${cx + s * 0.28} ${cy + s * 0.28} L${cx} ${cy + s} L${cx - s * 0.28} ${cy + s * 0.28} L${cx - s} ${cy} L${cx - s * 0.28} ${cy - s * 0.28} Z" fill="#fff7d6" fill-opacity="0.8"/>`);
    }
  } else if (kind === 'text') {
    svg.push(`<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${primary}"/><stop offset="1" stop-color="${mix(primary, '#000000', 0.4)}"/></linearGradient></defs><rect width="${W}" height="${H}" fill="url(#g)"/>`);
    svg.push(`<circle cx="${W * 0.92}" cy="${H * 0.1}" r="${W * 0.32}" fill="${accent}" fill-opacity="0.18"/><circle cx="${W * 0.05}" cy="${H * 0.95}" r="${W * 0.22}" fill="#ffffff" fill-opacity="0.06"/>`);
  } else {
    svg.push(`<rect width="${W}" height="${H}" fill="${bg}"/><circle cx="${W * 0.96}" cy="${H * 0.03}" r="${W * 0.42}" fill="${primary}" fill-opacity="0.07"/><circle cx="${W * 0.02}" cy="${H * 0.98}" r="${W * 0.25}" fill="${accent}" fill-opacity="0.06"/>`);
  }
  // Logo (footer)
  const useLight = dark && logoLightPath && fs.existsSync(logoLightPath);
  const logoMaxW = Math.round(W * (kind === 'festival' ? 0.3 : 0.22)); const logoMaxH = Math.round(H * 0.06);
  const logo = await logoLayer(useLight ? logoLightPath : logoPath, logoMaxW, logoMaxH);
  const footerH = Math.max(logo?.h || 0, Math.round(H * 0.03)) + Math.round(m * 0.6);
  let y = kind === 'text' ? Math.round(H * 0.2) : m;
  if (kind === 'festival') {
    const fit = fitHeadline(headline, W - 2 * m, { max: Math.round(W * 0.12), min: Math.round(W * 0.07), maxLines: 2, charW: 0.6 });
    const lh = Math.round(fit.size * 1.1);
    const blockH = lh * fit.lines.length + Math.round(W * 0.05) * 2.4;
    const top = Math.round((H - footerH - blockH) / 2);
    svg.push(textLines(fit.lines, { x: W / 2, y: top, size: fit.size, lh, color: onBase, anchor: 'middle', family: fam }));
    const sub = `from all of us at ${brandName}`;
    const subSize = Math.round(W * 0.04);
    svg.push(`<rect x="${W / 2 - W * 0.08}" y="${top + lh * fit.lines.length + subSize * 0.6}" width="${W * 0.16}" height="4" rx="2" fill="#fbbf24"/>`);
    svg.push(textLines([sub], { x: W / 2, y: top + lh * fit.lines.length + subSize * 1.2, size: subSize, lh: subSize, color: onBase, weight: 500, anchor: 'middle', family: fam, opacity: 0.92 }));
    checks.textContrast = +contrast(onBase, primary).toFixed(2);
    checks.headline = { fontSize: fit.size, lines: fit.lines.length, minReadablePx: Math.round(W * 0.035) };
  } else {
    if (eyebrow) {
      const c = chip(eyebrow.length > 34 ? eyebrow.slice(0, 33) + '…' : eyebrow, { x: m, y, size: Math.round(W * 0.024), bg: dark ? '#ffffff' : accent, fg: dark ? primary : readableOn(accent), family: fam });
      svg.push(c.svg); y += c.h + Math.round(m * 0.45);
    }
    const maxLines = kind === 'text' ? 4 : 2;
    const fit = fitHeadline(headline || '', W - 2 * m, { max: Math.round(W * (kind === 'text' ? 0.085 : 0.075)), min: Math.round(W * 0.045), maxLines, charW: 0.6 });
    const lh = Math.round(fit.size * 1.12);
    if (headline) { svg.push(textLines(fit.lines, { x: m, y, size: fit.size, lh, color: headColor, family: fam })); y += lh * fit.lines.length + Math.round(m * 0.5); }
    checks.textContrast = +contrast(headColor, dark ? primary : bg).toFixed(2);
    checks.headline = { fontSize: fit.size, lines: fit.lines.length, minReadablePx: Math.round(W * 0.035) };
    if (kind === 'text' && lead) {
      const lf = fitHeadline(lead, W - 2 * m, { max: Math.round(W * 0.038), min: Math.round(W * 0.03), maxLines: 4, charW: 0.52 });
      svg.push(textLines(lf.lines, { x: m, y: y + m * 0.2, size: lf.size, lh: Math.round(lf.size * 1.4), color: onBase, weight: 400, family: fam, opacity: 0.88 }));
    }
    // Product card(s)
    if (kind === 'product' || kind === 'pair') {
      const cardTop = y + Math.round(m * 0.2);
      const cardBottom = H - m - footerH;
      const gap = Math.round(m * 0.5);
      const n = kind === 'pair' ? Math.min(2, images.length) : 1;
      const cw = Math.round((W - 2 * m - gap * (n - 1)) / n);
      const labelSize = Math.round(W * 0.03);
      const labelH = kind === 'pair' ? Math.round(labelSize * 1.25 * 2 + labelSize * 0.8) : 0;
      // Pair cards are only as tall as a square photo + two label lines, centred in the free space.
      const avail = cardBottom - cardTop;
      const ch = kind === 'pair' ? Math.min(avail, cw + labelH) : avail;
      const offsetY = kind === 'pair' ? Math.round((avail - ch) / 2) : 0;
      checks.cardBottom = cardBottom;
      for (let i = 0; i < n; i++) {
        const cx = m + i * (cw + gap);
        const cy = cardTop + offsetY;
        const img = images[i];
        const fill = img ? await edgeColor(img.stored_path) : '#ffffff';
        svg.push(`<rect x="${cx}" y="${cy + 14}" width="${cw}" height="${ch}" rx="36" fill="#0f172a" fill-opacity="0.10" filter="url(#sh)"/><rect x="${cx}" y="${cy}" width="${cw}" height="${ch}" rx="36" fill="${fill}"/>`);
        const pad = Math.round(Math.min(cw, ch) * 0.06);
        const boxW = cw - pad * 2; const boxH = ch - pad * 2 - labelH;
        if (img) {
          const p = await sharp(fs.readFileSync(img.stored_path), { limitInputPixels: 80e6 }).rotate().resize({ width: boxW, height: boxH, fit: 'contain', background: fill }).flatten({ background: fill }).png().toBuffer({ resolveWithObject: true });
          comps.push({ input: p.data, left: cx + pad + Math.round((boxW - p.info.width) / 2), top: cy + pad + Math.round((boxH - p.info.height) / 2) });
          if (i === 0) checks.productFit = { box: [boxW, boxH], placed: [p.info.width, p.info.height], fit: 'contain' };
        }
        if (labelH && img?.label) {
          const lf = fitHeadline(img.label, cw - pad * 2, { max: labelSize, min: Math.round(labelSize * 0.8), maxLines: 2, charW: 0.58 });
          svg.push(textLines(lf.lines, { x: cx + cw / 2, y: cy + ch - pad - labelH + Math.round(labelSize * 0.4), size: lf.size, lh: Math.round(lf.size * 1.25), color: contrast(ink, fill) >= 4.5 ? ink : readableOn(fill), weight: 700, anchor: 'middle', family: fam }));
        }
      }
      svg.unshift(`<defs><filter id="sh" x="-10%" y="-10%" width="120%" height="130%"><feGaussianBlur stdDeviation="16"/></filter></defs>`);
    }
  }
  // Footer: domain left, logo right (festival: centred logo)
  if (domain && kind !== 'festival') svg.push(textLines([domain], { x: m, y: H - m - Math.round(H * 0.026) - 4, size: Math.round(W * 0.026), lh: 0, color: onBase, weight: 600, family: fam, opacity: 0.75 }));
  if (logo) {
    const left = kind === 'festival' ? Math.round((W - logo.w) / 2) : W - m - logo.w;
    const top = H - m - logo.h;
    const behind = kind === 'festival' || kind === 'text' ? primary : bg;
    const cr = contrast(logo.hex, behind);
    if (cr < 2.2) {
      const pad = Math.round(logo.h * 0.35);
      svg.push(`<rect x="${left - pad}" y="${top - pad}" width="${logo.w + pad * 2}" height="${logo.h + pad * 2}" rx="${pad}" fill="${luminance(logo.hex) > 0.4 ? '#111111' : '#ffffff'}" fill-opacity="0.92"/>`);
    }
    comps.push({ input: logo.data, left, top });
    checks.logo = { width: logo.w, height: logo.h, left, top, clearSpacePx: Math.round(logo.h * 0.5), inSafeZone: left >= m && top + logo.h <= H - m && (!checks.cardBottom || top >= checks.cardBottom), aspectPreserved: true, contrastVsPanel: +cr.toFixed(2), variant: useLight ? 'light' : 'primary' };
  } else if (textSignature) {
    svg.push(textLines([brandName], { x: W - m, y: H - m - Math.round(W * 0.04), size: Math.round(W * 0.032), lh: 0, color: onBase, weight: 800, anchor: 'end', family: fam }));
    checks.logo = { textSignature: true };
  } else checks.logo = { missing: true };
  const layer = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">${svg.join('')}</svg>`);
  const buffer = await sharp(layer).composite(comps).png().toBuffer();
  checks.bandHeight = 0;
  return { buffer, checks, base };
}
