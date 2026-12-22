import { many, one, updateSet, type Db } from '../../lib/db.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { localMinutes, timeToMinutes } from '../../lib/time.js';
import { findZone } from '../zones/service.js';

export interface StoreRow {
  id: string;
  merchant_id: string;
  name: string;
  address: string;
  city: string;
  lat: number;
  lng: number;
  contact_name: string;
  contact_phone: string;
  opens_at: string;
  closes_at: string;
  is_default: boolean;
  archived_at: Date | null;
  created_at: Date;
}

export interface StoreInput {
  name: string;
  address: string;
  lat: number;
  lng: number;
  contact_name: string;
  contact_phone: string;
  opens_at: string;
  closes_at: string;
  is_default: boolean;
}

export const listStores = (db: Db, merchantId: string, includeArchived = false) =>
  many<StoreRow>(
    db,
    `SELECT * FROM stores WHERE merchant_id = $1 AND ($2 OR archived_at IS NULL)
      ORDER BY is_default DESC, name`,
    [merchantId, includeArchived],
  );

export async function getStore(db: Db, merchantId: string, id: string): Promise<StoreRow> {
  const row = await one<StoreRow>(db, 'SELECT * FROM stores WHERE id = $1 AND merchant_id = $2', [
    id,
    merchantId,
  ]);
  if (!row) throw notFound('That store');
  return row;
}

export async function defaultStore(db: Db, merchantId: string): Promise<StoreRow> {
  const row = await one<StoreRow>(
    db,
    `SELECT * FROM stores WHERE merchant_id = $1 AND archived_at IS NULL
      ORDER BY is_default DESC, created_at LIMIT 1`,
    [merchantId],
  );
  if (!row) throw badRequest('no_store', 'Add a store before booking a delivery');
  return row;
}

async function assertServed(db: Db, city: string, point: { lat: number; lng: number }) {
  if (!(await findZone(db, city, point))) {
    throw badRequest('outside_service_area', 'We do not pick up from this address yet');
  }
}

function assertHours(opensAt: string, closesAt: string) {
  if (timeToMinutes(closesAt) <= timeToMinutes(opensAt)) {
    throw badRequest('invalid_hours', 'Closing time must be after opening time');
  }
}

export async function createStore(db: Db, merchantId: string, city: string, input: StoreInput) {
  await assertServed(db, city, input);
  assertHours(input.opens_at, input.closes_at);
  const first = (await listStores(db, merchantId)).length === 0;
  const makeDefault = first || input.is_default;
  if (makeDefault) await clearDefault(db, merchantId);
  return (await one<StoreRow>(
    db,
    `INSERT INTO stores (id, merchant_id, name, address, city, lat, lng, contact_name, contact_phone,
                         opens_at, closes_at, is_default)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
    [
      newId('sto'),
      merchantId,
      input.name,
      input.address,
      city,
      input.lat,
      input.lng,
      input.contact_name,
      input.contact_phone,
      input.opens_at,
      input.closes_at,
      makeDefault,
    ],
  ))!;
}

export async function updateStore(
  db: Db,
  merchantId: string,
  id: string,
  patch: Partial<StoreInput>,
): Promise<StoreRow> {
  const store = await getStore(db, merchantId, id);
  if (store.archived_at) throw conflict('store_archived', 'This store is archived');
  if (patch.lat !== undefined || patch.lng !== undefined) {
    await assertServed(db, store.city, {
      lat: patch.lat ?? store.lat,
      lng: patch.lng ?? store.lng,
    });
  }
  assertHours(patch.opens_at ?? store.opens_at, patch.closes_at ?? store.closes_at);
  if (patch.is_default === false && store.is_default) {
    throw conflict('default_store', 'Make another store the default first');
  }
  if (patch.is_default) await clearDefault(db, merchantId);
  const set = updateSet({ ...patch });
  if (set.empty) return store;
  return (await one<StoreRow>(db, `UPDATE stores SET ${set.sql} WHERE id = $1 RETURNING *`, [
    id,
    ...set.params,
  ]))!;
}

const clearDefault = (db: Db, merchantId: string) =>
  db.query('UPDATE stores SET is_default = false WHERE merchant_id = $1 AND is_default', [
    merchantId,
  ]);

export async function archiveStore(db: Db, merchantId: string, id: string) {
  const store = await getStore(db, merchantId, id);
  if (store.archived_at) return store;
  const active = await one<{ count: number }>(
    db,
    `SELECT count(*)::int AS count FROM orders
      WHERE store_id = $1 AND status NOT IN ('draft', 'quoted', 'delivered', 'returned', 'cancelled')`,
    [id],
  );
  if (active!.count > 0) {
    throw conflict('store_in_use', `This store still has ${active!.count} deliveries in progress`);
  }
  const archived = await one<StoreRow>(
    db,
    'UPDATE stores SET archived_at = now(), is_default = false WHERE id = $1 RETURNING *',
    [id],
  );
  if (store.is_default) {
    await db.query(
      `UPDATE stores SET is_default = true WHERE id = (
         SELECT id FROM stores WHERE merchant_id = $1 AND archived_at IS NULL ORDER BY created_at LIMIT 1)`,
      [merchantId],
    );
  }
  return archived!;
}

export function isStoreOpen(
  store: Pick<StoreRow, 'opens_at' | 'closes_at' | 'city'>,
  at: Date,
): boolean {
  const minutes = localMinutes(at, store.city);
  return minutes >= timeToMinutes(store.opens_at) && minutes < timeToMinutes(store.closes_at);
}
