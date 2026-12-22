import { many, one, type Db } from '../../lib/db.js';
import { conflict, isUniqueViolation, notFound, unprocessable } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { percentOf } from '../../lib/money.js';

export interface PromotionRow {
  id: string;
  code: string;
  description: string;
  city: string | null;
  percent_bps: number;
  amount_minor: number;
  max_discount_minor: number | null;
  min_total_minor: number;
  max_redemptions: number | null;
  per_merchant_limit: number;
  first_order_only: boolean;
  starts_at: Date;
  ends_at: Date | null;
  is_active: boolean;
  created_at: Date;
}

export const normaliseCode = (code: string) => code.trim().toUpperCase();

export function discountFor(
  promo: Pick<PromotionRow, 'percent_bps' | 'amount_minor' | 'max_discount_minor'>,
  totalMinor: number,
): number {
  const raw = promo.amount_minor + percentOf(totalMinor, promo.percent_bps);
  return Math.min(raw, promo.max_discount_minor ?? raw, totalMinor);
}

const refuse = (code: string, message: string) => unprocessable(`promo_${code}`, message);

/** Checks every rule and returns the promotion. With `lock` the counts cannot change under us. */
export async function validatePromotion(
  db: Db,
  input: {
    code: string;
    merchantId: string;
    city: string;
    totalMinor: number;
    now?: Date;
    lock?: boolean;
  },
): Promise<PromotionRow> {
  const now = input.now ?? new Date();
  const promo = await one<PromotionRow>(
    db,
    `SELECT * FROM promotions WHERE code = $1 ${input.lock ? 'FOR UPDATE' : ''}`,
    [normaliseCode(input.code)],
  );
  if (!promo || !promo.is_active) throw refuse('unknown', 'We do not know this code');
  if (promo.starts_at > now) throw refuse('not_started', 'This code is not active yet');
  if (promo.ends_at && promo.ends_at <= now) throw refuse('expired', 'This code has expired');
  if (promo.city && promo.city !== input.city) {
    throw refuse('wrong_city', 'This code is for another city');
  }
  if (input.totalMinor < promo.min_total_minor) {
    throw refuse('below_minimum', 'This delivery is below the minimum for the code');
  }
  const used = await one<{ total: number; mine: number }>(
    db,
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE merchant_id = $2)::int AS mine
       FROM promotion_redemptions WHERE promotion_id = $1 AND released_at IS NULL`,
    [promo.id, input.merchantId],
  );
  if (promo.max_redemptions !== null && used!.total >= promo.max_redemptions) {
    throw refuse('used_up', 'This code has been used up');
  }
  if (used!.mine >= promo.per_merchant_limit) {
    throw refuse('already_used', 'You have already used this code');
  }
  if (promo.first_order_only) {
    const earlier = await one(
      db,
      `SELECT 1 FROM orders WHERE merchant_id = $1 AND status NOT IN ('draft', 'quoted') LIMIT 1`,
      [input.merchantId],
    );
    if (earlier) throw refuse('first_order_only', 'This code is only for a first delivery');
  }
  return promo;
}

export async function redeemPromotion(
  db: Db,
  input: { promotionId: string; merchantId: string; orderId: string; discountMinor: number },
) {
  await db.query(
    `INSERT INTO promotion_redemptions (id, promotion_id, merchant_id, order_id, discount_minor)
     VALUES ($1, $2, $3, $4, $5)`,
    [newId('red'), input.promotionId, input.merchantId, input.orderId, input.discountMinor],
  );
}

/** A cancelled delivery gives the code back. */
export async function releaseRedemption(db: Db, orderId: string) {
  await db.query(
    'UPDATE promotion_redemptions SET released_at = now() WHERE order_id = $1 AND released_at IS NULL',
    [orderId],
  );
}

export type PromotionInput = Omit<PromotionRow, 'id' | 'created_at' | 'is_active'>;

export async function createPromotion(db: Db, input: PromotionInput): Promise<PromotionRow> {
  try {
    return (await one<PromotionRow>(
      db,
      `INSERT INTO promotions (id, code, description, city, percent_bps, amount_minor, max_discount_minor,
                               min_total_minor, max_redemptions, per_merchant_limit, first_order_only,
                               starts_at, ends_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
      [
        newId('prm'),
        normaliseCode(input.code),
        input.description,
        input.city,
        input.percent_bps,
        input.amount_minor,
        input.max_discount_minor,
        input.min_total_minor,
        input.max_redemptions,
        input.per_merchant_limit,
        input.first_order_only,
        input.starts_at,
        input.ends_at,
      ],
    ))!;
  } catch (error) {
    if (isUniqueViolation(error))
      throw conflict('code_exists', 'There is already a code like this');
    throw error;
  }
}

export const listPromotions = (db: Db) =>
  many<PromotionRow & { redemptions: number; discount_given_minor: number }>(
    db,
    `SELECT p.*, count(r.id) FILTER (WHERE r.released_at IS NULL)::int AS redemptions,
            COALESCE(sum(r.discount_minor) FILTER (WHERE r.released_at IS NULL), 0)::bigint AS discount_given_minor
       FROM promotions p LEFT JOIN promotion_redemptions r ON r.promotion_id = p.id
      GROUP BY p.id ORDER BY p.is_active DESC, p.created_at DESC`,
  );

export async function setPromotionActive(
  db: Db,
  id: string,
  active: boolean,
): Promise<PromotionRow> {
  const row = await one<PromotionRow>(
    db,
    'UPDATE promotions SET is_active = $2 WHERE id = $1 RETURNING *',
    [id, active],
  );
  if (!row) throw notFound('That code');
  return row;
}
