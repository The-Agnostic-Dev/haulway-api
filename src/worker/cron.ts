import { CITY_SLUGS } from '../lib/cities.js';
import { config } from '../lib/config.js';
import { pool, tx } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { businessDate, localMinutes } from '../lib/time.js';
import { expireExports } from '../modules/exports/service.js';
import { purgeIdempotencyKeys } from '../modules/idempotency/index.js';
import { chaseInvoices, issueMonthly } from '../modules/invoices/service.js';
import { purgeFinishedJobs } from '../modules/jobs/queue.js';
import { checkLedger } from '../modules/ledger/check.js';
import { getMerchant } from '../modules/merchants/service.js';
import { preferences, sendNotification } from '../modules/notifications/service.js';
import { expiringDocuments } from '../modules/riders/documents.js';
import { closeShifts } from '../modules/shifts/service.js';
import { closeStale } from '../modules/support/service.js';
import { lowBalances } from '../modules/wallet/service.js';

interface Task {
  name: string;
  /** Runs once per slot: the key of the period `now` falls in, or null when it is not time yet. */
  slot(now: Date): Date | null;
  run(now: Date): Promise<unknown>;
}

const hourly = (now: Date) => {
  const slot = new Date(now);
  slot.setUTCMinutes(0, 0, 0);
  return slot;
};

/** Once per local day, at or after an hour of that city's morning. */
const dailyAt = (city: string, hour: number) => (now: Date) =>
  localMinutes(now, city) >= hour * 60 ? new Date(`${businessDate(now, city)}T00:00:00Z`) : null;

export async function warnLowBalances(now: Date) {
  for (const row of await lowBalances(pool)) {
    const merchant = await getMerchant(pool, row.merchant_id);
    if (!(await preferences(pool, merchant.id)).low_balance) continue;
    await sendNotification(pool, {
      channel: 'email',
      template: 'low_balance',
      recipient: merchant.contact_email,
      // Once a day at most, however often the balance goes up and down.
      dedupeKey: `low_balance:${merchant.id}:${businessDate(now, merchant.city)}`,
      data: {
        balance_minor: row.available_minor,
        currency: row.currency,
        link: `${config.PUBLIC_WEB_URL}/m/wallet`,
      },
    });
  }
}

const DOCUMENT_NAMES: Record<string, string> = {
  licence: 'riding licence',
  insurance: 'insurance',
  vehicle_papers: 'vehicle papers',
};

export async function remindDocuments(city: string, now: Date) {
  const today = businessDate(now, city);
  for (const doc of await expiringDocuments(pool, city, today, 14)) {
    await sendNotification(pool, {
      channel: 'email',
      template: 'document_expiring',
      recipient: doc.email,
      userId: doc.user_id,
      dedupeKey: `document_expiring:${doc.id}`,
      data: {
        name: doc.full_name,
        document: DOCUMENT_NAMES[doc.kind] ?? doc.kind,
        expires_on: doc.expires_on,
      },
    });
  }
}

async function auditLedger() {
  const problems = await checkLedger(pool);
  if (problems.length)
    logger.error(
      { problems: problems.slice(0, 20), count: problems.length },
      'ledger does not add up',
    );
}

export const TASKS: Task[] = [
  { name: 'low-balance', slot: hourly, run: warnLowBalances },
  { name: 'close-shifts', slot: hourly, run: (now) => closeShifts(pool, now) },
  {
    name: 'purge',
    slot: hourly,
    run: () =>
      Promise.all([purgeFinishedJobs(pool), purgeIdempotencyKeys(pool), expireExports(pool)]),
  },
  { name: 'stale-tickets', slot: dailyAt('lagos', 6), run: () => closeStale(pool) },
  { name: 'ledger-check', slot: dailyAt('lagos', 3), run: auditLedger },
  ...CITY_SLUGS.flatMap((city): Task[] => [
    { name: `documents:${city}`, slot: dailyAt(city, 9), run: (now) => remindDocuments(city, now) },
    {
      name: `invoices:${city}`,
      slot: dailyAt(city, 7),
      run: async (now) => {
        const today = businessDate(now, city);
        if (today.endsWith('-01')) await issueMonthly(city, today);
        await chaseInvoices(pool, city, today);
      },
    },
  ]),
];

/** Several workers may run this at the same time: the insert decides who does the work. */
export async function runDueTasks(now = new Date(), tasks = TASKS): Promise<string[]> {
  const ran: string[] = [];
  for (const task of tasks) {
    const slot = task.slot(now);
    if (!slot) continue;
    const claimed = await tx(async (db) => {
      const { rowCount } = await db.query(
        'INSERT INTO cron_runs (name, slot) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [task.name, slot],
      );
      return rowCount === 1;
    });
    if (!claimed) continue;
    try {
      await task.run(now);
      ran.push(task.name);
    } catch (error) {
      logger.error({ err: error, task: task.name }, 'scheduled task failed');
      await pool.query('DELETE FROM cron_runs WHERE name = $1 AND slot = $2', [task.name, slot]);
    }
  }
  return ran;
}
