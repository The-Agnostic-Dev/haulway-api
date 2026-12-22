import type { FastifyInstance } from 'fastify';
import { config } from '../lib/config.js';
import { many, pool } from '../lib/db.js';
import { drainJobs } from '../modules/jobs/runner.js';
import { fakeMobicash } from './mobicash.js';
import { homePage, outboxPage } from './page.js';
import { fakePaylink } from './paylink.js';

const received: { at: string; headers: Record<string, unknown>; body: unknown }[] = [];

export async function devRoutes(app: FastifyInstance) {
  app.get('/', async (_req, reply) => reply.type('text/html').send(homePage()));
  if (!config.DEV_TOOLS) return;

  await app.register(fakePaylink);
  await app.register(fakeMobicash);

  app.get('/_dev/outbox', async (req, reply) => {
    const { format, to } = req.query as { format?: string; to?: string };
    const rows = await many(
      pool,
      `SELECT id, channel, recipient, template, subject, body, data, status, created_at FROM notifications
        WHERE ($1::text IS NULL OR recipient = $1) ORDER BY created_at DESC, id DESC LIMIT 100`,
      [to ?? null],
    );
    return format === 'json' ? { data: rows } : reply.type('text/html').send(outboxPage(rows));
  });

  /** Runs due jobs now, for a machine without a worker. */
  app.post('/_dev/jobs/run', async () => ({ ran: await drainJobs() }));

  /** Point a webhook endpoint here to see what we send. */
  app.post('/_dev/webhook-receiver', async (req) => {
    received.unshift({ at: new Date().toISOString(), headers: req.headers, body: req.body });
    received.length = Math.min(received.length, 50);
    return { ok: true };
  });
  app.get('/_dev/webhook-receiver', async () => ({ data: received }));
}
