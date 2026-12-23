import { many, one, updateSet, Where, type Db } from '../../lib/db.js';
import { notFound } from '../../lib/errors.js';
import { haversine } from '../../lib/geo.js';
import { newId } from '../../lib/ids.js';
import { cursorCondition, cursorOrder, decodeCursor, toPage } from '../../lib/pagination.js';

export interface CustomerRow {
  id: string;
  merchant_id: string;
  name: string;
  phone: string;
  email: string | null;
  orders_count: number;
  last_order_at: Date | null;
  blocked_at: Date | null;
  created_at: Date;
}

export interface AddressRow {
  id: string;
  customer_id: string;
  label: string | null;
  address: string;
  lat: number;
  lng: number;
  note: string | null;
  last_used_at: Date | null;
  created_at: Date;
}

/** Two drops closer than this are the same address with different spelling. */
const SAME_ADDRESS_M = 40;

/** Every booking keeps the address book up to date. Phone numbers identify a customer. */
export async function rememberRecipient(
  db: Db,
  input: {
    merchantId: string;
    name: string;
    phone: string;
    address: string;
    lat: number;
    lng: number;
    note?: string | null;
  },
): Promise<CustomerRow> {
  const customer = (await one<CustomerRow>(
    db,
    `INSERT INTO customers (id, merchant_id, name, phone, orders_count, last_order_at)
     VALUES ($1, $2, $3, $4, 1, now())
     ON CONFLICT (merchant_id, phone) DO UPDATE
       SET name = excluded.name, orders_count = customers.orders_count + 1, last_order_at = now()
     RETURNING *`,
    [newId('cus'), input.merchantId, input.name, input.phone],
  ))!;
  const addresses = await listAddresses(db, customer.id);
  const same = addresses.find((a) => haversine(a, input) <= SAME_ADDRESS_M);
  if (same) {
    await db.query(
      'UPDATE customer_addresses SET last_used_at = now(), address = $2, note = COALESCE($3, note) WHERE id = $1',
      [same.id, input.address, input.note ?? null],
    );
  } else {
    await db.query(
      `INSERT INTO customer_addresses (id, customer_id, address, lat, lng, note, last_used_at)
       VALUES ($1, $2, $3, $4, $5, $6, now())`,
      [newId('adr'), customer.id, input.address, input.lat, input.lng, input.note ?? null],
    );
  }
  return customer;
}

export const listAddresses = (db: Db, customerId: string) =>
  many<AddressRow>(
    db,
    'SELECT * FROM customer_addresses WHERE customer_id = $1 ORDER BY last_used_at DESC NULLS LAST, id',
    [customerId],
  );

export async function getCustomer(db: Db, merchantId: string, id: string): Promise<CustomerRow> {
  const row = await one<CustomerRow>(
    db,
    'SELECT * FROM customers WHERE id = $1 AND merchant_id = $2',
    [id, merchantId],
  );
  if (!row) throw notFound('That customer');
  return row;
}

export const findByPhone = (db: Db, merchantId: string, phone: string) =>
  one<CustomerRow>(db, 'SELECT * FROM customers WHERE merchant_id = $1 AND phone = $2', [
    merchantId,
    phone,
  ]);

export async function listCustomers(
  db: Db,
  merchantId: string,
  query: { q?: string; blocked?: boolean; limit: number; cursor?: string },
) {
  const where = new Where().add('c.merchant_id = ?', merchantId);
  if (query.blocked) where.add('c.blocked_at IS NOT NULL');
  if (query.q) {
    const digits = query.q.replace(/\D/g, '').replace(/^0/, '');
    if (digits.length >= 4)
      where.add('(c.name ILIKE ? OR c.phone LIKE ?)', `%${query.q}%`, `%${digits}%`);
    else where.add('c.name ILIKE ?', `%${query.q}%`);
  }
  const cursor = decodeCursor(query.cursor);
  if (cursor) where.add(cursorCondition('c'), cursor.at, cursor.id);
  const rows = await many<CustomerRow>(
    db,
    `SELECT c.* FROM customers c ${where.sql} ${cursorOrder('c')} LIMIT ${where.param(query.limit + 1)}`,
    where.params,
  );
  return toPage(rows, query.limit);
}

export async function updateCustomer(
  db: Db,
  merchantId: string,
  id: string,
  patch: { name?: string; email?: string | null; blocked?: boolean },
): Promise<CustomerRow> {
  const customer = await getCustomer(db, merchantId, id);
  const { blocked, ...fields } = patch;
  const set = updateSet({
    ...fields,
    blocked_at:
      blocked === undefined ? undefined : blocked ? (customer.blocked_at ?? new Date()) : null,
  });
  if (set.empty) return customer;
  return (await one<CustomerRow>(db, `UPDATE customers SET ${set.sql} WHERE id = $1 RETURNING *`, [
    id,
    ...set.params,
  ]))!;
}
