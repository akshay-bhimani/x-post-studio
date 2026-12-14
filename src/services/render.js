// Reproducible media rendering from approved brand assets + deterministic validation.
// Stills: sharp (SVG overlay for type, logo composited with clear space). Video/GIF: FFmpeg with argument arrays.
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { config, ensureDir } from '../config.js';
import { sha256 } from '../lib/util.js';
import { run, ffprobe, decodeCheck } from '../lib/ffmpeg.js';
import { dhash } from './media.js';
import { colorOf, contrast, readableOn, luminance } from './stylesheet.js';
import { loadRules } from './checks.js';
import { composeCard } from './designs.js';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function wrap(text, maxChars, maxLines) {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  const lines = []; let cur = '';
  for (const w of words) {
    if ((cur + ' ' + w).trim().length <= maxChars) cur = (cur + ' ' + w).trim();
    else { if (cur) lines.push(cur); cur = w; }
  }
  if (cur) lines.push(cur);
  if (lines.length > maxLines) return null;
  return lines;
}

/** Fit headline: largest font size (from max down) whose wrapped lines fit width & line count. */
export function fitHeadline(text, width, { max = 76, min = 40, maxLines = 3, charW = 0.56 } = {}) {
  for (let size = max; size >= min; size -= 4) {
    const lines = wrap(text, Math.floor(width / (size * charW)), maxLines);
    if (lines) return { size, lines };
  }
  return { size: min, lines: wrap(text, Math.floor(width / (min * charW)), 99)?.slice(0, maxLines) || [] };
}

function fontStack(style, role = 'heading') {
  const f = style?.data?.typography?.[role]?.family;
  const fb = style?.data?.typography?.fallbacks || ['Segoe UI', 'Arial', 'sans-serif'];
  return [f, ...fb].filter(Boolean).map((x) => (/\s/.test(x) ? `'${x}'` : x)).join(', ');
}

/**
 * Build the brand overlay (headline band + logo/signature) as a transparent PNG at W×H.
 * Returns { png, checks } — checks record contrast, logo geometry and safe-zone compliance.
 */
