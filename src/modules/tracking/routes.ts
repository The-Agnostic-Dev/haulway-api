import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { merchantFilter, requireRider } from '../../http/actor.js';
import { data } from '../../http/reply.js';
import { pool } from '../../lib/db.js';
import { idParam, latitude, longitude, parse, trimmed } from '../../lib/validate.js';
import { findOrder } from '../orders/repository.js';
import { RATING_TAGS, rateDelivery } from '../ratings/service.js';
import { etaFor, publicTracking, recordPings, trail } from './service.js';

const ping = z.object({
  lat: latitude,
  lng: longitude,
  recorded_at: z.coerce.date(),
  accuracy_m: z.number().int().min(0).optional(),
  heading: z.number().int().min(0).max(360).optional(),
});

const codeParam = z.object({ code: z.string().min(6).max(16) });

export async function trackingRoutes(app: FastifyInstance) {
  app.post('/v2/rider/location', async (req) => {
    const { riderId } = requireRider(req);
    const body = parse(z.object({ pings: z.array(ping).min(1).max(200) }), req.body);
    return data(await recordPings(riderId, body.pings));
  });

  app.get('/v2/orders/:id/tracking', async (req) => {
    const order = await findOrder(pool, parse(idParam, req.params).id, merchantFilter(req));
    const [points, eta] = await Promise.all([trail(pool, order.id), etaFor(pool, order)]);
    return data({ status: order.status, eta, trail: points });
  });

  app.get('/v2/track/:code', async (req) =>
    data(await publicTracking(pool, parse(codeParam, req.params).code)),
  );

  app.post('/v2/track/:code/rating', async (req, reply) => {
    const body = parse(
      z.object({
        stars: z.number().int().min(1).max(5),
        tags: z.array(z.enum(RATING_TAGS)).max(5).default([]),
        comment: trimmed(500).nullable().default(null),
      }),
      req.body,
    );
    await rateDelivery(parse(codeParam, req.params).code, body);
    return reply.status(201).send(data({ rated: true }));
  });
}
