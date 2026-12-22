import { config } from '../../lib/config.js';
import { one, type Db } from '../../lib/db.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { roadDistance, travelMinutes, type LatLng } from '../../lib/geo.js';
import { newId } from '../../lib/ids.js';
import type { Currency } from '../../lib/money.js';
import { addMinutes, businessDate, localMinutes, weekdayOf } from '../../lib/time.js';
import { checkAvailability, type Service } from '../calendar/service.js';
import { getMerchant } from '../merchants/service.js';
import { applyPromo, price, type PackageSize, type PriceLine } from '../pricing/engine.js';
import { activeSurcharges, currentRateCard, merchantDiscountBps } from '../pricing/service.js';
import { discountFor, normaliseCode, validatePromotion } from '../promotions/service.js';
import { defaultStore, getStore } from '../stores/service.js';
import { findZone } from '../zones/service.js';

export interface QuoteRow {
  id: string;
  merchant_id: string;
  store_id: string;
  city: string;
  service: Service;
  package_size: PackageSize;
  distance_m: number;
  currency: Currency;
  subtotal_minor: number;
  surcharge_minor: number;
  discount_minor: number;
  total_minor: number;
  lines: PriceLine[];
  rate_card_id: string;
  promo_code: string | null;
  dropoff_lat: number;
  dropoff_lng: number;
  expires_at: Date;
  used_at: Date | null;
  created_at: Date;
}

export interface QuoteInput {
  merchantId: string;
  storeId?: string;
  dropoff: LatLng;
  service: Service;
  size: PackageSize;
  codMinor?: number;
  promoCode?: string;
  scheduledFor?: Date | null;
}

/** Nothing further than this fits in one trip. */
const MAX_DISTANCE_M = 45_000;

export async function createQuote(db: Db, input: QuoteInput, now = new Date()): Promise<QuoteRow> {
  const merchant = await getMerchant(db, input.merchantId);
  const store = input.storeId
    ? await getStore(db, merchant.id, input.storeId)
    : await defaultStore(db, merchant.id);
  if (store.archived_at) throw conflict('store_archived', 'This store is archived');

  const [pickupZone, dropoffZone] = await Promise.all([
    findZone(db, store.city, store),
    findZone(db, store.city, input.dropoff),
  ]);
  if (!pickupZone || !dropoffZone) {
    throw badRequest('outside_service_area', 'We do not deliver to this address yet');
  }
  const distanceM = roadDistance(store, input.dropoff, store.city);
  if (distanceM > MAX_DISTANCE_M)
    throw badRequest('too_far', 'This is further than one trip can go');

  const when = input.scheduledFor ?? now;
  if (input.service === 'scheduled' && !input.scheduledFor) {
    throw badRequest('slot_needed', 'Choose a time for a scheduled delivery');
  }
  const availability = await checkAvailability(db, store.city, input.service, when, now);
  if (!availability.available) {
    const messages = {
      closed: 'We are closed at that time',
      past_cutoff: 'It is too late to book this service today',
      full: 'This service is fully booked for that day',
    };
    throw conflict(`service_${availability.reason}`, messages[availability.reason], {
      next_day: availability.nextDay,
    });
  }

  const card = await currentRateCard(db, store.city, input.service, now);
  let result = price({
    card,
    distanceM,
    size: input.size,
    surcharges: await activeSurcharges(db, store.city),
    zoneSlugs: [pickupZone.slug, dropoffZone.slug],
    localMinutes: localMinutes(when, store.city),
    weekday: weekdayOf(businessDate(when, store.city)),
    merchantDiscountBps: await merchantDiscountBps(db, merchant.id, card.id, now),
    codMinor: input.codMinor ?? 0,
  });
  if (input.promoCode) {
    const promo = await validatePromotion(db, {
      code: input.promoCode,
      merchantId: merchant.id,
      city: store.city,
      totalMinor: result.totalMinor,
      now,
    });
    result = applyPromo(result, promo.code, discountFor(promo, result.totalMinor));
  }

  return (await one<QuoteRow>(
    db,
    `INSERT INTO quotes (id, merchant_id, store_id, city, service, package_size, distance_m, currency,
                         subtotal_minor, surcharge_minor, discount_minor, total_minor, lines, rate_card_id,
                         promo_code, dropoff_lat, dropoff_lng, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
     RETURNING *`,
    [
      newId('quo'),
      merchant.id,
      store.id,
      store.city,
      input.service,
      input.size,
      distanceM,
      card.currency,
      result.subtotalMinor,
      result.surchargeMinor,
      result.discountMinor,
      result.totalMinor,
      JSON.stringify(result.lines),
      card.id,
      input.promoCode ? normaliseCode(input.promoCode) : null,
      input.dropoff.lat,
      input.dropoff.lng,
      addMinutes(now, config.QUOTE_TTL_MINUTES),
    ],
  ))!;
}

export async function getQuote(
  db: Db,
  merchantId: string,
  id: string,
  lock = false,
): Promise<QuoteRow> {
  const quote = await one<QuoteRow>(
    db,
    `SELECT * FROM quotes WHERE id = $1 AND merchant_id = $2 ${lock ? 'FOR UPDATE' : ''}`,
    [id, merchantId],
  );
  if (!quote) throw notFound('That quote');
  return quote;
}

export function assertUsable(quote: QuoteRow, now = new Date()) {
  if (quote.used_at) throw conflict('quote_used', 'This quote was already used for a delivery');
  if (quote.expires_at <= now)
    throw conflict('quote_expired', 'This price has expired. Get a new one');
}

export const promoDiscount = (quote: Pick<QuoteRow, 'lines'>) =>
  -quote.lines.filter((l) => l.kind === 'promo').reduce((sum, l) => sum + l.amount_minor, 0);

/** Pickup in about 12 minutes, then the ride, then a cushion for traffic. */
export function estimatedMinutes(distanceM: number): number {
  return 12 + travelMinutes(distanceM, 'motorbike', 1.2) + 8;
}
