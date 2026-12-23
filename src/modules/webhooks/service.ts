import { isIP } from 'node:net';
import { config } from '../../lib/config.js';
import { signTimestamped } from '../../lib/crypto.js';
import { many, one, pool, type Db } from '../../lib/db.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { newId, newToken } from '../../lib/ids.js';
import type { DomainEvent } from '../events/bus.js';
import { enqueue } from '../jobs/queue.js';
import { presentOrder } from '../orders/presenter.js';
import type { OrderRow } from '../orders/types.js';

export const WEBHOOK_EVENTS = [
  'order.confirmed',
  'order.assigned',
  'order.picked_up',
  'order.in_transit',
  'order.delivered',
  'order.failed_attempt',
  'order.returned',
  'order.cancelled',
  'refund.completed',
  'payout.paid',
  'payout.failed',
] as const;

export interface EndpointRow {
  id: string;
  merchant_id: string;
  url: string;
  secret: string;
  events: string[];
  is_active: boolean;
  failure_count: number;
  disabled_at: Date | null;
  created_at: Date;
}

export interface DeliveryRow {
  id: string;
  endpoint_id: string;
  event_id: string;
  event_type: string;
  payload: unknown;
  status: 'pending' | 'delivered' | 'failed';
  attempts: number;
  response_code: number | null;
  response_body: string | null;
  next_attempt_at: Date | null;
  delivered_at: Date | null;
  created_at: Date;
}

const MAX_ENDPOINTS = 5;

export function assertPublicUrl(raw: string) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw badRequest('invalid_url', 'Enter a full web address');
  }
  if (config.NODE_ENV !== 'production') return;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (url.protocol !== 'https:')
    throw badRequest('invalid_url', 'The address must start with https');
  if (isIP(host) || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw badRequest('invalid_url', 'Use a public web address');
  }
}

