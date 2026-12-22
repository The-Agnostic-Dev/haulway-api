import { describe, expect, it } from 'vitest';
import { config } from '../src/lib/config.js';
import { pool } from '../src/lib/db.js';
import { cancelOrder } from '../src/modules/orders/cancel.js';
import { checkLedger } from '../src/modules/ledger/check.js';
import { request } from './helpers/app.js';
import { anOrder, aRider, aShop, balance, bringTo, fund, placesIn, reload } from './helpers/fixtures.js';

const bookingBody = (cod = 0) => ({
  recipient: { name: 'Ada Obi', phone: '0803 123 4567' },
  dropoff: { address: '22 Sample Road', ...placesIn('lagos').dropoff },
  package_size: 'small',
  service: 'standard',
  cod_minor: cod,
});

describe('booking', () => {
  it('holds the fee until pickup', async () => {
    const shop = await aShop();
    const response = await request('POST', '/v2/orders', {
      headers: shop.headers,
      payload: bookingBody(),
    });
    expect(response.status).toBe(201);
    const order = response.body.data;
    expect(order).toMatchObject({
      status: 'confirmed',
      recipient: { phone: '+2348031234567' },
      currency: 'NGN',
    });
    expect(order.code).toMatch(/^HW-[2-9A-Z]{4}-[2-9A-Z]{4}$/);
    expect(await balance('merchant', shop.merchant.id, 'main')).toEqual({
      balance_minor: 5_000_000,
      held_minor: order.fee_minor,
    });
  });

  it('is refused without enough money', async () => {
    const shop = await aShop({ balanceMinor: 1_000 });
    const response = await request('POST', '/v2/orders', {
      headers: shop.headers,
      payload: bookingBody(),
    });
    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('insufficient_funds');
    const { rows } = await pool.query('SELECT 1 FROM orders WHERE merchant_id = $1', [
      shop.merchant.id,
    ]);
    expect(rows).toHaveLength(0);
  });

  it('keeps a prepaid wallet whole when bookings arrive together', async () => {
    const shop = await aShop({ balanceMinor: 0 });
    const { dropoff } = placesIn('lagos');
    const quote = await request('POST', '/v2/quotes', {
      headers: shop.headers,
      payload: { dropoff, service: 'standard', package_size: 'small' },
    });
    expect(quote.status).toBe(201);
    const fee = quote.body.data.total_minor;
    await fund(shop.merchant.id, fee * 2);

    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        request('POST', '/v2/orders', { headers: shop.headers, payload: bookingBody() }),
      ),
    );
    const accepted = responses.filter((response) => response.status === 201);
    expect(accepted).toHaveLength(2);
    for (const response of responses.filter((entry) => entry.status !== 201)) {
      expect(response.status).toBe(422);
      expect(response.body.error.code).toBe('insufficient_funds');
    }

    const after = await balance('merchant', shop.merchant.id, 'main');
    expect(after.balance_minor).toBe(fee * 2);
    expect(after.held_minor).toBe(fee * 2);
    expect(after.held_minor).toBeLessThanOrEqual(after.balance_minor);
    expect(after.balance_minor - after.held_minor).toBeGreaterThanOrEqual(0);
    expect(after.held_minor).toBe(
      accepted.reduce((sum, response) => sum + response.body.data.fee_minor, 0),
    );
  });

  it('gives the first answer again for the same idempotency key', async () => {
    const shop = await aShop();
    const options = {
      headers: { ...shop.headers, 'idempotency-key': 'order-0001-abc' },
      payload: bookingBody(),
    };
    const first = await request('POST', '/v2/orders', options);
    const second = await request('POST', '/v2/orders', options);
    expect(second.body).toEqual(first.body);
    expect(second.headers['idempotent-replayed']).toBe('true');
    const changed = await request('POST', '/v2/orders', {
      ...options,
      payload: bookingBody(100_000),
    });
    expect(changed.body.error.code).toBe('idempotency_key_reused');
  });

  it('uses a quote once', async () => {
    const shop = await aShop();
    const { dropoff } = placesIn('lagos');
    const quote = await request('POST', '/v2/quotes', {
      headers: shop.headers,
      payload: { dropoff, service: 'standard', package_size: 'small' },
    });
    expect(quote.status).toBe(201);
    const payload = { ...bookingBody(), quote_id: quote.body.data.id };
    const booked = await request('POST', '/v2/orders', { headers: shop.headers, payload });
    expect(booked.body.data.fee_minor).toBe(quote.body.data.total_minor);
    const again = await request('POST', '/v2/orders', { headers: shop.headers, payload });
    expect(again.body.error.code).toBe('quote_used');
  });

  it('does not show the deliveries of another shop', async () => {
    const order = await anOrder(await aShop());
    const other = await aShop();
    expect(
      (await request('GET', `/v2/orders/${order.id}`, { headers: other.headers })).status,
    ).toBe(404);
  });

  it('does not mark a pickup booked for tomorrow as late', async () => {
    const shop = await aShop();
    const scheduledFor = new Date(Date.now() + 24 * 60 * 60 * 1000);
    scheduledFor.setUTCHours(14, 0, 0, 0);
    const booked = await request('POST', '/v2/orders', {
      headers: shop.headers,
      payload: { ...bookingBody(), scheduled_for: scheduledFor.toISOString() },
    });
    expect(booked.status).toBe(201);
    const order = booked.body.data;
    const stored = await reload(order.id);
    expect(stored.promised_at!.getTime()).toBeGreaterThanOrEqual(scheduledFor.getTime());

    const listed = await request('GET', '/v2/orders', { headers: shop.headers });
    const row = listed.body.data.find((entry: { id: string }) => entry.id === order.id);
    expect(row.is_late).toBe(false);

    const late = await request('GET', '/v2/orders?late=true', { headers: shop.headers });
    expect(late.body.data.map((entry: { id: string }) => entry.id)).not.toContain(order.id);

    const tracked = await request('GET', `/v2/track/${order.code}`);
    expect(tracked.status).toBe(200);
    expect(new Date(tracked.body.data.eta.at).getTime()).toBeGreaterThanOrEqual(
      scheduledFor.getTime(),
    );
  });

  it('keeps an immediate pickup on its usual promise', async () => {
    const shop = await aShop();
    const before = Date.now();
    const booked = await request('POST', '/v2/orders', {
      headers: shop.headers,
      payload: bookingBody(),
    });
    expect(booked.status).toBe(201);
    const after = Date.now();
    const stored = await reload(booked.body.data.id);
    const promised = stored.promised_at!.getTime();
    expect(promised).toBeGreaterThanOrEqual(before);
    expect(promised).toBeLessThanOrEqual(after + 30 * 60 * 1000);

    const listed = await request('GET', '/v2/orders', { headers: shop.headers });
    const row = listed.body.data.find(
      (entry: { id: string }) => entry.id === booked.body.data.id,
    );
    expect(row.is_late).toBe(false);
  });
});

