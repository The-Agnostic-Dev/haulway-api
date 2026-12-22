import type { FastifyInstance } from 'fastify';
import * as auth from './controllers/auth.js';
import * as directory from './controllers/directory.js';
import * as orders from './controllers/orders.js';
import * as quotes from './controllers/quotes.js';
import * as wallet from './controllers/wallet.js';

/** Frozen since 2025. Fixes only: shops cannot be made to update the plugin. */
export async function v1Routes(app: FastifyInstance) {
  app.addHook('onSend', async (_req, reply) => {
    reply.header('deprecation', 'true');
    reply.header('link', '</v2>; rel="successor-version"');
  });

  app.post('/v1/auth/login', auth.login);
  app.get('/v1/auth/me', auth.me);

  app.get('/v1/orders', orders.index);
  app.post('/v1/orders', orders.create);
  app.get('/v1/orders/:id', orders.show);
  app.post('/v1/orders/:id/cancel', orders.cancel);
  app.post('/v1/quotes/estimate', quotes.estimate);

  app.get('/v1/wallet', wallet.balance);
  app.get('/v1/wallet/transactions', wallet.transactions);
  app.post('/v1/wallet/fund', wallet.fund);

  app.get('/v1/stores', directory.stores);
  app.patch('/v1/stores/:id', directory.renameStore);
  app.get('/v1/track/:code', directory.track);
  app.get('/v1/admin/merchants', directory.merchants);
  app.get('/v1/admin/riders', directory.riders);
}
