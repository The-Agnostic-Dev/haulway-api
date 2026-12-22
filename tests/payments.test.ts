import { describe, expect, it } from 'vitest';
import { config } from '../src/lib/config.js';
import { hmacHex, signTimestamped } from '../src/lib/crypto.js';
import { newId } from '../src/lib/ids.js';
import { many, pool } from '../src/lib/db.js';
import { checkLedger } from '../src/modules/ledger/check.js';
import { cancelOrder } from '../src/modules/orders/cancel.js';
import { approveRefund, refundableMinor, requestRefund } from '../src/modules/refunds/service.js';
import { request } from './helpers/app.js';
import {
  anOrder,
  aRider,
  aShop,
  aStaff,
  balance,
  bringTo,
  reload,
  type Shop,
} from './helpers/fixtures.js';

async function pending(shop: Shop, provider: string, amountMinor: number) {
  const id = newId('pay');
  await pool.query(
    `INSERT INTO payments (id, merchant_id, purpose, provider, provider_ref, currency, amount_minor)
     VALUES ($1, $2, 'topup', $3, $4, $5, $6)`,
    [id, shop.merchant.id, provider, `ref_${id}`, shop.merchant.currency, amountMinor],
  );
  return id;
}

const paylink = (body: object, secret = config.PAYLINK_SECRET) => {
  const payload = JSON.stringify(body);
  return request('POST', '/webhooks/payments/paylink', {
    headers: {
      'content-type': 'application/json',
      'x-paylink-signature': hmacHex(secret, payload, 'sha512'),
    },
    payload,
  });
};

const paidEvent = (id: string, amount: number, eventId = `evt_${id}`) => ({
  id: eventId,
  event: 'charge.paid',
  data: {
    id: `ref_${id}`,
    reference: id,
    status: 'paid',
    amount,
    fees: 1_500,
    currency: 'NGN',
    gateway_response: null,
  },
});

describe('payment webhooks', () => {
  it('credit the wallet once however often they arrive', async () => {
    const shop = await aShop({ balanceMinor: 0 });
    const id = await pending(shop, 'paylink', 1_000_000);
    expect((await paylink(paidEvent(id, 1_000_000))).status).toBe(200);
    expect((await paylink(paidEvent(id, 1_000_000))).status).toBe(200);
    expect((await paylink(paidEvent(id, 1_000_000, 'evt_other'))).status).toBe(200);
    expect((await balance('merchant', shop.merchant.id, 'main')).balance_minor).toBe(1_000_000);
  });

  it('are refused with a wrong signature or a wrong amount', async () => {
    const shop = await aShop({ balanceMinor: 0 });
    const id = await pending(shop, 'paylink', 1_000_000);
    expect((await paylink(paidEvent(id, 1_000_000), 'guess')).status).toBe(401);
    expect((await paylink(paidEvent(id, 10_000))).status).toBe(500);
    expect((await balance('merchant', shop.merchant.id, 'main')).balance_minor).toBe(0);
  });

  it('read MobiCash amounts as cedis, not pesewas', async () => {
    const shop = await aShop({ city: 'accra', balanceMinor: 0 });
    const id = await pending(shop, 'mobicash', 25_050);
    const payload = JSON.stringify({
      notificationId: `n_${id}`,
      type: 'COLLECTION',
      payload: {
        transactionId: `ref_${id}`,
        externalId: id,
        state: 'COMPLETED',
        amount: '250.50',
        charge: '2.50',
        currency: 'GHS',
      },
    });
    const at = Math.floor(Date.now() / 1000);
    const response = await request('POST', '/webhooks/payments/mobicash', {
      headers: {
        'content-type': 'application/json',
        'x-timestamp': String(at),
        'x-signature': signTimestamped(config.MOBICASH_SECRET, payload, at),
      },
      payload,
    });
    expect(response.status).toBe(200);
    expect((await balance('merchant', shop.merchant.id, 'main')).balance_minor).toBe(25_050);
  });

  it('credit a shop once when a card order is cancelled', async () => {
    const shop = await aShop({ balanceMinor: 0 });
    const order = await anOrder(shop, { paymentMethod: 'card' });
    const { rows } = await pool.query<{
      id: string;
      provider_ref: string;
      amount_minor: number;
    }>('SELECT id, provider_ref, amount_minor FROM payments WHERE merchant_id = $1 LIMIT 1', [
      shop.merchant.id,
    ]);
    const payment = rows[0]!;
    const event = {
      id: `evt_${payment.id}`,
      event: 'charge.paid',
      data: {
        id: payment.provider_ref,
        reference: payment.id,
        status: 'paid',
        amount: payment.amount_minor,
        fees: 1_500,
        currency: shop.merchant.currency,
        gateway_response: null,
      },
    };
    expect((await paylink(event)).status).toBe(200);
    await cancelOrder(order.id, { type: 'merchant', id: shop.owner.id }, { reason: 'Changed mind' });
    expect((await balance('merchant', shop.merchant.id, 'main')).balance_minor).toBe(order.fee_minor);
    expect(await checkLedger(pool)).toEqual([]);
  });
});

