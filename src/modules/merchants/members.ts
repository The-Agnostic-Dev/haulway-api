import { config } from '../../lib/config.js';
import { many, one, pool, tx, type Db } from '../../lib/db.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { newId, newToken, sha256 } from '../../lib/ids.js';
import type { MerchantRole } from '../../http/actor.js';
import { createUser, findUserByEmail } from '../auth/service.js';
import type { UserRow } from '../auth/sessions.js';
import { sendNotification } from '../notifications/service.js';
import { getMerchant } from './service.js';

export interface MemberRow {
  user_id: string;
  full_name: string;
  email: string;
  role: MerchantRole;
  last_login_at: Date | null;
  created_at: Date;
}

export const listMembers = (db: Db, merchantId: string) =>
  many<MemberRow>(
    db,
    `SELECT mm.user_id, u.full_name, u.email, mm.role, u.last_login_at, mm.created_at
       FROM merchant_members mm JOIN users u ON u.id = mm.user_id
      WHERE mm.merchant_id = $1 ORDER BY mm.created_at`,
    [merchantId],
  );

export const listInvites = (db: Db, merchantId: string) =>
  many(
    db,
    `SELECT id, email, role, expires_at, created_at FROM member_invites
      WHERE merchant_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()
      ORDER BY created_at DESC`,
    [merchantId],
  );

export async function inviteMember(input: {
  merchantId: string;
  email: string;
  role: MerchantRole;
  invitedBy: string;
}) {
  const token = newToken();
  return tx(async (db) => {
    const merchant = await getMerchant(db, input.merchantId);
    const member = await one(
      db,
      `SELECT 1 FROM merchant_members mm JOIN users u ON u.id = mm.user_id
        WHERE mm.merchant_id = $1 AND lower(u.email) = lower($2)`,
      [input.merchantId, input.email],
    );
    if (member) throw conflict('already_member', 'This person is already on your team');
    await db.query(
      `UPDATE member_invites SET revoked_at = now()
        WHERE merchant_id = $1 AND lower(email) = lower($2) AND accepted_at IS NULL AND revoked_at IS NULL`,
      [input.merchantId, input.email],
    );
    const id = newId('ivt');
    const invite = await one(
      db,
      `INSERT INTO member_invites (id, merchant_id, email, role, token_hash, invited_by, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(days => $7))
       RETURNING id, email, role, expires_at, created_at`,
      [
        id,
        input.merchantId,
        input.email,
        input.role,
        sha256(token),
        input.invitedBy,
        config.INVITE_TTL_DAYS,
      ],
    );
    await sendNotification(db, {
      channel: 'email',
      template: 'member_invite',
      recipient: input.email,
      dedupeKey: `invite:${id}`,
      data: {
        merchant: merchant.name,
        role: input.role,
        link: `${config.PUBLIC_WEB_URL}/invite?token=${token}`,
        days: config.INVITE_TTL_DAYS,
      },
    });
    return invite;
  });
}

export async function acceptInvite(input: {
  token: string;
  full_name?: string;
  password?: string;
}) {
  return tx(async (db) => {
    const invite = await one<{
      id: string;
      merchant_id: string;
      email: string;
      role: MerchantRole;
    }>(
      db,
      `SELECT * FROM member_invites WHERE token_hash = $1 AND accepted_at IS NULL
          AND revoked_at IS NULL AND expires_at > now() FOR UPDATE`,
      [sha256(input.token)],
    );
    if (!invite) throw badRequest('invalid_invite', 'This invitation has expired or was withdrawn');
    let user: UserRow | null = await findUserByEmail(db, invite.email);
    if (!user) {
      if (!input.full_name || !input.password) {
        throw badRequest('details_needed', 'Enter your name and choose a password');
      }
      user = await createUser(db, {
        email: invite.email,
        fullName: input.full_name,
        password: input.password,
      });
    }
    await db.query(
      `INSERT INTO merchant_members (merchant_id, user_id, role) VALUES ($1, $2, $3)
       ON CONFLICT (merchant_id, user_id) DO UPDATE SET role = excluded.role`,
      [invite.merchant_id, user.id, invite.role],
    );
    await db.query('UPDATE member_invites SET accepted_at = now() WHERE id = $1', [invite.id]);
    return user;
  });
}

export async function revokeInvite(db: Db, merchantId: string, id: string) {
  const { rowCount } = await db.query(
    `UPDATE member_invites SET revoked_at = now()
      WHERE id = $1 AND merchant_id = $2 AND accepted_at IS NULL AND revoked_at IS NULL`,
    [id, merchantId],
  );
  if (!rowCount) throw notFound('That invitation');
}

async function assertAnotherOwner(db: Db, merchantId: string, userId: string) {
  const owners = await many<{ user_id: string }>(
    db,
    `SELECT user_id FROM merchant_members WHERE merchant_id = $1 AND role = 'owner' FOR UPDATE`,
    [merchantId],
  );
  if (owners.length === 1 && owners[0]!.user_id === userId) {
    throw conflict('last_owner', 'Make someone else an owner first');
  }
}

export async function changeRole(merchantId: string, userId: string, role: MerchantRole) {
  await tx(async (db) => {
    if (role !== 'owner') await assertAnotherOwner(db, merchantId, userId);
    const { rowCount } = await db.query(
      'UPDATE merchant_members SET role = $3 WHERE merchant_id = $1 AND user_id = $2',
      [merchantId, userId, role],
    );
    if (!rowCount) throw notFound('That person');
  });
}

export async function removeMember(merchantId: string, userId: string) {
  await tx(async (db) => {
    await assertAnotherOwner(db, merchantId, userId);
    const { rowCount } = await db.query(
      'DELETE FROM merchant_members WHERE merchant_id = $1 AND user_id = $2',
      [merchantId, userId],
    );
    if (!rowCount) throw notFound('That person');
  });
}

export const findMember = (merchantId: string, userId: string) =>
  one<{ role: MerchantRole }>(
    pool,
    'SELECT role FROM merchant_members WHERE merchant_id = $1 AND user_id = $2',
    [merchantId, userId],
  );
