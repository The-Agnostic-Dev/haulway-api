import { beforeAll, expect, it } from 'vitest';
import { one, pool } from '../src/lib/db.js';
import { checkLedger } from '../src/modules/ledger/check.js';
import { issueMonthly } from '../src/modules/invoices/service.js';
import { seed } from '../src/seed/index.js';
import { request } from './helpers/app.js';

beforeAll(async () => {
  // The demo data brings its own zones and prices.
  await pool.query(
    'TRUNCATE zones, rate_cards, surcharges, service_windows, holidays, hubs, promotions, feature_flags CASCADE',
  );
  await seed();
}, 180_000);

it('demo data adds up to the last kobo', async () => {
  expect(await checkLedger(pool)).toEqual([]);
});

it('every demo account can sign in', async () => {
  for (const who of ['admin', 'ops', 'support', 'finance', 'bukky', 'kola', 'akosua', 'musa']) {
    const { status } = await request('POST', '/v2/auth/sign-in', {
      payload: { email: `${who}@haulway.test`, password: 'haulway-demo' },
    });
    expect([who, status]).toEqual([who, 200]);
  }
});

it('does not invoice a month twice', async () => {
  const count = async () =>
    (await one<{ n: number }>(pool, 'SELECT count(*)::int AS n FROM invoices'))!.n;
  const before = await count();
  const today = new Date().toISOString().slice(0, 10);
  await issueMonthly('lagos', today);
  expect(await count()).toBe(before);
});