describe('refunds', () => {
  it('never give back more than was paid', async () => {
    const shop = await aShop();
    const rider = await aRider();
    const support = await aStaff('support');
    const finance = await aStaff('finance');
    const order = await anOrder(shop);
    await bringTo(order, rider.id, 'delivered');
    const half = Math.floor(order.fee_minor / 2);
    const refund = (amountMinor: number) =>
      requestRefund({
        orderId: order.id,
        amountMinor,
        destination: 'wallet',
        reason: 'Late',
        requestedBy: support.id,
      });
    const first = await refund(half);
    await expect(refund(order.fee_minor)).rejects.toMatchObject({ code: 'too_much' });
    await approveRefund(first.id, { userId: finance.id, role: 'finance' });
    expect(await refundableMinor(pool, await reload(order.id))).toBe(order.fee_minor - half);
    expect((await balance('merchant', shop.merchant.id, 'main')).balance_minor).toBe(
      5_000_000 - order.fee_minor + half,
    );
    expect(await checkLedger(pool)).toEqual([]);
  });

  it('need a second person in support', async () => {
    const shop = await aShop();
    const rider = await aRider();
    const support = await aStaff('support');
    const order = await anOrder(shop);
    await bringTo(order, rider.id, 'delivered');
    const refund = await requestRefund({
      orderId: order.id,
      amountMinor: 1_000,
      destination: 'wallet',
      reason: 'Late',
      requestedBy: support.id,
    });
    await expect(
      approveRefund(refund.id, { userId: support.id, role: 'support' }),
    ).rejects.toMatchObject({ status: 403 });
    const colleague = await aStaff('support');
    expect((await approveRefund(refund.id, { userId: colleague.id, role: 'support' })).status).toBe(
      'completed',
    );
  });

  it('refuse a second card refund while the first is with the provider', async () => {
    const shop = await aShop();
    const rider = await aRider();
    const support = await aStaff('support');
    const finance = await aStaff('finance');
    const order = await anOrder(shop);
    await bringTo(order, rider.id, 'delivered');
    const paymentId = newId('pay');
    await pool.query(
      `INSERT INTO payments (id, order_id, merchant_id, purpose, provider, provider_ref, currency, amount_minor, status, paid_at)
       VALUES ($1, $2, $3, 'delivery', 'paylink', $4, $5, $6, 'succeeded', now())`,
      [
        paymentId,
        order.id,
        shop.merchant.id,
        `ref_${paymentId}`,
        shop.merchant.currency,
        order.fee_minor,
      ],
    );
    const full = order.fee_minor;
    const first = await requestRefund({
      orderId: order.id,
      amountMinor: full,
      destination: 'source',
      reason: 'Late',
      requestedBy: support.id,
    });
    await approveRefund(first.id, { userId: finance.id, role: 'finance' });
    await pool.query(`UPDATE refunds SET status = 'processing' WHERE id = $1`, [first.id]);
    await expect(
      requestRefund({
        orderId: order.id,
        amountMinor: full,
        destination: 'source',
        reason: 'Late again',
        requestedBy: support.id,
      }),
    ).rejects.toMatchObject({ status: 400, code: 'too_much', details: { refundable_minor: 0 } });
    const refunds = await many<{ id: string; amount_minor: number }>(
      pool,
      'SELECT id, amount_minor FROM refunds WHERE order_id = $1',
      [order.id],
    );
    expect(refunds).toHaveLength(1);
    expect(refunds.reduce((sum, refund) => sum + refund.amount_minor, 0)).toBe(full);
    const jobs = await many<{ payload: { refundId: string } }>(
      pool,
      `SELECT payload FROM jobs WHERE kind = 'refund.send' AND payload->>'refundId' = ANY($1::text[])`,
      [refunds.map((refund) => refund.id)],
    );
    expect(jobs.map((job) => job.payload.refundId)).toEqual([first.id]);
  });
});
