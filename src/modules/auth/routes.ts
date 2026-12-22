import type { FastifyInstance, FastifyRequest } from 'fastify';
import { requireUserId } from '../../http/actor.js';
import { data } from '../../http/reply.js';
import { many, one, pool } from '../../lib/db.js';
import { parse } from '../../lib/validate.js';
import { acceptInvite } from '../merchants/members.js';
import {
  acceptInviteBody,
  changePasswordBody,
  forgotBody,
  resetBody,
  signInBody,
  signUpBody,
} from './schema.js';
import {
  changePassword,
  requestPasswordReset,
  resetPassword,
  signIn,
  signUpMerchant,
} from './service.js';
import { createSession, revokeSession, type UserRow } from './sessions.js';

const meta = (req: FastifyRequest) => ({ userAgent: req.headers['user-agent'], ip: req.ip });

export const presentUser = (user: UserRow) => ({
  id: user.id,
  email: user.email,
  phone: user.phone,
  full_name: user.full_name,
  role: user.role,
});

export async function authRoutes(app: FastifyInstance) {
  app.post('/v2/auth/sign-in', async (req) => {
    const { user, session } = await signIn(parse(signInBody, req.body), meta(req));
    return data({ token: session.token, expires_at: session.expiresAt, user: presentUser(user) });
  });

  app.post('/v2/auth/sign-up', async (req, reply) => {
    const { user, merchant, session } = await signUpMerchant(parse(signUpBody, req.body));
    return reply.status(201).send(
      data({
        token: session.token,
        expires_at: session.expiresAt,
        user: presentUser(user),
        merchant: { id: merchant.id, name: merchant.name, status: merchant.status },
      }),
    );
  });

  app.post('/v2/auth/sign-out', async (req, reply) => {
    const token = req.headers.authorization?.replace(/^Bearer\s+/i, '');
    if (token) await revokeSession(pool, token);
    return reply.status(204).send();
  });

  app.post('/v2/auth/forgot-password', async (req, reply) => {
    await requestPasswordReset(parse(forgotBody, req.body).email);
    return reply.status(202).send(data({ sent: true }));
  });

  app.post('/v2/auth/reset-password', async (req) => {
    const body = parse(resetBody, req.body);
    await resetPassword(body.token, body.password);
    return data({ reset: true });
  });

  app.post('/v2/auth/change-password', async (req) => {
    const body = parse(changePasswordBody, req.body);
    await changePassword(requireUserId(req), body.current_password, body.password);
    return data({ changed: true });
  });

  app.post('/v2/auth/accept-invite', async (req) => {
    const body = parse(acceptInviteBody, req.body);
    const user = await acceptInvite(body);
    const session = await createSession(pool, user.id, meta(req));
    return data({ token: session.token, expires_at: session.expiresAt, user: presentUser(user) });
  });

  app.get('/v2/me', async (req) => {
    const userId = requireUserId(req);
    const user = await one<UserRow>(pool, 'SELECT * FROM users WHERE id = $1', [userId]);
    const memberships = await many(
      pool,
      `SELECT m.id, m.name, m.slug, m.city, m.currency, m.status, mm.role
         FROM merchant_members mm JOIN merchants m ON m.id = mm.merchant_id
        WHERE mm.user_id = $1 ORDER BY mm.created_at, m.id`,
      [userId],
    );
    const actor = req.actor!;
    return data({
      ...presentUser(user!),
      kind: actor.kind,
      merchant_id: actor.kind === 'merchant_user' ? actor.merchantId : null,
      merchant_role: actor.kind === 'merchant_user' ? actor.merchantRole : null,
      rider_id: actor.kind === 'rider' ? actor.riderId : null,
      memberships,
    });
  });
}
