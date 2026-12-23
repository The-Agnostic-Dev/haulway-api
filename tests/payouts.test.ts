import { afterEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/lib/config.js';
import { signTimestamped } from '../src/lib/crypto.js';
import { many, pool } from '../src/lib/db.js';
import { newId } from '../src/lib/ids.js';
import { checkLedger } from '../src/modules/ledger/check.js';
import { request } from './helpers/app.js';
import { anOrder, aRider, aShop, balance, bringTo } from './helpers/fixtures.js';

const service = { 'x-service-token': config.SERVICE_TOKEN };
const batchCsv = 'payout_id,payee,amount\r\npyt_1,Ada Obi,1500.00\r\n';

function stubPayouts(batch: Record<string, string>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      );
      if (url.pathname === '/batches')
        return new Response(JSON.stringify(batch), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      if (url.pathname === '/batches/bat_test/payouts.csv')
        return new Response(batchCsv, {
          status: 200,
          headers: { 'content-type': 'text/csv' },
        });
      return new Response('not found', { status: 404 });
    }),
  );
}

async function staffHeaders(email: string) {
  const response = await request('POST', '/v2/auth/sign-in', {
    payload: { email, password: 'haulway-demo' },
  });
  expect(response.status).toBe(200);
  const token = response.body.data?.token ?? response.body.token;
  return { authorization: `Bearer ${token}` };
}

async function earned() {
  const rider = await aRider();
  await bringTo(await anOrder(await aShop()), rider.id, 'delivered');
  const lines = await many<{ id: string; amount_minor: number }>(
    pool,
    'SELECT * FROM settlement_lines WHERE payee_id = $1',
    [rider.id],
  );
  return { rider, lines, total: lines.reduce((sum, l) => sum + l.amount_minor, 0) };
}

function sendEvent(
  payoutId: string,
  sequence: number,
  riderId: string,
  net: number,
  status: string,
) {
  const payload = JSON.stringify({
    event_id: `${payoutId}:${sequence}`,
    sequence,
    payout: {
      id: payoutId,
      payee_type: 'rider',
      payee_id: riderId,
      currency: 'NGN',
      gross_minor: net,
      fee_minor: 0,
      net_minor: net,
      status,
      business_date: '2026-03-02',
      bank_name: 'GTBank',
      account_last4: '1234',
    },
  });
  const at = Math.floor(Date.now() / 1000);
  return request('POST', '/internal/payouts/events', {
    headers: {
      ...service,
      'content-type': 'application/json',
      'x-haulway-timestamp': String(at),
      'x-haulway-signature': signTimestamped(config.PAYOUTS_SIGNING_SECRET, payload, at),
    },
    payload,
  });
}

const claim = (payoutId: string, ids: string[]) =>
  request('POST', '/internal/settlements/claim', {
    headers: service,
    payload: { payout_id: payoutId, line_ids: ids },
  });

describe('payouts', () => {
  it('need the service token', async () => {
    const response = await request(
      'GET',
      '/internal/settlements/lines?business_date=2026-01-01&currency=NGN',
    );
    expect([401, 403]).toContain(response.status);
  });

  it('claim lines for one payout only', async () => {
    const { lines } = await earned();
    const ids = lines.map((l) => l.id);
    const payoutId = newId('pyt');
    expect((await claim(payoutId, ids)).status).toBe(200);
    expect((await claim(payoutId, ids)).status).toBe(200);
    expect((await claim(newId('pyt'), ids)).body.error.code).toBe('lines_taken');
  });

  it('empty the balance once when paid, whatever order events arrive in', async () => {
    const { rider, lines, total } = await earned();
    const payoutId = newId('pyt');
    await claim(
      payoutId,
      lines.map((l) => l.id),
    );
    expect((await sendEvent(payoutId, 3, rider.id, total, 'paid')).status).toBe(200);
    expect((await sendEvent(payoutId, 2, rider.id, total, 'sent')).status).toBe(200);
    expect((await sendEvent(payoutId, 3, rider.id, total, 'paid')).status).toBe(200);
    expect((await balance('rider', rider.id, 'payable')).balance_minor).toBe(0);
    const { rows } = await pool.query('SELECT status FROM payouts WHERE id = $1', [payoutId]);
    expect(rows[0].status).toBe('paid');
    expect(await checkLedger(pool)).toEqual([]);
  });

  it('give their lines back when they fail', async () => {
    const { rider, lines, total } = await earned();
    const payoutId = newId('pyt');
    await claim(
      payoutId,
      lines.map((l) => l.id),
    );
    await sendEvent(payoutId, 1, rider.id, total, 'failed');
    const after = await many<{ status: string }>(
      pool,
      'SELECT status FROM settlement_lines WHERE payee_id = $1',
      [rider.id],
    );
    expect(after.every((l) => l.status === 'open')).toBe(true);
    expect((await balance('rider', rider.id, 'payable')).balance_minor).toBe(total);
  });

  describe('payout batch csv', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('downloads the batch csv for finance and admin', async () => {
      stubPayouts({ batch_id: 'bat_test' });
      for (const email of ['finance@haulway.test', 'admin@haulway.test']) {
        const response = await request('GET', '/v2/ops/payouts/batch?currency=NGN&day=2026-03-02', {
          headers: await staffHeaders(email),
        });
        expect([email, response.status]).toEqual([email, 200]);
        expect(response.headers['content-type']).toMatch(/^text\/csv/);
        expect(response.headers['content-disposition']).toBe(
          'attachment; filename="haulway-payouts-NGN-2026-03-02.csv"',
        );
        expect(response.body).toBe(batchCsv);
      }
    });

    it('is not for ops', async () => {
      stubPayouts({ batch_id: 'bat_test' });
      const response = await request('GET', '/v2/ops/payouts/batch?currency=NGN&day=2026-03-02', {
        headers: await staffHeaders('ops@haulway.test'),
      });
      expect(response.status).toBe(403);
    });

    it('404s when the batch is missing', async () => {
      stubPayouts({});
      const response = await request('GET', '/v2/ops/payouts/batch?currency=NGN&day=2026-03-02', {
        headers: await staffHeaders('finance@haulway.test'),
      });
      expect(response.status).toBe(404);
    });
  });
});
