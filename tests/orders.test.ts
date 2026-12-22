import { describe, expect, it } from 'vitest';
import { pool } from '../src/lib/db.js';
import { cancelOrder } from '../src/modules/orders/cancel.js';
import { checkLedger } from '../src/modules/ledger/check.js';
import { request } from './helpers/app.js';
import { anOrder, aRider, aShop, balance, bringTo, placesIn, reload } from './helpers/fixtures.js';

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

  it('lets a cancelled first booking use the first-delivery code again', async () => {
    const shop = await aShop();
    const { dropoff } = placesIn('lagos');
    const quote = await request('POST', '/v2/quotes', {
      headers: shop.headers,
      payload: { dropoff, service: 'standard', package_size: 'small', promo_code: 'WELCOME' },
    });
    expect(quote.status).toBe(201);
    expect(quote.body.data.discount_minor).toBeGreaterThan(0);
    const first = await request('POST', '/v2/orders', {
      headers: shop.headers,
      payload: { ...bookingBody(), quote_id: quote.body.data.id },
    });
    expect(first.status).toBe(201);

    await cancelOrder(
      first.body.data.id,
      { type: 'merchant', id: null },
      { reason: 'Wrong phone number' },
    );
    expect((await reload(first.body.data.id)).status).toBe('cancelled');

    const again = await request('POST', '/v2/quotes', {
      headers: shop.headers,
      payload: { dropoff, service: 'standard', package_size: 'small', promo_code: 'WELCOME' },
    });
    expect(again.status).toBe(201);
    expect(again.body.data.discount_minor).toBeGreaterThan(0);
    const booked = await request('POST', '/v2/orders', {
      headers: shop.headers,
      payload: { ...bookingBody(), quote_id: again.body.data.id },
    });
    expect(booked.status).toBe(201);
    expect(booked.body.data.fee_minor).toBe(again.body.data.total_minor);
  });

  it('does not show the deliveries of another shop', async () => {
    const order = await anOrder(await aShop());
    const other = await aShop();
    expect(
      (await request('GET', `/v2/orders/${order.id}`, { headers: other.headers })).status,
    ).toBe(404);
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
