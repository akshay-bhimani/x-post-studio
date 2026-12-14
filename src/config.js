// Central configuration. All secrets come from the server environment (.env is loaded if present).
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

if (!process.env.XPS_SKIP_DOTENV && fs.existsSync(path.join(ROOT, '.env'))) {
  try { process.loadEnvFile(path.join(ROOT, '.env')); } catch { /* ignore malformed .env */ }
}

const env = (k, d) => (process.env[k] !== undefined && process.env[k] !== '' ? process.env[k] : d);
const int = (k, d) => { const v = parseInt(env(k, ''), 10); return Number.isFinite(v) ? v : d; };
const bool = (k, d) => { const v = env(k, ''); return v === '' ? d : /^(1|true|yes|on)$/i.test(v); };
const list = (k, d = []) => { const v = env(k, ''); return v ? v.split(/[;,]/).map((s) => s.trim()).filter(Boolean) : d; };

function resolveBinary(envKey, pkgResolver) {
  const explicit = env(envKey, '');
  if (explicit) return explicit;
  try { return pkgResolver(); } catch { return null; }
}

export const config = {
  root: ROOT,
  env: env('NODE_ENV', 'development'),
  port: int('PORT', 3000),
  host: env('HOST', '127.0.0.1'),
  dataDir: path.resolve(ROOT, env('DATA_DIR', 'data')),
  get dbPath() { return path.resolve(this.dataDir, env('DB_FILE', 'app.sqlite')); },
  // 32-byte key (hex or base64) used for AES-256-GCM encryption of stored secrets and session signing.
  secretKey: env('APP_SECRET_KEY', ''),
  publicBaseUrl: env('PUBLIC_BASE_URL', ''), // authenticated draft base URL reachable from the Chat space
  cookieSecure: bool('COOKIE_SECURE', false),
  // Anthropic (server-side only)
  anthropicApiKey: env('ANTHROPIC_API_KEY', ''),
  anthropicModel: env('ANTHROPIC_MODEL', 'claude-opus-5-5'),
  anthropicEffort: env('ANTHROPIC_EFFORT', 'medium'),
  anthropicFallbacks: env('ANTHROPIC_FALLBACKS', 'default'), // 'default' | 'off'
  plannerMode: env('PLANNER_MODE', ''), // '' = auto (anthropic if key present, else fixture), 'anthropic', 'fixture'
  maxModelCallsPerRun: int('MAX_MODEL_CALLS_PER_RUN', 3),
  maxModelCostPerRunUsd: parseFloat(env('MAX_MODEL_COST_PER_RUN_USD', '1.00')),
  modelPricePerMTokIn: parseFloat(env('MODEL_PRICE_IN_PER_MTOK', '4')),
  modelPricePerMTokOut: parseFloat(env('MODEL_PRICE_OUT_PER_MTOK', '20')),
  modelTimeoutMs: int('MODEL_TIMEOUT_MS', 120000),
  // Network fetch limits
  fetchTimeoutMs: int('FETCH_TIMEOUT_MS', 10000),
  fetchMaxBytes: int('FETCH_MAX_BYTES', 3 * 1024 * 1024),
  mediaMaxBytes: int('MEDIA_MAX_BYTES', 200 * 1024 * 1024),
  crawlMaxPages: int('CRAWL_MAX_PAGES', 40),
  crawlDelayMs: int('CRAWL_DELAY_MS', 500),
  maxFetchesPerRun: int('MAX_FETCHES_PER_RUN', 25),
  userAgent: env('CRAWLER_USER_AGENT', 'XPostStudioBot/1.0 (+brand-owner-authorized research)'),
  // Hosts allowed even though they resolve to private/loopback addresses (tests / local fixtures only).
  allowPrivateHosts: list('ALLOW_PRIVATE_HOSTS'),
  // Server-mounted creative roots the worker can read (absolute paths).
  mountRoots: list('MOUNT_ROOTS').map((p) => path.resolve(p)),
  googleDriveApiKey: env('GOOGLE_DRIVE_API_KEY', ''),
  // X read-only API
  xApiBase: env('X_API_BASE', 'https://api.x.com'),
  // Google Chat
  chatAllowedHosts: list('CHAT_WEBHOOK_ALLOWED_HOSTS', ['chat.googleapis.com']),
  chatTimeoutMs: int('CHAT_TIMEOUT_MS', 10000),
  chatMaxAttempts: int('CHAT_MAX_ATTEMPTS', 5),
  // Claude session-link integration (optional). Must return a real link; never constructed locally.
  claudeLinkEndpoint: env('CLAUDE_LINK_ENDPOINT', ''),
  claudeLinkAllowedHosts: list('CLAUDE_LINK_ALLOWED_HOSTS', ['claude.ai', 'code.claude.com']),
  // Context providers
  enableWeatherContext: bool('ENABLE_WEATHER_CONTEXT', false),
  // Public holiday calendars (Google public ICS feeds; no key). Override only for tests/mirrors.
  festivalIcsBase: env('FESTIVAL_ICS_BASE', 'https://calendar.google.com/calendar/ical'),
  weatherApiBase: env('WEATHER_API_BASE', 'https://api.open-meteo.com'),
  // Worker
  workerPollMs: int('WORKER_POLL_MS', 5000),
  leaseMs: int('JOB_LEASE_MS', 10 * 60 * 1000),
  jobMaxAttempts: int('JOB_MAX_ATTEMPTS', 3),
  reservationTtlHours: int('RESERVATION_TTL_HOURS', 72),
  retentionDays: int('RETENTION_DAYS', 180),
  // Media binaries
  ffmpegPath: resolveBinary('FFMPEG_PATH', () => require('ffmpeg-static')),
  ffprobePath: resolveBinary('FFPROBE_PATH', () => require('@ffprobe-installer/ffprobe').path),
  // Bootstrap admin (only used when no users exist)
  bootstrapAdminUser: env('ADMIN_USERNAME', ''),
  bootstrapAdminPassword: env('ADMIN_PASSWORD', ''),
};

export function brandDir(brandId) {
  return path.join(config.dataDir, 'brands', String(brandId));
}

export function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
  return p;
}

export function plannerModeEffective() {
  if (config.plannerMode === 'fixture') return 'fixture';
  if (config.plannerMode === 'anthropic') return 'anthropic';
  return config.anthropicApiKey ? 'anthropic' : 'fixture';
}

export default config;
