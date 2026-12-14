// Admin CLI: node src/cli.js <command>
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { openDb, q } from './db.js';
import { config, brandDir } from './config.js';
import { hashPassword, clock, randomToken } from './lib/util.js';
import { syncRulesRecord } from './services/checks.js';
import { tick } from './services/jobs.js';

const [cmd, ...args] = process.argv.slice(2);
const flag = (n) => args.includes(`--${n}`);

async function main() {
  if (cmd === 'gen-key') { console.log(crypto.randomBytes(32).toString('hex')); return; }
  openDb();
  syncRulesRecord();
  switch (cmd) {
    case 'migrate': console.log(`Database ready at ${config.dbPath}`); break;
    case 'create-user': {
      const [username] = args.filter((a) => !a.startsWith('--'));
      if (!username) throw new Error('usage: create-user <username> [--admin]   (password from XPS_NEW_PASSWORD, else generated)');
      const pw = process.env.XPS_NEW_PASSWORD || randomToken(12);
      q.run('INSERT INTO users (username, password_hash, is_admin, created_at) VALUES (?, ?, ?, ?)', username, hashPassword(pw), flag('admin') ? 1 : 0, clock.iso());
      console.log(`Created ${username}${flag('admin') ? ' (admin)' : ''}.${process.env.XPS_NEW_PASSWORD ? '' : ` One-time password: ${pw}`}`);
      break;
    }
    case 'ensure-admin': {
      // Used by `npm run setup`: creates the admin, or resets its password if it already exists.
      const u = process.env.XPS_ADMIN_USER; const pw = process.env.XPS_ADMIN_PASSWORD;
      if (!u || !pw) throw new Error('XPS_ADMIN_USER and XPS_ADMIN_PASSWORD are required');
      const ex = q.get('SELECT id FROM users WHERE username = ?', u);
      if (ex) q.run('UPDATE users SET password_hash = ?, is_admin = 1 WHERE id = ?', hashPassword(pw), ex.id);
      else q.run('INSERT INTO users (username, password_hash, is_admin, created_at) VALUES (?, ?, 1, ?)', u, hashPassword(pw), clock.iso());
      console.log(`Admin "${u}" ready.`);
      break;
    }
    case 'grant': {
      const [username, brandId, role = 'editor'] = args;
      const u = q.get('SELECT id FROM users WHERE username = ?', username);
      if (!u || !['editor', 'reviewer', 'viewer'].includes(role)) throw new Error('usage: grant <username> <brandId> [editor|reviewer|viewer]');
      q.run('INSERT OR REPLACE INTO user_brands (user_id, brand_id, role) VALUES (?, ?, ?)', u.id, Number(brandId), role);
      console.log(`Granted ${role} on brand ${brandId} to ${username}`);
      break;
    }
    case 'seed-demo': {
      if (!config.secretKey) throw new Error('Set APP_SECRET_KEY first (node src/cli.js gen-key).');
      const { seedDemo } = await import('./demo/seed.js');
      const admin = q.get('SELECT id FROM users WHERE is_admin = 1 ORDER BY id LIMIT 1');
      const b = await seedDemo({ userId: admin?.id ?? null });
      console.log(`Demo brand "${b.name}" created (id ${b.id}) with synthetic assets, approved evidence, history and an active 2-day schedule.`);
      break;
    }
    case 'run-once': { const r = await tick(); console.log(r.job ? `Processed job ${r.job.id}: ${JSON.stringify(r.result)}` : 'No runnable job'); break; }
    case 'purge': {
      // Retention: remove media of rejected/expired drafts and old run events beyond RETENTION_DAYS.
      const cutoff = new Date(clock.now().getTime() - config.retentionDays * 86400000).toISOString();
      const old = q.all("SELECT id, brand_id FROM drafts WHERE status IN ('Rejected','Expired') AND updated_at < ?", cutoff);
      for (const d of old) fs.rmSync(path.join(brandDir(d.brand_id), 'drafts', String(d.id)), { recursive: true, force: true });
      q.run("DELETE FROM drafts WHERE status IN ('Rejected','Expired') AND updated_at < ?", cutoff);
      q.run('DELETE FROM run_events WHERE ts < ?', cutoff);
      q.run('DELETE FROM sessions WHERE expires_at < ?', clock.iso());
      console.log(`Purged ${old.length} draft(s) older than ${config.retentionDays} days`);
      break;
    }
    default:
      console.log('Commands: gen-key | migrate | create-user <name> [--admin] | grant <user> <brandId> [role] | seed-demo | run-once | purge');
  }
}

main().catch((e) => { console.error(e.message); process.exit(1); });
