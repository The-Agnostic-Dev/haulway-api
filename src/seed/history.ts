import type pg from 'pg';
import type { CitySlug } from '../lib/cities.js';
import { many, one, pool, tx } from '../lib/db.js';
import { newId } from '../lib/ids.js';
import { atLocalTime, businessDate, shiftDay } from '../lib/time.js';
import { SYSTEM } from '../http/actor.js';
import { isWorkingDay, windowFor } from '../modules/calendar/service.js';
import { outstanding, remit } from '../modules/cod/service.js';
import { assignManually } from '../modules/dispatch/service.js';
import { canCarry } from '../modules/dispatch/scoring.js';
import { availableMinor, ensureWallet, merchantMain } from '../modules/ledger/wallets.js';
import type { MerchantRow } from '../modules/merchants/service.js';
import { cancelOrder } from '../modules/orders/cancel.js';
import { createOrder } from '../modules/orders/create.js';
import type { OrderRow } from '../modules/orders/types.js';
import { applyCharge } from '../modules/payments/service.js';
import type { PackageSize } from '../modules/pricing/engine.js';
import { createQuote } from '../modules/quotes/service.js';
import type { RiderProfile } from '../modules/riders/service.js';
import * as trip from '../modules/riders/trip.js';
import { SHOPS } from './people.js';
import type { Random } from './random.js';

export const HISTORY_DAYS = 40;

const RECIPIENTS: Record<
  CitySlug,
  { names: string[]; streets: string[]; around: { lat: number; lng: number }; phone: string }
> = {
  lagos: {
    names: [
      'Bola Adeyemi',
      'Chioma Okeke',
      'Femi Balogun',
      'Zainab Lawal',
      'Uche Nnadi',
      'Simi Oladipo',
      'Ada Obi',
      'Tosin Ade',
      'Rukayat Musa',
      'Dele Martins',
    ],
    streets: [
      'Herbert Macaulay Way, Yaba',
      'Bode Thomas Street, Surulere',
      'Opebi Road, Ikeja',
      'Admiralty Way, Lekki',
      'Adeola Odeku, Victoria Island',
      'Ikorodu Road, Maryland',
    ],
    around: { lat: 6.51, lng: 3.38 },
    phone: '+234805',
  },
  accra: {
    names: ['Ama Serwaa', 'Kojo Darko', 'Efua Quaye', 'Nii Lamptey', 'Abena Osei'],
    streets: ['Lagos Avenue, East Legon', 'Ring Road East, Osu', 'Spintex Road', 'Achimota Road'],
    around: { lat: 5.6, lng: -0.18 },
    phone: '+23320',
  },
  nairobi: {
    names: ['John Mwangi', 'Mercy Achieng', 'Kevin Kiptoo', 'Lucy Wambui', 'Ali Hassan'],
    streets: [
      'Ngong Road, Kilimani',
      'Moi Avenue, City Centre',
      'Waiyaki Way, Westlands',
      'Thika Road',
    ],
    around: { lat: -1.275, lng: 36.81 },
    phone: '+254722',
  },
};

/** Prices of goods in local money, minor units. */
const GOODS: Record<CitySlug, [number, number]> = {
  lagos: [500_000, 4_500_000],
  accra: [6_000, 50_000],
  nairobi: [80_000, 700_000],
};

type Outcome = 'delivered' | 'returned' | 'cancelled';

interface Times {
  booked: Date;
  assigned: Date;
  arrivedPickup: Date;
  pickedUp: Date;
  arrivedDropoff: Date;
  done: Date;
}

const minutesAfter = (at: Date, minutes: number) => new Date(at.getTime() + minutes * 60_000);

export function parcel(shop: (typeof SHOPS)[number], random: Random) {
  const area = RECIPIENTS[shop.city];
  const i = random.int(0, area.names.length - 1);
  const [low, high] = GOODS[shop.city];
  const goods = Math.round(random.between(low, high) / 10_000) * 10_000 || low;
  const spread = 0.045;
  return {
    recipientName: area.names[i]!,
    recipientPhone: `${area.phone}${String(1_000_000 + i * 7_919).slice(0, shop.city === 'nairobi' ? 6 : 7)}`,
    dropoffAddress: `${random.int(1, 120)} ${random.pick(area.streets)}`,
    dropoff: {
      lat: area.around.lat + random.between(-spread, spread),
      lng: area.around.lng + random.between(-spread, spread),
    },
    size: (random.chance(0.75) ? 'small' : random.chance(0.7) ? 'medium' : 'large') as PackageSize,
    codMinor: random.chance(shop.codShare) ? goods : 0,
    declaredValueMinor: random.chance(0.2) ? goods : 0,
    merchantReference: `SO-${random.int(1000, 9999)}`,
  };
}

