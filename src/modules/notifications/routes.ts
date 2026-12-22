import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireMerchant, requireUserId } from '../../http/actor.js';
import { data } from '../../http/reply.js';
import { pool, tx } from '../../lib/db.js';
import { parse } from '../../lib/validate.js';
import { inbox, markRead, PREFERENCE_EVENTS, preferences, savePreferences } from './service.js';

const preferencesBody = z.partialRecord(
  z.enum(PREFERENCE_EVENTS as [string, ...string[]]),
  z.boolean(),
);

export async function notificationRoutes(app: FastifyInstance) {
  app.get('/v2/notifications', async (req) => {
    const rows = await inbox(pool, requireUserId(req));
    return data({
      unread: rows.filter((n) => !n.read_at).length,
      items: rows.map((n) => ({
        id: n.id,
        title: n.subject,
        body: n.body,
        order_id: n.order_id,
        read: n.read_at !== null,
        created_at: n.created_at,
      })),
    });
  });

  app.post('/v2/notifications/read', async (req) => {
    const { ids } = parse(z.object({ ids: z.array(z.string()).max(200).optional() }), req.body);
    return data({ marked: await markRead(pool, requireUserId(req), ids) });
  });

  app.get('/v2/merchant/notification-preferences', async (req) =>
    data(await preferences(pool, requireMerchant(req).merchantId)),
  );

  app.put('/v2/merchant/notification-preferences', async (req) => {
    const actor = requireMerchant(req, { role: 'manager' });
    const body = parse(preferencesBody, req.body);
    return data(await tx((db) => savePreferences(db, actor.merchantId, body)));
  });
}
