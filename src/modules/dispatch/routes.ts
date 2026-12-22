import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { refOf, requireStaff } from '../../http/actor.js';
import { data } from '../../http/reply.js';
import { CITY_SLUGS } from '../../lib/cities.js';
import { config } from '../../lib/config.js';
import { many, one, pool } from '../../lib/db.js';
import { notFound } from '../../lib/errors.js';
import { idParam, parse, trimmed } from '../../lib/validate.js';
import { presentOrder } from '../orders/presenter.js';
import type { OrderRow } from '../orders/types.js';
import { findCandidates } from './candidates.js';
import { rank } from './scoring.js';
import { assignManually, removeRider } from './service.js';

export async function dispatchRoutes(app: FastifyInstance) {
  app.get('/v2/ops/dispatch/board', async (req) => {
    requireStaff(req);
    const { city } = parse(z.object({ city: z.enum(CITY_SLUGS) }), req.query);
    const [orders, riders] = await Promise.all([
      many(
        pool,
        `SELECT o.id, o.code, o.status, o.service, o.package_size, o.rider_id, o.promised_at, o.confirmed_at,
                o.dropoff_address, o.dropoff_lat, o.dropoff_lng, o.scheduled_for, s.name AS store_name, s.lat AS store_lat,
                s.lng AS store_lng, m.name AS merchant_name,
                (SELECT count(*)::int FROM dispatch_offers d WHERE d.order_id = o.id) AS offers
           FROM orders o JOIN stores s ON s.id = o.store_id JOIN merchants m ON m.id = o.merchant_id
          WHERE o.city = $1 AND o.status IN ('confirmed', 'searching', 'assigned', 'arrived_pickup',
                'picked_up', 'in_transit', 'arrived_dropoff', 'failed_attempt', 'returning')
          ORDER BY o.promised_at NULLS LAST, o.id LIMIT 300`,
        [city],
      ),
      many(
        pool,
        `SELECT r.id, u.full_name AS name, r.vehicle_type, r.rating::float AS rating, l.lat, l.lng, l.recorded_at,
                l.recorded_at > now() - make_interval(secs => $2) AS is_fresh,
                (SELECT count(*)::int FROM orders o WHERE o.rider_id = r.id AND o.status IN
                   ('assigned', 'arrived_pickup', 'picked_up', 'in_transit', 'arrived_dropoff', 'failed_attempt', 'returning')) AS active_orders
           FROM riders r JOIN users u ON u.id = r.user_id LEFT JOIN rider_locations l ON l.rider_id = r.id
          WHERE r.city = $1 AND r.status = 'active' AND r.is_online ORDER BY u.full_name`,
        [city, config.LOCATION_STALE_SECONDS],
      ),
    ]);
    return data({ orders, riders });
  });

  app.get('/v2/ops/orders/:id/candidates', async (req) => {
    requireStaff(req);
    const order = await one<OrderRow>(pool, 'SELECT * FROM orders WHERE id = $1', [
      parse(idParam, req.params).id,
    ]);
    if (!order) throw notFound('That delivery');
    const radius = config.DISPATCH_RADIUS_M * 3;
    const ranked = rank(await findCandidates(pool, order, radius), radius).slice(0, 15);
    const names = await many<{ id: string; full_name: string }>(
      pool,
      'SELECT r.id, u.full_name FROM riders r JOIN users u ON u.id = r.user_id WHERE r.id = ANY($1)',
      [ranked.map((c) => c.riderId)],
    );
    const nameOf = new Map(names.map((n) => [n.id, n.full_name]));
    return data(
      ranked.map((c) => ({
        rider_id: c.riderId,
        name: nameOf.get(c.riderId),
        vehicle_type: c.vehicleType,
        distance_m: c.distanceM,
        rating: c.rating,
        active_orders: c.activeOrders,
        score: c.score,
      })),
    );
  });

  app.get('/v2/ops/orders/:id/offers', async (req) => {
    requireStaff(req);
    return data(
      await many(
        pool,
        `SELECT d.*, u.full_name AS rider_name FROM dispatch_offers d
           JOIN riders r ON r.id = d.rider_id JOIN users u ON u.id = r.user_id
          WHERE d.order_id = $1 ORDER BY d.round, d.score DESC`,
        [parse(idParam, req.params).id],
      ),
    );
  });

  app.post('/v2/ops/orders/:id/assign', async (req) => {
    const actor = requireStaff(req, 'ops');
    const body = parse(z.object({ rider_id: z.string() }), req.body);
    return data(
      presentOrder(
        await assignManually(parse(idParam, req.params).id, body.rider_id, refOf(actor)),
      ),
    );
  });

  app.post('/v2/ops/orders/:id/unassign', async (req) => {
    const actor = requireStaff(req, 'ops');
    const body = parse(z.object({ reason: trimmed(200, 2) }), req.body);
    return data(
      presentOrder(await removeRider(parse(idParam, req.params).id, refOf(actor), body.reason)),
    );
  });
}
