import { many, one, tx, updateSet, Where, type Db } from '../../lib/db.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import type { CitySlug } from '../../lib/cities.js';
import { newId } from '../../lib/ids.js';
import { cursorCondition, cursorOrder, decodeCursor, toPage } from '../../lib/pagination.js';
import { maskPhone, normalisePhone } from '../../lib/phone.js';
import { createUser } from '../auth/service.js';
import { WITH_RIDER } from '../orders/types.js';
import { missingDocuments } from './documents.js';

export type VehicleType = 'bicycle' | 'motorbike' | 'car' | 'van';
export type RiderStatus = 'pending' | 'active' | 'suspended';

export interface RiderRow {
  id: string;
  user_id: string;
  city: CitySlug;
  vehicle_type: VehicleType;
  plate_number: string | null;
  status: RiderStatus;
  is_online: boolean;
  rating: string;
  ratings_count: number;
  created_at: Date;
  updated_at: Date;
}

export interface RiderProfile extends RiderRow {
  full_name: string;
  email: string;
  phone: string | null;
}

const PROFILE = `SELECT r.*, u.full_name, u.email, u.phone FROM riders r JOIN users u ON u.id = r.user_id`;

export async function registerRider(input: {
  full_name: string;
  email: string;
  phone: string;
  password: string;
  city: CitySlug;
  vehicle_type: VehicleType;
  plate_number?: string | null;
}): Promise<RiderProfile> {
  const phone = normalisePhone(input.phone, input.city);
  if (!phone) throw badRequest('invalid_phone', 'Enter a mobile number in your city');
  if (input.vehicle_type !== 'bicycle' && !input.plate_number) {
    throw badRequest('plate_needed', 'Enter the plate number of your vehicle');
  }
  return tx(async (db) => {
    const user = await createUser(db, {
      email: input.email,
      phone,
      fullName: input.full_name,
      password: input.password,
      role: 'rider',
    });
    const id = newId('rid');
    await db.query(
      `INSERT INTO riders (id, user_id, city, vehicle_type, plate_number) VALUES ($1, $2, $3, $4, $5)`,
      [
        id,
        user.id,
        input.city,
        input.vehicle_type,
        input.plate_number?.toUpperCase().replace(/\s+/g, '') ?? null,
      ],
    );
    return getRider(db, id);
  });
}

export async function getRider(db: Db, id: string): Promise<RiderProfile> {
  const rider = await one<RiderProfile>(db, `${PROFILE} WHERE r.id = $1`, [id]);
  if (!rider) throw notFound('That rider');
  return rider;
}

/** What a merchant or a recipient may see about the rider on their delivery. */
export async function riderCard(db: Db, id: string) {
  const r = await getRider(db, id);
  return {
    id: r.id,
    name: r.full_name,
    phone: r.phone,
    vehicle_type: r.vehicle_type,
    plate_number: r.plate_number,
    rating: Number(r.rating),
  };
}

export async function publicRiderCard(db: Db, id: string) {
  const card = await riderCard(db, id);
  return {
    first_name: card.name.split(' ')[0],
    phone: card.phone ? maskPhone(card.phone) : null,
    vehicle_type: card.vehicle_type,
    plate_number: card.plate_number,
    rating: card.rating,
  };
}

export async function setOnline(riderId: string, online: boolean): Promise<RiderProfile> {
  return tx(async (db) => {
    const rider = await one<RiderRow>(db, 'SELECT * FROM riders WHERE id = $1 FOR UPDATE', [
      riderId,
    ]);
    if (!rider) throw notFound('That rider');
    if (online) {
      if (rider.status !== 'active') {
        throw conflict('not_approved', 'You can go online once your account is approved');
      }
      const missing = await missingDocuments(db, rider);
      if (missing.length) {
        throw conflict('documents_needed', `Update these first: ${missing.join(', ')}`, {
          missing,
        });
      }
    } else {
      const busy = await activeOrderCount(db, riderId);
      if (busy > 0)
        throw conflict('orders_in_progress', 'Finish your deliveries before going offline');
    }
    if (rider.is_online !== online) {
      await db.query('UPDATE riders SET is_online = $2, updated_at = now() WHERE id = $1', [
        riderId,
        online,
      ]);
    }
    return getRider(db, riderId);
  });
}

export async function activeOrderCount(db: Db, riderId: string): Promise<number> {
  const row = await one<{ count: number }>(
    db,
    'SELECT count(*)::int AS count FROM orders WHERE rider_id = $1 AND status = ANY($2)',
    [riderId, WITH_RIDER],
  );
  return row!.count;
}

export async function setRiderStatus(
  db: Db,
  id: string,
  status: RiderStatus,
): Promise<RiderProfile> {
  const rider = await getRider(db, id);
  if (status === 'active') {
    const missing = await missingDocuments(db, rider);
    if (missing.length) {
      throw conflict('documents_needed', `Approve these documents first: ${missing.join(', ')}`, {
        missing,
      });
    }
  }
  await db.query(
    `UPDATE riders SET status = $2, is_online = CASE WHEN $2 = 'active' THEN is_online ELSE false END,
            updated_at = now() WHERE id = $1`,
    [id, status],
  );
  return getRider(db, id);
}

export async function updateRider(
  db: Db,
  id: string,
  patch: { vehicle_type?: VehicleType; plate_number?: string | null; city?: CitySlug },
): Promise<RiderProfile> {
  if ((patch.vehicle_type || patch.city) && (await activeOrderCount(db, id)) > 0) {
    throw conflict('orders_in_progress', 'This rider has deliveries in progress');
  }
  const set = updateSet({ ...patch });
  if (!set.empty) {
    await db.query(`UPDATE riders SET ${set.sql}, updated_at = now() WHERE id = $1`, [
      id,
      ...set.params,
    ]);
  }
  return getRider(db, id);
}

export async function listRiders(
  db: Db,
  query: {
    q?: string;
    city?: string;
    status?: string;
    online?: boolean;
    limit: number;
    cursor?: string;
  },
) {
  const where = new Where()
    .addIf(query.city, 'r.city = ?', query.city)
    .addIf(query.status, 'r.status = ?', query.status);
  if (query.online !== undefined) where.add('r.is_online = ?', query.online);
  if (query.q) {
    const like = `%${query.q}%`;
    where.add(
      '(u.full_name ILIKE ? OR u.phone LIKE ? OR r.plate_number ILIKE ?)',
      like,
      like,
      like,
    );
  }
  const cursor = decodeCursor(query.cursor);
  if (cursor) where.add(cursorCondition('r'), cursor.at, cursor.id);
  const rows = await many<RiderProfile & { trips_30d: number; active_orders: number }>(
    db,
    `SELECT r.*, u.full_name, u.email, u.phone,
            (SELECT count(*)::int FROM orders o WHERE o.rider_id = r.id AND o.status = 'delivered'
                AND o.delivered_at > now() - interval '30 days') AS trips_30d,
            (SELECT count(*)::int FROM orders o WHERE o.rider_id = r.id AND o.status IN
                ('assigned', 'arrived_pickup', 'picked_up', 'in_transit', 'arrived_dropoff', 'failed_attempt', 'returning')) AS active_orders
       FROM riders r JOIN users u ON u.id = r.user_id ${where.sql} ${cursorOrder('r')}
      LIMIT ${where.param(query.limit + 1)}`,
    where.params,
  );
  return toPage(rows, query.limit);
}
