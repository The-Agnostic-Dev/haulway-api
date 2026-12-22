import { many, one, type Db } from '../../lib/db.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import type { RateCard, Surcharge } from './engine.js';

export interface RateCardRow extends RateCard {
  valid_from: Date;
  valid_to: Date | null;
  created_at: Date;
}

export async function currentRateCard(
  db: Db,
  city: string,
  service: string,
  at = new Date(),
): Promise<RateCardRow> {
  const card = await one<RateCardRow>(
    db,
    `SELECT * FROM rate_cards WHERE city = $1 AND service = $2 AND valid_from <= $3
        AND (valid_to IS NULL OR valid_to > $3)
      ORDER BY valid_from DESC LIMIT 1`,
    [city, service, at],
  );
  if (!card) throw badRequest('service_unavailable', 'This service is not offered in your city');
  return card;
}

export async function merchantDiscountBps(
  db: Db,
  merchantId: string,
  rateCardId: string,
  at = new Date(),
) {
  const row = await one<{ discount_bps: number }>(
    db,
    `SELECT discount_bps FROM merchant_rate_overrides
      WHERE merchant_id = $1 AND rate_card_id = $2 AND (valid_until IS NULL OR valid_until > $3)`,
    [merchantId, rateCardId, at],
  );
  return row?.discount_bps ?? 0;
}

export const activeSurcharges = (db: Db, city: string) =>
  many<Surcharge>(db, 'SELECT * FROM surcharges WHERE city = $1 AND is_active ORDER BY label', [
    city,
  ]);

export const listRateCards = (db: Db, city?: string) =>
  many<RateCardRow>(
    db,
    `SELECT * FROM rate_cards WHERE ($1::text IS NULL OR city = $1)
      ORDER BY city, service, valid_from DESC`,
    [city ?? null],
  );

export type RateCardInput = Omit<RateCard, 'id'> & { valid_from: Date };

/** Prices are never edited: a new card starts and the previous one ends at that moment. */
export async function publishRateCard(db: Db, input: RateCardInput): Promise<RateCardRow> {
  const previous = await one<RateCardRow>(
    db,
    `SELECT * FROM rate_cards WHERE city = $1 AND service = $2 AND valid_to IS NULL
      ORDER BY valid_from DESC LIMIT 1 FOR UPDATE`,
    [input.city, input.service],
  );
  if (previous && previous.valid_from >= input.valid_from) {
    throw badRequest('overlapping_rate_card', 'A later rate card already exists for this service');
  }
  if (previous) {
    await db.query('UPDATE rate_cards SET valid_to = $2 WHERE id = $1', [
      previous.id,
      input.valid_from,
    ]);
  }
  const card = await one<RateCardRow>(
    db,
    `INSERT INTO rate_cards (id, city, name, currency, service, base_minor, per_km_minor, included_km,
                             minimum_minor, size_multipliers, valid_from)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
    [
      newId('rate'),
      input.city,
      input.name,
      input.currency,
      input.service,
      input.base_minor,
      input.per_km_minor,
      input.included_km,
      input.minimum_minor,
      JSON.stringify(input.size_multipliers),
      input.valid_from,
    ],
  );
  if (previous) {
    // Negotiated discounts follow the service, not one version of its prices.
    await db.query(
      `INSERT INTO merchant_rate_overrides (merchant_id, rate_card_id, discount_bps, valid_until)
       SELECT merchant_id, $2, discount_bps, valid_until FROM merchant_rate_overrides
        WHERE rate_card_id = $1 AND (valid_until IS NULL OR valid_until > $3)`,
      [previous.id, card!.id, input.valid_from],
    );
  }
  return card!;
}

export async function setMerchantDiscount(
  db: Db,
  input: { merchantId: string; rateCardId: string; discountBps: number; validUntil: Date | null },
) {
  if (!(await one(db, 'SELECT 1 FROM rate_cards WHERE id = $1', [input.rateCardId]))) {
    throw notFound('That rate card');
  }
  await db.query(
    `INSERT INTO merchant_rate_overrides (merchant_id, rate_card_id, discount_bps, valid_until)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (merchant_id, rate_card_id)
     DO UPDATE SET discount_bps = excluded.discount_bps, valid_until = excluded.valid_until`,
    [input.merchantId, input.rateCardId, input.discountBps, input.validUntil],
  );
}

export async function setSurchargeActive(db: Db, id: string, active: boolean) {
  const row = await one<Surcharge & { is_active: boolean; city: string }>(
    db,
    'UPDATE surcharges SET is_active = $2 WHERE id = $1 RETURNING *',
    [id, active],
  );
  if (!row) throw notFound('That surcharge');
  return row;
}
