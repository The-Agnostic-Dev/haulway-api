import { config } from '../../lib/config.js';
import { cityOf, type CitySlug } from '../../lib/cities.js';
import { hashPassword, verifyPassword } from '../../lib/crypto.js';
import { one, pool, tx, type Db } from '../../lib/db.js';
import {
  AppError,
  badRequest,
  conflict,
  isUniqueViolation,
  unauthorized,
} from '../../lib/errors.js';
import { newId, newToken, sha256 } from '../../lib/ids.js';
import { normalisePhone } from '../../lib/phone.js';
import { createMerchant } from '../merchants/service.js';
import { sendNotification } from '../notifications/service.js';
import { attachReferral } from '../referrals/service.js';
import { createSession, revokeAllSessions, type UserRow } from './sessions.js';

export const findUserByEmail = (db: Db, email: string) =>
  one<UserRow>(db, 'SELECT * FROM users WHERE lower(email) = lower($1)', [email]);

export async function createUser(
  db: Db,
  input: {
    email: string;
    phone?: string | null;
    fullName: string;
    password: string;
    role?: string;
  },
): Promise<UserRow> {
  try {
    const user = await one<UserRow>(
      db,
      `INSERT INTO users (id, email, phone, full_name, password_hash, role)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [
        newId('usr'),
        input.email.toLowerCase(),
        input.phone ?? null,
        input.fullName,
        await hashPassword(input.password),
        input.role ?? 'merchant',
      ],
    );
    return user!;
  } catch (error) {
    if (isUniqueViolation(error, 'users_email_key')) {
      throw conflict('email_taken', 'There is already an account with this email');
    }
    throw error;
  }
}

export async function signIn(
  input: { email: string; password: string },
  meta: { userAgent?: string; ip?: string },
) {
  const user = await findUserByEmail(pool, input.email);
  if (!user || !(await verifyPassword(input.password, user.password_hash))) {
    throw unauthorized('That email and password do not match');
  }
  if (user.status !== 'active') {
    throw new AppError(403, 'account_suspended', 'This account is suspended. Contact support');
  }
  await pool.query('UPDATE users SET last_login_at = now() WHERE id = $1', [user.id]);
  return { user, session: await createSession(pool, user.id, meta) };
}

export async function signUpMerchant(input: {
  full_name: string;
  email: string;
  phone: string;
  password: string;
  business_name: string;
  city: CitySlug;
  referral_code?: string;
}) {
  const phone = normalisePhone(input.phone, input.city);
  if (!phone) {
    throw badRequest('invalid_phone', `Enter a mobile number in ${cityOf(input.city).name}`);
  }
  return tx(async (db) => {
    const user = await createUser(db, {
      email: input.email,
      phone,
      fullName: input.full_name,
      password: input.password,
    });
    const merchant = await createMerchant(db, {
      name: input.business_name,
      contactEmail: user.email,
      contactPhone: phone,
      city: input.city,
      ownerId: user.id,
    });
    if (input.referral_code) await attachReferral(db, merchant.id, input.referral_code);
    const session = await createSession(db, user.id);
    return { user, merchant, session };
  });
}

/** Always answers the same way, so the form does not reveal who has an account. */
export async function requestPasswordReset(email: string) {
  const user = await findUserByEmail(pool, email);
  if (!user || user.status !== 'active') return;
  const token = newToken();
  await tx(async (db) => {
    await db.query(
      'UPDATE password_resets SET used_at = now() WHERE user_id = $1 AND used_at IS NULL',
      [user.id],
    );
    const id = newId('pwr');
    await db.query(
      `INSERT INTO password_resets (id, user_id, token_hash, expires_at)
       VALUES ($1, $2, $3, now() + make_interval(mins => $4))`,
      [id, user.id, sha256(token), config.PASSWORD_RESET_TTL_MINUTES],
    );
    await sendNotification(db, {
      channel: 'email',
      template: 'password_reset',
      recipient: user.email,
      userId: user.id,
      dedupeKey: `password_reset:${id}`,
      data: {
        name: user.full_name,
        link: `${config.PUBLIC_WEB_URL}/reset-password?token=${token}`,
        minutes: config.PASSWORD_RESET_TTL_MINUTES,
      },
    });
  });
}

export async function resetPassword(token: string, password: string) {
  await tx(async (db) => {
    const reset = await one<{ id: string; user_id: string }>(
      db,
      `UPDATE password_resets SET used_at = now()
        WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING id, user_id`,
      [sha256(token)],
    );
    if (!reset) throw badRequest('invalid_reset_token', 'This link has expired. Ask for a new one');
    await setPassword(db, reset.user_id, password);
    await revokeAllSessions(db, reset.user_id);
  });
}

export async function changePassword(userId: string, current: string, next: string) {
  const user = await one<UserRow>(pool, 'SELECT * FROM users WHERE id = $1', [userId]);
  if (!user || !(await verifyPassword(current, user.password_hash))) {
    throw badRequest('wrong_password', 'Your current password is not right');
  }
  await setPassword(pool, userId, next);
}

async function setPassword(db: Db, userId: string, password: string) {
  await db.query('UPDATE users SET password_hash = $2, updated_at = now() WHERE id = $1', [
    userId,
    await hashPassword(password),
  ]);
}
