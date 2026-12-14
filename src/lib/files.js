// Local file safety: mount-root confinement, traversal / symlink rejection, signature sniffing.
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';

export class UnsafePathError extends Error {
  constructor(msg) { super(msg); this.name = 'UnsafePathError'; this.code = 'UNSAFE_PATH'; }
}

/** Resolve a path inside one of the configured mount roots. Rejects traversal and symlinks escaping the root. */
export function resolveInMountRoot(requested, roots = config.mountRoots) {
  if (!roots.length) throw new UnsafePathError('No server-mounted folders are configured (MOUNT_ROOTS).');
  if (typeof requested !== 'string' || !requested.trim() || requested.includes('\0')) throw new UnsafePathError('Invalid path');
  const abs = path.resolve(requested);
  for (const root of roots) {
    const rootReal = fs.realpathSync.native(root);
    const rel = path.relative(path.resolve(root), abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
    if (!fs.existsSync(abs)) throw new UnsafePathError('Folder does not exist or is not readable by the worker');
    const real = fs.realpathSync.native(abs);
    const relReal = path.relative(rootReal, real);
    if (relReal.startsWith('..') || path.isAbsolute(relReal)) throw new UnsafePathError('Symlink escapes the approved mount root');
    return { root, abs: real };
  }
  throw new UnsafePathError('Path is outside the approved mount roots');
}

/** List regular files in a mounted folder (non-recursive by default, bounded). Symlinks are skipped. */
export function listMountedFiles(dirAbs, { recursive = true, max = 500, maxDepth = 3 } = {}) {
  const out = [];
  const walk = (d, depth) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      if (out.length >= max) return;
      if (ent.name.startsWith('.')) continue;
      const p = path.join(d, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory() && recursive && depth < maxDepth) walk(p, depth + 1);
      else if (ent.isFile()) out.push(p);
    }
  };
  walk(dirAbs, 0);
  return out;
}

const SIGS = [
  { mime: 'image/png', ext: 'png', kind: 'image', test: (b) => b.length > 8 && b.readUInt32BE(0) === 0x89504e47 },
  { mime: 'image/jpeg', ext: 'jpg', kind: 'image', test: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: 'image/gif', ext: 'gif', kind: 'image', test: (b) => b.slice(0, 6).toString('ascii').match(/^GIF8[79]a$/) },
  { mime: 'image/webp', ext: 'webp', kind: 'image', test: (b) => b.slice(0, 4).toString('ascii') === 'RIFF' && b.slice(8, 12).toString('ascii') === 'WEBP' },
  { mime: 'video/mp4', ext: 'mp4', kind: 'video', test: (b) => b.slice(4, 8).toString('ascii') === 'ftyp' && !/qt  /.test(b.slice(8, 12).toString('ascii')) },
  { mime: 'video/quicktime', ext: 'mov', kind: 'video', test: (b) => b.slice(4, 8).toString('ascii') === 'ftyp' || ['moov', 'mdat', 'wide', 'free'].includes(b.slice(4, 8).toString('ascii')) },
  { mime: 'video/webm', ext: 'webm', kind: 'video', test: (b) => b.length > 4 && b.readUInt32BE(0) === 0x1a45dfa3 },
  { mime: 'application/pdf', ext: 'pdf', kind: 'document', test: (b) => b.slice(0, 5).toString('ascii') === '%PDF-' },
  { mime: 'image/svg+xml', ext: 'svg', kind: 'image', test: (b) => /^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(b.slice(0, 2048).toString('utf8')) },
];

/** Identify a file by its magic bytes (never trust the extension or client-declared type). */
export function sniff(buf) {
  for (const s of SIGS) if (s.test(buf)) return { mime: s.mime, ext: s.ext, kind: s.kind };
  // Plain text only if the whole file is valid UTF-8 without control bytes (binaries never pass).
  if (buf.length > 2 * 1024 * 1024 || (buf[0] === 0x4d && buf[1] === 0x5a)) return null;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    if (!/[\x00-\x08\x0e-\x1f\x7f]/.test(text)) return { mime: 'text/plain', ext: 'txt', kind: 'text' };
  } catch { /* not UTF-8 */ }
  return null;
}

/** SVGs can carry scripts / external references; only accept "inert" SVG for logos. */
export function svgIsSafe(buf) {
  const s = buf.toString('utf8');
  return !/<script|on[a-z]+\s*=|javascript:|<foreignObject|xlink:href\s*=\s*["']https?:|href\s*=\s*["']https?:|<!ENTITY/i.test(s);
}

export function safeFilename(name) {
  const base = path.basename(String(name || 'file')).replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '');
  return base.slice(0, 120) || 'file';
}

export function readHead(file, n = 4096) {
  const fd = fs.openSync(file, 'r');
  try {
    const b = Buffer.alloc(n);
    const r = fs.readSync(fd, b, 0, n, 0);
    return b.slice(0, r);
  } finally { fs.closeSync(fd); }
}
