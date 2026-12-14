// Background worker: keeps running on a host that can reach the creative source, model and Chat endpoint.
import { openDb } from './db.js';
import { config } from './config.js';
import { log, sleep } from './lib/util.js';
import { tick, workerId } from './services/jobs.js';
import { syncRulesRecord } from './services/checks.js';
import { binariesAvailable } from './lib/ffmpeg.js';
import { plannerModeEffective } from './config.js';

openDb();
syncRulesRecord();
const id = workerId();
let stopping = false;
process.on('SIGINT', () => { stopping = true; });
process.on('SIGTERM', () => { stopping = true; });

log('info', `worker ${id} started; planner=${plannerModeEffective()} ffmpeg=${binariesAvailable() ? 'ok' : 'MISSING'} poll=${config.workerPollMs}ms`);
while (!stopping) {
  try {
    const { job } = await tick(id);
    if (!job) await sleep(config.workerPollMs);
  } catch (e) {
    log('error', `worker tick failed: ${e.message}`);
    await sleep(config.workerPollMs);
  }
}
log('info', 'worker stopped');
