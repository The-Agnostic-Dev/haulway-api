import type pg from 'pg';
import { many, one, tx, type Db } from '../../lib/db.js';
import { isUniqueViolation } from '../../lib/errors.js';
import { newId, randomString } from '../../lib/ids.js';
import type { Currency } from '../../lib/money.js';
import type { DomainEvent } from '../events/bus.js';
import { postJournal } from '../ledger/journal.js';
import { merchantMain, platform } from '../ledger/wallets.js';
import { getMerchant } from '../merchants/service.js';

/** Both shops get the reward after the new one's fifth delivered parcel. */
export const DELIVERIES_NEEDED = 5;
export const REWARD_MINOR: Record<Currency, number> = { NGN: 500_000, GHS: 6_000, KES: 85_000 };

export async function referralCode(db: Db, merchantId: string): Promise<string> {
  const existing = await one<{ code: string }>(
    db,
    'SELECT code FROM referral_codes WHERE merchant_id = $1',
    [merchantId],
  );
  if (existing) return existing.code;
  const merchant = await getMerchant(db, merchantId);
  const stem =
    merchant.slug
      .replace(/[^a-z]/g, '')
      .slice(0, 6)
      .toUpperCase() || 'SHOP';
  for (;;) {
    const code = `${stem}${randomString(4, '23456789')}`;
    try {
      await db.query('INSERT INTO referral_codes (code, merchant_id) VALUES ($1, $2)', [
        code,
        merchantId,
      ]);
      return code;
    } catch (error) {
      if (!isUniqueViolation(error, 'referral_codes_pkey')) throw error;
    }
  }
}

/** A wrong code never stops a sign-up. */
export async function attachReferral(db: Db, merchantId: string, code: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `INSERT INTO referrals (id, code, referred_id)
     SELECT $1, code, $2 FROM referral_codes WHERE code = $3 AND merchant_id <> $2
     ON CONFLICT (referred_id) DO NOTHING`,
    [newId('rfl'), merchantId, code.trim().toUpperCase()],
  );
  return rowCount === 1;
}

export async function onDelivered(event: DomainEvent) {
  await tx(async (db) => {
    const referral = await one<{
      id: string;
      code: string;
      rewarded_at: Date | null;
      status: string;
    }>(db, 'SELECT * FROM referrals WHERE referred_id = $1 FOR UPDATE', [event.merchantId]);
    if (!referral || referral.rewarded_at) return;
    const delivered = await one<{ count: number }>(
      db,
      `SELECT count(*)::int AS count FROM orders WHERE merchant_id = $1 AND status = 'delivered'`,
      [event.merchantId],
    );
    const count = delivered!.count;
    await db.query(
      `UPDATE referrals SET qualifying_deliveries = $2, status = CASE WHEN $2 >= $3 THEN 'rewarded' ELSE 'active' END,
              rewarded_at = CASE WHEN $2 >= $3 THEN now() END WHERE id = $1`,
      [referral.id, count, DELIVERIES_NEEDED],
    );
    if (count < DELIVERIES_NEEDED) return;
    const referrer = await one<{ merchant_id: string }>(
      db,
      'SELECT merchant_id FROM referral_codes WHERE code = $1',
      [referral.code],
    );
    await reward(db, referral.id, referrer!.merchant_id, 'referrer');
    await reward(db, referral.id, event.merchantId!, 'referred');
  });
}

async function reward(db: pg.PoolClient, referralId: string, merchantId: string, side: string) {
  const { currency } = await getMerchant(db, merchantId);
  const amount = REWARD_MINOR[currency];
  await postJournal(db, {
    kind: 'referral_reward',
    reference: `${referralId}:${side}`,
    description: 'Referral reward',
    movements: [
      { wallet: merchantMain(merchantId, currency), amountMinor: amount },
      { wallet: platform('promo', currency), amountMinor: -amount },
    ],
  });
}

export const listReferrals = (db: Db, merchantId: string) =>
  many(
    db,
    `SELECT r.id, m.name AS merchant_name, r.status, r.qualifying_deliveries, r.rewarded_at, r.created_at
       FROM referrals r JOIN referral_codes c ON c.code = r.code JOIN merchants m ON m.id = r.referred_id
      WHERE c.merchant_id = $1 ORDER BY r.created_at DESC`,
    [merchantId],
  );
