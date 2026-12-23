import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { config } from '../src/lib/config.js';
import { signTimestamped } from '../src/lib/crypto.js';
import { many, pool } from '../src/lib/db.js';
import { newId } from '../src/lib/ids.js';
import { checkLedger } from '../src/modules/ledger/check.js';
import { request } from './helpers/app.js';
import { anOrder, aRider, aShop, aStaff, balance, bringTo } from './helpers/fixtures.js';

const service = { 'x-service-token': config.SERVICE_TOKEN };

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
});

describe('ops payout batch CSV', () => {
  const payoutCsv = 'payout_id,recipient,amount\r\npyt_01,Ada Obi,1500\r\n';
  const batches = [
    { id: 'pyt_batch_ngn', currency: 'NGN', business_date: '2026-03-02' },
    { id: 'pyt_batch_ghs', currency: 'GHS', business_date: '2026-03-02' },
  ];
  const originalPayoutsUrl = config.PAYOUTS_URL;
  let server: ReturnType<typeof createServer>;

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.headers['x-service-token'] !== config.SERVICE_TOKEN) {
        res.writeHead(401).end();
        return;
      }
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/batches') {
        const found = batches.filter(
          (batch) =>
            batch.currency === url.searchParams.get('currency') &&
            batch.business_date === url.searchParams.get('day'),
        );
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(found));
        return;
      }
      const match = url.pathname.match(/^\/batches\/([^/]+)\/payouts\.csv$/);
      if (req.method === 'GET' && match) {
        if (match[1] !== 'pyt_batch_ngn') {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, { 'content-type': 'text/csv' });
        res.end(payoutCsv);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('test payout server did not bind');
    config.PAYOUTS_URL = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    config.PAYOUTS_URL = originalPayoutsUrl;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  it('downloads the same CSV for finance and admin', async () => {
    for (const role of ['finance', 'admin'] as const) {
      const staff = await aStaff(role);
      const response = await request('GET', '/v2/ops/payouts/NGN/2026-03-02.csv', {
        headers: staff.headers,
      });
      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toContain('text/csv');
      expect(response.headers['content-disposition']).toBe(
        'attachment; filename="payouts-NGN-2026-03-02.csv"',
      );
      expect(response.body).toBe(payoutCsv);
    }
  });

  it('turns away ops staff', async () => {
    const staff = await aStaff('ops');
    const response = await request('GET', '/v2/ops/payouts/NGN/2026-03-02.csv', {
      headers: staff.headers,
    });
    expect(response.status).toBe(403);
  });

  it('answers 404 when there is no batch for the day', async () => {
    const staff = await aStaff('finance');
    const response = await request('GET', '/v2/ops/payouts/KES/2026-03-02.csv', {
      headers: staff.headers,
    });
    expect(response.status).toBe(404);
  });
});
