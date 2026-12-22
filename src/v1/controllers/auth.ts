import type { FastifyReply, FastifyRequest } from 'fastify';
import { requireUserId } from '../../http/actor.js';
import { one, pool } from '../../lib/db.js';
import { badRequest } from '../../lib/errors.js';
import { signIn } from '../../modules/auth/service.js';
import { ok } from '../respond.js';

export async function login(req: FastifyRequest) {
  const { email, password } = (req.body ?? {}) as Record<string, unknown>;
  if (typeof email !== 'string' || typeof password !== 'string') {
    throw badRequest('invalid_login', 'Email and password are required');
  }
  const { user, session } = await signIn(
    { email, password },
    { userAgent: req.headers['user-agent'], ip: req.ip },
  );
  return ok(
    {
      token: session.token,
      user: { id: user.id, name: user.full_name, email: user.email, role: user.role },
    },
    'Signed in',
  );
}

export async function me(req: FastifyRequest, _reply: FastifyReply) {
  const user = await one(
    pool,
    'SELECT id, full_name AS name, email, phone, role FROM users WHERE id = $1',
    [requireUserId(req)],
  );
  return ok(user);
}
