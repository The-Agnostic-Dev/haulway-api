import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { merchantFilter, requireActor, requireStaff, requireUserId } from '../../http/actor.js';
import { csv, data } from '../../http/reply.js';
import { CITY_SLUGS } from '../../lib/cities.js';
import { pool, tx } from '../../lib/db.js';
import { badRequest } from '../../lib/errors.js';
import { dayString, idParam, parse } from '../../lib/validate.js';
import { getMerchant } from '../merchants/service.js';
import { REPORTS } from '../reports/definitions.js';
import { downloadExport, listExports, requestExport, type ExportRow } from './service.js';

const present = (e: ExportRow) => ({
  id: e.id,
  kind: e.kind,
  from: e.params.from,
  to: e.params.to,
  city: e.params.city,
  status: e.status,
  row_count: e.row_count,
  expires_at: e.expires_at,
  created_at: e.created_at,
});

export async function exportRoutes(app: FastifyInstance) {
  app.get('/v2/exports', async (req) =>
    data((await listExports(pool, requireUserId(req))).map(present)),
  );

  app.post('/v2/exports', async (req, reply) => {
    const userId = requireUserId(req);
    const body = parse(
      z.object({
        kind: z.string(),
        from: dayString,
        to: dayString,
        city: z.enum(CITY_SLUGS).optional(),
        merchant_id: z.string().optional(),
      }),
      req.body,
    );
    if (body.to < body.from) throw badRequest('invalid_period', 'The end is before the start');
    if (REPORTS[body.kind]?.staffOnly) requireStaff(req);
    requireActor(req);
    const merchantId = merchantFilter(req, body.merchant_id);
    const city = merchantId ? (await getMerchant(pool, merchantId)).city : body.city;
    if (!city) throw badRequest('city_needed', 'Choose a city');
    const row = await tx((db) =>
      requestExport(db, {
        kind: body.kind,
        userId,
        params: { city, from: body.from, to: body.to, merchantId },
      }),
    );
    return reply.status(202).send(data(present(row)));
  });

  app.get('/v2/exports/:id/download', async (req, reply) => {
    const row = await downloadExport(pool, requireUserId(req), parse(idParam, req.params).id);
    return csv(
      reply,
      `haulway-${row.kind}-${row.params.from}-to-${row.params.to}.csv`,
      row.content!,
    );
  });
}
