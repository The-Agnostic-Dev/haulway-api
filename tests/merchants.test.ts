import { beforeAll, expect, it } from 'vitest';
import { request } from './helpers/app.js';

let headers: Record<string, string>;

beforeAll(async () => {
  const { status, body } = await request('POST', '/v2/auth/sign-in', {
    payload: { email: 'bukky@haulway.test', password: 'haulway-demo' },
  });
  expect(status).toBe(200);
  headers = { authorization: `Bearer ${body.data.token}` };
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
});

it('rejects a payout_schedule other than daily or weekly', async () => {
  const { status } = await request('PATCH', '/v2/merchant', {
    headers,
    payload: { settings: { payout_schedule: 'monthly' } },
  });
  expect(status).toBe(400);
});
