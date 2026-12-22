import { many, one, pool, tx } from '../lib/db.js';
import { newId } from '../lib/ids.js';
import { businessDate, shiftDay } from '../lib/time.js';
import { SYSTEM } from '../http/actor.js';
import { isWorkingDay } from '../modules/calendar/service.js';
import { submitClaim } from '../modules/claims/service.js';
import { reportIncident } from '../modules/incidents/service.js';
import { issueInvoice, recordInvoicePayment } from '../modules/invoices/service.js';
import type { MerchantRow } from '../modules/merchants/service.js';
import type { OrderRow } from '../modules/orders/types.js';
import { applyPayoutEvent } from '../modules/payouts/events.js';
import { assignManually } from '../modules/dispatch/service.js';
import { refreshRating } from '../modules/ratings/service.js';
import * as trip from '../modules/riders/trip.js';
import type { RiderProfile } from '../modules/riders/service.js';
import { claimLines } from '../modules/settlements/internal.js';
import { openTicket, reply } from '../modules/support/service.js';
import { book, parcel } from './history.js';
import { SHOPS } from './people.js';
import type { Random } from './random.js';

const COMMENTS = [
  'Very polite',
  'Came early, thank you',
  'Called me before arriving',
  'Took a long time',
  'Parcel was wet',
];

