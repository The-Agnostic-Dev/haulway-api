import { many, one, tx, type Db } from '../../lib/db.js';
import { badRequest, conflict, isUniqueViolation, notFound } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import type { ActorRef } from '../../http/actor.js';
import { recordEvent } from '../orders/machine.js';
import { findOrder } from '../orders/repository.js';

export interface HubRow {
  id: string;
  city: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  is_active: boolean;
}

export interface ParcelRow {
  id: string;
  hub_id: string;
  order_id: string;
  shelf: string | null;
  received_at: Date;
  released_at: Date | null;
  released_to: string | null;
}

/** After this many days on a shelf a parcel shows in red and the shop is called. */
export const SHELF_DAYS = 5;

export const listHubs = (db: Db, city?: string) =>
  many<HubRow & { parcels: number; overdue: number }>(
    db,
    `SELECT h.*, count(p.id)::int AS parcels,
            count(p.id) FILTER (WHERE p.received_at < now() - make_interval(days => $2))::int AS overdue
       FROM hubs h LEFT JOIN hub_parcels p ON p.hub_id = h.id AND p.released_at IS NULL
      WHERE h.is_active AND ($1::text IS NULL OR h.city = $1) GROUP BY h.id ORDER BY h.city, h.name`,
    [city ?? null, SHELF_DAYS],
  );

export async function getHub(db: Db, id: string): Promise<HubRow> {
  const hub = await one<HubRow>(db, 'SELECT * FROM hubs WHERE id = $1', [id]);
  if (!hub) throw notFound('That hub');
  return hub;
}

export async function receiveParcel(
  hubId: string,
  code: string,
  shelf: string | null,
  actor: ActorRef,
) {
  return tx(async (db) => {
    const hub = await getHub(db, hubId);
    const order = await findOrder(db, code);
    if (order.city !== hub.city)
      throw badRequest('wrong_city', 'This parcel belongs in another city');
    if (!['returning', 'returned', 'failed_attempt'].includes(order.status)) {
      throw conflict(
        'not_expected',
        `A parcel that is ${order.status.replace('_', ' ')} should not be at a hub`,
      );
    }
    try {
      const parcel = await one<ParcelRow>(
        db,
        'INSERT INTO hub_parcels (id, hub_id, order_id, shelf) VALUES ($1, $2, $3, $4) RETURNING *',
        [newId('prc'), hubId, order.id, shelf],
      );
      await recordEvent(db, order.id, {
        type: 'hub_received',
        actor,
        data: { hub: hub.name, shelf },
      });
      return { ...parcel!, code: order.code };
    } catch (error) {
      if (isUniqueViolation(error))
        throw conflict('already_here', 'This parcel is already on a shelf');
      throw error;
    }
  });
}

export async function releaseParcel(parcelId: string, releasedTo: string, actor: ActorRef) {
  return tx(async (db) => {
    const parcel = await one<ParcelRow>(
      db,
      `UPDATE hub_parcels SET released_at = now(), released_to = $2 WHERE id = $1 AND released_at IS NULL RETURNING *`,
      [parcelId, releasedTo],
    );
    if (!parcel) throw conflict('already_released', 'This parcel has already left the hub');
    await recordEvent(db, parcel.order_id, {
      type: 'hub_released',
      actor,
      data: { released_to: releasedTo },
    });
    return parcel;
  });
}

export const parcelsAt = (db: Db, hubId: string) =>
  many(
    db,
    `SELECT p.id, p.shelf, p.received_at, o.id AS order_id, o.code, o.status, o.recipient_name, m.name AS merchant_name,
            floor(extract(epoch FROM now() - p.received_at) / 86400)::int AS days_here
       FROM hub_parcels p JOIN orders o ON o.id = p.order_id JOIN merchants m ON m.id = o.merchant_id
      WHERE p.hub_id = $1 AND p.released_at IS NULL ORDER BY p.received_at`,
    [hubId],
  );
