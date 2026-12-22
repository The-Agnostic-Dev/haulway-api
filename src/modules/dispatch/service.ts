import { config } from '../../lib/config.js';
import { one, tx } from '../../lib/db.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { addSeconds } from '../../lib/time.js';
import { SYSTEM, type ActorRef } from '../../http/actor.js';
import { enqueue } from '../jobs/queue.js';
import { sendNotification } from '../notifications/service.js';
import { recordEvent, transition } from '../orders/machine.js';
import { lockOrder } from '../orders/repository.js';
import type { OrderRow } from '../orders/types.js';
import { getMerchant } from '../merchants/service.js';
import { findCandidates } from './candidates.js';
import { makeOffer, unassign, withdrawOffers } from './offers.js';
import { canCarry, radiusForRound, rank } from './scoring.js';

export async function startDispatch(orderId: string) {
  await tx(async (db) => {
    const order = await lockOrder(db, orderId);
    // Cancelled, already assigned by ops, or a job that ran twice.
    if (order.status !== 'confirmed') return;
    await transition(db, order, 'searching', SYSTEM, { silent: true });
    const last = await one<{ round: number }>(
      db,
      'SELECT COALESCE(max(round), 0)::int AS round FROM dispatch_offers WHERE order_id = $1',
      [orderId],
    );
    const round = last!.round + 1;
    await enqueue(
      db,
      'dispatch.round',
      { orderId, round, startRound: round },
      { dedupeKey: `${orderId}:${round}` },
    );
  });
}

export async function runRound(input: { orderId: string; round: number; startRound?: number }) {
  await tx(async (db) => {
    const order = await lockOrder(db, input.orderId);
    if (order.status !== 'searching') return;
    await db.query(
      `UPDATE dispatch_offers SET status = 'expired', answered_at = now()
        WHERE order_id = $1 AND status = 'offered' AND expires_at <= now()`,
      [order.id],
    );

    const live = await one<{ id: string }>(
      db,
      `SELECT id FROM dispatch_offers
        WHERE order_id = $1 AND status = 'offered' AND expires_at > now()
        LIMIT 1`,
      [order.id],
    );
    if (live) return;

    const startRound = input.startRound ?? 1;
    const step = input.round - startRound + 1;
    if (step > config.DISPATCH_MAX_ROUNDS) {
      await giveUp(db, order);
      return;
    }

    const radius = radiusForRound(config.DISPATCH_RADIUS_M, step);
    const candidates = rank(await findCandidates(db, order, radius), radius);
    const chosen = candidates.slice(0, config.DISPATCH_BATCH_SIZE);
    for (const candidate of chosen) await makeOffer(db, order, candidate, input.round);
    logger.info(
      { order: order.id, round: input.round, offers: chosen.length, radius },
      'dispatch round',
    );

    // Nobody near: look again soon, one step wider. Otherwise wait for answers.
    const wait = chosen.length ? config.OFFER_TTL_SECONDS : 15;
    await enqueue(
      db,
      'dispatch.round',
      { orderId: order.id, round: input.round + 1, startRound },
      { runAt: addSeconds(new Date(), wait), dedupeKey: `${order.id}:${input.round + 1}` },
    );
  });
}

async function giveUp(db: Parameters<typeof transition>[0], order: OrderRow) {
  await transition(db, order, 'confirmed', SYSTEM, {
    silent: true,
    data: { reason: 'no_rider_found' },
  });
  await recordEvent(db, order.id, { type: 'no_rider_found', actor: SYSTEM });
  const merchant = await getMerchant(db, order.merchant_id);
  await sendNotification(db, {
    channel: 'email',
    template: 'no_rider_found',
    recipient: merchant.contact_email,
    orderId: order.id,
    locale: merchant.locale,
    data: { code: order.code, recipient: order.recipient_name },
  });
}

/** Ops can put any approved rider on an order, online or not. */
export async function assignManually(
  orderId: string,
  riderId: string,
  actor: ActorRef,
): Promise<OrderRow> {
  return tx(async (db) => {
    let order = await lockOrder(db, orderId);
    const rider = await one<{ id: string; status: string; city: string; vehicle_type: string }>(
      db,
      'SELECT id, status, city, vehicle_type FROM riders WHERE id = $1',
      [riderId],
    );
    if (!rider) throw notFound('That rider');
    if (rider.status !== 'active') throw conflict('rider_not_active', 'This rider is not approved');
    if (rider.city !== order.city)
      throw badRequest('wrong_city', 'This rider works in another city');
    if (!canCarry(rider.vehicle_type, order.package_size)) {
      throw badRequest(
        'vehicle_too_small',
        `A ${rider.vehicle_type} cannot take a ${order.package_size} parcel`,
      );
    }
    if (order.rider_id === riderId) return order;
    if (order.status === 'assigned' || order.status === 'arrived_pickup') {
      order = await unassign(db, order, { type: 'staff', id: actor.id! }, 'reassigned');
    }
    await withdrawOffers(db, order.id, 'assigned_by_ops');
    return transition(db, order, 'assigned', actor, {
      set: { rider_id: riderId },
      data: { rider_id: riderId, manual: true },
    });
  });
}

export async function removeRider(
  orderId: string,
  actor: ActorRef,
  reason: string,
): Promise<OrderRow> {
  return tx(async (db) => {
    const order = await lockOrder(db, orderId);
    if (!order.rider_id) throw conflict('no_rider', 'There is no rider on this delivery');
    return unassign(db, order, { type: 'staff', id: actor.id! }, reason);
  });
}