export async function seedRatings(random: Random, riders: RiderProfile[]) {
  const orders = await many<OrderRow>(
    pool,
    `SELECT * FROM orders WHERE status = 'delivered' ORDER BY created_at, id`,
  );
  for (const order of orders) {
    if (!random.chance(0.35)) continue;
    const stars = random.chance(0.8) ? 5 : random.int(2, 4);
    await pool.query(
      `INSERT INTO ratings (id, order_id, rider_id, stars, tags, comment, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        newId('rat'),
        order.id,
        order.rider_id,
        stars,
        stars >= 4 ? ['on_time'] : ['late'],
        random.chance(0.3)
          ? random.pick(stars >= 4 ? COMMENTS.slice(0, 3) : COMMENTS.slice(3))
          : null,
        new Date(order.delivered_at!.getTime() + 30 * 60_000),
      ],
    );
  }
  for (const rider of riders) await refreshRating(pool, rider.id);
}

/** Pays every line older than three working days, one payout per payee and day, as the payouts service would. */
export async function seedPayouts(now: Date) {
  let cutoff = businessDate(now, 'lagos');
  for (let left = 3; left > 0;) {
    cutoff = shiftDay(cutoff, -1);
    if (await isWorkingDay(pool, 'lagos', cutoff)) left -= 1;
  }
  const groups = await many<{
    payee_type: 'merchant' | 'rider';
    payee_id: string;
    currency: 'NGN' | 'GHS' | 'KES';
    day: string;
    ids: string[];
    total: number;
  }>(
    pool,
    `SELECT payee_type, payee_id, currency, to_char(date_trunc('week', business_date) + interval '6 days', 'YYYY-MM-DD') AS day,
            array_agg(id ORDER BY id) AS ids, sum(amount_minor)::bigint AS total
       FROM settlement_lines WHERE status = 'open' AND business_date <= $1
      GROUP BY 1, 2, 3, 4 HAVING sum(amount_minor) > 0 ORDER BY 4, 1, 2`,
    [cutoff],
  );
  for (const group of groups) {
    const account = await one<{ bank_name: string; account_number: string }>(
      pool,
      `SELECT bank_name, account_number FROM bank_accounts WHERE owner_type = $1 AND owner_id = $2 AND is_primary`,
      [group.payee_type, group.payee_id],
    );
    const id = newId('pyt');
    const day = group.day > cutoff ? cutoff : group.day;
    const paidAt = new Date(`${day}T10:15:00Z`);
    await claimLines(id, group.ids);
    await applyPayoutEvent({
      event_id: `seed_${id}`,
      sequence: 3,
      payout: {
        id,
        payee_type: group.payee_type,
        payee_id: group.payee_id,
        currency: group.currency,
        gross_minor: group.total,
        fee_minor: 0,
        net_minor: group.total,
        status: 'paid',
        provider: group.currency === 'NGN' ? 'kudabridge' : 'stanline',
        provider_ref: `SEED-${id.slice(-8).toUpperCase()}`,
        bank_name: account?.bank_name ?? null,
        account_last4: account?.account_number.slice(-4) ?? null,
        failure_reason: null,
        business_date: day,
        paid_at: paidAt,
      },
    });
    await pool.query('UPDATE payouts SET created_at = $2, updated_at = $2 WHERE id = $1', [
      id,
      paidAt,
    ]);
    await pool.query(
      'UPDATE settlement_lines SET claimed_at = $2, settled_at = $2 WHERE payout_id = $1',
      [id, paidAt],
    );
    await pool.query(
      `WITH j AS (UPDATE ledger_journals SET created_at = $2 WHERE kind = 'payout' AND reference = $1 RETURNING id)
       UPDATE ledger_entries SET created_at = $2 WHERE journal_id IN (SELECT id FROM j)`,
      [id, paidAt],
    );
  }
  return groups.length;
}

export async function seedInvoices(merchant: MerchantRow, now: Date, financeId: string) {
  const end = shiftDay(`${businessDate(now, merchant.city).slice(0, 7)}-01`, -1);
  const invoice = await issueInvoice(merchant.id, { start: `${end.slice(0, 7)}-01`, end });
  if (!invoice) return;
  await recordInvoicePayment(invoice.id, {
    amountMinor: Math.floor(invoice.total_minor / 2),
    reference: 'TRF-20931',
    by: financeId,
  });
}

/** Today: a few deliveries in every stage, so that all screens have something live. */
export async function seedToday(
  random: Random,
  merchants: Map<string, MerchantRow>,
  riders: RiderProfile[],
  at: Date,
) {
  const stages = [
    'confirmed',
    'searching',
    'assigned',
    'arrived_pickup',
    'in_transit',
    'arrived_dropoff',
    'failed_attempt',
  ];
  let i = 0;
  for (const stage of stages) {
    const shop = SHOPS[i++ % SHOPS.length]!;
    const merchant = merchants.get(shop.key)!;
    const store = await one<{ id: string }>(
      pool,
      'SELECT id FROM stores WHERE merchant_id = $1 AND is_default',
      [merchant.id],
    );
    const p = { ...parcel(shop, random), size: 'small' as const, codMinor: 0 };
    const order = await book(merchant, store!.id, p, at);
    const minutes = 5 + i * 6;
    if (stage === 'searching') {
      await pool.query(`UPDATE orders SET status = 'searching' WHERE id = $1`, [order.id]);
    } else if (stage !== 'confirmed') {
      const free = riders.filter((r) => r.city === shop.city && r.vehicle_type === 'motorbike');
      const rider = free[i % free.length]!;
      await assignManually(order.id, rider.id, SYSTEM);
      if (stage !== 'assigned') await trip.arriveAtPickup(order.id, rider.id);
      if (['in_transit', 'arrived_dropoff', 'failed_attempt'].includes(stage)) {
        await trip.pickUp(order.id, rider.id);
        await trip.startTransit(order.id, rider.id);
      }
      if (['arrived_dropoff', 'failed_attempt'].includes(stage))
        await trip.arriveAtDropoff(order.id, rider.id);
      if (stage === 'failed_attempt')
        await trip.failAttempt(order.id, rider.id, { reason: 'no_answer', note: 'Called twice' });
    }
    await pool.query(
      `UPDATE orders SET created_at = created_at - make_interval(mins => $2), confirmed_at = confirmed_at - make_interval(mins => $2),
              promised_at = promised_at - make_interval(mins => $2) WHERE id = $1`,
      [order.id, minutes],
    );
    await pool.query(
      `UPDATE order_events SET created_at = created_at - make_interval(mins => $2) WHERE order_id = $1 AND (to_state IS NULL OR to_state = 'confirmed')`,
      [order.id, minutes],
    );
  }
}

export async function seedSupport(
  merchants: Map<string, MerchantRow>,
  supportId: string,
  opsId: string,
) {
  const bukky = merchants.get('bukky')!;
  const recent = await many<OrderRow>(
    pool,
    `SELECT * FROM orders WHERE merchant_id = $1 AND status IN ('delivered', 'returned') ORDER BY created_at DESC LIMIT 5`,
    [bukky.id],
  );
  const owner = await one<{ id: string }>(
    pool,
    'SELECT user_id AS id FROM merchant_members WHERE merchant_id = $1 AND role = $2',
    [bukky.id, 'owner'],
  );
  const base = {
    merchantId: bukky.id,
    openedBy: owner!.id,
    channel: 'web' as const,
    byStaff: false,
  };
  const first = await openTicket({
    ...base,
    orderId: recent[0]!.id,
    category: 'late_delivery',
    subject: 'Customer waited two hours',
    body: 'The rider said the bridge was closed. Can we get part of the fee back?',
  });
  await reply({
    ticketId: first.id,
    merchantId: null,
    authorId: supportId,
    byStaff: true,
    body: 'Sorry about that. I am checking the route with our operations team.',
    internal: false,
  });
  await reply({
    ticketId: first.id,
    merchantId: null,
    authorId: supportId,
    byStaff: true,
    body: 'Rider was sent over the closed bridge by the map. Refund looks fair.',
    internal: true,
  });
  await openTicket({
    ...base,
    orderId: null,
    category: 'payout',
    subject: 'When is my cash paid out?',
    body: 'I see money in next payout but nothing in my bank.',
  });
  const damaged = recent.find((o) => o.status === 'delivered')!;
  await submitClaim({
    merchantId: bukky.id,
    orderId: damaged.id,
    kind: 'damaged',
    description: 'The box was wet and two yards of lace are stained.',
    claimedMinor: 850_000,
  });
  await reportIncident(pool, {
    city: 'lagos',
    riderId: damaged.rider_id,
    orderId: damaged.id,
    kind: 'damage',
    severity: 'medium',
    description: 'Parcel arrived wet. Rider had no rain cover.',
    reportedBy: opsId,
  });
}

/** Mirror tables and queues that the running system would have kept up to date. */
export async function finish() {
  await tx(async (db) => {
    await db.query('DELETE FROM jobs');
    await db.query(
      `UPDATE merchant_wallets l SET balance = (w.balance_minor - w.held_minor) / 100.0, updated_at = now()
         FROM wallets w WHERE w.owner_type = 'merchant' AND w.owner_id = l.merchant_id AND w.kind = 'main'`,
    );
  });
}