export async function createEndpoint(
  db: Db,
  merchantId: string,
  input: { url: string; events: string[] },
): Promise<EndpointRow> {
  assertPublicUrl(input.url);
  const existing = await listEndpoints(db, merchantId);
  if (existing.length >= MAX_ENDPOINTS)
    throw conflict('too_many_endpoints', 'You can have five addresses');
  if (existing.some((e) => e.url === input.url)) {
    throw conflict('endpoint_exists', 'This address is already on the list');
  }
  return (await one<EndpointRow>(
    db,
    `INSERT INTO webhook_endpoints (id, merchant_id, url, secret, events) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [newId('whe'), merchantId, input.url, `whsec_${newToken(24)}`, input.events],
  ))!;
}

export const listEndpoints = (db: Db, merchantId: string) =>
  many<EndpointRow>(
    db,
    'SELECT * FROM webhook_endpoints WHERE merchant_id = $1 ORDER BY created_at',
    [merchantId],
  );

export async function getEndpoint(db: Db, merchantId: string, id: string): Promise<EndpointRow> {
  const row = await one<EndpointRow>(
    db,
    'SELECT * FROM webhook_endpoints WHERE id = $1 AND merchant_id = $2',
    [id, merchantId],
  );
  if (!row) throw notFound('That webhook address');
  return row;
}

export async function updateEndpoint(
  db: Db,
  merchantId: string,
  id: string,
  patch: { events?: string[]; is_active?: boolean },
): Promise<EndpointRow> {
  const endpoint = await getEndpoint(db, merchantId, id);
  const active = patch.is_active ?? endpoint.is_active;
  return (await one<EndpointRow>(
    db,
    `UPDATE webhook_endpoints SET events = $2, is_active = $3,
            failure_count = CASE WHEN $3 AND NOT is_active THEN 0 ELSE failure_count END,
            disabled_at = CASE WHEN $3 THEN NULL ELSE COALESCE(disabled_at, now()) END
      WHERE id = $1 RETURNING *`,
    [id, patch.events ?? endpoint.events, active],
  ))!;
}

export async function deleteEndpoint(db: Db, merchantId: string, id: string) {
  await getEndpoint(db, merchantId, id);
  await db.query('DELETE FROM webhook_endpoints WHERE id = $1', [id]);
}

/** Event subscriber: one delivery per interested address. */
export async function fanOut(event: DomainEvent) {
  if (!event.merchantId || !(WEBHOOK_EVENTS as readonly string[]).includes(event.type)) return;
  const endpoints = await many<EndpointRow>(
    pool,
    `SELECT * FROM webhook_endpoints WHERE merchant_id = $1 AND is_active AND (events @> '{*}' OR $2 = ANY(events))`,
    [event.merchantId, event.type],
  );
  if (endpoints.length === 0) return;
  const order = event.orderId
    ? await one<OrderRow>(pool, 'SELECT * FROM orders WHERE id = $1', [event.orderId])
    : null;
  const payload = {
    id: event.id,
    type: event.type,
    created_at: event.occurredAt,
    data: { ...event.data, ...(order ? { order: presentOrder(order) } : {}) },
  };
  for (const endpoint of endpoints) {
    const delivery = await one<{ id: string }>(
      pool,
      `INSERT INTO webhook_deliveries (id, endpoint_id, event_id, event_type, payload)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (endpoint_id, event_id) DO UPDATE SET event_type = excluded.event_type
       RETURNING id`,
      [newId('whd'), endpoint.id, event.id, event.type, JSON.stringify(payload)],
    );
    await enqueue(
      pool,
      'webhook.deliver',
      { deliveryId: delivery!.id },
      { dedupeKey: delivery!.id, maxAttempts: 1 },
    );
  }
}

/** 1 min, 5 min, 25 min, 2 h, 10 h, then every 12 h. */
export const retryDelayMs = (attempt: number) =>
  Math.min(12 * 3_600_000, 60_000 * 5 ** (attempt - 1));

export async function deliver(deliveryId: string, options: { manual?: boolean } = {}) {
  const row = await one<DeliveryRow & { url: string; secret: string; is_active: boolean }>(
    pool,
    `SELECT d.*, e.url, e.secret, e.is_active FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id = d.endpoint_id
      WHERE d.id = $1`,
    [deliveryId],
  );
  if (!row || row.status === 'delivered' || (!row.is_active && !options.manual)) return;
  const attempt = row.attempts + 1;
  const { code, body } = await post(row);
  const ok = code !== null && code >= 200 && code < 300;
  const last = attempt >= config.WEBHOOK_MAX_ATTEMPTS;
  const next = ok || last || options.manual ? null : new Date(Date.now() + retryDelayMs(attempt));
  await pool.query(
    `UPDATE webhook_deliveries SET attempts = $2, response_code = $3, response_body = $4, status = $5,
            next_attempt_at = $6, delivered_at = CASE WHEN $5 = 'delivered' THEN now() END WHERE id = $1`,
    [
      row.id,
      attempt,
      code,
      body,
      ok ? 'delivered' : last || options.manual ? 'failed' : 'pending',
      next,
    ],
  );
  if (ok) {
    await pool.query(
      `UPDATE webhook_endpoints SET failure_count = 0, is_active = true, disabled_at = NULL
        WHERE id = $1`,
      [row.endpoint_id],
    );
    return;
  }
  await pool.query(
    `UPDATE webhook_endpoints SET failure_count = failure_count + 1,
            is_active = failure_count + 1 < $2,
            disabled_at = CASE WHEN failure_count + 1 >= $2 THEN now() ELSE disabled_at END
      WHERE id = $1`,
    [row.endpoint_id, config.WEBHOOK_DISABLE_AFTER],
  );
  if (next) {
    await enqueue(pool, 'webhook.deliver', { deliveryId: row.id }, { runAt: next, maxAttempts: 1 });
  }
}

async function post(row: {
  id: string;
  payload: unknown;
  url: string;
  secret: string;
  event_type: string;
}) {
  const raw = JSON.stringify(row.payload);
  const timestamp = Math.floor(Date.now() / 1000);
  try {
    const response = await fetch(row.url, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(config.WEBHOOK_TIMEOUT_MS),
      headers: {
        'content-type': 'application/json',
        'user-agent': 'Haulway-Webhooks/2',
        'x-haulway-event': row.event_type,
        'x-haulway-delivery': row.id,
        'x-haulway-timestamp': String(timestamp),
        'x-haulway-signature': signTimestamped(row.secret, raw, timestamp),
      },
      body: raw,
    });
    return { code: response.status, body: (await response.text()).slice(0, 1_000) };
  } catch (error) {
    return { code: null, body: (error as Error).message.slice(0, 1_000) };
  }
}

export const listDeliveries = (db: Db, endpointId: string, limit = 50) =>
  many<DeliveryRow>(
    db,
    'SELECT * FROM webhook_deliveries WHERE endpoint_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2',
    [endpointId, limit],
  );

export async function redeliver(db: Db, endpointId: string, deliveryId: string) {
  const delivery = await one<DeliveryRow>(
    db,
    `UPDATE webhook_deliveries SET status = 'pending' WHERE id = $1 AND endpoint_id = $2 RETURNING *`,
    [deliveryId, endpointId],
  );
  if (!delivery) throw notFound('That delivery');
  await deliver(deliveryId, { manual: true });
  return (await one<DeliveryRow>(db, 'SELECT * FROM webhook_deliveries WHERE id = $1', [
    deliveryId,
  ]))!;
}
