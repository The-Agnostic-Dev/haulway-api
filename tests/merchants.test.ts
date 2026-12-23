import { beforeAll, expect, it } from 'vitest';
import { one, pool } from '../src/lib/db.js';
import { request } from './helpers/app.js';
import { aShop } from './helpers/fixtures.js';

let headers: Record<string, string>;
let merchantId: string;

beforeAll(async () => {
  const shop = await aShop();
  headers = shop.headers;
  merchantId = shop.merchant.id;
});

it('returns payout_schedule daily by default', async () => {
  const { status, body } = await request('GET', '/v2/merchant', { headers });
  expect(status).toBe(200);
  expect(body.data.settings.payout_schedule).toBe('daily');
});

it('accepts weekly and persists it on the merchant settings', async () => {
  const patched = await request('PATCH', '/v2/merchant', {
    headers,
    payload: { settings: { payout_schedule: 'weekly' } },
  });
  expect(patched.status).toBe(200);
  expect(patched.body.data.settings.payout_schedule).toBe('weekly');

  const reread = await request('GET', '/v2/merchant', { headers });
  expect(reread.status).toBe(200);
  expect(reread.body.data.settings.payout_schedule).toBe('weekly');

  const stored = await one<{ settings: { payout_schedule?: string } }>(
    pool,
    'SELECT settings FROM merchants WHERE id = $1',
    [merchantId],
  );
  expect(stored!.settings.payout_schedule).toBe('weekly');
});

it('rejects a payout_schedule other than daily or weekly', async () => {
  const { status, body } = await request('PATCH', '/v2/merchant', {
    headers,
    payload: { settings: { payout_schedule: 'monthly' } },
  });
  expect(status).toBe(422);
  expect(body.error.code).toBe('validation_failed');

  const stored = await one<{ settings: { payout_schedule?: string } }>(
    pool,
    'SELECT settings FROM merchants WHERE id = $1',
    [merchantId],
  );
  expect(stored!.settings.payout_schedule).toBe('weekly');
});