export type Parcel = ReturnType<typeof parcel>;

/** Prices the parcel as of `at`, then books it. The quote would have expired, so it is kept open. */
export async function book(
  merchant: MerchantRow,
  storeId: string,
  p: Parcel,
  at: Date,
): Promise<OrderRow> {
  const quote = await createQuote(
    pool,
    {
      merchantId: merchant.id,
      storeId,
      dropoff: p.dropoff,
      service: 'standard',
      size: p.size,
      codMinor: p.codMinor,
    },
    at,
  );
  await pool.query(`UPDATE quotes SET expires_at = now() + interval '1 hour' WHERE id = $1`, [
    quote.id,
  ]);
  const { order } = await createOrder(
    {
      merchantId: merchant.id,
      quoteId: quote.id,
      recipientName: p.recipientName,
      recipientPhone: p.recipientPhone,
      dropoffAddress: p.dropoffAddress,
      dropoff: p.dropoff,
      packageSize: p.size,
      service: 'standard',
      codMinor: p.codMinor,
      declaredValueMinor: p.declaredValueMinor,
      merchantReference: p.merchantReference,
    },
    { type: 'merchant', id: null },
    null,
  );
  await pool.query(`UPDATE quotes SET expires_at = $2, created_at = $3 WHERE id = $1`, [
    quote.id,
    minutesAfter(at, 15),
    at,
  ]);
  return order;
}

export const proofFor = (order: OrderRow) => ({
  kind: 'code' as const,
  code: order.delivery_code!,
  receivedBy: order.recipient_name,
  codCollectedMinor: order.cod_minor || null,
});

async function carry(order: OrderRow, rider: RiderProfile, outcome: Outcome, waited: number) {
  await assignManually(order.id, rider.id, SYSTEM);
  if (outcome === 'cancelled') {
    await cancelOrder(
      order.id,
      { type: 'merchant', id: null },
      { reason: 'Customer changed their mind' },
    );
    return;
  }
  await trip.arriveAtPickup(order.id, rider.id);
  await pool.query(
    'UPDATE orders SET arrived_pickup_at = now() - make_interval(mins => $2) WHERE id = $1',
    [order.id, waited],
  );
  await trip.pickUp(order.id, rider.id);
  await trip.startTransit(order.id, rider.id);
  await trip.arriveAtDropoff(order.id, rider.id);
  if (outcome === 'returned') {
    await trip.failAttempt(order.id, rider.id, { reason: 'refused' });
    await trip.completeReturn(order.id, rider.id, 'Shop counter');
  } else {
    await trip.deliver(order.id, rider.id, proofFor(order));
  }
}

