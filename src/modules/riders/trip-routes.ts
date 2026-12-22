import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireRider } from '../../http/actor.js';
import { data } from '../../http/reply.js';
import { many, pool } from '../../lib/db.js';
import { idParam, latitude, longitude, minorAmount, parse, trimmed } from '../../lib/validate.js';
import { outstanding } from '../cod/service.js';
import { acceptOffer, declineOffer, dropOrder, openOffersFor } from '../dispatch/offers.js';
import { presentOrder } from '../orders/presenter.js';
import { WITH_RIDER, type OrderRow } from '../orders/types.js';
import {
  arriveAtDropoff,
  arriveAtPickup,
  completeReturn,
  deliver,
  failAttempt,
  pickUp,
  retryDelivery,
  startTransit,
} from './trip.js';

const position = z.object({ lat: latitude, lng: longitude }).optional();

const proofBody = z.object({
  kind: z.enum(['code', 'photo', 'signature']),
  code: trimmed(8).optional(),
  received_by: trimmed(120).nullable().optional(),
  photo_ref: trimmed(200).nullable().optional(),
  lat: latitude.nullable().optional(),
  lng: longitude.nullable().optional(),
  cod_collected_minor: minorAmount.nullable().optional(),
  note: trimmed(300).nullable().optional(),
});

export async function tripRoutes(app: FastifyInstance) {
  app.get('/v2/rider/offers', async (req) =>
    data(await openOffersFor(pool, requireRider(req).riderId)),
  );

  app.post('/v2/rider/offers/:id/accept', async (req) => {
    const { riderId } = requireRider(req);
    return data(presentOrder(await acceptOffer(parse(idParam, req.params).id, riderId)));
  });

  app.post('/v2/rider/offers/:id/decline', async (req, reply) => {
    const { riderId } = requireRider(req);
    const body = parse(z.object({ reason: trimmed(200).nullable().default(null) }), req.body);
    await declineOffer(parse(idParam, req.params).id, riderId, body.reason);
    return reply.status(204).send();
  });

  app.get('/v2/rider/orders', async (req) => {
    const { riderId } = requireRider(req);
    const rows = await many<OrderRow & Record<string, any>>(
      pool,
      `SELECT o.*, s.name AS store_name, s.address AS store_address, s.lat AS store_lat, s.lng AS store_lng,
              s.contact_phone AS store_phone
         FROM orders o JOIN stores s ON s.id = o.store_id
        WHERE o.rider_id = $1 AND o.status = ANY($2) ORDER BY o.promised_at NULLS LAST, o.id`,
      [riderId, WITH_RIDER],
    );
    return data(
      rows.map((o) => ({
        ...presentOrder(o),
        store: {
          name: o.store_name,
          address: o.store_address,
          lat: o.store_lat,
          lng: o.store_lng,
          phone: o.store_phone,
        },
      })),
    );
  });

  app.get('/v2/rider/cash', async (req) => {
    const rows = await outstanding(pool, requireRider(req).riderId);
    return data({
      outstanding_minor: rows.reduce((sum, r) => sum + r.collected_minor, 0),
      collections: rows,
    });
  });

  const action = <T>(
    path: string,
    schema: z.ZodType<T>,
    run: (orderId: string, riderId: string, body: T) => Promise<OrderRow>,
  ) =>
    app.post(`/v2/rider/orders/:id/${path}`, async (req) => {
      const { riderId } = requireRider(req);
      const order = await run(parse(idParam, req.params).id, riderId, parse(schema, req.body) as T);
      return data(presentOrder(order));
    });

  action('arrive-pickup', z.object({ position }), (id, rider, b) =>
    arriveAtPickup(id, rider, b.position),
  );
  action('pick-up', z.object({ photo_ref: trimmed(200).nullable().optional() }), (id, rider, b) =>
    pickUp(id, rider, b.photo_ref),
  );
  action('start', z.object({}), (id, rider) => startTransit(id, rider));
  action('arrive-dropoff', z.object({ position }), (id, rider, b) =>
    arriveAtDropoff(id, rider, b.position),
  );
  action('deliver', proofBody, (id, rider, b) =>
    deliver(id, rider, {
      kind: b.kind,
      code: b.code,
      receivedBy: b.received_by,
      photoRef: b.photo_ref,
      lat: b.lat,
      lng: b.lng,
      codCollectedMinor: b.cod_collected_minor,
      note: b.note,
    }),
  );
  action(
    'fail',
    z.object({
      reason: z.enum(['no_answer', 'wrong_address', 'refused', 'no_cash', 'closed', 'other']),
      note: trimmed(300).nullable().optional(),
    }),
    failAttempt,
  );
  action('retry', z.object({}), (id, rider) => retryDelivery(id, rider));
  action('return', z.object({ received_by: trimmed(120) }), (id, rider, b) =>
    completeReturn(id, rider, b.received_by),
  );
  action('drop', z.object({ reason: trimmed(200, 2) }), (id, rider, b) =>
    dropOrder(id, rider, b.reason),
  );
}
