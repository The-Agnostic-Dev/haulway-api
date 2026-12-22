import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireMerchant } from '../../http/actor.js';
import { data } from '../../http/reply.js';
import { pool, tx } from '../../lib/db.js';
import { badRequest } from '../../lib/errors.js';
import { normalisePhone } from '../../lib/phone.js';
import { boolQuery, idParam, latitude, longitude, parse, trimmed } from '../../lib/validate.js';
import { getMerchant } from '../merchants/service.js';
import {
  archiveStore,
  createStore,
  getStore,
  isStoreOpen,
  listStores,
  updateStore,
  type StoreRow,
} from './service.js';

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM');

const createBody = z.object({
  name: trimmed(80),
  address: trimmed(200, 5),
  lat: latitude,
  lng: longitude,
  contact_name: trimmed(80, 2),
  contact_phone: trimmed(24, 7),
  opens_at: time.default('08:00'),
  closes_at: time.default('19:00'),
  is_default: z.boolean().default(false),
});

const patchBody = z.object({
  name: trimmed(80).optional(),
  address: trimmed(200, 5).optional(),
  lat: latitude.optional(),
  lng: longitude.optional(),
  contact_name: trimmed(80, 2).optional(),
  contact_phone: trimmed(24, 7).optional(),
  opens_at: time.optional(),
  closes_at: time.optional(),
  is_default: z.boolean().optional(),
});

export const presentStore = (s: StoreRow) => ({
  id: s.id,
  name: s.name,
  address: s.address,
  city: s.city,
  lat: s.lat,
  lng: s.lng,
  contact_name: s.contact_name,
  contact_phone: s.contact_phone,
  opens_at: s.opens_at.slice(0, 5),
  closes_at: s.closes_at.slice(0, 5),
  is_default: s.is_default,
  is_open: !s.archived_at && isStoreOpen(s, new Date()),
  archived_at: s.archived_at,
});

function phoneFor(input: string, city: string): string {
  const phone = normalisePhone(input, city);
  if (!phone) throw badRequest('invalid_phone', 'Enter a mobile number in your city');
  return phone;
}

export async function storeRoutes(app: FastifyInstance) {
  app.get('/v2/stores', async (req) => {
    const actor = requireMerchant(req, { scope: 'orders:read' });
    const query = parse(z.object({ archived: boolQuery.optional() }), req.query);
    return data((await listStores(pool, actor.merchantId, query.archived)).map(presentStore));
  });

  app.get('/v2/stores/:id', async (req) => {
    const actor = requireMerchant(req, { scope: 'orders:read' });
    return data(
      presentStore(await getStore(pool, actor.merchantId, parse(idParam, req.params).id)),
    );
  });

  app.post('/v2/stores', async (req, reply) => {
    const actor = requireMerchant(req, { role: 'manager' });
    const body = parse(createBody, req.body);
    const store = await tx(async (db) => {
      const merchant = await getMerchant(db, actor.merchantId);
      return createStore(db, merchant.id, merchant.city, {
        ...body,
        contact_phone: phoneFor(body.contact_phone, merchant.city),
      });
    });
    return reply.status(201).send(data(presentStore(store)));
  });

  app.patch('/v2/stores/:id', async (req) => {
    const actor = requireMerchant(req, { role: 'manager' });
    const { id } = parse(idParam, req.params);
    const body = parse(patchBody, req.body);
    const store = await tx(async (db) => {
      const current = await getStore(db, actor.merchantId, id);
      if (body.contact_phone) body.contact_phone = phoneFor(body.contact_phone, current.city);
      return updateStore(db, actor.merchantId, id, body);
    });
    return data(presentStore(store));
  });

  app.delete('/v2/stores/:id', async (req) => {
    const actor = requireMerchant(req, { role: 'manager' });
    const { id } = parse(idParam, req.params);
    return data(presentStore(await tx((db) => archiveStore(db, actor.merchantId, id))));
  });
}
