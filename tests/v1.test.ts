import { describe, expect, it } from 'vitest';
import { pool } from '../src/lib/db.js';
import { createApiKey } from '../src/modules/api-keys/service.js';
import { drainJobs } from '../src/modules/jobs/runner.js';
import { request } from './helpers/app.js';
import { anOrder, aRider, aShop, bringTo, placesIn } from './helpers/fixtures.js';

const { dropoff } = placesIn('lagos');

async function pluginShop() {
  const shop = await aShop();
  const { secret } = await createApiKey(pool, {
    merchantId: shop.merchant.id,
    label: 'WooCommerce',
    scopes: ['orders:read', 'orders:write', 'wallet:read'],
  });
  return { ...shop, headers: { authorization: `Bearer ${secret}` } };
}

describe('the plugin', () => {
  it('books with text coordinates and gets amounts in naira', async () => {
    const shop = await pluginShop();
    const { status, body } = await request('POST', '/v1/orders', {
      headers: shop.headers,
      payload: {
        reference: 'WC-1001',
        recipient: {
          name: 'Ada',
          phone: '08031234567',
          address: '22 Sample Road',
          latitude: String(dropoff.lat),
          longitude: String(dropoff.lng),
        },
        cash_on_delivery: '12500.50',
      },
    });
    expect(status).toBe(201);
    expect(body).toMatchObject({
      status: true,
      data: { status: 'pending', cash_on_delivery: '12500.50', service: 'standard' },
    });
    const shown = await request('GET', `/v1/orders/${body.data.tracking_number}`, {
      headers: shop.headers,
    });
    expect(shown.body.data.id).toBe(body.data.id);
  });

  it('adds the cash handling fee to the quoted price', async () => {
    const shop = await pluginShop();
    const prepaid = await request('POST', '/v1/quotes/estimate', {
      headers: shop.headers,
      payload: { latitude: dropoff.lat, longitude: dropoff.lng },
    });
    const withCash = await request('POST', '/v1/quotes/estimate', {
      headers: shop.headers,
      payload: {
        latitude: dropoff.lat,
        longitude: dropoff.lng,
        cash_on_delivery: '20000.00',
      },
    });
    const extra =
      Number(withCash.body.data.delivery_fee) - Number(prepaid.body.data.delivery_fee);
    expect(extra).toBe(200);

    const booked = await request('POST', '/v1/orders', {
      headers: shop.headers,
      payload: {
        reference: 'WC-COD-1',
        recipient: {
          name: 'Ada',
          phone: '08031234567',
          address: '22 Sample Road',
          latitude: String(dropoff.lat),
          longitude: String(dropoff.lng),
        },
        cash_on_delivery: '20000.00',
      },
    });
    expect(booked.status).toBe(201);
    expect(booked.body.data.delivery_fee).toBe(withCash.body.data.delivery_fee);
  });

  it('answers errors in the old shape', async () => {
    const shop = await pluginShop();
    const { status, body } = await request('POST', '/v1/orders', {
      headers: shop.headers,
      payload: {},
    });
    expect(status).toBe(400);
    expect(body).toMatchObject({ status: false, code: 'missing_field' });
  });

  it('filters by the old states', async () => {
    const shop = await pluginShop();
    const rider = await aRider();
    await bringTo(await anOrder(shop), rider.id, 'arrived_dropoff');
    await anOrder(shop);
    const { body } = await request('GET', '/v1/orders?status=in_transit', {
      headers: shop.headers,
    });
    expect(body.meta.total).toBe(1);
    expect(body.data[0].status).toBe('in_transit');
  });

  it('sees the balance it can spend', async () => {
    const shop = await pluginShop();
    const rider = await aRider();
    const order = await anOrder(shop);
    await bringTo(order, rider.id, 'picked_up');
    await drainJobs();
    const { body } = await request('GET', '/v1/wallet', { headers: shop.headers });
    expect(body.data.balance).toBe(((5_000_000 - order.fee_minor) / 100).toFixed(2));
  });
});
