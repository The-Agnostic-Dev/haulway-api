import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireMerchant, requireStaff } from '../../http/actor.js';
import { data } from '../../http/reply.js';
import { CITY_SLUGS } from '../../lib/cities.js';
import { pool } from '../../lib/db.js';
import { businessDate } from '../../lib/time.js';
import { dayString, parse } from '../../lib/validate.js';
import { queueStats } from '../jobs/queue.js';
import { getMerchant } from '../merchants/service.js';
import { cityOverview, merchantDashboard } from './service.js';

export async function statsRoutes(app: FastifyInstance) {
  app.get('/v2/dashboard', async (req) => {
    const merchant = await getMerchant(pool, requireMerchant(req).merchantId);
    const { days } = parse(
      z.object({ days: z.coerce.number().int().min(1).max(90).default(14) }),
      req.query,
    );
    return data({
      currency: merchant.currency,
      ...(await merchantDashboard(pool, merchant.id, merchant.city, days)),
    });
  });

  app.get('/v2/ops/overview', async (req) => {
    requireStaff(req);
    const query = parse(
      z.object({ city: z.enum(CITY_SLUGS), day: dayString.optional() }),
      req.query,
    );
    return data(
      await cityOverview(pool, query.city, query.day ?? businessDate(new Date(), query.city)),
    );
  });

  app.get('/v2/ops/queue', async (req) => {
    requireStaff(req, 'ops', 'admin');
    return data(await queueStats(pool));
  });
}
