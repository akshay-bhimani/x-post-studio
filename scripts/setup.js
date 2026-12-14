// Guided first-time setup: creates .env with a fresh encryption key, an admin login, and the database.
// Usage: npm run setup            (asks two questions)
//        npm run setup -- --demo  (also adds the fictional demo brand)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envPath = path.join(root, '.env');
const example = path.join(root, '.env.example');
const withDemo = process.argv.includes('--demo');

// Buffered line reader: works when answers are typed, pasted all at once, or piped in.
const rl = readline.createInterface({ input: process.stdin, terminal: false });
const lines = []; const waiters = []; let closed = false;
rl.on('line', (l) => (waiters.length ? waiters.shift()(l) : lines.push(l)));
rl.on('close', () => { closed = true; while (waiters.length) waiters.shift()(''); });
const ask = (q, def) => {
  process.stdout.write(`${q}${def ? ` [${def}]` : ''}: `);
  return new Promise((r) => { if (lines.length) r(lines.shift()); else if (closed) r(''); else waiters.push(r); })
    .then((a) => { if (!process.stdin.isTTY) process.stdout.write('\n'); return a.trim() || def; });
};

console.log('\nX Post Studio — first-time setup\n');
if (Number(process.versions.node.split('.')[0]) < 22) {
  console.error(`Node.js 22.13 or newer is required (you have ${process.versions.node}). Download it from https://nodejs.org`);
  process.exit(1);
}

let env = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : fs.readFileSync(example, 'utf8');
const set = (k, v) => {
  const re = new RegExp(`^${k}=.*$`, 'm');
  env = re.test(env) ? env.replace(re, `${k}=${v}`) : `${env.trimEnd()}\n${k}=${v}\n`;
};
const get = (k) => (env.match(new RegExp(`^${k}=(.*)$`, 'm')) || [])[1]?.trim() || '';

if (!get('APP_SECRET_KEY')) set('APP_SECRET_KEY', crypto.randomBytes(32).toString('hex'));
const user = await ask('Admin username', get('ADMIN_USERNAME') || 'admin');
let pass = await ask('Admin password (leave blank to generate one)', '');
const generated = !pass;
if (!pass) pass = crypto.randomBytes(9).toString('base64url');
if (pass.length < 8) { console.error('Please use at least 8 characters.'); process.exit(1); }
set('ADMIN_USERNAME', user);
set('ADMIN_PASSWORD', pass);
const port = get('PORT') || '3000';
if (!get('PUBLIC_BASE_URL') || get('PUBLIC_BASE_URL') === 'https://studio.example.com') set('PUBLIC_BASE_URL', `http://127.0.0.1:${port}`);
const key = await ask('Anthropic API key for AI-written posts (optional — press Enter to skip)', '');
if (key) set('ANTHROPIC_API_KEY', key);
rl.close();
fs.writeFileSync(envPath, env);

execFileSync(process.execPath, [path.join(root, 'src', 'cli.js'), 'migrate'], { stdio: 'inherit', cwd: root });
// Create (or reset) the admin login now.
execFileSync(process.execPath, [path.join(root, 'src', 'cli.js'), 'ensure-admin'], { stdio: 'inherit', cwd: root, env: { ...process.env, XPS_ADMIN_USER: user, XPS_ADMIN_PASSWORD: pass } });
if (withDemo) execFileSync(process.execPath, [path.join(root, 'src', 'cli.js'), 'seed-demo'], { stdio: 'inherit', cwd: root });

console.log(`
Setup complete.
  Sign in at:  http://127.0.0.1:${port}
  Username:    ${user}
  Password:    ${generated ? pass + '   (generated — it is also saved in .env)' : '(the one you typed)'}

Start everything with:  npm run app
`);
