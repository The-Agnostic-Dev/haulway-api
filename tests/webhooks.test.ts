import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { one, pool } from '../src/lib/db.js';
import { config } from '../src/lib/config.js';
import { verifyTimestamped } from '../src/lib/crypto.js';
import { newId } from '../src/lib/ids.js';
import { drainJobs } from '../src/modules/jobs/runner.js';
import {
  createEndpoint,
  deliver,
  getEndpoint,
  type DeliveryRow,
} from '../src/modules/webhooks/service.js';
import { cancelOrder } from '../src/modules/orders/cancel.js';
import { request } from './helpers/app.js';
import { anOrder, aShop } from './helpers/fixtures.js';

const received: { headers: Record<string, any>; body: string }[] = [];
let answer = 200;
const server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    received.push({ headers: req.headers, body: Buffer.concat(chunks).toString() });
    res.writeHead(answer).end();
  });
});
let url = '';

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
});
afterAll(() => server.close());

async function cancelled() {
  const shop = await aShop();
  const endpoint = await createEndpoint(pool, shop.merchant.id, {
    url,
    events: ['order.cancelled'],
  });
  const order = await anOrder(shop);
  await cancelOrder(order.id, { type: 'merchant', id: null }, { reason: 'Test' });
  received.length = 0;
  await drainJobs();
  const delivery = await one<DeliveryRow>(
    pool,
    'SELECT * FROM webhook_deliveries WHERE endpoint_id = $1',
    [endpoint.id],
  );
  return { endpoint, order, delivery: delivery! };
}

describe('merchant webhooks', () => {
  it('are signed and sent once per event', async () => {
    answer = 200;
    const { endpoint, order, delivery } = await cancelled();
    expect(received).toHaveLength(1);
    const { headers, body } = received[0]!;
    expect(JSON.parse(body)).toMatchObject({
      type: 'order.cancelled',
      data: { order: { id: order.id, status: 'cancelled' } },
    });
    expect(
      verifyTimestamped({
        secret: endpoint.secret,
        rawBody: Buffer.from(body),
        timestamp: headers['x-haulway-timestamp'],
        signature: headers['x-haulway-signature'],
        toleranceSeconds: 60,
      }),
    ).toBe(true);
    expect(delivery.status).toBe('delivered');
  });

  it('are tried again later when the shop answers with an error', async () => {
    answer = 503;
    const { delivery } = await cancelled();
    expect(delivery).toMatchObject({ status: 'pending', attempts: 1, response_code: 503 });
    const wait = delivery.next_attempt_at!.getTime() - Date.now();
    expect(wait).toBeGreaterThan(50_000);
    expect(wait).toBeLessThan(61_000);
  });

  it('only disables an address after consecutive failures', async () => {
    const shop = await aShop();
    const endpoint = await createEndpoint(pool, shop.merchant.id, {
      url,
      events: ['order.cancelled'],
    });
    const attempt = async (status: number) => {
      answer = status;
      const delivery = await one<{ id: string }>(
        pool,
        `INSERT INTO webhook_deliveries (id, endpoint_id, event_id, event_type, payload)
         VALUES ($1, $2, $3, 'order.cancelled', '{}'::jsonb) RETURNING id`,
        [newId('whd'), endpoint.id, newId('evt')],
      );
      await deliver(delivery!.id, { manual: true });
    };
    const current = () => getEndpoint(pool, shop.merchant.id, endpoint.id);

    await attempt(500);
    await attempt(500);
    await attempt(500);
    expect(await current()).toMatchObject({ is_active: true, failure_count: 3 });

    await attempt(200);
    expect(await current()).toMatchObject({ is_active: true, failure_count: 0 });

    for (let i = 0; i < config.WEBHOOK_DISABLE_AFTER - 1; i++) await attempt(500);
    expect(await current()).toMatchObject({
      is_active: true,
      failure_count: config.WEBHOOK_DISABLE_AFTER - 1,
    });

    await attempt(500);
    const disabled = await current();
    expect(disabled).toMatchObject({
      is_active: false,
      failure_count: config.WEBHOOK_DISABLE_AFTER,
    });
    expect(disabled.disabled_at).not.toBeNull();

    const response = await request('PATCH', `/v2/webhooks/${endpoint.id}`, {
      headers: shop.headers,
      payload: { is_active: true },
    });
    expect(response.status).toBe(200);
    const body = (response as any).body ?? (response as any).json;
    expect(body.data).toMatchObject({ is_active: true, failure_count: 0 });
    expect(await current()).toMatchObject({ is_active: true, failure_count: 0 });
  });

  it('re-enables an address after a successful manual redelivery', async () => {
    const shop = await aShop();
    const endpoint = await createEndpoint(pool, shop.merchant.id, {
      url,
      events: ['order.cancelled'],
    });
    let deliveryId = '';
    answer = 500;
    for (let i = 0; i < config.WEBHOOK_DISABLE_AFTER; i++) {
      const delivery = await one<{ id: string }>(
        pool,
        `INSERT INTO webhook_deliveries (id, endpoint_id, event_id, event_type, payload)
         VALUES ($1, $2, $3, 'order.cancelled', '{}'::jsonb) RETURNING id`,
        [newId('whd'), endpoint.id, newId('evt')],
      );
      deliveryId = delivery!.id;
      await deliver(deliveryId, { manual: true });
    }
    expect(await getEndpoint(pool, shop.merchant.id, endpoint.id)).toMatchObject({
      is_active: false,
      failure_count: config.WEBHOOK_DISABLE_AFTER,
    });

    answer = 200;
    const response = await request(
      'POST',
      `/v2/webhooks/${endpoint.id}/deliveries/${deliveryId}/redeliver`,
      { headers: shop.headers },
    );
    expect(response.status).toBe(200);
    expect(
      await one<DeliveryRow>(pool, 'SELECT * FROM webhook_deliveries WHERE id = $1', [deliveryId]),
    ).toMatchObject({ status: 'delivered', response_code: 200 });
    expect(await getEndpoint(pool, shop.merchant.id, endpoint.id)).toMatchObject({
      is_active: true,
      failure_count: 0,
      disabled_at: null,
    });

    const order = await anOrder(shop);
    await cancelOrder(order.id, { type: 'merchant', id: null }, { reason: 'Test' });
    received.length = 0;
    await drainJobs();
    expect(received).toHaveLength(1);
    expect(JSON.parse(received[0]!.body)).toMatchObject({
      type: 'order.cancelled',
      data: { order: { id: order.id, status: 'cancelled' } },
    });
    expect(
      await one<DeliveryRow>(
        pool,
        'SELECT * FROM webhook_deliveries WHERE endpoint_id = $1 AND id <> $2',
        [endpoint.id, deliveryId],
      ),
    ).toMatchObject({ status: 'delivered', response_code: 200 });
  });
});
