import type pg from 'pg';
import { config } from '../../lib/config.js';
import { many, one, tx, type Db } from '../../lib/db.js';
import { conflict, notFound } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { tripPay } from '../earnings/pay.js';
import { enqueue } from '../jobs/queue.js';
import { recordEvent, transition } from '../orders/machine.js';
import { lockOrder } from '../orders/repository.js';
import { WITH_RIDER, type OrderRow } from '../orders/types.js';
import { notifyRider } from '../riders/push.js';

export interface OfferRow {
  id: string;
  order_id: string;
  rider_id: string;
  round: number;
  status: 'offered' | 'accepted' | 'declined' | 'expired' | 'withdrawn' | 'dropped';
  distance_m: number;
  score: number;
  pay_minor: number;
  expires_at: Date;
  answered_at: Date | null;
  reason: string | null;
  created_at: Date;
}

export async function makeOffer(
  db: pg.PoolClient,
  order: OrderRow,
  candidate: { riderId: string; distanceM: number; score: number },
  round: number,
): Promise<OfferRow> {
  const offer = await one<OfferRow>(
    db,
    `INSERT INTO dispatch_offers (id, order_id, rider_id, round, distance_m, score, pay_minor, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(secs => $8)) RETURNING *`,
    [
      newId('off'),
      order.id,
      candidate.riderId,
      round,
      candidate.distanceM,
      candidate.score,
      tripPay(order),
      config.OFFER_TTL_SECONDS,
    ],
  );
  await notifyRider(db, candidate.riderId, 'rider_offer', {
    order,
    dedupeKey: `offer:${offer!.id}`,
    data: { pay_minor: offer!.pay_minor, distance_m: candidate.distanceM },
  });
  return offer!;
}

export const openOffersFor = (db: Db, riderId: string) =>
  many<
    OfferRow & { code: string; store_name: string; store_address: string; dropoff_address: string }
  >(
    db,
    `SELECT d.*, o.code, o.package_size, o.cod_minor, o.currency, o.distance_m AS trip_m, o.dropoff_address,
            s.name AS store_name, s.address AS store_address
       FROM dispatch_offers d JOIN orders o ON o.id = d.order_id JOIN stores s ON s.id = o.store_id
      WHERE d.rider_id = $1 AND d.status = 'offered' AND d.expires_at > now()
      ORDER BY d.created_at`,
    [riderId],
  );

async function lockOffer(db: pg.PoolClient, id: string, riderId: string): Promise<OfferRow> {
  const offer = await one<OfferRow>(
    db,
    'SELECT * FROM dispatch_offers WHERE id = $1 AND rider_id = $2 FOR UPDATE',
    [id, riderId],
  );
  if (!offer) throw notFound('That offer');
  return offer;
}

/** First to accept wins. The order row is locked first, so two riders cannot both win. */
export async function acceptOffer(offerId: string, riderId: string): Promise<OrderRow> {
  return tx(async (db) => {
    const found = await one<{ order_id: string }>(
      db,
      'SELECT order_id FROM dispatch_offers WHERE id = $1 AND rider_id = $2',
      [offerId, riderId],
    );
    if (!found) throw notFound('That offer');
    const order = await lockOrder(db, found.order_id);
    const offer = await lockOffer(db, offerId, riderId);
    if (offer.status === 'accepted' && order.rider_id === riderId) return order;
    if (
      offer.status !== 'offered' ||
      offer.expires_at <= new Date() ||
      order.status !== 'searching'
    ) {
      throw conflict('offer_gone', 'This delivery has gone to someone else');
    }
    await one(db, 'SELECT id FROM riders WHERE id = $1 FOR UPDATE', [riderId]);
    const active = await one<{ count: number }>(
      db,
      'SELECT count(*)::int AS count FROM orders WHERE rider_id = $1 AND status = ANY($2)',
      [riderId, WITH_RIDER],
    );
    if (active!.count >= config.RIDER_MAX_ACTIVE_ORDERS) {
      throw conflict('too_many_orders', 'Finish a delivery before taking another');
    }
    await db.query(
      `UPDATE dispatch_offers SET status = 'accepted', answered_at = now() WHERE id = $1`,
      [offerId],
    );
    await withdrawOffers(db, order.id, 'taken');
    return transition(
      db,
      order,
      'assigned',
      { type: 'rider', id: riderId },
      {
        set: { rider_id: riderId },
        data: { rider_id: riderId, offer_id: offerId },
      },
    );
  });
}

