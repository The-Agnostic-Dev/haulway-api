import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { one, pool } from '../src/lib/db.js';
import { verifyTimestamped } from '../src/lib/crypto.js';
import { drainJobs } from '../src/modules/jobs/runner.js';
import {
  createEndpoint,
  redeliver,
  type DeliveryRow,
  type EndpointRow,
} from '../src/modules/webhooks/service.js';
import { cancelOrder } from '../src/modules/orders/cancel.js';
import { anOrder, aShop } from './helpers/fixtures.js';
import { request } from './helpers/app.js';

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
  return { shop, endpoint, order, delivery: delivery! };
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

  it('resets consecutive failures after a successful delivery', async () => {
    answer = 503;
    const { shop, endpoint } = await cancelled();
    for (let failure = 1; failure < 4; failure++) {
      const order = await anOrder(shop);
      await cancelOrder(order.id, { type: 'merchant', id: null }, { reason: 'Test' });
      await drainJobs();
    }
    let current = await one<EndpointRow>(
      pool,
      'SELECT * FROM webhook_endpoints WHERE id = $1',
      [endpoint.id],
    );
    expect(current).toMatchObject({ is_active: true, failure_count: 4, disabled_at: null });

    answer = 200;
    const order = await anOrder(shop);
    await cancelOrder(order.id, { type: 'merchant', id: null }, { reason: 'Test' });
    await drainJobs();
    current = await one<EndpointRow>(pool, 'SELECT * FROM webhook_endpoints WHERE id = $1', [
      endpoint.id,
    ]);
    expect(current).toMatchObject({ is_active: true, failure_count: 0, disabled_at: null });
  });

  it('disables after 25 consecutive failures and recovers through manual redelivery', async () => {
    answer = 503;
    const { shop, endpoint, delivery } = await cancelled();
    for (let failure = 1; failure < 25; failure++) {
      const order = await anOrder(shop);
      await cancelOrder(order.id, { type: 'merchant', id: null }, { reason: 'Test' });
      await drainJobs();
    }
    let current = await one<EndpointRow>(
      pool,
      'SELECT * FROM webhook_endpoints WHERE id = $1',
      [endpoint.id],
    );
    expect(current).toMatchObject({ is_active: false, failure_count: 25 });
    expect(current!.disabled_at).not.toBeNull();

    answer = 200;
    await redeliver(pool, endpoint.id, delivery.id);
    current = await one<EndpointRow>(pool, 'SELECT * FROM webhook_endpoints WHERE id = $1', [
      endpoint.id,
    ]);
    expect(current).toMatchObject({ is_active: true, failure_count: 0, disabled_at: null });

    const order = await anOrder(shop);
    await cancelOrder(order.id, { type: 'merchant', id: null }, { reason: 'Test' });
    await drainJobs();
    const automatic = await one<DeliveryRow>(
      pool,
      `SELECT * FROM webhook_deliveries WHERE endpoint_id = $1 AND id <> $2
        ORDER BY created_at DESC, id DESC LIMIT 1`,
      [endpoint.id, delivery.id],
    );
    expect(automatic).toMatchObject({ status: 'delivered', attempts: 1 });
  });

  it('can be re-enabled through the API', async () => {
    answer = 200;
    const { shop, endpoint } = await cancelled();
    await pool.query(
      `UPDATE webhook_endpoints SET is_active = false, failure_count = 25, disabled_at = now()
        WHERE id = $1`,
      [endpoint.id],
    );
    const response = await request('POST', '/v2/webhooks', {
      headers: shop.headers,
      payload: { id: endpoint.id, is_active: true },
    });
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({
      id: endpoint.id,
      is_active: true,
      failure_count: 0,
      disabled_at: null,
    });
  });
});
