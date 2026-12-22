import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireStaff } from '../../http/actor.js';
import { data, paged } from '../../http/reply.js';
import { CITY_SLUGS } from '../../lib/cities.js';
import { pool } from '../../lib/db.js';
import { pageQuery } from '../../lib/pagination.js';
import { idParam, parse, trimmed } from '../../lib/validate.js';
import { audit } from '../audit/index.js';
import {
  activePoints,
  INCIDENT_KINDS,
  listIncidents,
  reportIncident,
  resolveIncident,
  strikesOf,
} from './service.js';

export async function incidentRoutes(app: FastifyInstance) {
  app.get('/v2/ops/incidents', async (req) => {
    requireStaff(req);
    const query = parse(
      pageQuery.extend({
        city: z.enum(CITY_SLUGS).optional(),
        status: z.enum(['open', 'resolved']).optional(),
        rider_id: z.string().optional(),
      }),
      req.query,
    );
    const { rider_id, ...rest } = query;
    return paged(await listIncidents(pool, { ...rest, riderId: rider_id }), (i) => i);
  });

  app.post('/v2/ops/incidents', async (req, reply) => {
    const actor = requireStaff(req, 'ops', 'support');
    const body = parse(
      z.object({
        city: z.enum(CITY_SLUGS),
        rider_id: z.string().nullable().default(null),
        order_id: z.string().nullable().default(null),
        kind: z.enum(INCIDENT_KINDS),
        severity: z.enum(['low', 'medium', 'high']).default('low'),
        description: trimmed(2_000, 5),
      }),
      req.body,
    );
    const incident = await reportIncident(pool, {
      city: body.city,
      riderId: body.rider_id,
      orderId: body.order_id,
      kind: body.kind,
      severity: body.severity,
      description: body.description,
      reportedBy: actor.userId,
    });
    return reply.status(201).send(data(incident));
  });

  app.post('/v2/ops/incidents/:id/resolve', async (req) => {
    const actor = requireStaff(req, 'ops');
    const { id } = parse(idParam, req.params);
    const body = parse(
      z.object({ strike: z.boolean().default(false), reason: trimmed(200).optional() }),
      req.body,
    );
    const result = await resolveIncident(id, { by: actor.userId, ...body });
    await audit(pool, actor, {
      action: 'incident.resolved',
      entityType: result.incident.rider_id ? 'rider' : 'incident',
      entityId: result.incident.rider_id ?? id,
      after: { incident: id, strike: body.strike, points: result.points },
    });
    return data({ ...result.incident, points: result.points });
  });

  app.get('/v2/ops/riders/:id/strikes', async (req) => {
    requireStaff(req);
    const { id } = parse(idParam, req.params);
    return data({ points: await activePoints(pool, id), strikes: await strikesOf(pool, id) });
  });
}