export async function buildOverlay({ W, H, headline, style, logoPath, brandName, textSignature, bandOpaque = true, compact = false }) {
  const margin = Math.round(Math.min(W, H) * (style?.data?.layout?.margin_ratio || 0.06));
  const primary = colorOf(style, 'primary');
  let onPrimary = readableOn(primary);
  const checks = { margin, primary, onPrimary };
  let bandH = 0;
  let svgText = '';
  if (headline) {
    const fit = compact
      ? fitHeadline(headline, W - margin * 2, { max: Math.round(Math.min(W, H) * 0.075), min: Math.round(Math.min(W, H) * 0.05), maxLines: 2 })
      : fitHeadline(headline, W - margin * 2, { max: Math.round(W * 0.07), min: Math.round(W * 0.04), maxLines: style?.data?.layout?.headline_max_lines || 3 });
    const lh = Math.round(fit.size * 1.18);
    bandH = margin * 2 + lh * fit.lines.length;
    checks.headline = { fontSize: fit.size, lines: fit.lines.length, minReadablePx: Math.round(Math.min(W, H) * 0.035) };
    checks.textContrast = +contrast(onPrimary, primary).toFixed(2);
    svgText = `<rect x="0" y="0" width="${W}" height="${bandH}" fill="${primary}" fill-opacity="${bandOpaque ? 1 : 0.88}"/>` +
      fit.lines.map((l, i) => `<text x="${margin}" y="${margin + fit.size + i * lh - Math.round(fit.size * 0.12)}" font-family="${esc(fontStack(style))}" font-weight="700" font-size="${fit.size}" fill="${onPrimary}">${esc(l)}</text>`).join('');
  }
  const layers = [{ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">${svgText}</svg>`), top: 0, left: 0 }];
  const bg = colorOf(style, 'background');
  if (logoPath && fs.existsSync(logoPath)) {
    const maxW = Math.round(W * (compact ? 0.16 : style?.data?.logo?.max_width_ratio || 0.2));
    const logoW = Math.max(Math.min(maxW, W - margin * 2), Math.min(style?.data?.logo?.min_width_px || 96, maxW));
    const logo = sharp(fs.readFileSync(logoPath), { density: 300 }).resize({ width: logoW, fit: 'inside', withoutEnlargement: false });
    const { data: logoBuf, info } = await logo.png().toBuffer({ resolveWithObject: true });
    const clear = Math.round(info.height * (style?.data?.logo?.clear_space_ratio ?? 0.5));
    const left = W - margin - info.width; const top = H - margin - info.height;
    // Contrast of the logo against the panel behind it; add a neutral plate if too low.
    const stats = await sharp(logoBuf).stats();
    const ch = stats.channels;
    const alphaMean = ch[3] ? ch[3].mean / 255 : 1;
    const logoHex = '#' + [ch[0].mean, ch[1].mean, ch[2].mean].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
    let plate = null;
    const cr = contrast(logoHex, bg);
    if (cr < 2.2 && alphaMean < 0.95) {
      const plateColor = luminance(logoHex) > 0.4 ? '#111111' : '#ffffff';
      plate = plateColor;
      const pad = Math.round(clear * 0.6);
      layers.push({ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${info.width + pad * 2}" height="${info.height + pad * 2}"><rect width="100%" height="100%" rx="${pad}" fill="${plateColor}"/></svg>`), left: left - pad, top: top - pad });
    }
    layers.push({ input: logoBuf, left, top });
    checks.logo = { width: info.width, height: info.height, left, top, clearSpacePx: clear, inSafeZone: left >= margin && top >= margin + bandH + clear, aspectPreserved: true, contrastVsPanel: +cr.toFixed(2), plate };
  } else if (textSignature) {
    const size = Math.round(W * 0.03);
    layers.push({ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${size * 2}"><text x="${W - margin}" y="${size * 1.3}" text-anchor="end" font-family="${esc(fontStack(style))}" font-weight="700" font-size="${size}" fill="${readableOn(bg)}">${esc(brandName)}</text></svg>`), left: 0, top: H - margin - size * 2 });
    checks.logo = { textSignature: true };
  } else checks.logo = { missing: true };
  const png = await sharp({ create: { width: W, height: H, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).composite(layers).png().toBuffer();
  checks.bandHeight = bandH;
  return { png, checks };
}

/** Area for moving footage: below the headline band and above the logo strip, so overlays never cover the product. */
export function footageArea(W, H, checks) {
  const top = checks.bandHeight || 0;
  const bottom = checks.logo?.top ? checks.logo.top - Math.round(checks.margin / 2) : H - Math.round(checks.margin / 2);
  const h = Math.max(2, (bottom - top) - ((bottom - top) % 2));
  return { x: 0, y: top, w: W, h };
}

async function finalizeFile(file, extra = {}) {
  const buf = fs.readFileSync(file);
  return { file, size: buf.length, sha256: sha256(buf), ...extra };
}

/** Still image: product contained (never cropped or distorted) on a brand panel, headline band, logo. */
/** Still image: product contained (never cropped or distorted) on a white card, eyebrow + headline, logo footer. */
export async function renderStill({ outDir, asset, style, headline, eyebrow = '', logoPath, logoLightPath = null, brandName, textSignature, domain = '', size = null, name = 'primary.jpg', kind = 'product', images = null, lead = '', seed = '' }) {
  ensureDir(outDir);
  const W = size?.width || style?.data?.layout?.still?.width || 1080;
  const H = size?.height || style?.data?.layout?.still?.height || 1350;
  const imgs = images || (asset ? [asset] : []);
  const card = await composeCard({ W, H, kind, style, eyebrow, headline, lead, images: imgs, logoPath, logoLightPath, brandName, textSignature, domain, seed });
  const out = path.join(outDir, name);
  await sharp(card.buffer).flatten({ background: card.base }).jpeg({ quality: 90, mozjpeg: true, chromaSubsampling: '4:2:0' }).toFile(out); // metadata is never copied
  const meta = await sharp(out).metadata();
  return finalizeFile(out, { kind: 'image', mime: 'image/jpeg', width: meta.width, height: meta.height, dhash: await dhash(out), layoutChecks: card.checks, productFit: card.checks.productFit || null, design: kind });
}

/** Short vertical MP4 made from approved product photos (slow push-in + crossfades, silent, brand overlay on every frame). */
export async function renderPhotoVideo({ outDir, assets, style, headline, eyebrow, logoPath, logoLightPath, brandName, textSignature, domain }) {
  ensureDir(outDir);
  const stills = assets.filter((a) => a.kind === 'image').slice(0, 3);
  if (!stills.length) throw Object.assign(new Error('No approved photos for a photo video'), { code: 'BAD_CLIP' });
  const W = 720; const H = 1280; const hold = 3.2; const fade = 0.6;
  const frames = [];
  for (let i = 0; i < stills.length; i++) {
    const f = await renderStill({ outDir, asset: stills[i], style, headline, eyebrow, logoPath, logoLightPath, brandName, textSignature, domain, size: { width: W, height: H }, name: `_pv${i}.jpg` });
    frames.push(f);
  }
  const args = ['-y', '-hide_banner', '-loglevel', 'error'];
  frames.forEach((f) => args.push('-loop', '1', '-framerate', '30', '-t', String(hold + fade), '-i', f.file));
  let chain = '';
  frames.forEach((_, i) => { chain += `[${i}:v]scale=${W * 2}:${H * 2},zoompan=z='1+0.0004*in':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${W}x${H}:fps=30,setsar=1[z${i}];`; });
  let last = '[z0]';
  for (let i = 1; i < frames.length; i++) { chain += `${last}[z${i}]xfade=transition=fade:duration=${fade}:offset=${(hold * i + fade * (i - 1) - fade * (i - 1)).toFixed(2)}[x${i}];`; last = `[x${i}]`; }
  chain += `${last}format=yuv420p[v]`;
  const out = path.join(outDir, 'primary.mp4');
  args.push('-filter_complex', chain, '-map', '[v]', '-an', '-c:v', 'libx264', '-profile:v', 'high', '-preset', 'medium', '-pix_fmt', 'yuv420p', '-r', '30', '-g', '60', '-keyint_min', '30', '-sc_threshold', '0',
    '-b:v', '5000k', '-maxrate', '6000k', '-bufsize', '10000k', '-movflags', '+faststart', '-map_metadata', '-1', out);
  await run('ffmpeg', args, { timeoutMs: 300000 });
  const thumb = path.join(outDir, 'thumbnail.jpg');
  fs.copyFileSync(frames[0].file, thumb);
  frames.forEach((f) => fs.rmSync(f.file, { force: true }));
  const p = await ffprobe(out);
  const r = await finalizeFile(out, { kind: 'video', mime: 'video/mp4', width: W, height: H, duration: p.duration, audio: 'none (silent photo video)', cuts: [], layoutChecks: frames[0].layoutChecks, dhash: await dhash(thumb) });
  r.thumbnail = await finalizeFile(thumb, { kind: 'image', mime: 'image/jpeg' });
  r.cutNote = `Vertical 720×1280 video built from ${stills.length} approved photo(s): ${hold}s per photo with a slow push-in and ${fade}s crossfades, ${p.duration.toFixed(1)}s total, silent; headline and logo on screen throughout.`;
  return r;
}

export async function validateStill(m) {
  const lim = loadRules().limits;
  const issues = [];
  const meta = await sharp(m.file).metadata();
  if (!['jpeg', 'png'].includes(meta.format)) issues.push(`Unexpected format ${meta.format}`);
  if (m.size > lim.image.max_bytes) issues.push(`Image is ${m.size} bytes (max ${lim.image.max_bytes})`);
  if (meta.exif || meta.icc && meta.icc.length > 4096 || meta.xmp || meta.iptc) issues.push('Image still carries metadata (EXIF/XMP/IPTC)');
  if (meta.width < 600 || meta.height < 335) issues.push('Image smaller than 600×335');
  const ratio = meta.width / meta.height;
  if (ratio < 0.5 || ratio > 2.5) issues.push(`Aspect ratio ${ratio.toFixed(2)} outside the safe range`);
  const lc = m.layoutChecks || {};
  if (lc.textContrast && lc.textContrast < 4.5) issues.push(`Headline contrast ${lc.textContrast}:1 below 4.5:1`);
  if (lc.headline && lc.headline.fontSize < lc.headline.minReadablePx) issues.push('Headline font too small for mobile');
  if (lc.logo?.missing) issues.push('No logo and text signature not enabled');
  if (lc.logo && lc.logo.inSafeZone === false) issues.push('Logo violates clear space / safe zone');
  return { ok: issues.length === 0, issues, width: meta.width, height: meta.height, format: meta.format, bytes: m.size };
}

/** Detect black/frozen spans and return the "live" intervals inside [0, duration]. */
export async function liveIntervals(file, duration) {
  const { stderr } = await run('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-an', '-vf', 'blackdetect=d=0.25:pix_th=0.10,freezedetect=n=0.001:d=0.75', '-f', 'null', '-'], { timeoutMs: 120000 });
  const dead = [];
  for (const m of stderr.matchAll(/black_start:([\d.]+)\s+black_end:([\d.]+)/g)) dead.push([+m[1], +m[2]]);
  const fs0 = [...stderr.matchAll(/freeze_start:\s*([\d.]+)/g)].map((m) => +m[1]);
  const fe0 = [...stderr.matchAll(/freeze_end:\s*([\d.]+)/g)].map((m) => +m[1]);
  fs0.forEach((s, i) => dead.push([s, fe0[i] ?? duration]));
  dead.sort((a, b) => a[0] - b[0]);
  const live = []; let t = 0;
  for (const [a, b] of dead) { if (a - t > 0.4) live.push([t, a]); t = Math.max(t, b); }
  if (duration - t > 0.4) live.push([t, duration]);
  return { live, dead };
}

function pickWindow(live, maxDur) {
  const out = []; let total = 0;
  for (const [a, b] of live) {
    if (total >= maxDur || out.length >= 3) break;
    const take = Math.min(b - a, maxDur - total);
    out.push([+a.toFixed(3), +(a + take).toFixed(3)]); total += take;
  }
  return { intervals: out, total };
}

function shiftSrt(srtText, intervals) {
  const toS = (t) => { const [h, m, s] = t.replace(',', '.').split(':'); return +h * 3600 + +m * 60 + +s; };
  const fmt = (x) => { const ms = Math.max(0, Math.round(x * 1000)); const h = Math.floor(ms / 3600000); const m = Math.floor(ms / 60000) % 60; const s = Math.floor(ms / 1000) % 60; return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`; };
  const cues = [];
  for (const block of srtText.split(/\r?\n\r?\n/)) {
    const m = block.match(/(\d\d:\d\d:\d\d[,.]\d{3})\s*-->\s*(\d\d:\d\d:\d\d[,.]\d{3})\s*\r?\n([\s\S]+)/);
    if (!m) continue;
    let a = toS(m[1]); let b = toS(m[2]);
    let offset = 0; let mapped = null;
    for (const [s, e] of intervals) {
      if (b > s && a < e) { mapped = [offset + Math.max(a, s) - s, offset + Math.min(b, e) - s]; break; }
      offset += e - s;
    }
    if (mapped) cues.push(`${cues.length + 1}\n${fmt(mapped[0])} --> ${fmt(mapped[1])}\n${m[3].trim()}`);
  }
  return cues.join('\n\n') + '\n';
}

/** Edited short MP4 from an approved clip: dead time removed, brand overlay, conservative X-compatible encode. */
export async function renderVideo({ outDir, asset, style, headline, logoPath, brandName, textSignature, maxDuration = 15 }) {
  ensureDir(outDir);
  const probe = await ffprobe(asset.stored_path);
  if (!probe.video || !(probe.duration > 0.5)) throw Object.assign(new Error('Clip has no decodable video stream'), { code: 'BAD_CLIP' });
  const { live, dead } = await liveIntervals(asset.stored_path, probe.duration);
  const { intervals, total } = pickWindow(live, maxDuration);
  if (total < 2) throw Object.assign(new Error(`Clip has only ${total.toFixed(1)}s of usable footage after removing dead time`), { code: 'BAD_CLIP' });
  const portrait = probe.video.height > probe.video.width * 1.15;
  const square = !portrait && Math.abs(probe.video.height - probe.video.width) / probe.video.width < 0.15;
  const [W, H] = portrait ? [720, 1280] : square ? [720, 720] : [1280, 720];
  const overlay = await buildOverlay({ W, H, headline, style, logoPath, brandName, textSignature, compact: true });
  const area = footageArea(W, H, overlay.checks);
  const overlayPath = path.join(outDir, '_overlay.png');
  fs.writeFileSync(overlayPath, overlay.png);
  const bg = colorOf(style, 'background').replace('#', '0x');
  const sel = intervals.map(([a, b]) => `between(t,${a},${b})`).join('+');
  const keepAudio = !!(probe.audio && asset.audio_authorized);
  let filter = `[0:v]select='${sel}',setpts=N/FRAME_RATE/TB,fps=30,scale=${area.w}:${area.h}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${W}:${H}:(ow-iw)/2:${area.y}+(${area.h}-ih)/2:color=${bg},setsar=1[v0];[v0][1:v]overlay=0:0:format=auto,format=yuv420p[v]`;
  if (keepAudio) filter += `;[0:a]aselect='${sel}',asetpts=N/SR/TB,loudnorm=I=-16:TP=-1.5:LRA=11,aresample=44100[a]`;
  const out = path.join(outDir, 'primary.mp4');
  const args = ['-y', '-hide_banner', '-loglevel', 'error', '-i', asset.stored_path, '-loop', '1', '-i', overlayPath, '-filter_complex', filter, '-map', '[v]'];
  if (keepAudio) args.push('-map', '[a]', '-c:a', 'aac', '-b:a', '128k', '-ac', '2');
  else args.push('-an');
  args.push('-c:v', 'libx264', '-profile:v', 'high', '-preset', 'medium', '-pix_fmt', 'yuv420p', '-r', '30', '-g', '60', '-keyint_min', '30', '-sc_threshold', '0',
    '-b:v', '5000k', '-maxrate', '6000k', '-bufsize', '10000k', '-t', String(total.toFixed(3)), '-movflags', '+faststart', '-map_metadata', '-1', '-map_chapters', '-1', out);
  await run('ffmpeg', args, { timeoutMs: 300000 });
  fs.rmSync(overlayPath, { force: true });
  const thumb = path.join(outDir, 'thumbnail.jpg');
  await run('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-ss', '0.4', '-i', out, '-frames:v', '1', '-q:v', '3', '-map_metadata', '-1', thumb]);
  const result = await finalizeFile(out, { kind: 'video', mime: 'video/mp4', width: W, height: H, duration: total, audio: keepAudio ? 'original (authorized, loudness-normalized)' : 'removed', cuts: intervals, deadTimeRemoved: dead, layoutChecks: overlay.checks, dhash: await dhash(thumb) });
  result.thumbnail = await finalizeFile(thumb, { kind: 'image', mime: 'image/jpeg' });
  result.cutNote = `Cut ${intervals.map(([a, b]) => `${a.toFixed(1)}–${b.toFixed(1)}s`).join(', ')} from ${path.basename(asset.filename)} (${probe.duration.toFixed(1)}s source); ${dead.length} dead/static span(s) removed; ${W}×${H} ${portrait ? 'vertical' : square ? 'square' : 'landscape'}; audio ${keepAudio ? 'kept (authorized) and normalized to −16 LUFS' : 'removed'}; headline on screen from frame one for sound-off viewing.`;
  if (asset.has_speech && keepAudio) {
    if (asset.transcript_path && fs.existsSync(asset.transcript_path)) {
      const srt = path.join(outDir, 'captions.srt');
      fs.writeFileSync(srt, shiftSrt(fs.readFileSync(asset.transcript_path, 'utf8'), intervals));
      result.srt = await finalizeFile(srt, { kind: 'captions', mime: 'application/x-subrip' });
    } else result.captionIssue = 'Speech present but no approved transcript: captions cannot be produced accurately';
  }
  return result;
}

export async function validateVideo(m) {
  const lim = loadRules().limits.video_conservative_preset;
  const issues = [];
  const p = await ffprobe(m.file);
  if (!/mp4|mov/.test(p.format || '')) issues.push(`Container ${p.format}`);
  if (p.video?.codec !== 'h264') issues.push(`Video codec ${p.video?.codec} (need h264)`);
  if (!/high/i.test(p.video?.profile || '')) issues.push(`H.264 profile ${p.video?.profile} (need High)`);
  if (p.video?.pixFmt !== 'yuv420p') issues.push(`Pixel format ${p.video?.pixFmt} (need yuv420p)`);
  if (p.video?.width > lim.max_width || p.video?.height > lim.max_height) issues.push('Dimensions exceed preset');
  const ar = p.video ? p.video.width / p.video.height : 0;
  if (ar < lim.aspect_min || ar > lim.aspect_max) issues.push(`Aspect ratio ${ar.toFixed(2)} outside 1:3–3:1`);
  if (p.video?.fps > lim.max_fps) issues.push(`Frame rate ${p.video.fps}`);
  if (p.duration < lim.min_duration_s || p.duration > lim.max_duration_s) issues.push(`Duration ${p.duration.toFixed(2)}s outside ${lim.min_duration_s}–${lim.max_duration_s}s`);
  if (p.size > lim.max_bytes) issues.push(`File ${p.size} bytes exceeds ${lim.max_bytes}`);
  if (p.audioStreams > 1) issues.push('More than one audio track');
  if (p.audio && (p.audio.codec !== 'aac' || p.audio.channels > 2)) issues.push(`Audio ${p.audio.codec}/${p.audio.channels}ch (need AAC mono/stereo)`);
  if (Object.keys(p.tags || {}).some((k) => /location|creation_time|com\.apple|encoder_comment|artist|comment/i.test(k))) issues.push(`Metadata not stripped: ${Object.keys(p.tags).join(', ')}`);
  const dec = await decodeCheck(m.file);
  if (!dec.ok) issues.push(`Playback check failed: ${dec.errors.slice(0, 200)}`);
  return { ok: issues.length === 0, issues, probe: { codec: p.video?.codec, profile: p.video?.profile, pixFmt: p.video?.pixFmt, width: p.video?.width, height: p.video?.height, fps: p.video?.fps, duration: p.duration, bytes: p.size, audio: p.audio?.codec || 'none' } };
}

/** GIF from a clip segment or a short crossfaded sequence of approved stills (no flashing). */
export async function renderGif({ outDir, assets, style, headline, logoPath, brandName, textSignature }) {
  ensureDir(outDir);
  const out = path.join(outDir, 'primary.gif');
  const video = assets.find((a) => a.kind === 'video');
  let W; let H; let note;
  if (video) {
    const probe = await ffprobe(video.stored_path);
    const { live } = await liveIntervals(video.stored_path, probe.duration);
    const { intervals, total } = pickWindow(live, 5);
    if (total < 1.5) throw Object.assign(new Error('Not enough usable footage for a GIF loop'), { code: 'BAD_CLIP' });
    const portrait = probe.video.height > probe.video.width;
    [W, H] = portrait ? [540, 960] : [800, 600];
    const ov = await buildOverlay({ W, H, headline, style, logoPath, brandName, textSignature, compact: true });
    const area = footageArea(W, H, ov.checks);
    const ovp = path.join(outDir, '_overlay.png'); fs.writeFileSync(ovp, ov.png);
    const sel = intervals.map(([a, b]) => `between(t,${a},${b})`).join('+');
    const bg = colorOf(style, 'background').replace('#', '0x');
    await run('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', video.stored_path, '-loop', '1', '-i', ovp, '-filter_complex',
      `[0:v]select='${sel}',setpts=N/FRAME_RATE/TB,fps=12,scale=${area.w}:${area.h}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${W}:${H}:(ow-iw)/2:${area.y}+(${area.h}-ih)/2:color=${bg}[b];[b][1:v]overlay=0:0:shortest=1,split[s0][s1];[s0]palettegen=max_colors=128:stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=4`,
      '-t', String(total.toFixed(2)), '-loop', '0', '-map_metadata', '-1', out], { timeoutMs: 300000 });
    fs.rmSync(ovp, { force: true });
    note = `Loop from ${video.filename} (${total.toFixed(1)}s, 12 fps, dead time removed).`;
  } else {
    const stills = assets.filter((a) => a.kind === 'image').slice(0, 3);
    if (stills.length < 2) throw Object.assign(new Error('A GIF needs a clip or at least two approved stills'), { code: 'BAD_CLIP' });
    [W, H] = [720, 900];
    const frames = [];
    for (let i = 0; i < stills.length; i++) {
      const f = await renderStill({ outDir, asset: stills[i], style, headline, logoPath, brandName, textSignature, size: { width: W, height: H }, name: `_frame${i}.jpg` });
      frames.push(f.file);
    }
    const hold = 1.8; const fade = 0.6;
    const args = ['-y', '-hide_banner', '-loglevel', 'error'];
    frames.forEach((f) => args.push('-loop', '1', '-t', String(hold + fade), '-i', f));
    let chain = ''; let last = '[0:v]';
    for (let i = 1; i < frames.length; i++) {
      const lbl = `[x${i}]`;
      chain += `${last}[${i}:v]xfade=transition=fade:duration=${fade}:offset=${(hold * i + fade * (i - 1)).toFixed(2)}${lbl};`;
      last = lbl;
    }
    chain += `${last}fps=10,split[s0][s1];[s0]palettegen=max_colors=160[p];[s1][p]paletteuse=dither=bayer:bayer_scale=4`;
    args.push('-filter_complex', chain, '-loop', '0', '-map_metadata', '-1', out);
    await run('ffmpeg', args, { timeoutMs: 300000 });
    frames.forEach((f) => fs.rmSync(f, { force: true }));
    note = `Crossfade sequence of ${frames.length} approved stills (${hold}s hold, ${fade}s fades, 10 fps).`;
  }
  const meta = await ffprobe(out);
  const first = path.join(outDir, 'thumbnail.jpg');
  await run('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', out, '-frames:v', '1', first]);
  const r = await finalizeFile(out, { kind: 'gif', mime: 'image/gif', width: W, height: H, duration: meta.duration, dhash: await dhash(first), cutNote: note });
  r.thumbnail = await finalizeFile(first, { kind: 'image', mime: 'image/jpeg' });
  return r;
}

/** Count abrupt luminance jumps; >3 per second is treated as flashing (WCAG 2.3.1-style guard). */
export async function flashCheck(file) {
  const { stderr } = await run('ffmpeg', ['-hide_banner', '-i', file, '-vf', 'signalstats,metadata=print:key=lavfi.signalstats.YAVG', '-f', 'null', '-'], { timeoutMs: 120000 });
  const ys = [...stderr.matchAll(/lavfi\.signalstats\.YAVG=([\d.]+)/g)].map((m) => +m[1]);
  const ts = [...stderr.matchAll(/pts_time:([\d.]+)/g)].map((m) => +m[1]);
  const jumps = [];
  for (let i = 1; i < ys.length; i++) if (Math.abs(ys[i] - ys[i - 1]) > 40) jumps.push(ts[i] ?? i);
  let worst = 0;
  for (let i = 0; i < jumps.length; i++) worst = Math.max(worst, jumps.filter((t) => t >= jumps[i] && t < jumps[i] + 1).length);
  return { frames: ys.length, jumps: jumps.length, maxPerSecond: worst, ok: worst <= 3 };
}

export async function validateGif(m) {
  const lim = loadRules().limits.gif;
  const issues = [];
  const p = await ffprobe(m.file);
  if (p.video?.codec !== 'gif') issues.push('Not a GIF');
  if (m.size > lim.max_bytes) issues.push(`GIF is ${m.size} bytes (max ${lim.max_bytes})`);
  if (p.video?.width > lim.max_width || p.video?.height > lim.max_height) issues.push('GIF dimensions exceed 1280×1080');
  const fc = await flashCheck(m.file);
  if (fc.frames > lim.max_frames) issues.push(`GIF has ${fc.frames} frames (max ${lim.max_frames})`);
  if (!fc.ok) issues.push(`Flashing: ${fc.maxPerSecond} abrupt luminance changes within one second`);
  if (p.duration < 1 || p.duration > 15) issues.push(`Loop length ${p.duration}s`);
  const dec = await decodeCheck(m.file);
  if (!dec.ok) issues.push('GIF failed decode check');
  return { ok: issues.length === 0, issues, frames: fc.frames, flash: fc, width: p.video?.width, height: p.video?.height, duration: p.duration, bytes: m.size };
}

export { config };
