import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireMerchant } from '../../http/actor.js';
import { data } from '../../http/reply.js';
import { pool } from '../../lib/db.js';
import { idParam, parse, trimmed } from '../../lib/validate.js';
import { audit } from '../audit/index.js';
import { createApiKey, listApiKeys, revokeApiKey, SCOPES, type ApiKeyRow } from './service.js';

const createBody = z.object({
  label: trimmed(60),
  scopes: z.array(z.enum(SCOPES)).min(1).default(['orders:read', 'orders:write']),
});

const present = (row: ApiKeyRow) => ({
  id: row.id,
  label: row.label,
  prefix: row.prefix,
  scopes: row.scopes,
  last_used_at: row.last_used_at,
  revoked_at: row.revoked_at,
  created_at: row.created_at,
});

export async function apiKeyRoutes(app: FastifyInstance) {
  app.get('/v2/api-keys', async (req) => {
    const actor = requireMerchant(req, { role: 'manager' });
    return data((await listApiKeys(pool, actor.merchantId)).map(present));
  });

  app.post('/v2/api-keys', async (req, reply) => {
    const actor = requireMerchant(req, { role: 'owner' });
    const body = parse(createBody, req.body);
    const { row, secret } = await createApiKey(pool, {
      merchantId: actor.merchantId,
      label: body.label,
      scopes: body.scopes,
      createdBy: 'userId' in actor ? actor.userId : undefined,
    });
    await audit(pool, actor, {
      action: 'api_key.created',
      entityType: 'merchant',
      entityId: actor.merchantId,
      after: { id: row.id, label: row.label, scopes: row.scopes },
    });
    // The only time the full key is shown.
    return reply.status(201).send(data({ ...present(row), secret }));
  });

  app.delete('/v2/api-keys/:id', async (req) => {
    const actor = requireMerchant(req, { role: 'owner' });
    const row = await revokeApiKey(pool, actor.merchantId, parse(idParam, req.params).id);
    await audit(pool, actor, {
      action: 'api_key.revoked',
      entityType: 'merchant',
      entityId: actor.merchantId,
      after: { id: row.id, label: row.label },
    });
    return data(present(row));
  });
}
