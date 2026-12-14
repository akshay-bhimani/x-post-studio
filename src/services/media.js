// Creative asset ingestion (uploads, server-mounted folders, direct URLs, Google Drive public folders),
// signature checks, probing, perceptual hashes and filename-based item suggestions.
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { q, tx } from '../db.js';
import { brandDir, config, ensureDir } from '../config.js';
import { clock, sha256 } from '../lib/util.js';
import { sniff, svgIsSafe, safeFilename, resolveInMountRoot, listMountedFiles } from '../lib/files.js';
import { safeFetch } from '../lib/safeurl.js';
import { ffprobe, binariesAvailable } from '../lib/ffmpeg.js';
import { tokens } from '../lib/similarity.js';

const ALLOWED = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/svg+xml', 'video/mp4', 'video/quicktime', 'video/webm', 'application/pdf', 'text/plain']);

/** Which folder integrations this deployment actually supports (shown on Setup). */
export function supportedIntegrations() {
  return [
    { key: 'upload', label: 'Direct upload (images, video, PDF, transcripts)', enabled: true, note: `Up to ${Math.round(config.mediaMaxBytes / 1048576)} MB per file` },
    { key: 'mount', label: 'Server-mounted folder', enabled: config.mountRoots.length > 0, note: config.mountRoots.length ? `Approved roots: ${config.mountRoots.join(', ')}` : 'Not configured (set MOUNT_ROOTS)' },
    { key: 'url', label: 'Direct public file URLs (https)', enabled: true, note: 'One file per URL; private network addresses are blocked' },
    { key: 'drive', label: 'Google Drive public folder link', enabled: !!config.googleDriveApiKey, note: config.googleDriveApiKey ? 'Uses Drive API v3 with a server-side API key (folders shared "anyone with the link")' : 'Not configured (set GOOGLE_DRIVE_API_KEY)' },
    { key: 'laptop', label: 'A path on your laptop', enabled: false, note: 'Not reachable by the worker. Upload the files, use a connector, or mount the folder on the server.' },
  ];
}

