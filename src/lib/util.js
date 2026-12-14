// Small shared helpers: injectable clock, crypto, secret redaction, audit logging.
import crypto from 'node:crypto';
import { config } from '../config.js';

// ---- Clock (tests can freeze/advance time) ----
let frozen = null;
export const clock = {
  now: () => (frozen ? new Date(frozen) : new Date()),
  iso: () => clock.now().toISOString(),
  set: (d) => { frozen = d ? new Date(d).getTime() : null; },
  advance: (ms) => { frozen = (frozen ?? Date.now()) + ms; },
};

// ---- Hashing ----
export const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

// ---- Secret encryption (AES-256-GCM) ----
function keyBytes() {
  const k = config.secretKey;
  if (!k) throw new Error('APP_SECRET_KEY is not configured; secrets cannot be stored.');
  let buf;
  if (/^[0-9a-f]{64}$/i.test(k)) buf = Buffer.from(k, 'hex');
  else buf = Buffer.from(k, 'base64');
  if (buf.length !== 32) buf = crypto.createHash('sha256').update(k).digest();
  return buf;
}

export function encryptSecret(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', keyBytes(), iv);
  const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), ct.toString('base64')].join('.');
}

export function decryptSecret(blob) {
  const [v, iv, tag, ct] = String(blob).split('.');
  if (v !== 'v1') throw new Error('Unknown secret format');
  const d = crypto.createDecipheriv('aes-256-gcm', keyBytes(), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8');
}

// ---- Password hashing (scrypt) ----
export function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('base64')}$${h.toString('base64')}`;
}
export function verifyPassword(pw, stored) {
  const [alg, salt, h] = String(stored).split('$');
  if (alg !== 'scrypt') return false;
  const calc = crypto.scryptSync(pw, Buffer.from(salt, 'base64'), 64, { N: 16384, r: 8, p: 1 });
  const want = Buffer.from(h, 'base64');
  return want.length === calc.length && crypto.timingSafeEqual(want, calc);
}

// ---- Redaction: strip tokens / credential-bearing URL parts from any text bound for logs, prompts, UI ----
const SECRET_PATTERNS = [
  [/(https?:\/\/chat\.googleapis\.com\/v1\/spaces\/)[^\s"'<>]+/gi, '$1[REDACTED]'],
  [/([?&](?:key|token|access_token|api_key|apikey|sig|signature|secret|password|auth)=)[^&\s"'<>]+/gi, '$1[REDACTED]'],
  [/(https?:\/\/)[^\s/:@"'<>]+:[^\s/@"'<>]+@/gi, '$1[REDACTED]@'],
  [/\b(sk-ant-[A-Za-z0-9_-]{6})[A-Za-z0-9_-]+/g, '$1…[REDACTED]'],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]'],
  [/\bAAAA[A-Za-z0-9%._-]{30,}\b/g, '[REDACTED_X_TOKEN]'],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED_GOOGLE_KEY]'],
];
const extraSecrets = new Set();
export function registerSecret(s) { if (s && String(s).length >= 8) extraSecrets.add(String(s)); }
export function redact(input) {
  if (input === null || input === undefined) return input;
  let s = typeof input === 'string' ? input : JSON.stringify(input);
  for (const sec of extraSecrets) s = s.split(sec).join('[REDACTED]');
  for (const [re, rep] of SECRET_PATTERNS) s = s.replace(re, rep);
  return s;
}
export function maskHint(secret) {
  const s = String(secret || '');
  if (!s) return '';
  try {
    const u = new URL(s);
    return `${u.protocol}//${u.host}/…${s.slice(-4)}`;
  } catch {
    return `••••${s.slice(-4)}`;
  }
}

if (config.anthropicApiKey) registerSecret(config.anthropicApiKey);
if (config.googleDriveApiKey) registerSecret(config.googleDriveApiKey);

// ---- Logging ----
export function log(level, msg, data) {
  const line = `[${new Date().toISOString()}] ${level.toUpperCase()} ${redact(msg)}${data !== undefined ? ' ' + redact(data) : ''}`;
  if (process.env.XPS_QUIET && level !== 'error') return;
  (level === 'error' ? console.error : console.log)(line);
}

export function slugify(s) {
  return String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'brand';
}

export function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

export function truncate(s, n) { s = String(s ?? ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; }