/** The services stamp everything with the current time. Move one finished order back to its day. */
async function moveBack(order: OrderRow, t: Times, outcome: Outcome) {
  const day = businessDate(t.done, order.city);
  await tx(async (db) => {
    await db.query(
      `UPDATE orders SET created_at = $2, confirmed_at = $2, updated_at = $7,
              promised_at = $2::timestamptz + (promised_at - created_at),
              assigned_at = CASE WHEN assigned_at IS NOT NULL THEN $3::timestamptz END,
              arrived_pickup_at = CASE WHEN arrived_pickup_at IS NOT NULL THEN $4::timestamptz END,
              picked_up_at = CASE WHEN picked_up_at IS NOT NULL THEN $5::timestamptz END,
              arrived_dropoff_at = CASE WHEN arrived_dropoff_at IS NOT NULL THEN $6::timestamptz END,
              delivered_at = CASE WHEN delivered_at IS NOT NULL THEN $7::timestamptz END,
              returned_at = CASE WHEN returned_at IS NOT NULL THEN $7::timestamptz END,
              cancelled_at = CASE WHEN cancelled_at IS NOT NULL THEN $7::timestamptz END
        WHERE id = $1`,
      [order.id, t.booked, t.assigned, t.arrivedPickup, t.pickedUp, t.arrivedDropoff, t.done],
    );
    const at: Record<string, Date> = {
      assigned: t.assigned,
      arrived_pickup: t.arrivedPickup,
      picked_up: t.pickedUp,
      in_transit: minutesAfter(t.pickedUp, 1),
      arrived_dropoff: t.arrivedDropoff,
      failed_attempt: minutesAfter(t.arrivedDropoff, 6),
      returning: minutesAfter(t.arrivedDropoff, 6),
      delivered: t.done,
      returned: t.done,
      cancelled: t.done,
    };
    await db.query('UPDATE order_events SET created_at = $2 WHERE order_id = $1', [
      order.id,
      t.booked,
    ]);
    for (const [state, when] of Object.entries(at)) {
      await db.query(
        'UPDATE order_events SET created_at = $3 WHERE order_id = $1 AND to_state = $2',
        [order.id, state, when],
      );
    }
    const charged = outcome === 'cancelled' ? t.done : t.pickedUp;
    await db.query(
      `UPDATE ledger_journals SET created_at = CASE WHEN kind IN ('delivery_fee', 'waiting_fee') THEN $2::timestamptz ELSE $3 END
        WHERE order_id = $1`,
      [order.id, charged, t.done],
    );
    await db.query(
      `UPDATE ledger_entries e SET created_at = j.created_at FROM ledger_journals j WHERE j.id = e.journal_id AND j.order_id = $1`,
      [order.id],
    );
    for (const table of ['delivery_attempts', 'delivery_proofs']) {
      await db.query(`UPDATE ${table} SET created_at = $2 WHERE order_id = $1`, [order.id, t.done]);
    }
    await db.query('UPDATE cod_collections SET collected_at = $2 WHERE order_id = $1', [
      order.id,
      t.done,
    ]);
    for (const table of ['rider_earnings', 'settlement_lines']) {
      await db.query(
        `UPDATE ${table} SET created_at = $2, business_date = $3 WHERE order_id = $1`,
        [order.id, t.done, day],
      );
    }
    await db.query(
      'UPDATE customers SET last_order_at = $2, created_at = LEAST(created_at, $2) WHERE id = $1',
      [order.customer_id, t.booked],
    );
  });
}

async function topUp(merchant: MerchantRow, amountMinor: number, at: Date) {
  const id = newId('pay');
  const provider = merchant.currency === 'NGN' ? 'paylink' : 'mobicash';
  await pool.query(
    `INSERT INTO payments (id, merchant_id, purpose, provider, provider_ref, currency, amount_minor)
     VALUES ($1, $2, 'topup', $3, $4, $5, $6)`,
    [id, merchant.id, provider, `seed_${id}`, merchant.currency, amountMinor],
  );
  await applyCharge(provider, {
    providerRef: `seed_${id}`,
    reference: id,
    status: 'succeeded',
    amountMinor,
    feeMinor: Math.round(amountMinor * 0.015),
    currency: merchant.currency,
    failureReason: null,
  });
  await pool.query(
    'UPDATE payments SET created_at = $2, updated_at = $2, paid_at = $2 WHERE id = $1',
    [id, at],
  );
  const journal = await one<{ id: string }>(
    pool,
    `UPDATE ledger_journals SET created_at = $2 WHERE kind = 'topup' AND reference = $1 RETURNING id`,
    [id, at],
  );
  await pool.query('UPDATE ledger_entries SET created_at = $2 WHERE journal_id = $1', [
    journal!.id,
    at,
  ]);
}

async function spendable(merchant: MerchantRow): Promise<number> {
  return availableMinor(await ensureWallet(pool, merchantMain(merchant.id, merchant.currency)));
}

