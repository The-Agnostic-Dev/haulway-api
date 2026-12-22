import { config } from '../../lib/config.js';
import { many, one, tx, type Db } from '../../lib/db.js';
import { haversine, roadDistance, travelMinutes, type LatLng } from '../../lib/geo.js';
import { addMinutes } from '../../lib/time.js';
import type { OrderEventRow } from '../orders/repository.js';
import { findOrder, orderEvents } from '../orders/repository.js';
import type { OrderRow, OrderStatus } from '../orders/types.js';
import { proofsFor } from '../proofs/service.js';
import { publicRiderCard } from '../riders/service.js';

export interface LocationPing extends LatLng {
  recorded_at: Date;
  accuracy_m?: number;
  heading?: number;
}

const MOVING: OrderStatus[] = ['picked_up', 'in_transit', 'arrived_dropoff', 'returning'];
/** A point closer than this to the previous one adds nothing to the trail. */
const MIN_STEP_M = 15;

/**
 * The app sends pings in batches, also old ones after a tunnel. The latest position only moves
 * forward in time; the trail keeps every useful point.
 */
export async function recordPings(riderId: string, pings: LocationPing[]) {
  const limit = Date.now() + 60_000;
  const usable = pings
    .filter((p) => p.recorded_at.getTime() <= limit && (p.accuracy_m ?? 0) <= 500)
    .sort((a, b) => a.recorded_at.getTime() - b.recorded_at.getTime());
  const latest = usable.at(-1);
  if (!latest) return { accepted: 0 };
  await tx(async (db) => {
    await db.query(
      `INSERT INTO rider_locations (rider_id, lat, lng, accuracy_m, heading, recorded_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (rider_id) DO UPDATE SET lat = excluded.lat, lng = excluded.lng,
         accuracy_m = excluded.accuracy_m, heading = excluded.heading, recorded_at = excluded.recorded_at,
         updated_at = now()
       WHERE rider_locations.recorded_at < excluded.recorded_at`,
      [
        riderId,
        latest.lat,
        latest.lng,
        latest.accuracy_m ?? null,
        latest.heading ?? null,
        latest.recorded_at,
      ],
    );
    const orders = await many<{ id: string; picked_up_at: Date }>(
      db,
      'SELECT id, picked_up_at FROM orders WHERE rider_id = $1 AND status = ANY($2)',
      [riderId, MOVING],
    );
    for (const order of orders) await extendTrail(db, riderId, order, usable);
  });
  return { accepted: usable.length };
}

async function extendTrail(
  db: Db,
  riderId: string,
  order: { id: string; picked_up_at: Date },
  pings: LocationPing[],
) {
  let previous = await one<LatLng>(
    db,
    'SELECT lat, lng FROM location_points WHERE order_id = $1 ORDER BY recorded_at DESC LIMIT 1',
    [order.id],
  );
  for (const ping of pings) {
    if (ping.recorded_at < order.picked_up_at) continue;
    if (previous && haversine(previous, ping) < MIN_STEP_M) continue;
    await db.query(
      'INSERT INTO location_points (rider_id, order_id, lat, lng, recorded_at) VALUES ($1, $2, $3, $4, $5)',
      [riderId, order.id, ping.lat, ping.lng, ping.recorded_at],
    );
    previous = ping;
  }
}

export const trail = (db: Db, orderId: string) =>
  many<LatLng & { recorded_at: Date }>(
    db,
    'SELECT lat, lng, recorded_at FROM location_points WHERE order_id = $1 ORDER BY recorded_at, id',
    [orderId],
  );

export interface Eta {
  at: Date;
  minutes: number;
  basis: 'live' | 'promise';
}

