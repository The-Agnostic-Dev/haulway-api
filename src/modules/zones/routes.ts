import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireActor, requireStaff } from '../../http/actor.js';
import { data } from '../../http/reply.js';
import { CITY_SLUGS } from '../../lib/cities.js';
import { pool } from '../../lib/db.js';
import { idParam, latitude, longitude, parse, trimmed } from '../../lib/validate.js';
import { audit } from '../audit/index.js';
import { createZone, findZone, getZone, listZones, updateZone } from './service.js';

const polygon = z
  .array(z.tuple([latitude, longitude]))
  .min(3)
  .max(200);

const createBody = z.object({
  city: z.enum(CITY_SLUGS),
  name: trimmed(60, 2),
  slug: z.string().regex(/^[a-z0-9-]{2,40}$/),
  polygon,
  priority: z.number().int().min(0).max(100).default(0),
});

const patchBody = z.object({
  name: trimmed(60, 2).optional(),
  polygon: polygon.optional(),
  priority: z.number().int().min(0).max(100).optional(),
  is_active: z.boolean().optional(),
});

export async function zoneRoutes(app: FastifyInstance) {
  app.get('/v2/zones', async (req) => {
    requireActor(req);
    const query = parse(z.object({ city: z.enum(CITY_SLUGS).optional() }), req.query);
    return data(await listZones(pool, query.city));
  });

  app.get('/v2/zones/locate', async (req) => {
    requireActor(req);
    const query = parse(
      z.object({
        city: z.enum(CITY_SLUGS),
        lat: z.coerce.number().pipe(latitude),
        lng: z.coerce.number().pipe(longitude),
      }),
      req.query,
    );
    const zone = await findZone(pool, query.city, query);
    return data({ served: zone !== null, zone: zone && { id: zone.id, name: zone.name } });
  });

  app.post('/v2/ops/zones', async (req, reply) => {
    const actor = requireStaff(req, 'ops');
    const zone = await createZone(pool, parse(createBody, req.body));
    await audit(pool, actor, {
      action: 'zone.created',
      entityType: 'zone',
      entityId: zone.id,
      after: { name: zone.name, city: zone.city },
    });
    return reply.status(201).send(data(zone));
  });

  app.patch('/v2/ops/zones/:id', async (req) => {
    const actor = requireStaff(req, 'ops');
    const { id } = parse(idParam, req.params);
    const before = await getZone(pool, id);
    const zone = await updateZone(pool, id, parse(patchBody, req.body));
    await audit(pool, actor, {
      action: 'zone.updated',
      entityType: 'zone',
      entityId: id,
      before: { name: before.name, priority: before.priority, is_active: before.is_active },
      after: { name: zone.name, priority: zone.priority, is_active: zone.is_active },
    });
    return data(zone);
  });
}
