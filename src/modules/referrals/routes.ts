import type { FastifyInstance } from 'fastify';
import { requireMerchant } from '../../http/actor.js';
import { data } from '../../http/reply.js';
import { config } from '../../lib/config.js';
import { pool } from '../../lib/db.js';
import { getMerchant } from '../merchants/service.js';
import { DELIVERIES_NEEDED, listReferrals, referralCode, REWARD_MINOR } from './service.js';

export async function referralRoutes(app: FastifyInstance) {
  app.get('/v2/referrals', async (req) => {
    const { merchantId } = requireMerchant(req);
    const merchant = await getMerchant(pool, merchantId);
    const code = await referralCode(pool, merchantId);
    return data({
      code,
      link: `${config.PUBLIC_WEB_URL}/sign-up?ref=${code}`,
      deliveries_needed: DELIVERIES_NEEDED,
      reward_minor: REWARD_MINOR[merchant.currency],
      currency: merchant.currency,
      referrals: await listReferrals(pool, merchantId),
    });
  });
}
