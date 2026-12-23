import { afterEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/lib/config.js';
import { signTimestamped } from '../src/lib/crypto.js';
import { many, pool } from '../src/lib/db.js';
import { newId } from '../src/lib/ids.js';
import { checkLedger } from '../src/modules/ledger/check.js';
import type { StaffRole } from '../src/http/actor.js';
import { request } from './helpers/app.js';
import { aStaff, anOrder, aRider, aShop, balance, bringTo } from './helpers/fixtures.js';

const service = { 'x-service-token': config.SERVICE_TOKEN };
const batchCsv = (id: string) => `payout_id,payee,amount\r\n${id},Ada Obi,1500.00\r\n`;

function stubPayouts(batches: Record<string, string> | Record<string, string>[] | null) {
  const rows = (batches ? (Array.isArray(batches) ? batches : [batches]) : [])
    .slice()
    .sort((a, b) => (b.business_date ?? '').localeCompare(a.business_date ?? ''));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      );
      if (url.pathname === '/batches') {
        const currency = url.searchParams.get('currency');
        const limit = Math.min(Number(url.searchParams.get('limit') ?? 30), 200);
        const data = rows
          .filter((row) => !currency || !row.currency || row.currency === currency)
          .slice(0, limit);
        return new Response(JSON.stringify({ data }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.pathname.startsWith('/batches/') && url.pathname.endsWith('/payouts.csv')) {
        const id = decodeURIComponent(
          url.pathname.slice('/batches/'.length, -'/payouts.csv'.length),
        );
        if (!rows.some((row) => row.id === id)) return new Response('not found', { status: 404 });
        return new Response(batchCsv(id), {
          status: 200,
          headers: { 'content-type': 'text/csv' },
        });
      }
      return new Response('not found', { status: 404 });
    }),
  );
}

async function staffHeaders(email: string) {
  const role = email.split('@')[0] as StaffRole;
  const staff = await aStaff(role);
  return staff.headers;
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

  it('put lines from a reversed paid payout back into the next batch', async () => {
    const { rider, lines, total } = await earned();
    const ids = lines.map((l) => l.id);
    const payoutId = newId('pyt');
    await claim(payoutId, ids);
    await sendEvent(payoutId, 1, rider.id, total, 'paid');
    await sendEvent(payoutId, 2, rider.id, total, 'reversed');

    const reopened = await many<{ status: string; payout_id: string | null }>(
      pool,
      'SELECT status, payout_id FROM settlement_lines WHERE id = ANY($1)',
      [ids],
    );
    expect(reopened.every((l) => l.status === 'open' && l.payout_id === null)).toBe(true);
    expect((await balance('rider', rider.id, 'payable')).balance_minor).toBe(total);

    const replacementId = newId('pyt');
    expect((await claim(replacementId, ids)).status).toBe(200);
    expect((await balance('rider', rider.id, 'payable')).balance_minor).toBe(total);
    await sendEvent(replacementId, 1, rider.id, total, 'sent');
    expect((await balance('rider', rider.id, 'payable')).balance_minor).toBe(total);

    await sendEvent(replacementId, 2, rider.id, total, 'paid');
    const settled = await many<{ status: string; payout_id: string | null }>(
      pool,
      'SELECT status, payout_id FROM settlement_lines WHERE id = ANY($1)',
      [ids],
    );
    expect(settled.every((l) => l.status === 'settled' && l.payout_id === replacementId)).toBe(
      true,
    );
    expect((await balance('rider', rider.id, 'payable')).balance_minor).toBe(0);
    expect(await checkLedger(pool)).toEqual([]);
  });

  describe('payee payout schedule', () => {
    it('tells payouts a weekly shop is paid weekly', async () => {
      const shop = await aShop();
      await pool.query(
        `UPDATE merchants
            SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{payout_schedule}', '"weekly"')
          WHERE id = $1`,
        [shop.merchant.id],
      );
      const response = await request(
        'GET',
        `/internal/payees/merchant/${shop.merchant.id}?currency=NGN`,
        { headers: service },
      );
      expect(response.status).toBe(200);
      expect(response.body.data.payout_schedule).toBe('weekly');
      expect(response.body.data.is_active).toBe(true);
      expect(response.body.data).toHaveProperty('bank_account');
    });

    it('defaults a shop without a schedule to daily', async () => {
      const shop = await aShop();
      const response = await request(
        'GET',
        `/internal/payees/merchant/${shop.merchant.id}?currency=NGN`,
        { headers: service },
      );
      expect(response.status).toBe(200);
      expect(response.body.data.payout_schedule).toBe('daily');
    });

    it('keeps riders on daily payouts', async () => {
      const rider = await aRider();
      const response = await request(
        'GET',
        `/internal/payees/rider/${rider.id}?currency=NGN`,
        { headers: service },
      );
      expect(response.status).toBe(200);
      expect(response.body.data.payout_schedule).toBe('daily');
      expect(response.body.data.is_active).toBe(true);
      expect(response.body.data).toHaveProperty('bank_account');
    });
  });

  describe('payout batch csv', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('downloads the batch csv for finance and admin', async () => {
      stubPayouts({ id: 'bat_test', business_date: '2026-03-02' });
      for (const email of ['finance@haulway.test', 'admin@haulway.test']) {
        const response = await request('GET', '/v2/ops/payouts/batch?currency=NGN&day=2026-03-02', {
          headers: await staffHeaders(email),
        });
        expect([email, response.status]).toEqual([email, 200]);
        expect(response.headers['content-type']).toMatch(/^text\/csv/);
        expect(response.headers['content-disposition']).toBe(
          'attachment; filename="haulway-payouts-NGN-2026-03-02.csv"',
        );
        expect(response.body).toBe(batchCsv('bat_test'));
      }
    });

    it('finds a batch older than the default page', async () => {
      const batches = Array.from({ length: 45 }, (_, i) => ({
        id: `bat_${45 - i}`,
        business_date: new Date(Date.UTC(2026, 0, 45 - i)).toISOString().slice(0, 10),
      }));
      const older = batches[40]!;
      stubPayouts(batches);
      const response = await request(
        'GET',
        `/v2/ops/payouts/batch?currency=NGN&day=${older.business_date}`,
        { headers: await staffHeaders('finance@haulway.test') },
      );
      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toMatch(/^text\/csv/);
      expect(response.body).toBe(batchCsv(older.id));
    });

    it('is not for ops', async () => {
      stubPayouts({ id: 'bat_test', business_date: '2026-03-02' });
      const response = await request('GET', '/v2/ops/payouts/batch?currency=NGN&day=2026-03-02', {
        headers: await staffHeaders('ops@haulway.test'),
      });
      expect(response.status).toBe(403);
    });

    it('404s when the batch is missing', async () => {
      stubPayouts(null);
      const response = await request('GET', '/v2/ops/payouts/batch?currency=NGN&day=2026-03-02', {
        headers: await staffHeaders('finance@haulway.test'),
      });
      expect(response.status).toBe(404);
    });
  });
});
