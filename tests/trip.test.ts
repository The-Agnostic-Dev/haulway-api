import { describe, expect, it, vi } from 'vitest';
import { pool, many, tx } from '../src/lib/db.js';
import { newId } from '../src/lib/ids.js';
import type { DomainEvent, EventType } from '../src/modules/events/bus.js';
import { onEvent } from '../src/modules/notifications/subscriber.js';
import { checkLedger } from '../src/modules/ledger/check.js';
import { outstanding, remit } from '../src/modules/cod/service.js';
import { tripPay } from '../src/modules/earnings/pay.js';
import { earningsByDay } from '../src/modules/earnings/service.js';
import * as trip from '../src/modules/riders/trip.js';
import { anOrder, aRider, aShop, aStaff, balance, bringTo, reload } from './helpers/fixtures.js';

describe('a delivery', () => {
  it('charges the shop at pickup and pays the rider at the door', async () => {
    const shop = await aShop();
    const rider = await aRider();
    const order = await anOrder(shop);
    await bringTo(order, rider.id, 'delivered');
    expect(await balance('merchant', shop.merchant.id, 'main')).toEqual({
      balance_minor: 5_000_000 - order.fee_minor,
      held_minor: 0,
    });
    expect((await balance('rider', rider.id, 'payable')).balance_minor).toBe(tripPay(order));
    expect(await checkLedger(pool)).toEqual([]);
  });

  it('counts a trip finished after local midnight on the new day', async () => {
    const shop = await aShop({ city: 'nairobi' });
    const rider = await aRider({ city: 'nairobi' });
    const beforeMidnight = await anOrder(shop);
    const afterMidnight = await anOrder(shop);
    await bringTo(beforeMidnight, rider.id, 'arrived_dropoff');
    await bringTo(afterMidnight, rider.id, 'arrived_dropoff');

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2023-09-08T21:40:00Z'));
      await trip.deliver(beforeMidnight.id, rider.id, {
        kind: 'code',
        code: beforeMidnight.delivery_code!,
        codCollectedMinor: beforeMidnight.cod_minor || null,
      });
      vi.setSystemTime(new Date('2023-09-09T09:20:00Z'));
      await trip.deliver(afterMidnight.id, rider.id, {
        kind: 'code',
        code: afterMidnight.delivery_code!,
        codCollectedMinor: afterMidnight.cod_minor || null,
      });
    } finally {
      vi.useRealTimers();
    }

    const earnings = await many<{ business_date: string; amount_minor: number }>(
      pool,
      `SELECT business_date, amount_minor FROM rider_earnings
        WHERE order_id = ANY($1) AND kind = 'trip' ORDER BY business_date`,
      [[beforeMidnight.id, afterMidnight.id]],
    );
    expect(earnings.map((row) => row.business_date)).toEqual(['2023-09-09', '2023-09-09']);

    const total = earnings.reduce((sum, row) => sum + row.amount_minor, 0);
    const days = await earningsByDay(
      pool,
      rider.id,
      'nairobi',
      3,
      new Date('2023-09-09T09:20:00Z'),
    );
    expect(days.find((day) => day.day === '2023-09-09')).toMatchObject({
      trips: 2,
      total_minor: total,
    });
    expect(days.find((day) => day.day === '2023-09-08')).toMatchObject({
      trips: 0,
      total_minor: 0,
    });
  });

  it('adds waiting time after ten free minutes', async () => {
    const shop = await aShop();
    const rider = await aRider();
    const order = await anOrder(shop);
    await bringTo(order, rider.id, 'arrived_pickup');
    await pool.query(
      `UPDATE orders SET arrived_pickup_at = now() - interval '14 minutes 30 seconds' WHERE id = $1`,
      [order.id],
    );
    const picked = await trip.pickUp(order.id, rider.id);
    expect(picked.waiting_minor).toBe(4 * 3_000);
    expect((await balance('rider', rider.id, 'payable')).balance_minor).toBe(
      Math.round(4 * 3_000 * 0.7),
    );
  });

  it('needs the right code', async () => {
    const shop = await aShop();
    const rider = await aRider();
    const order = await anOrder(shop, { declaredValueMinor: 6_000_000 });
    await bringTo(order, rider.id, 'arrived_dropoff');
    const wrong = order.delivery_code === '0000' ? '1111' : '0000';
    await expect(
      trip.deliver(order.id, rider.id, { kind: 'code', code: wrong }),
    ).rejects.toMatchObject({ code: 'wrong_code' });
    await expect(
      trip.deliver(order.id, rider.id, { kind: 'photo', photoRef: 'x.jpg' }),
    ).rejects.toMatchObject({ code: 'code_needed' });
  });

  it('goes back to the shop after the third missed attempt', async () => {
    const shop = await aShop();
    const rider = await aRider();
    const order = await anOrder(shop);
    await bringTo(order, rider.id, 'arrived_dropoff');
    for (let attempt = 1; attempt <= 3; attempt++) {
      const after = await trip.failAttempt(order.id, rider.id, { reason: 'no_answer' });
      expect(after.status).toBe(attempt < 3 ? 'failed_attempt' : 'returning');
      if (attempt < 3) {
        await trip.retryDelivery(order.id, rider.id);
        await trip.arriveAtDropoff(order.id, rider.id);
      }
    }
    await trip.completeReturn(order.id, rider.id, 'Counter');
    expect((await reload(order.id)).status).toBe('returned');
    const kinds = await many<{ kind: string }>(
      pool,
      'SELECT kind FROM rider_earnings WHERE order_id = $1 ORDER BY kind',
      [order.id],
    );
    expect(kinds.map((k) => k.kind)).toEqual(['attempt', 'return']);
  });

  it('texts the customer again on the second attempt', async () => {
    const shop = await aShop();
    await pool.query(
      `UPDATE merchants SET settings = settings || '{"sms_recipient": true}'::jsonb WHERE id = $1`,
      [shop.merchant.id],
    );
    const rider = await aRider();
    const order = await anOrder(shop);
    const event = (type: EventType, orderId: string): DomainEvent => ({
      id: newId('evt'),
      type,
      occurredAt: new Date().toISOString(),
      orderId,
      data: {},
    });
    const texts = (orderId: string) =>
      many<{ template: string }>(
        pool,
        `SELECT template FROM notifications WHERE order_id = $1 AND channel = 'sms'
           AND template IN ('recipient_on_the_way', 'recipient_missed')`,
        [orderId],
      );

    await bringTo(order, rider.id, 'arrived_dropoff');
    await onEvent(event('order.in_transit', order.id));
    await trip.failAttempt(order.id, rider.id, { reason: 'no_answer' });
    await onEvent(event('order.failed_attempt', order.id));
    await trip.retryDelivery(order.id, rider.id);
    await trip.arriveAtDropoff(order.id, rider.id);
    await onEvent(event('order.in_transit', order.id));
    await trip.failAttempt(order.id, rider.id, { reason: 'no_answer' });
    await onEvent(event('order.failed_attempt', order.id));

    const rows = await texts(order.id);
    expect(rows.filter((r) => r.template === 'recipient_on_the_way')).toHaveLength(2);
    expect(rows.filter((r) => r.template === 'recipient_missed')).toHaveLength(2);

    const otherRider = await aRider();
    const single = await anOrder(shop);
    await bringTo(single, otherRider.id, 'arrived_dropoff');
    await onEvent(event('order.in_transit', single.id));
    await trip.failAttempt(single.id, otherRider.id, { reason: 'no_answer' });
    await onEvent(event('order.failed_attempt', single.id));
    const singleRows = await texts(single.id);
    expect(singleRows.filter((r) => r.template === 'recipient_on_the_way')).toHaveLength(1);
    expect(singleRows.filter((r) => r.template === 'recipient_missed')).toHaveLength(1);
  });
});

