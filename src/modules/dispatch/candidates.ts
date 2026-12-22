import { config } from '../../lib/config.js';
import { many, one, type Db } from '../../lib/db.js';
import { boundingBox, haversine } from '../../lib/geo.js';
import { RIDER_CASH_LIMIT } from '../../lib/limits.js';
import type { OrderRow } from '../orders/types.js';
import { WITH_RIDER } from '../orders/types.js';
import { BICYCLE_MAX_TRIP_M, canCarry, type Candidate } from './scoring.js';

interface RiderRow {
  id: string;
  vehicle_type: string;
  rating: string;
  lat: number;
  lng: number;
  active_orders: number;
  idle_seconds: number;
  recent_declines: number;
  cash_minor: number;
}

/**
 * Riders who could take this order now: online, approved, seen recently, within the radius, able to
 * carry the parcel, below the cash limit, and not already asked in this search.
 */
export async function findCandidates(
  db: Db,
  order: OrderRow,
  radiusM: number,
): Promise<Candidate[]> {
  const store = (await one<{ lat: number; lng: number }>(
    db,
    'SELECT lat, lng FROM stores WHERE id = $1',
    [order.store_id],
  ))!;
  const box = boundingBox(store, radiusM);
  const rows = await many<RiderRow>(
    db,
    `SELECT r.id, r.vehicle_type, r.rating, l.lat, l.lng,
            (SELECT count(*)::int FROM orders o WHERE o.rider_id = r.id AND o.status = ANY($7)) AS active_orders,
            extract(epoch FROM now() - COALESCE(
              (SELECT max(o.delivered_at) FROM orders o WHERE o.rider_id = r.id), r.updated_at))::int AS idle_seconds,
            (SELECT count(*)::int FROM dispatch_offers d WHERE d.rider_id = r.id
                AND d.status IN ('declined', 'expired') AND d.created_at > now() - interval '2 hours') AS recent_declines,
            COALESCE((SELECT sum(c.collected_minor) FROM cod_collections c
                       WHERE c.rider_id = r.id AND c.status = 'with_rider'), 0)::bigint AS cash_minor
       FROM riders r JOIN rider_locations l ON l.rider_id = r.id
      WHERE r.city = $1 AND r.status = 'active' AND r.is_online
        AND l.recorded_at > now() - make_interval(secs => $2)
        AND l.lat BETWEEN $3 AND $4 AND l.lng BETWEEN $5 AND $6
        AND NOT EXISTS (SELECT 1 FROM dispatch_offers d WHERE d.order_id = $8 AND d.rider_id = r.id
                          AND d.status IN ('offered', 'declined', 'expired', 'dropped'))`,
    [
      order.city,
      config.LOCATION_STALE_SECONDS,
      box.minLat,
      box.maxLat,
      box.minLng,
      box.maxLng,
      WITH_RIDER,
      order.id,
    ],
  );
  return rows
    .map((r) => ({ row: r, distanceM: haversine(store, r) }))
    .filter(
      ({ row, distanceM }) =>
        distanceM <= radiusM &&
        row.active_orders < config.RIDER_MAX_ACTIVE_ORDERS &&
        canCarry(row.vehicle_type, order.package_size) &&
        (row.vehicle_type !== 'bicycle' || order.distance_m <= BICYCLE_MAX_TRIP_M) &&
        (order.cod_minor === 0 ||
          row.cash_minor + order.cod_minor <= RIDER_CASH_LIMIT[order.currency]),
    )
    .map(({ row, distanceM }) => ({
      riderId: row.id,
      vehicleType: row.vehicle_type,
      distanceM,
      rating: Number(row.rating),
      activeOrders: row.active_orders,
      idleSeconds: Math.max(0, row.idle_seconds),
      recentDeclines: row.recent_declines,
    }));
}
