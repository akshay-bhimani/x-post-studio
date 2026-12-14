// Web server entry point.
import { openDb, q } from './db.js';
import { config, plannerModeEffective } from './config.js';
import { createApp } from './web/app.js';
import { syncRulesRecord } from './services/checks.js';
import { hashPassword, clock, log } from './lib/util.js';
import { binariesAvailable } from './lib/ffmpeg.js';

openDb();
syncRulesRecord();
if (!config.secretKey) {
  log('error', 'APP_SECRET_KEY is not set. Generate one with: node src/cli.js gen-key  — secrets cannot be stored without it.');
}
if (!q.get('SELECT 1 FROM users LIMIT 1') && config.bootstrapAdminUser && config.bootstrapAdminPassword) {
  q.run('INSERT INTO users (username, password_hash, is_admin, created_at) VALUES (?, ?, 1, ?)', config.bootstrapAdminUser, hashPassword(config.bootstrapAdminPassword), clock.iso());
  log('info', `bootstrap admin "${config.bootstrapAdminUser}" created from ADMIN_USERNAME/ADMIN_PASSWORD`);
}
const app = createApp();
app.listen(config.port, config.host, () => {
  log('info', `X Post Studio on http://${config.host}:${config.port} (planner=${plannerModeEffective()}, ffmpeg=${binariesAvailable() ? 'ok' : 'MISSING'})`);
  if (!config.publicBaseUrl) log('warn', 'PUBLIC_BASE_URL not set: Chat links will point at the local address.');
});
