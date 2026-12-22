import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { merchantFilter, requireActor, requireMerchant, requireStaff } from '../../http/actor.js';
import { csv, data } from '../../http/reply.js';
import { CITY_SLUGS } from '../../lib/cities.js';
import { toCsv } from '../../lib/csv.js';
import { pool } from '../../lib/db.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { shiftDay } from '../../lib/time.js';
import { dayString, parse } from '../../lib/validate.js';
import { getMerchant } from '../merchants/service.js';
import { REPORTS } from './definitions.js';

const MAX_DAYS = 92;

export async function reportRoutes(app: FastifyInstance) {
  app.get('/v2/reports', async (req) => {
    const staff = requireActor(req).kind === 'staff';
    return data(
      Object.entries(REPORTS)
        .filter(([, r]) => staff || !r.staffOnly)
        .map(([name, r]) => ({ name, title: r.title })),
    );
  });

  app.get('/v2/reports/:file', async (req, reply) => {
    const { file } = parse(z.object({ file: z.string().regex(/^[a-z]+\.csv$/) }), req.params);
    const name = file.replace('.csv', '');
    const report = REPORTS[name];
    if (!report) throw notFound('That report');
    if (report.staffOnly) requireStaff(req);
    const query = parse(
      z.object({
        from: dayString,
        to: dayString,
        city: z.enum(CITY_SLUGS).optional(),
        merchant_id: z.string().optional(),
      }),
      req.query,
    );
    if (query.to < query.from) throw badRequest('invalid_period', 'The end is before the start');
    if (shiftDay(query.from, MAX_DAYS) < query.to) {
      throw badRequest('period_too_long', `Choose at most ${MAX_DAYS} days`);
    }
    const actor = requireActor(req);
    if (actor.kind === 'api_key') requireMerchant(req, { scope: 'reports:read' });
    const merchantId = merchantFilter(req, query.merchant_id);
    const city =
      query.city ?? (merchantId ? (await getMerchant(pool, merchantId)).city : undefined);
    if (!city) throw badRequest('city_needed', 'Choose a city');
    const { rows, columns } = await report.run(pool, {
      city,
      from: query.from,
      to: query.to,
      merchantId,
    });
    return csv(reply, `haulway-${name}-${query.from}-to-${query.to}.csv`, toCsv(rows, columns));
  });
}
