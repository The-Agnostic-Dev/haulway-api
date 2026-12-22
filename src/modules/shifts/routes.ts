import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireRider, requireStaff } from '../../http/actor.js';
import { data } from '../../http/reply.js';
import { CITY_SLUGS } from '../../lib/cities.js';
import { pool } from '../../lib/db.js';
import { businessDate } from '../../lib/time.js';
import { dayString, idParam, parse } from '../../lib/validate.js';
import { audit } from '../audit/index.js';
import { cancelShift, clockIn, clockOut, planShift, riderShifts, shiftsOn } from './service.js';

export async function shiftRoutes(app: FastifyInstance) {
  app.get('/v2/rider/shifts', async (req) =>
    data(await riderShifts(pool, requireRider(req).riderId)),
  );
  app.post('/v2/rider/shifts/clock-in', async (req) =>
    data(await clockIn(pool, requireRider(req).riderId)),
  );
  app.post('/v2/rider/shifts/clock-out', async (req) =>
    data(await clockOut(pool, requireRider(req).riderId)),
  );

  app.get('/v2/ops/shifts', async (req) => {
    requireStaff(req);
    const query = parse(
      z.object({ city: z.enum(CITY_SLUGS), day: dayString.optional() }),
      req.query,
    );
    const day = query.day ?? businessDate(new Date(), query.city);
    return data({ day, shifts: await shiftsOn(pool, query.city, day) });
  });

  app.post('/v2/ops/shifts', async (req, reply) => {
    const actor = requireStaff(req, 'ops');
    const body = parse(
      z.object({
        rider_id: z.string(),
        zone_id: z.string().nullable().default(null),
        starts_at: z.coerce.date(),
        ends_at: z.coerce.date(),
      }),
      req.body,
    );
    const shift = await planShift({
      riderId: body.rider_id,
      zoneId: body.zone_id,
      startsAt: body.starts_at,
      endsAt: body.ends_at,
    });
    await audit(pool, actor, {
      action: 'shift.planned',
      entityType: 'rider',
      entityId: shift.rider_id,
      after: { starts_at: shift.starts_at, ends_at: shift.ends_at },
    });
    return reply.status(201).send(data(shift));
  });

  app.delete('/v2/ops/shifts/:id', async (req) => {
    requireStaff(req, 'ops');
    return data(await cancelShift(pool, parse(idParam, req.params).id));
  });
}