describe('rescheduling', () => {
  const slot = () => ({
    date: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
    startTime: '10:00',
    endTime: '11:00',
  });

  it('moves a scheduled pickup without changing its price or tracking link', async () => {
    const shop = await aShop();
    const scheduledFor = new Date(Date.now() + 24 * 60 * 60 * 1000);
    scheduledFor.setUTCHours(14, 0, 0, 0);
    const booked = await request('POST', '/v2/orders', {
      headers: shop.headers,
      payload: { ...bookingBody(), scheduled_for: scheduledFor.toISOString() },
    });
    expect(booked.status).toBe(201);
    const order = booked.body.data;
    const pickupSlot = slot();
    const response = await request('POST', `/v2/orders/${order.id}/reschedule`, {
      headers: shop.headers,
      payload: { pickupSlot },
    });
    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({
      orderId: order.id,
      trackingUrl: `${config.PUBLIC_WEB_URL}/t/${order.code}`,
      pickupDate: pickupSlot.date,
      pickupStartTime: pickupSlot.startTime,
      pickupEndTime: pickupSlot.endTime,
      priceMinor: order.fee_minor,
    });
  });

  it('refuses an order that is not scheduled', async () => {
    const shop = await aShop();
    const order = await anOrder(shop);
    const response = await request('POST', `/v2/orders/${order.id}/reschedule`, {
      headers: shop.headers,
      payload: { pickupSlot: slot() },
    });
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('not_scheduled');
  });

  it('refuses an order that already has a rider', async () => {
    const shop = await aShop();
    const rider = await aRider();
    const order = await anOrder(shop, {
      scheduledFor: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });
    await bringTo(order, rider.id, 'assigned');
    const response = await request('POST', `/v2/orders/${order.id}/reschedule`, {
      headers: shop.headers,
      payload: { pickupSlot: slot() },
    });
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('already_assigned');
  });

  it('refuses a full slot and leaves the order unchanged', async () => {
    const shop = await aShop();
    const scheduledFor = new Date(Date.now() + 24 * 60 * 60 * 1000);
    scheduledFor.setUTCHours(14, 0, 0, 0);
    const booked = await request('POST', '/v2/orders', {
      headers: shop.headers,
      payload: { ...bookingBody(), scheduled_for: scheduledFor.toISOString() },
    });
    expect(booked.status).toBe(201);
    const before = await reload(booked.body.data.id);
    const pickupSlot = slot();
    const weekday = new Date(`${pickupSlot.date}T00:00:00Z`).getUTCDay();
    await pool.query('UPDATE service_windows SET capacity = 0 WHERE city = $1 AND weekday = $2', [
      before.city,
      weekday,
    ]);
    const response = await request('POST', `/v2/orders/${before.id}/reschedule`, {
      headers: shop.headers,
      payload: { pickupSlot },
    });
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('service_full');
    const after = await reload(before.id);
    expect(after.scheduled_for).toEqual(before.scheduled_for);
    expect(after.fee_minor).toBe(before.fee_minor);
    expect(after.code).toBe(before.code);
  });
});

