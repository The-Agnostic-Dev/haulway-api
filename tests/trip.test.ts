import { describe, expect, it } from 'vitest';
import { pool, many, tx } from '../src/lib/db.js';
import { checkLedger } from '../src/modules/ledger/check.js';
import { outstanding, remit } from '../src/modules/cod/service.js';
import { tripPay } from '../src/modules/earnings/pay.js';
import { creditRider, earningsByDay } from '../src/modules/earnings/service.js';
import { many as manyRows, one } from '../src/lib/db.js';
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

  it('credits an earning on the order city business day', async () => {
    const shop = await aShop({ city: 'lagos' });
    const rider = await aRider({ city: 'lagos' });
    const order = await anOrder(shop);
    const now = new Date('2031-04-14T23:30:00Z');
    const earning = await tx((db) =>
      creditRider(
        db,
        {
          riderId: rider.id,
          order,
          kind: 'trip',
          amountMinor: 120_000,
          note: 'city day',
        },
        now,
      ),
    );
    expect(earning?.business_date).toBe('2031-04-15');
    const line = await one<{ business_date: string }>(
      pool,
      `SELECT business_date FROM settlement_lines WHERE order_id = $1 AND kind = 'earning_trip'`,
      [order.id],
    );
    expect(line?.business_date).toBe('2031-04-15');
    const days = await earningsByDay(pool, rider.id, 'lagos', 1, now);
    expect(days).toEqual([{ day: '2031-04-15', trips: 1, total_minor: 120_000 }]);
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
