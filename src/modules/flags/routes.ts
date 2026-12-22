import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireMerchant, requireStaff } from '../../http/actor.js';
import { data } from '../../http/reply.js';
import { CITY_SLUGS } from '../../lib/cities.js';
import { pool } from '../../lib/db.js';
import { parse } from '../../lib/validate.js';
import { audit } from '../audit/index.js';
import { getMerchant } from '../merchants/service.js';
import { flagsFor, listFlags, saveFlag } from './service.js';

export async function flagRoutes(app: FastifyInstance) {
  app.get('/v2/flags', async (req) => {
    const merchant = await getMerchant(pool, requireMerchant(req).merchantId);
    return data(await flagsFor(pool, { merchantId: merchant.id, city: merchant.city }));
  });

  app.get('/v2/ops/flags', async (req) => {
    requireStaff(req);
    return data(await listFlags(pool));
  });

  app.patch('/v2/ops/flags/:key', async (req) => {
    const actor = requireStaff(req, 'admin');
    const { key } = parse(z.object({ key: z.string() }), req.params);
    const body = parse(
      z.object({
        enabled: z.boolean().optional(),
        rollout_bps: z.number().int().min(0).max(10_000).optional(),
        cities: z.array(z.enum(CITY_SLUGS)).optional(),
        merchant_ids: z.array(z.string()).max(500).optional(),
      }),
      req.body,
    );
    const flag = await saveFlag(pool, key, body, actor.userId);
    await audit(pool, actor, {
      action: 'flag.changed',
      entityType: 'flag',
      entityId: key,
      after: body,
    });
    return data(flag);
  });
}
