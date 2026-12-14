// Starts the web app and the background worker together (one command for non-technical users).
// Ctrl+C stops both. If either crashes it is restarted after a short pause.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const procs = new Map();
let stopping = false;

function start(name, file) {
  const p = spawn(process.execPath, [path.join(here, file)], { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
  const tag = name === 'web' ? '[web]   ' : '[worker]';
  p.stdout.on('data', (d) => process.stdout.write(String(d).split('\n').filter(Boolean).map((l) => `${tag} ${l}\n`).join('')));
  p.stderr.on('data', (d) => process.stderr.write(String(d).split('\n').filter(Boolean).map((l) => `${tag} ${l}\n`).join('')));
  p.on('exit', (code) => {
    procs.delete(name);
    if (!stopping) { console.error(`${tag} stopped (code ${code}); restarting in 3s…`); setTimeout(() => start(name, file), 3000); }
    else if (!procs.size) process.exit(0);
  });
  procs.set(name, p);
}

start('web', 'server.js');
start('worker', 'worker.js');
const stop = () => { stopping = true; for (const p of procs.values()) p.kill('SIGTERM'); setTimeout(() => process.exit(0), 4000); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