describe('cancelling', () => {
  it('is free while nobody is on the way', async () => {
    const shop = await aShop();
    const order = await anOrder(shop);
    const { feeMinor } = await cancelOrder(
      order.id,
      { type: 'merchant', id: null },
      { reason: 'No longer needed' },
    );
    expect(feeMinor).toBe(0);
    expect(await balance('merchant', shop.merchant.id, 'main')).toEqual({
      balance_minor: 5_000_000,
      held_minor: 0,
    });
  });

  it('costs half once the rider has been riding for a while', async () => {
    const shop = await aShop();
    const rider = await aRider();
    const order = await anOrder(shop);
    await bringTo(order, rider.id, 'assigned');
    await pool.query(`UPDATE orders SET assigned_at = now() - interval '9 minutes' WHERE id = $1`, [
      order.id,
    ]);
    const { feeMinor } = await cancelOrder(
      order.id,
      { type: 'merchant', id: null },
      { reason: 'Changed my mind' },
    );
    expect(feeMinor).toBe(Math.round(order.fee_minor / 2));
    expect(await balance('merchant', shop.merchant.id, 'main')).toEqual({
      balance_minor: 5_000_000 - feeMinor,
      held_minor: 0,
    });
    expect((await balance('rider', rider.id, 'payable')).balance_minor).toBeGreaterThan(0);
    expect(await checkLedger(pool)).toEqual([]);
  });

  it('is not possible after pickup', async () => {
    const shop = await aShop();
    const rider = await aRider();
    const order = await anOrder(shop);
    await bringTo(order, rider.id, 'picked_up');
    await expect(
      cancelOrder(order.id, { type: 'merchant', id: null }, { reason: 'Too late' }),
    ).rejects.toMatchObject({
      code: 'already_picked_up',
    });
    expect((await reload(order.id)).status).toBe('picked_up');
  });
});

describe('lists', () => {
  it('pages through everything once', async () => {
    const shop = await aShop({ balanceMinor: 50_000_000 });
    const made = new Set<string>();
    for (let i = 0; i < 7; i++) made.add((await anOrder(shop)).id);
    const seen: string[] = [];
    let cursor: string | null = '';
    while (cursor !== null) {
      const { body } = await request(
        'GET',
        `/v2/orders?limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
        {
          headers: shop.headers,
        },
      );
      seen.push(...body.data.map((o: { id: string }) => o.id));
      cursor = body.page.next_cursor;
    }
    expect(seen).toHaveLength(7);
    expect(new Set(seen)).toEqual(made);
  });

  it('finds a delivery by code, phone and name', async () => {
    const shop = await aShop();
    const order = await anOrder(shop, {
      recipientName: 'Olumide Bakare',
      recipientPhone: '+2348055512345',
    });
    for (const q of [order.code.toLowerCase(), '0805 551 2345', 'bakare']) {
      const { body } = await request('GET', `/v2/orders?q=${encodeURIComponent(q)}`, {
        headers: shop.headers,
      });
      expect(body.data.map((o: { id: string }) => o.id)).toEqual([order.id]);
    }
  });
});
