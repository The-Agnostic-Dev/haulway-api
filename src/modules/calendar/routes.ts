import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireActor, requireStaff } from '../../http/actor.js';
import { data } from '../../http/reply.js';
import { CITY_SLUGS } from '../../lib/cities.js';
import { many, pool } from '../../lib/db.js';
import { dayString, parse, trimmed } from '../../lib/validate.js';
import { audit } from '../audit/index.js';
import { checkAvailability, listHolidays, scheduleSlots } from './service.js';

const city = z.enum(CITY_SLUGS);

export async function calendarRoutes(app: FastifyInstance) {
  app.get('/v2/availability', async (req) => {
    requireActor(req);
    const query = parse(
      z.object({
        city,
        service: z.enum(['standard', 'same_day', 'scheduled']).default('standard'),
      }),
      req.query,
    );
    return data(await checkAvailability(pool, query.city, query.service, new Date()));
  });

  app.get('/v2/slots', async (req) => {
    requireActor(req);
    const query = parse(
      z.object({ city, days: z.coerce.number().int().min(1).max(14).default(5) }),
      req.query,
    );
    return data(await scheduleSlots(pool, query.city, query.days));
  });

  app.get('/v2/ops/holidays', async (req) => {
    requireStaff(req);
    const query = parse(
      z.object({ city, year: z.coerce.number().int().default(new Date().getUTCFullYear()) }),
      req.query,
    );
    return data(await listHolidays(pool, query.city, query.year));
  });

  app.put('/v2/ops/holidays', async (req) => {
    const actor = requireStaff(req, 'ops');
    const body = parse(z.object({ city, day: dayString, name: trimmed(80, 2) }), req.body);
    await pool.query(
      `INSERT INTO holidays (city, day, name) VALUES ($1, $2, $3)
       ON CONFLICT (city, day) DO UPDATE SET name = excluded.name`,
      [body.city, body.day, body.name],
    );
    await audit(pool, actor, {
      action: 'holiday.saved',
      entityType: 'city',
      entityId: body.city,
      after: { day: body.day, name: body.name },
    });
    return data(body);
  });

  app.delete('/v2/ops/holidays/:city/:day', async (req, reply) => {
    const actor = requireStaff(req, 'ops');
    const params = parse(z.object({ city, day: dayString }), req.params);
    await pool.query('DELETE FROM holidays WHERE city = $1 AND day = $2', [
      params.city,
      params.day,
    ]);
    await audit(pool, actor, {
      action: 'holiday.removed',
      entityType: 'city',
      entityId: params.city,
      before: { day: params.day },
    });
    return reply.status(204).send();
  });

  app.get('/v2/ops/service-windows', async (req) => {
    requireStaff(req);
    const query = parse(z.object({ city }), req.query);
    return data(
      await many(pool, 'SELECT * FROM service_windows WHERE city = $1 ORDER BY service, weekday', [
        query.city,
      ]),
    );
  });

  app.put('/v2/ops/service-windows', async (req) => {
    const actor = requireStaff(req, 'ops');
    const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM');
    const body = parse(
      z.object({
        city,
        service: z.enum(['standard', 'same_day', 'scheduled']),
        weekday: z.number().int().min(0).max(6),
        opens_at: time,
        closes_at: time,
        cutoff_at: time.nullable().default(null),
        capacity: z.number().int().min(0).nullable().default(null),
      }),
      req.body,
    );
    await pool.query(
      `INSERT INTO service_windows (city, service, weekday, opens_at, closes_at, cutoff_at, capacity)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (city, service, weekday) DO UPDATE SET opens_at = excluded.opens_at,
         closes_at = excluded.closes_at, cutoff_at = excluded.cutoff_at, capacity = excluded.capacity`,
      [
        body.city,
        body.service,
        body.weekday,
        body.opens_at,
        body.closes_at,
        body.cutoff_at,
        body.capacity,
      ],
    );
    await audit(pool, actor, {
      action: 'service_window.saved',
      entityType: 'city',
      entityId: body.city,
      after: body,
    });
    return data(body);
  });
}
