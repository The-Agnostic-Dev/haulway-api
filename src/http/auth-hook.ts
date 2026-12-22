import type { FastifyInstance, FastifyRequest } from 'fastify';
import { config } from '../lib/config.js';
import { safeEqual } from '../lib/crypto.js';
import { pool } from '../lib/db.js';
import { unauthorized } from '../lib/errors.js';
import { findActorByApiKey } from '../modules/api-keys/service.js';
import { findActorBySessionToken } from '../modules/auth/sessions.js';
import type { Actor } from './actor.js';

function header(req: FastifyRequest, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

export async function resolveActor(req: FastifyRequest): Promise<Actor | null> {
  const service = header(req, 'x-service-token');
  if (service) {
    if (!safeEqual(service, config.SERVICE_TOKEN)) throw unauthorized('Unknown service token');
    return { kind: 'service', name: header(req, 'x-service-name') ?? 'payouts' };
  }

  const apiKey = header(req, 'x-api-key');
  if (apiKey) {
    const actor = await findActorByApiKey(pool, apiKey);
    if (!actor) throw unauthorized('This API key is not valid');
    return actor;
  }

  const authorization = header(req, 'authorization');
  if (!authorization) return null;
  const token = /^Bearer\s+(\S+)$/i.exec(authorization)?.[1];
  if (!token) throw unauthorized('Send the token as "Bearer <token>"');
  // The WooCommerce plugin sends its API key as a bearer token.
  if (token.startsWith('hw_')) {
    const actor = await findActorByApiKey(pool, token);
    if (!actor) throw unauthorized('This API key is not valid');
    return actor;
  }
  const actor = await findActorBySessionToken(pool, token, header(req, 'x-merchant-id'));
  if (!actor) throw unauthorized('Your session has ended. Sign in again');
  return actor;
}

export function registerAuth(app: FastifyInstance) {
  app.decorateRequest('actor', null);
  app.addHook('onRequest', async (req) => {
    if (req.url.startsWith('/_dev/') || req.url === '/healthz') return;
    req.actor = await resolveActor(req);
  });
}
