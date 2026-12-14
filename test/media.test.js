import './support/env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { TEST_DIR } from './support/env.js';
import { initDb } from './support/helpers.js';
import { q } from '../src/db.js';
import { clock } from '../src/lib/util.js';
import { seedDemo } from '../src/demo/seed.js';
import { renderStill, renderVideo, renderGif, validateStill, validateVideo, validateGif, flashCheck } from '../src/services/render.js';
import { currentStylesheet } from '../src/services/stylesheet.js';
import { ffprobe, run } from '../src/lib/ffmpeg.js';
import { ingestBuffer, setMatch } from '../src/services/media.js';
import { tick, enqueueJob } from '../src/services/jobs.js';
import { brandDir } from '../src/config.js';

initDb();
clock.set('2026-12-01T08:00:00Z');
const brand = await seedDemo({ name: 'Media Co' });
const style = currentStylesheet(brand.id);
const logo = q.get("SELECT * FROM assets WHERE brand_id = ? AND kind = 'logo' AND variant = 'dark'", brand.id);
const tide = q.get("SELECT * FROM items WHERE brand_id = ? AND ext_id = 'TIDE-30'", brand.id);
const imgs = q.all("SELECT a.* FROM assets a JOIN item_assets ia ON ia.asset_id = a.id WHERE ia.item_id = ? AND a.kind = 'image'", tide.id);
const clip = q.get("SELECT a.* FROM assets a JOIN item_assets ia ON ia.asset_id = a.id WHERE ia.item_id = ? AND a.kind = 'video'", tide.id);
const out = (n) => path.join(TEST_DIR, 'render', n);
const common = { style, headline: 'Tidewater 30L Roll-Top Pack', logoPath: logo.stored_path, brandName: 'Harborline', textSignature: false };

test('still: dimensions, logo placement with clear space, readable type, contained product, stripped metadata', async () => {
  const m = await renderStill({ ...common, outDir: out('still'), asset: imgs[0] });
  const v = await validateStill(m);
  assert.equal(v.ok, true, v.issues.join('; '));
  assert.deepEqual([m.width, m.height], [1080, 1350]);
  const lc = m.layoutChecks;
  assert.ok(lc.textContrast >= 4.5, `contrast ${lc.textContrast}`);
  assert.ok(lc.logo.inSafeZone && lc.logo.left + lc.logo.width <= 1080 - lc.margin && lc.logo.top + lc.logo.height <= 1350 - lc.margin);
  assert.equal(m.productFit.fit, 'contain');
  // Logo pixels are actually present in the bottom-right region (not just declared).
  const { data, info } = await sharp(m.file).extract({ left: lc.logo.left, top: lc.logo.top, width: lc.logo.width, height: lc.logo.height }).greyscale().raw().toBuffer({ resolveWithObject: true });
  const dark = [...data].filter((p) => p < 100).length / (info.width * info.height);
  assert.ok(dark > 0.03, `logo ink coverage ${dark}`);
  const meta = await sharp(m.file).metadata();
  assert.equal(meta.exif, undefined);
  assert.ok(m.size < 5 * 1024 * 1024);
});

test('MP4 from a supplied clip: dead time removed, H.264 High yuv420p AAC, metadata stripped, plays end to end', async () => {
  const src = await ffprobe(clip.stored_path);
  assert.ok(src.tags.location, 'fixture clip carries a location tag to prove stripping');
  const m = await renderVideo({ ...common, outDir: out('video'), asset: clip });
  const v = await validateVideo(m);
  assert.equal(v.ok, true, v.issues.join('; '));
  assert.equal(v.probe.codec, 'h264'); assert.match(v.probe.profile, /High/); assert.equal(v.probe.pixFmt, 'yuv420p');
  assert.ok(m.duration < src.duration - 2, `dead time removed (${m.duration}s of ${src.duration}s)`);
  assert.ok(m.cuts[0][0] >= 1.0, 'black opening skipped');
  const p = await ffprobe(m.file);
  assert.equal(p.tags.location, undefined);
  assert.ok(fs.existsSync(m.thumbnail.file));
  // First frame must not be black: the clip opens on a clear visual.
  const first = path.join(out('video'), 'f0.png');
  await run('ffmpeg', ['-y', '-v', 'error', '-i', m.file, '-frames:v', '1', first]);
  const st = await sharp(first).stats();
  assert.ok(st.channels[0].mean > 60, `first frame mean ${st.channels[0].mean}`);
});