describe('cash on delivery', () => {
  it('is owed to the shop at once and paid out after the rider hands it in', async () => {
    const shop = await aShop();
    const rider = await aRider();
    const finance = await aStaff('finance');
    const order = await anOrder(shop, { codMinor: 1_200_000 });
    await bringTo(order, rider.id, 'delivered');
    expect((await balance('rider', rider.id, 'cod_float')).balance_minor).toBe(-1_200_000);
    expect((await balance('merchant', shop.merchant.id, 'payable')).balance_minor).toBe(1_200_000);
    const lines = () =>
      many(pool, `SELECT * FROM settlement_lines WHERE order_id = $1 AND kind = 'cod'`, [order.id]);
    expect(await lines()).toHaveLength(0);

    const held = await outstanding(pool, rider.id);
    await tx((db) =>
      remit(db, {
        riderId: rider.id,
        collectionIds: held.map((c) => c.id),
        receivedMinor: 1_150_000,
        method: 'hub_cash',
        receivedBy: finance.id,
      }),
    );
    expect(await lines()).toMatchObject([
      { payee_id: shop.merchant.id, amount_minor: 1_200_000, status: 'open' },
    ]);
    expect((await balance('rider', rider.id, 'payable')).balance_minor).toBe(
      tripPay(order) - 50_000,
    );
    expect((await balance('rider', rider.id, 'cod_float')).balance_minor).toBe(0);
    expect(await checkLedger(pool)).toEqual([]);
  });
});
