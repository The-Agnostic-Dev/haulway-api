import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { refOf, requireStaff } from '../../http/actor.js';
import { data } from '../../http/reply.js';
import { CITY_SLUGS } from '../../lib/cities.js';
import { pool } from '../../lib/db.js';
import { idParam, parse, trimmed } from '../../lib/validate.js';
import { getHub, listHubs, parcelsAt, receiveParcel, releaseParcel } from './service.js';

export async function hubRoutes(app: FastifyInstance) {
  app.get('/v2/ops/hubs', async (req) => {
    requireStaff(req);
    const { city } = parse(z.object({ city: z.enum(CITY_SLUGS).optional() }), req.query);
    return data(await listHubs(pool, city));
  });

  app.get('/v2/ops/hubs/:id', async (req) => {
    requireStaff(req);
    const hub = await getHub(pool, parse(idParam, req.params).id);
    return data({ ...hub, parcels: await parcelsAt(pool, hub.id) });
  });

  app.post('/v2/ops/hubs/:id/parcels', async (req, reply) => {
    const actor = requireStaff(req, 'ops', 'support');
    const body = parse(
      z.object({ code: trimmed(20, 6), shelf: trimmed(12).nullable().default(null) }),
      req.body,
    );
    const parcel = await receiveParcel(
      parse(idParam, req.params).id,
      body.code,
      body.shelf,
      refOf(actor),
    );
    return reply.status(201).send(data(parcel));
  });

  app.post('/v2/ops/parcels/:id/release', async (req) => {
    const actor = requireStaff(req, 'ops', 'support');
    const body = parse(z.object({ released_to: trimmed(120, 2) }), req.body);
    return data(await releaseParcel(parse(idParam, req.params).id, body.released_to, refOf(actor)));
  });
}
