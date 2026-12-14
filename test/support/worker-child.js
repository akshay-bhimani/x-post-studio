// Child worker process for the concurrency test: inherits DATA_DIR etc. from the parent's environment.
import { openDb } from '../../src/db.js';
import { tick } from '../../src/services/jobs.js';

openDb();
const id = `child-${process.pid}`;
const results = [];
for (let i = 0; i < 4; i++) {
  const r = await tick(id);
  if (r.job) results.push({ job: r.job.id, status: r.result?.status, draftId: r.result?.draftId });
}
process.stdout.write(JSON.stringify(results));
