import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import Fastify, { LogController, type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { devRoutes } from './dev/routes.js';
import { registerAuth } from './http/auth-hook.js';
import { registerErrorHandler } from './http/error-handler.js';
import { config } from './lib/config.js';
import { pool } from './lib/db.js';
import { logger } from './lib/logger.js';
import { apiKeyRoutes } from './modules/api-keys/routes.js';
import { authRoutes } from './modules/auth/routes.js';
import { bankAccountRoutes } from './modules/bank-accounts/routes.js';
import { bulkRoutes } from './modules/bulk/routes.js';
import { calendarRoutes } from './modules/calendar/routes.js';
import { claimRoutes } from './modules/claims/routes.js';
import { codRoutes } from './modules/cod/routes.js';
import { customerRoutes } from './modules/customers/routes.js';
import { dispatchRoutes } from './modules/dispatch/routes.js';
import { exportRoutes } from './modules/exports/routes.js';
import { flagRoutes } from './modules/flags/routes.js';
import { hubRoutes } from './modules/hubs/routes.js';
import { incidentRoutes } from './modules/incidents/routes.js';
import { invoiceRoutes } from './modules/invoices/routes.js';
import { merchantRoutes } from './modules/merchants/routes.js';
import { notificationRoutes } from './modules/notifications/routes.js';
import { orderRoutes } from './modules/orders/routes.js';
import { paymentRoutes } from './modules/payments/routes.js';
import { payoutRoutes } from './modules/payouts/routes.js';
import { pricingRoutes } from './modules/pricing/routes.js';
import { promotionRoutes } from './modules/promotions/routes.js';
import { quoteRoutes } from './modules/quotes/routes.js';
import { referralRoutes } from './modules/referrals/routes.js';
import { refundRoutes } from './modules/refunds/routes.js';
import { reportRoutes } from './modules/reports/routes.js';
import { riderRoutes } from './modules/riders/routes.js';
import { tripRoutes } from './modules/riders/trip-routes.js';
import { settlementRoutes } from './modules/settlements/routes.js';
import { shiftRoutes } from './modules/shifts/routes.js';
import { statsRoutes } from './modules/stats/routes.js';
import { storeRoutes } from './modules/stores/routes.js';
import { supportRoutes } from './modules/support/routes.js';
import { trackingRoutes } from './modules/tracking/routes.js';
import { walletRoutes } from './modules/wallet/routes.js';
import { webhookRoutes } from './modules/webhooks/routes.js';
import { zoneRoutes } from './modules/zones/routes.js';
import { v1Routes } from './v1/routes.js';
import { registerHandlers } from './worker/handlers.js';

const ROUTES = [
  apiKeyRoutes,
  authRoutes,
  bankAccountRoutes,
  bulkRoutes,
  calendarRoutes,
  claimRoutes,
  codRoutes,
  customerRoutes,
  dispatchRoutes,
  exportRoutes,
  flagRoutes,
  hubRoutes,
  incidentRoutes,
  invoiceRoutes,
  merchantRoutes,
  notificationRoutes,
  orderRoutes,
  paymentRoutes,
  payoutRoutes,
  pricingRoutes,
  promotionRoutes,
  quoteRoutes,
  referralRoutes,
  refundRoutes,
  reportRoutes,
  riderRoutes,
  tripRoutes,
  settlementRoutes,
  shiftRoutes,
  statsRoutes,
  storeRoutes,
  supportRoutes,
  trackingRoutes,
  walletRoutes,
  webhookRoutes,
  zoneRoutes,
];

export async function buildApp(): Promise<FastifyInstance> {
  registerHandlers();
  const app = Fastify({
    loggerInstance: logger.child({ part: 'http' }) as FastifyBaseLogger,
    logController: new LogController({ disableRequestLogging: config.NODE_ENV === 'test' }),
    trustProxy: true,
    bodyLimit: 512 * 1024,
    routerOptions: { maxParamLength: 200 },
  });

  // Signatures are made over the exact bytes, so keep them next to the parsed body.
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    const raw = body as Buffer;
    req.rawBody = raw;
    if (raw.length === 0) return done(null, undefined);
    try {
      done(null, JSON.parse(raw.toString('utf8')));
    } catch {
      done(Object.assign(new Error('The body is not valid JSON'), { statusCode: 400 }));
    }
  });

  registerErrorHandler(app);
  await app.register(cors, { origin: config.CORS_ORIGINS.split(','), credentials: true });
  await app.register(rateLimit, {
    max: config.RATE_LIMIT_PER_MINUTE,
    timeWindow: '1 minute',
    allowList: (req) =>
      req.url === '/healthz' ||
      req.url.startsWith('/webhooks/') ||
      req.url.startsWith('/internal/'),
    keyGenerator: (req) => String(req.headers['x-api-key'] ?? req.headers.authorization ?? req.ip),
  });
  registerAuth(app);

  app.get('/healthz', async (_req, reply) => {
    try {
      await pool.query('SELECT 1');
      return { ok: true };
    } catch {
      return reply.status(503).send({ ok: false });
    }
  });

  await app.register(devRoutes);
  await app.register(v1Routes);
  for (const routes of ROUTES) await app.register(routes);
  return app;
}