test('GIF from approved stills: readable loop, no flashing, within X limits', async () => {
  const m = await renderGif({ ...common, outDir: out('gif'), assets: imgs });
  const v = await validateGif(m);
  assert.equal(v.ok, true, v.issues.join('; '));
  assert.ok(v.frames <= 350 && v.bytes <= 15 * 1024 * 1024);
  assert.equal(v.flash.ok, true);
});

test('flash detection rejects a strobing GIF', async () => {
  const f = out('strobe.gif');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  await run('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', "color=c=white:s=200x200:r=10:d=2,geq=lum='if(mod(N\\,2)\\,250\\,10)':cb=128:cr=128", f]);
  const fc = await flashCheck(f);
  assert.equal(fc.ok, false, JSON.stringify(fc));
});

test('a broken or missing clip falls back to a verified still and records the fallback', async () => {
  const lamp = q.get("SELECT * FROM items WHERE brand_id = ? AND ext_id = 'TRAIL-LAMP'", brand.id);
  const lampClip = q.get("SELECT a.* FROM assets a JOIN item_assets ia ON ia.asset_id = a.id WHERE ia.item_id = ? AND a.kind = 'video'", lamp.id);
  // Corrupt the clip on disk (truncate to its first 2 KB) — signature still says MP4, but it cannot be decoded.
  const buf = fs.readFileSync(lampClip.stored_path);
  fs.writeFileSync(lampClip.stored_path, buf.subarray(0, 2048));
  q.run("UPDATE items SET status = 'disabled' WHERE brand_id = ? AND ext_id <> 'TRAIL-LAMP'", brand.id);
  // Force a video-friendly angle by making only that angle unused is unnecessary: fixture picks video for feature_in_context etc.
  let draft = null;
  for (let i = 0; i < 4 && !draft; i++) {
    enqueueJob(brand.id, 'manual', {});
    const r = await tick('w');
    const d = q.get('SELECT * FROM drafts WHERE id = ?', r.result.draftId);
    const rev = q.get('SELECT * FROM draft_revisions WHERE draft_id = ?', d.id);
    const plan = JSON.parse(rev.plan);
    if (plan.media_type === 'video') draft = { d, rev, media: JSON.parse(rev.media) };
  }
  assert.ok(draft, 'a video was planned for the lamp');
  assert.equal(draft.d.format, 'image');
  assert.match(draft.media.fallback.reason, /Clip unusable|failed validation/);
  assert.equal(draft.media.primary.validation.ok, true);
  assert.ok(fs.existsSync(path.join(brandDir(brand.id), 'drafts', String(draft.d.id), draft.media.primary.file)));
  q.run("UPDATE items SET status = 'approved' WHERE brand_id = ?", brand.id);
});

test('ingest rejects files whose signature does not match an allowed type, and unsafe SVG', async () => {
  const exe = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200, 0x90)]);
  const r1 = await ingestBuffer(brand.id, exe, { filename: 'innocent.png', origin: 'upload' });
  assert.match(r1.error, /unsupported/);
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  const r2 = await ingestBuffer(brand.id, svg, { filename: 'logo.svg', origin: 'upload', kind: 'logo' });
  assert.match(r2.error, /SVG/);
  const ok = await ingestBuffer(brand.id, await sharp({ create: { width: 40, height: 40, channels: 3, background: '#123456' } }).png().toBuffer(), { filename: 'tiny.jpg', origin: 'upload' });
  assert.equal(ok.asset.mime, 'image/png', 'type comes from bytes, not the .jpg name');
  setMatch(tide.id, ok.asset.id, 'rejected');
});
