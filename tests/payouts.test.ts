import { describe, expect, it } from 'vitest';
import { config } from '../src/lib/config.js';
import { signTimestamped } from '../src/lib/crypto.js';
import { many, pool } from '../src/lib/db.js';
import { newId } from '../src/lib/ids.js';
import { checkLedger } from '../src/modules/ledger/check.js';
import { request } from './helpers/app.js';
import { anOrder, aRider, aShop, balance, bringTo } from './helpers/fixtures.js';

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

  it('reopen paid lines when the bank sends the payout back', async () => {
    const rider = await aRider();
    const shop = await aShop();
    await bringTo(await anOrder(shop), rider.id, 'delivered');
    await bringTo(await anOrder(shop), rider.id, 'delivered');
    const lines = await many<{ id: string; amount_minor: number }>(
      pool,
      'SELECT * FROM settlement_lines WHERE payee_id = $1',
      [rider.id],
    );
    const total = lines.reduce((sum, l) => sum + l.amount_minor, 0);
    const ids = lines.map((l) => l.id);
    const payoutId = newId('pyt');
    expect((await claim(payoutId, ids)).status).toBe(200);
    expect((await sendEvent(payoutId, 1, rider.id, total, 'sent')).status).toBe(200);
    expect((await sendEvent(payoutId, 2, rider.id, total, 'paid')).status).toBe(200);
    expect((await balance('rider', rider.id, 'payable')).balance_minor).toBe(0);

    expect((await sendEvent(payoutId, 3, rider.id, total, 'reversed')).status).toBe(200);

    const after = await many<{
      status: string;
      payout_id: string | null;
      settled_at: Date | null;
    }>(
      pool,
      'SELECT status, payout_id, settled_at FROM settlement_lines WHERE payee_id = $1',
      [rider.id],
    );
    expect(after).toHaveLength(lines.length);
    expect(
      after.every((l) => l.status === 'open' && l.payout_id === null && l.settled_at === null),
    ).toBe(true);
    expect((await balance('rider', rider.id, 'payable')).balance_minor).toBe(total);

    const nextPayoutId = newId('pyt');
    expect((await claim(nextPayoutId, ids)).status).toBe(200);
    expect((await balance('rider', rider.id, 'payable')).balance_minor).toBe(total);
    expect((await sendEvent(nextPayoutId, 1, rider.id, total, 'sent')).status).toBe(200);
    expect((await sendEvent(nextPayoutId, 2, rider.id, total, 'paid')).status).toBe(200);
    expect((await balance('rider', rider.id, 'payable')).balance_minor).toBe(0);
    expect(await checkLedger(pool)).toEqual([]);
  });

  it('reopen lines already left settled by an earlier reversal', async () => {
    const rider = await aRider();
    const shop = await aShop();
    await bringTo(await anOrder(shop), rider.id, 'delivered');
    await bringTo(await anOrder(shop), rider.id, 'delivered');
    const lines = await many<{ id: string; amount_minor: number }>(
      pool,
      'SELECT * FROM settlement_lines WHERE payee_id = $1',
      [rider.id],
    );
    const total = lines.reduce((sum, l) => sum + l.amount_minor, 0);
    const ids = lines.map((l) => l.id);
    const payoutId = newId('pyt');
    expect((await claim(payoutId, ids)).status).toBe(200);
    expect((await sendEvent(payoutId, 1, rider.id, total, 'sent')).status).toBe(200);
    expect((await sendEvent(payoutId, 2, rider.id, total, 'paid')).status).toBe(200);
    expect((await balance('rider', rider.id, 'payable')).balance_minor).toBe(0);

    expect((await sendEvent(payoutId, 3, rider.id, total, 'reversed')).status).toBe(200);

    const stuck = async () => {
      await pool.query(
        `UPDATE settlement_lines SET status = 'settled', payout_id = $2, claimed_at = now(), settled_at = now()
          WHERE id = ANY($1)`,
        [ids, payoutId],
      );
    };
    const assertOpen = async () => {
      const after = await many<{
        status: string;
        payout_id: string | null;
        settled_at: Date | null;
      }>(
        pool,
        'SELECT status, payout_id, settled_at FROM settlement_lines WHERE payee_id = $1',
        [rider.id],
      );
      expect(after).toHaveLength(lines.length);
      expect(
        after.every((l) => l.status === 'open' && l.payout_id === null && l.settled_at === null),
      ).toBe(true);
      expect((await balance('rider', rider.id, 'payable')).balance_minor).toBe(total);
    };

    await stuck();
    expect((await sendEvent(payoutId, 3, rider.id, total, 'reversed')).status).toBe(200);
    await assertOpen();

    await stuck();
    expect((await sendEvent(payoutId, 4, rider.id, total, 'reversed')).status).toBe(200);
    await assertOpen();

    const nextPayoutId = newId('pyt');
    expect((await claim(nextPayoutId, ids)).status).toBe(200);
    expect((await sendEvent(nextPayoutId, 1, rider.id, total, 'sent')).status).toBe(200);
    expect((await sendEvent(nextPayoutId, 2, rider.id, total, 'paid')).status).toBe(200);
    expect((await balance('rider', rider.id, 'payable')).balance_minor).toBe(0);
    expect(await checkLedger(pool)).toEqual([]);
  });
});
