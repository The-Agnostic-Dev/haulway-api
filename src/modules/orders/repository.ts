import type pg from 'pg';
import { many, one, Where, type Db } from '../../lib/db.js';
import { notFound } from '../../lib/errors.js';
import { normaliseOrderCode } from '../../lib/ids.js';
import {
  cursorCondition,
  cursorOrder,
  decodeCursor,
  toPage,
  type Page,
} from '../../lib/pagination.js';
import type { OrderRow, OrderStatus } from './types.js';

export async function lockOrder(db: pg.PoolClient, id: string): Promise<OrderRow> {
  const order = await one<OrderRow>(db, 'SELECT * FROM orders WHERE id = $1 FOR UPDATE', [id]);
  if (!order) throw notFound('That delivery');
  return order;
}

/** Accepts an id or a tracking code. With a merchant, other merchants' orders do not exist. */
export async function findOrder(
  db: Db,
  idOrCode: string,
  merchantId?: string | null,
): Promise<OrderRow> {
  const order = await one<OrderRow>(
    db,
    `SELECT * FROM orders WHERE (id = $1 OR code = $2) AND ($3::text IS NULL OR merchant_id = $3)`,
    [idOrCode, normaliseOrderCode(idOrCode), merchantId ?? null],
  );
  if (!order) throw notFound('That delivery');
  return order;
}

export interface OrderListRow extends OrderRow {
  store_name: string;
  merchant_name: string;
  rider_name: string | null;
}

export interface OrderFilter {
  merchantId?: string | null;
  storeId?: string;
  riderId?: string;
  customerId?: string;
  city?: string;
  status?: string[];
  service?: string;
  from?: Date;
  to?: Date;
  q?: string;
  late?: boolean;
  limit: number;
  cursor?: string;
}

const LIST_SELECT = `SELECT o.*, s.name AS store_name, m.name AS merchant_name, u.full_name AS rider_name
  FROM orders o
  JOIN stores s ON s.id = o.store_id
  JOIN merchants m ON m.id = o.merchant_id
  LEFT JOIN riders r ON r.id = o.rider_id
  LEFT JOIN users u ON u.id = r.user_id`;

export function orderWhere(filter: Omit<OrderFilter, 'limit' | 'cursor'>): Where {
  const where = new Where()
    .addIf(filter.merchantId, 'o.merchant_id = ?', filter.merchantId)
    .addIf(filter.storeId, 'o.store_id = ?', filter.storeId)
    .addIf(filter.riderId, 'o.rider_id = ?', filter.riderId)
    .addIf(filter.customerId, 'o.customer_id = ?', filter.customerId)
    .addIf(filter.city, 'o.city = ?', filter.city)
    .addIf(filter.service, 'o.service = ?', filter.service)
    .addIf(filter.from, 'o.created_at >= ?', filter.from)
    .addIf(filter.to, 'o.created_at < ?', filter.to);
  if (filter.status?.length) where.add('o.status = ANY(?)', filter.status);
  if (filter.late) {
    where.add(
      `o.promised_at < now() AND o.status NOT IN ('delivered', 'returned', 'cancelled', 'draft', 'quoted', 'pending_payment')`,
    );
  }
  if (filter.q) {
    const text = filter.q.trim();
    const code = normaliseOrderCode(text);
    const digits = text.replace(/\D/g, '').replace(/^0/, '');
    if (/^HW-/.test(code) && code.length === 12) where.add('o.code = ?', code);
    else if (digits.length >= 7 && /^[\d\s+()-]+$/.test(text)) {
      where.add('(o.recipient_phone LIKE ? OR o.merchant_reference = ?)', `%${digits}`, text);
    } else {
      where.add(
        '(o.recipient_name ILIKE ? OR o.merchant_reference ILIKE ?)',
        `%${text}%`,
        `%${text}%`,
      );
    }
  }
  return where;
}

export async function listOrders(db: Db, filter: OrderFilter): Promise<Page<OrderListRow>> {
  const where = orderWhere(filter);
  const cursor = decodeCursor(filter.cursor);
  if (cursor) where.add(cursorCondition('o'), cursor.at, cursor.id);
  const rows = await many<OrderListRow>(
    db,
    `${LIST_SELECT} ${where.sql} ${cursorOrder('o')} LIMIT ${where.param(filter.limit + 1)}`,
    where.params,
  );
  return toPage(rows, filter.limit);
}

export async function* eachOrder(
  db: Db,
  filter: Omit<OrderFilter, 'limit' | 'cursor'>,
  batch = 500,
): AsyncGenerator<OrderListRow> {
  let cursor: string | undefined;
  do {
    const page = await listOrders(db, { ...filter, limit: batch, cursor });
    yield* page.items;
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
}

export async function countByStatus(
  db: Db,
  filter: Omit<OrderFilter, 'limit' | 'cursor' | 'status'>,
): Promise<Partial<Record<OrderStatus, number>>> {
  const where = orderWhere(filter);
  const rows = await many<{ status: OrderStatus; count: number }>(
    db,
    `SELECT o.status, count(*)::int AS count FROM orders o ${where.sql} GROUP BY o.status`,
    where.params,
  );
  return Object.fromEntries(rows.map((r) => [r.status, r.count]));
}

export interface OrderEventRow {
  id: number;
  type: string;
  from_state: OrderStatus | null;
  to_state: OrderStatus | null;
  actor_type: string;
  actor_id: string | null;
  data: Record<string, unknown>;
  created_at: Date;
}

export const orderEvents = (db: Db, orderId: string) =>
  many<OrderEventRow>(db, 'SELECT * FROM order_events WHERE order_id = $1 ORDER BY id', [orderId]);