export async function dhash(input) {
  const { data } = await sharp(input).grayscale().resize(9, 8, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
  let bits = '';
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits += data[y * 9 + x] > data[y * 9 + x + 1] ? '1' : '0';
  return BigInt('0b' + bits).toString(16).padStart(16, '0');
}

/**
 * Store a buffer as a brand asset. Returns { asset, created, error }.
 * Never trusts extension or declared MIME: the file signature decides.
 */
export async function ingestBuffer(brandId, buf, { filename, origin, originRef = null, kind = null, variant = null, meta = {} }) {
  if (buf.length > config.mediaMaxBytes) return { error: `${filename}: exceeds ${config.mediaMaxBytes} bytes` };
  const sig = sniff(buf);
  if (!sig || !ALLOWED.has(sig.mime)) return { error: `${filename}: unsupported or unrecognized file type` };
  if (sig.mime === 'image/svg+xml' && !svgIsSafe(buf)) return { error: `${filename}: SVG contains scripts or external references` };
  const hash = sha256(buf);
  const existing = q.get('SELECT * FROM assets WHERE brand_id = ? AND sha256 = ?', brandId, hash);
  if (existing) return { asset: existing, created: false };
  const dir = ensureDir(path.join(brandDir(brandId), 'assets'));
  const stored = path.join(dir, `${hash.slice(0, 16)}.${sig.ext}`);
  fs.writeFileSync(stored, buf, { flag: 'wx' });
  let width = null; let height = null; let duration = null; let hasAudio = null; let dh = null; let probe = {};
  let status = 'active';
  const finalKind = kind || (sig.kind === 'text' ? 'document' : sig.kind);
  try {
    if (sig.kind === 'image') {
      const md = await sharp(buf, { limitInputPixels: 80e6 }).metadata();
      width = md.width; height = md.height; dh = await dhash(buf);
      probe = { format: md.format, hasAlpha: md.hasAlpha, space: md.space };
    } else if (sig.kind === 'video') {
      if (!binariesAvailable()) { probe = { error: 'ffprobe unavailable' }; status = 'broken'; }
      else {
        const p = await ffprobe(stored);
        if (!p.video || !(p.duration > 0)) { status = 'broken'; probe = { error: 'No decodable video stream', ...p }; }
        else { width = p.video.width; height = p.video.height; duration = p.duration; hasAudio = p.audio ? 1 : 0; probe = p; }
      }
    }
  } catch (e) {
    status = 'broken'; probe = { error: e.message.slice(0, 300) };
  }
  const r = q.run(`INSERT INTO assets (brand_id, kind, variant, filename, stored_path, sha256, dhash, mime, width, height, duration, has_audio,
      origin, origin_ref, commercial_ok, audio_authorized, restricted, restriction_note, contains_people, release_on_file, has_speech, description, status, probe, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  brandId, finalKind, variant, safeFilename(filename), stored, hash, dh, sig.mime, width, height, duration, hasAudio,
  origin, originRef, meta.commercial_ok ? 1 : 0, meta.audio_authorized ? 1 : 0, meta.restricted ? 1 : 0, meta.restriction_note || null,
  meta.contains_people ? 1 : 0, meta.release_on_file ? 1 : 0, meta.has_speech ? 1 : 0, meta.description || null, status, JSON.stringify(probe), clock.iso());
  const asset = q.get('SELECT * FROM assets WHERE id = ?', Number(r.lastInsertRowid));
  suggestMatches(brandId, asset);
  return { asset, created: true };
}

export async function ingestMountedFolder(brandId, folder, meta = {}) {
  const { abs } = resolveInMountRoot(folder);
  const files = listMountedFiles(abs);
  const results = [];
  for (const f of files) {
    const st = fs.statSync(f);
    if (st.size > config.mediaMaxBytes) { results.push({ error: `${path.basename(f)}: too large` }); continue; }
    results.push(await ingestBuffer(brandId, fs.readFileSync(f), { filename: path.basename(f), origin: 'mount', originRef: f, meta }));
  }
  return results;
}

export async function ingestUrl(brandId, url, meta = {}, opts = {}) {
  const res = await safeFetch(url, { maxBytes: config.mediaMaxBytes, timeoutMs: 60000, allowHttp: false, ...opts });
  if (!res.ok) return { error: `${url}: HTTP ${res.status}` };
  const name = decodeURIComponent(new URL(res.url).pathname.split('/').pop() || 'download');
  return ingestBuffer(brandId, res.buffer, { filename: name, origin: 'url', originRef: res.url, meta, ...opts.ingest });
}

export async function ingestDriveFolder(brandId, folderUrl, meta = {}) {
  if (!config.googleDriveApiKey) throw new Error('Google Drive integration is not configured on this server (GOOGLE_DRIVE_API_KEY).');
  const m = String(folderUrl).match(/folders\/([A-Za-z0-9_-]{10,})/);
  if (!m) throw new Error('Expected a Google Drive folder link like https://drive.google.com/drive/folders/<id>');
  const list = await safeFetch(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(`'${m[1]}' in parents and trashed = false`)}&fields=files(id,name,mimeType,size)&pageSize=200&key=${config.googleDriveApiKey}`, { allowHttp: false });
  if (!list.ok) throw new Error(`Drive listing failed (HTTP ${list.status}); the folder must be shared with "anyone with the link".`);
  const results = [];
  for (const f of list.json().files || []) {
    if (!/^(image|video)\//.test(f.mimeType)) continue;
    if (Number(f.size || 0) > config.mediaMaxBytes) { results.push({ error: `${f.name}: too large` }); continue; }
    const res = await safeFetch(`https://www.googleapis.com/drive/v3/files/${f.id}?alt=media&key=${config.googleDriveApiKey}`, { maxBytes: config.mediaMaxBytes, timeoutMs: 120000, allowHttp: false });
    if (!res.ok) { results.push({ error: `${f.name}: HTTP ${res.status}` }); continue; }
    results.push(await ingestBuffer(brandId, res.buffer, { filename: f.name, origin: 'drive', originRef: `drive:${f.id}`, meta }));
  }
  return results;
}

/** Filename/description token overlap → SUGGESTED match only. A human must confirm before use. */
export function suggestMatches(brandId, asset) {
  if (asset.kind === 'logo' || asset.kind === 'document') return;
  const items = q.all('SELECT * FROM items WHERE brand_id = ?', brandId);
  const assetTokens = new Set(tokens(`${asset.filename.replace(/[_.-]+/g, ' ')} ${asset.description || ''}`));
  for (const it of items) {
    const names = [it.name, it.ext_id, ...JSON.parse(it.aliases || '[]')];
    let best = 0; let why = '';
    for (const n of names) {
      const t = tokens(String(n).replace(/[_.-]+/g, ' '));
      if (!t.length) continue;
      const hit = t.filter((w) => assetTokens.has(w)).length / t.length;
      if (hit > best) { best = hit; why = n; }
    }
    if (best >= 0.6) {
      q.run('INSERT OR IGNORE INTO item_assets (item_id, asset_id, match_status, match_reason) VALUES (?, ?, ?, ?)',
        it.id, asset.id, 'suggested', `Filename/description matches "${why}" (${Math.round(best * 100)}%) — confirm before use`);
    }
  }
}

export function resuggestAll(brandId) {
  for (const a of q.all('SELECT * FROM assets WHERE brand_id = ?', brandId)) suggestMatches(brandId, a);
}

export function setMatch(itemId, assetId, status, userId) {
  tx(() => {
    q.run('INSERT OR IGNORE INTO item_assets (item_id, asset_id, match_status, match_reason) VALUES (?, ?, ?, ?)', itemId, assetId, status, 'Set manually');
    q.run('UPDATE item_assets SET match_status = ?, confirmed_by = ?, confirmed_at = ? WHERE item_id = ? AND asset_id = ?', status, userId ?? null, clock.iso(), itemId, assetId);
  });
}

export function usableAssetsForItem(itemId) {
  return q.all(`SELECT a.*, ia.match_status FROM item_assets ia JOIN assets a ON a.id = ia.asset_id
    WHERE ia.item_id = ? AND ia.match_status = 'confirmed' AND a.status = 'active' AND a.commercial_ok = 1 AND a.restricted = 0
      AND (a.contains_people = 0 OR a.release_on_file = 1) ORDER BY a.kind, a.id`, itemId);
}

export function logoAssets(brandId) {
  return q.all("SELECT * FROM assets WHERE brand_id = ? AND kind = 'logo' AND status = 'active' ORDER BY id", brandId);
}
