import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireMerchant } from '../../http/actor.js';
import { data, paged } from '../../http/reply.js';
import { many, pool } from '../../lib/db.js';
import { pageQuery } from '../../lib/pagination.js';
import { boolQuery, idParam, parse, trimmed } from '../../lib/validate.js';
import { email } from '../auth/schema.js';
import {
  getCustomer,
  listAddresses,
  listCustomers,
  updateCustomer,
  type AddressRow,
  type CustomerRow,
} from './service.js';

const present = (c: CustomerRow) => ({
  id: c.id,
  name: c.name,
  phone: c.phone,
  email: c.email,
  orders_count: c.orders_count,
  last_order_at: c.last_order_at,
  blocked: c.blocked_at !== null,
  blocked_at: c.blocked_at,
  created_at: c.created_at,
});

const presentAddress = (a: AddressRow) => ({
  id: a.id,
  label: a.label,
  address: a.address,
  lat: a.lat,
  lng: a.lng,
  note: a.note,
  last_used_at: a.last_used_at,
});

export async function customerRoutes(app: FastifyInstance) {
  app.get('/v2/customers', async (req) => {
    const actor = requireMerchant(req, { scope: 'orders:read' });
    const query = parse(
      pageQuery.extend({ q: z.string().trim().max(80).optional(), blocked: boolQuery.optional() }),
      req.query,
    );
    return paged(await listCustomers(pool, actor.merchantId, query), present);
  });

  app.get('/v2/customers/:id', async (req) => {
    const actor = requireMerchant(req, { scope: 'orders:read' });
    const customer = await getCustomer(pool, actor.merchantId, parse(idParam, req.params).id);
    const [addresses, orders] = await Promise.all([
      listAddresses(pool, customer.id),
      many(
        pool,
        `SELECT id, code, status, fee_minor, cod_minor, created_at FROM orders
          WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 20`,
        [customer.id],
      ),
    ]);
    return data({ ...present(customer), addresses: addresses.map(presentAddress), orders });
  });

  app.patch('/v2/customers/:id', async (req) => {
    const actor = requireMerchant(req, { role: 'staff' });
    const body = parse(
      z.object({
        name: trimmed(120, 2).optional(),
        email: email.nullable().optional(),
        blocked: z.boolean().optional(),
      }),
      req.body,
    );
    return data(
      present(await updateCustomer(pool, actor.merchantId, parse(idParam, req.params).id, body)),
    );
  });
}