export async function declineOffer(offerId: string, riderId: string, reason: string | null) {
  await tx(async (db) => {
    const offer = await lockOffer(db, offerId, riderId);
    if (offer.status !== 'offered') return;
    await db.query(
      `UPDATE dispatch_offers SET status = 'declined', answered_at = now(), reason = $2 WHERE id = $1`,
      [offerId, reason],
    );
    const waiting = await one(
      db,
      `SELECT 1 FROM dispatch_offers WHERE order_id = $1 AND status = 'offered' AND expires_at > now()`,
      [offer.order_id],
    );
    // Everyone in this round said no: do not wait for the timer.
    if (!waiting) {
      await enqueue(
        db,
        'dispatch.round',
        {
          orderId: offer.order_id,
          round: offer.round + 1,
          startRound: await startRoundOf(db, offer),
        },
        { dedupeKey: `${offer.order_id}:${offer.round + 1}:early` },
      );
    }
  });
}

/** A search that restarted after a rider dropped the order counts its rounds from there. */
async function startRoundOf(db: pg.PoolClient, offer: OfferRow): Promise<number> {
  const row = await one<{ round: number }>(
    db,
    `SELECT COALESCE(max(round), 0)::int AS round FROM dispatch_offers
      WHERE order_id = $1 AND round < $2 AND status = 'dropped'`,
    [offer.order_id, offer.round],
  );
  return row!.round + 1;
}

export async function withdrawOffers(db: pg.PoolClient, orderId: string, reason: string) {
  await db.query(
    `UPDATE dispatch_offers SET status = 'withdrawn', reason = $2, answered_at = now()
      WHERE order_id = $1 AND status = 'offered'`,
    [orderId, reason],
  );
}

/** A rider gives an order back before pickup. It goes out to other riders again. */
export async function dropOrder(
  orderId: string,
  riderId: string,
  reason: string,
): Promise<OrderRow> {
  return tx(async (db) => {
    const order = await lockOrder(db, orderId);
    if (order.rider_id !== riderId) throw notFound('That delivery');
    return unassign(db, order, { type: 'rider', id: riderId }, reason);
  });
}

export async function unassign(
  db: pg.PoolClient,
  order: OrderRow,
  actor: { type: 'rider' | 'staff'; id: string },
  reason: string,
): Promise<OrderRow> {
  const riderId = order.rider_id;
  const searching = await transition(db, order, 'searching', actor, {
    set: { rider_id: null, assigned_at: null, arrived_pickup_at: null },
    data: { reason, rider_id: riderId },
    silent: true,
  });
  await db.query(
    `UPDATE dispatch_offers SET status = 'dropped', reason = $3
      WHERE order_id = $1 AND rider_id = $2 AND status = 'accepted'`,
    [order.id, riderId, reason],
  );
  await recordEvent(db, order.id, {
    type: 'rider_removed',
    actor,
    data: { rider_id: riderId, reason },
  });
  const last = await one<{ round: number }>(
    db,
    'SELECT COALESCE(max(round), 0)::int AS round FROM dispatch_offers WHERE order_id = $1',
    [order.id],
  );
  await enqueue(
    db,
    'dispatch.round',
    { orderId: order.id, round: last!.round + 1, startRound: last!.round + 1 },
    { dedupeKey: `${order.id}:${last!.round + 1}` },
  );
  return searching;
}