async function handInCash(riders: RiderProfile[], day: string, receivedBy: string, random: Random) {
  for (const rider of riders) {
    const held = await outstanding(pool, rider.id);
    if (held.length === 0) continue;
    const at = atLocalTime(day, '20:30', rider.city);
    const total = held.reduce((sum, c) => sum + c.collected_minor, 0);
    const short = random.chance(0.04)
      ? Math.min(total, held[0]!.currency === 'NGN' ? 50_000 : 1_000)
      : 0;
    const done = await tx((db: pg.PoolClient) =>
      remit(db, {
        riderId: rider.id,
        collectionIds: held.map((c) => c.id),
        receivedMinor: total - short,
        method: random.chance(0.7) ? 'hub_cash' : 'bank_transfer',
        receivedBy,
      }),
    );
    const ids = held.map((c) => c.order_id);
    await pool.query('UPDATE cod_remittances SET created_at = $2 WHERE id = $1', [done.id, at]);
    await pool.query('UPDATE cod_collections SET remitted_at = $2 WHERE remittance_id = $1', [
      done.id,
      at,
    ]);
    await pool.query(
      `UPDATE settlement_lines SET created_at = $2, business_date = $3 WHERE order_id = ANY($1) AND kind IN ('cod', 'cod_shortage')`,
      [ids, at, day],
    );
    await pool.query(
      `WITH j AS (UPDATE ledger_journals SET created_at = $2 WHERE kind = 'cod_remitted' AND reference = $1 RETURNING id)
       UPDATE ledger_entries SET created_at = $2 WHERE journal_id IN (SELECT id FROM j)`,
      [done.id, at],
    );
  }
}

const TOPUP: Record<CitySlug, number> = { lagos: 5_000_000, accra: 70_000, nairobi: 800_000 };

export async function seedHistory(
  random: Random,
  now: Date,
  merchants: Map<string, MerchantRow>,
  riders: RiderProfile[],
  financeId: string,
) {
  let count = 0;
  for (let ago = HISTORY_DAYS; ago >= 1; ago--) {
    const day = shiftDay(businessDate(now, 'lagos'), -ago);
    for (const shop of SHOPS) {
      const merchant = merchants.get(shop.key)!;
      const full = TOPUP[shop.city] * shop.perDay;
      if (merchant.billing_mode === 'prepaid' && (await spendable(merchant)) < full / 3) {
        await topUp(merchant, full, atLocalTime(day, '07:40', shop.city));
      }
      if (!(await windowFor(pool, shop.city, 'standard', day))) continue;
      const stores = await many<{ id: string }>(
        pool,
        'SELECT id FROM stores WHERE merchant_id = $1 ORDER BY id',
        [merchant.id],
      );
      const slots = Array.from({ length: Math.max(0, shop.perDay + random.int(-1, 1)) }, () =>
        random.int(9 * 60 + 5, 18 * 60),
      );
      for (const minute of slots.sort((a, b) => a - b)) {
        const booked = atLocalTime(
          day,
          `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`,
          shop.city,
        );
        await onePastOrder({
          random,
          shop,
          merchant,
          storeId: random.pick(stores).id,
          booked,
          riders,
        });
        count += 1;
      }
    }
    // The last evening's cash is still with the riders.
    if (ago > 1 && (await isWorkingDay(pool, 'lagos', day)))
      await handInCash(riders, day, financeId, random);
  }
  return count;
}

async function onePastOrder(input: {
  random: Random;
  shop: (typeof SHOPS)[number];
  merchant: MerchantRow;
  storeId: string;
  booked: Date;
  riders: RiderProfile[];
}) {
  const { random, shop, merchant, booked } = input;
  const p = parcel(shop, random);
  const order = await book(merchant, input.storeId, p, booked);
  const rider = random.pick(
    input.riders.filter((r) => r.city === shop.city && canCarry(r.vehicle_type, p.size)),
  );
  const roll = random.next();
  const outcome: Outcome = roll < 0.9 ? 'delivered' : roll < 0.95 ? 'returned' : 'cancelled';
  const waited = random.chance(0.12) ? random.int(11, 22) : random.int(2, 9);
  await carry(order, rider, outcome, waited);
  const ride = Math.max(6, Math.round(order.distance_m / 330)) + random.int(-3, 14);
  const assigned = minutesAfter(booked, random.int(1, 7));
  const arrivedPickup = minutesAfter(assigned, random.int(4, 11));
  const pickedUp = minutesAfter(arrivedPickup, waited);
  const arrivedDropoff = minutesAfter(pickedUp, ride);
  const done =
    outcome === 'cancelled'
      ? minutesAfter(assigned, 3)
      : minutesAfter(arrivedDropoff, outcome === 'returned' ? 45 : 3);
  await moveBack(
    order,
    { booked, assigned, arrivedPickup, pickedUp, arrivedDropoff, done },
    outcome,
  );
}
