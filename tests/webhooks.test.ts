import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { one, pool } from '../src/lib/db.js';
import { verifyTimestamped } from '../src/lib/crypto.js';
import { drainJobs } from '../src/modules/jobs/runner.js';
import { createEndpoint, type DeliveryRow } from '../src/modules/webhooks/service.js';
import { cancelOrder } from '../src/modules/orders/cancel.js';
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
});