/** Live position when we have a fresh one, otherwise the time we promised at booking. */
export async function etaFor(db: Db, order: OrderRow, now = new Date()): Promise<Eta | null> {
  if (['delivered', 'returned', 'cancelled', 'returning'].includes(order.status)) return null;
  if (order.rider_id) {
    const at = await one<LatLng & { recorded_at: Date; vehicle_type: string }>(
      db,
      `SELECT l.lat, l.lng, l.recorded_at, r.vehicle_type FROM rider_locations l JOIN riders r ON r.id = l.rider_id
        WHERE l.rider_id = $1`,
      [order.rider_id],
    );
    const fresh =
      at && now.getTime() - at.recorded_at.getTime() <= config.LOCATION_STALE_SECONDS * 1000;
    if (at && fresh) {
      const dropoff = { lat: order.dropoff_lat, lng: order.dropoff_lng };
      let minutes: number;
      if (['assigned', 'arrived_pickup'].includes(order.status)) {
        const store = await one<LatLng>(db, 'SELECT lat, lng FROM stores WHERE id = $1', [
          order.store_id,
        ]);
        const toStore =
          order.status === 'arrived_pickup'
            ? 0
            : travelMinutes(roadDistance(at, store!, order.city), at.vehicle_type, 1.2);
        minutes = toStore + 5 + travelMinutes(order.distance_m, at.vehicle_type, 1.2);
      } else {
        minutes = travelMinutes(roadDistance(at, dropoff, order.city), at.vehicle_type, 1.2);
      }
      return { at: addMinutes(now, minutes), minutes, basis: 'live' };
    }
  }
  if (!order.promised_at) return null;
  const minutes = Math.max(1, Math.round((order.promised_at.getTime() - now.getTime()) / 60_000));
  return { at: addMinutes(now, minutes), minutes, basis: 'promise' };
}

const PUBLIC_STEPS: Partial<Record<OrderStatus, string>> = {
  confirmed: 'Booked',
  assigned: 'Rider found',
  picked_up: 'Picked up',
  in_transit: 'On the way',
  arrived_dropoff: 'Rider has arrived',
  delivered: 'Delivered',
  failed_attempt: 'We missed you',
  returning: 'Going back to the shop',
  returned: 'Returned to the shop',
  cancelled: 'Cancelled',
};

const publicTimeline = (events: OrderEventRow[]) =>
  events
    .filter((e) => e.to_state && PUBLIC_STEPS[e.to_state] && e.data.reason !== 'no_rider_found')
    .map((e) => ({ status: e.to_state, label: PUBLIC_STEPS[e.to_state!], at: e.created_at }));

/** The page behind the link in the recipient's SMS. No sign in, so no surnames or full numbers. */
export async function publicTracking(db: Db, code: string) {
  const order = await findOrder(db, code);
  const store = await one<{ name: string; merchant: string; lat: number; lng: number }>(
    db,
    `SELECT s.name, s.lat, s.lng, m.name AS merchant FROM stores s JOIN merchants m ON m.id = s.merchant_id
      WHERE s.id = $1`,
    [order.store_id],
  );
  const showRider = order.rider_id !== null && !['returned', 'cancelled'].includes(order.status);
  const live = showRider && MOVING.includes(order.status);
  const [events, rider, position, eta, proofs, rated] = await Promise.all([
    orderEvents(db, order.id),
    showRider ? publicRiderCard(db, order.rider_id!) : null,
    live
      ? one(db, 'SELECT lat, lng, heading, recorded_at FROM rider_locations WHERE rider_id = $1', [
          order.rider_id,
        ])
      : null,
    etaFor(db, order),
    order.status === 'delivered' ? proofsFor(db, order.id) : [],
    one(db, 'SELECT 1 FROM ratings WHERE order_id = $1', [order.id]),
  ]);
  return {
    code: order.code,
    status: order.status,
    sender: store!.merchant,
    recipient_first_name: order.recipient_name.split(' ')[0],
    dropoff: { address: order.dropoff_address, lat: order.dropoff_lat, lng: order.dropoff_lng },
    pickup: { lat: store!.lat, lng: store!.lng },
    currency: order.currency,
    cod_minor: order.cod_minor,
    scheduled_for: order.scheduled_for,
    eta,
    rider,
    position,
    timeline: publicTimeline(events),
    received_by: proofs.find((p) => p.received_by)?.received_by ?? null,
    can_rate: order.status === 'delivered' && !rated,
  };
}
