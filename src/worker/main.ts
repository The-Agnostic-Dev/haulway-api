import { pool } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { Worker } from '../modules/jobs/runner.js';
import { runDueTasks } from './cron.js';
import { registerHandlers } from './handlers.js';

registerHandlers();
const worker = new Worker();
worker.start();

const tick = () => runDueTasks().catch((error) => logger.error({ err: error }, 'scheduler failed'));
const timer = setInterval(tick, 60_000);
void tick();

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    clearInterval(timer);
    await worker.stop();
    await pool.end();
    process.exit(0);
  });
}
