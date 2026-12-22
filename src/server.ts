import { buildApp } from './app.js';
import { config } from './lib/config.js';
import { pool } from './lib/db.js';
import { Worker } from './modules/jobs/runner.js';

const app = await buildApp();
const worker = config.INLINE_WORKER ? new Worker() : null;
worker?.start();
await app.listen({ host: config.HOST, port: config.PORT });

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    await app.close();
    await worker?.stop();
    await pool.end();
    process.exit(0);
  });
}
