// Must be imported FIRST by every test file: isolates config before any app module loads.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xps-test-'));
export const TEST_DIR = dir;
export const MOUNT_ROOT = path.join(dir, 'mount');
fs.mkdirSync(MOUNT_ROOT, { recursive: true });
Object.assign(process.env, {
  XPS_SKIP_DOTENV: '1', XPS_QUIET: '1', NODE_ENV: 'test',
  DATA_DIR: path.join(dir, 'data'),
  APP_SECRET_KEY: 'b'.repeat(64),
  PLANNER_MODE: 'fixture',
  ANTHROPIC_API_KEY: '',
  ALLOW_PRIVATE_HOSTS: '127.0.0.1',
  CHAT_WEBHOOK_ALLOWED_HOSTS: '127.0.0.1',
  CHAT_TIMEOUT_MS: '800',
  CRAWL_DELAY_MS: '0',
  MOUNT_ROOTS: MOUNT_ROOT,
  PUBLIC_BASE_URL: 'https://studio.example.test',
  WORKER_POLL_MS: '50',
  FESTIVAL_ICS_BASE: 'off', // no internet in tests; festival tests seed calendar rows directly
});

export function cleanup() {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* windows file locks */ }
}
