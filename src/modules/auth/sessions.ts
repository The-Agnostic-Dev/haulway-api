import { config } from '../../lib/config.js';
import { one, type Db } from '../../lib/db.js';
import { newId, newToken, sha256 } from '../../lib/ids.js';
import type { Actor, MerchantRole, StaffRole } from '../../http/actor.js';

export interface UserRow {
  id: string;
  email: string;
  phone: string | null;
  full_name: string;
  password_hash: string;
  role: string;
  status: string;
  last_login_at: Date | null;
  created_at: Date;
}

const STAFF_ROLES = ['ops', 'support', 'finance', 'admin'];

export async function createSession(
  db: Db,
  userId: string,
  meta: { userAgent?: string; ip?: string } = {},
): Promise<{ token: string; expiresAt: Date }> {
  const token = newToken();
  const expiresAt = new Date(Date.now() + config.SESSION_TTL_HOURS * 3_600_000);
  await db.query(
    `INSERT INTO sessions (id, user_id, token_hash, user_agent, ip, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [newId('ses'), userId, sha256(token), meta.userAgent ?? null, meta.ip ?? null, expiresAt],
  );
  return { token, expiresAt };
}

export async function revokeSession(db: Db, token: string) {
  await db.query(
    'UPDATE sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL',
    [sha256(token)],
  );
}

export async function revokeAllSessions(db: Db, userId: string) {
  await db.query(
    'UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
    [userId],
  );
}

export async function findUserBySessionToken(db: Db, token: string): Promise<UserRow | null> {
  return one<UserRow>(
    db,
    `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()
        AND u.status = 'active'`,
    [sha256(token)],
  );
}

export async function findActorBySessionToken(
  db: Db,
  token: string,
  merchantId?: string,
): Promise<Actor | null> {
  const user = await findUserBySessionToken(db, token);
  return user ? actorFor(db, user, merchantId) : null;
}

/** People can belong to several merchants. X-Merchant-Id picks one, else the oldest membership. */
export async function actorFor(db: Db, user: UserRow, merchantId?: string): Promise<Actor> {
  if (STAFF_ROLES.includes(user.role)) {
    return { kind: 'staff', userId: user.id, role: user.role as StaffRole };
  }
  if (user.role === 'rider') {
    const rider = await one<{ id: string }>(db, 'SELECT id FROM riders WHERE user_id = $1', [
      user.id,
    ]);
    if (rider) return { kind: 'rider', userId: user.id, riderId: rider.id };
    return { kind: 'user', userId: user.id };
  }
  const member = await one<{ merchant_id: string; role: MerchantRole }>(
    db,
    `SELECT merchant_id, role FROM merchant_members
      WHERE user_id = $1 AND ($2::text IS NULL OR merchant_id = $2)
      ORDER BY created_at, merchant_id LIMIT 1`,
    [user.id, merchantId ?? null],
  );
  return member
    ? {
        kind: 'merchant_user',
        userId: user.id,
        merchantId: member.merchant_id,
        merchantRole: member.role,
      }
    : { kind: 'user', userId: user.id };
}
