import type pg from 'pg';
import { config } from '../../lib/config.js';
import { one, tx } from '../../lib/db.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { haversine, type LatLng } from '../../lib/geo.js';
import { newId } from '../../lib/ids.js';
import type { ActorRef } from '../../http/actor.js';
import { recordCollection } from '../cod/service.js';
import { attemptPay, tripPay, waitingPay } from '../earnings/pay.js';
import { creditRider } from '../earnings/service.js';
import { getMerchant, settingsOf } from '../merchants/service.js';
import { chargeForPickup, waitingCharge } from '../orders/charges.js';
import { transition } from '../orders/machine.js';
import { lockOrder } from '../orders/repository.js';
import type { OrderRow } from '../orders/types.js';
import { assertProof, saveProof, type ProofInput } from '../proofs/service.js';

/** Phones are often 100 m off between tall buildings. */
const ARRIVAL_RADIUS_M = 400;

async function ownOrder(db: pg.PoolClient, orderId: string, riderId: string): Promise<OrderRow> {
  const order = await lockOrder(db, orderId);
  if (order.rider_id !== riderId) throw notFound('That delivery');
  return order;
}

const riderRef = (riderId: string): ActorRef => ({ type: 'rider', id: riderId });

function assertNear(target: LatLng, at: LatLng | undefined, place: string) {
  if (at && haversine(target, at) > ARRIVAL_RADIUS_M) {
    throw badRequest('not_there_yet', `You are not at the ${place} yet`);
  }
}

export async function arriveAtPickup(orderId: string, riderId: string, at?: LatLng) {
  return tx(async (db) => {
    const order = await ownOrder(db, orderId, riderId);
    const store = await one<LatLng>(db, 'SELECT lat, lng FROM stores WHERE id = $1', [
      order.store_id,
    ]);
    assertNear(store!, at, 'store');
    return transition(db, order, 'arrived_pickup', riderRef(riderId));
  });
}

export async function pickUp(orderId: string, riderId: string, photoRef?: string | null) {
  return tx(async (db) => {
    const order = await ownOrder(db, orderId, riderId);
    const now = new Date();
    const waitingMinor = waitingCharge(order.arrived_pickup_at, now, order.currency);
    const picked = await transition(db, order, 'picked_up', riderRef(riderId), {
      set: { waiting_minor: waitingMinor },
      data: waitingMinor ? { waiting_minor: waitingMinor } : {},
    });
    await chargeForPickup(db, picked, waitingMinor);
    if (waitingMinor) {
      await creditRider(db, {
        riderId,
        order: picked,
        kind: 'waiting',
        amountMinor: waitingPay(waitingMinor),
      });
    }
    if (photoRef) await saveProof(db, picked, riderId, { kind: 'pickup_photo', photoRef });
    return picked;
  });
}

export async function startTransit(orderId: string, riderId: string) {
  return tx(async (db) => {
    const order = await ownOrder(db, orderId, riderId);
    return transition(db, order, 'in_transit', riderRef(riderId));
  });
}

export async function arriveAtDropoff(orderId: string, riderId: string, at?: LatLng) {
  return tx(async (db) => {
    const order = await ownOrder(db, orderId, riderId);
    assertNear({ lat: order.dropoff_lat, lng: order.dropoff_lng }, at, 'address');
    return transition(db, order, 'arrived_dropoff', riderRef(riderId));
  });
}

export async function deliver(orderId: string, riderId: string, proof: ProofInput) {
  return tx(async (db) => {
    const order = await ownOrder(db, orderId, riderId);
    if (order.status === 'delivered') return order;
    assertProof(order, proof);
    await saveProof(db, order, riderId, proof);
    await recordCollection(db, order, proof.codCollectedMinor ?? 0);
    await saveAttempt(db, order, riderId, 'delivered');
    const delivered = await transition(db, order, 'delivered', riderRef(riderId), {
      set: { attempts: order.attempts + 1 },
      data: { proof: proof.kind, received_by: proof.receivedBy ?? undefined },
    });
    await creditRider(db, {
      riderId,
      order: delivered,
      kind: 'trip',
      amountMinor: tripPay(delivered),
    });
    return delivered;
  });
}

export type FailureReason =
  'no_answer' | 'wrong_address' | 'refused' | 'no_cash' | 'closed' | 'other';

/** After the last attempt the parcel goes back, or to a hub when the merchant prefers that. */
export async function failAttempt(
  orderId: string,
  riderId: string,
  input: { reason: FailureReason; note?: string | null },
) {
  return tx(async (db) => {
    const order = await ownOrder(db, orderId, riderId);
    const attempts = order.attempts + 1;
    await saveAttempt(db, order, riderId, 'failed', input.reason, input.note);
    const failed = await transition(db, order, 'failed_attempt', riderRef(riderId), {
      set: { attempts },
      data: { reason: input.reason, attempt: attempts },
    });
    if (attempts < config.MAX_DELIVERY_ATTEMPTS && input.reason !== 'refused') return failed;
    const settings = settingsOf(await getMerchant(db, order.merchant_id));
    const returning = await transition(
      db,
      failed,
      'returning',
      { type: 'system', id: null },
      {
        data: {
          reason: 'attempts_used',
          to: settings.return_policy === 'hold_at_hub' ? 'hub' : 'store',
        },
      },
    );
    await creditRider(db, {
      riderId,
      order: returning,
      kind: 'attempt',
      amountMinor: attemptPay(returning),
    });
    return returning;
  });
}

export async function retryDelivery(orderId: string, riderId: string) {
  return tx(async (db) => {
    const order = await ownOrder(db, orderId, riderId);
    if (order.status !== 'failed_attempt')
      throw conflict('nothing_to_retry', 'This delivery has not failed');
    return transition(db, order, 'in_transit', riderRef(riderId), {
      set: { arrived_dropoff_at: null },
    });
  });
}

export async function completeReturn(orderId: string, riderId: string, receivedBy: string) {
  return tx(async (db) => {
    const order = await ownOrder(db, orderId, riderId);
    const returned = await transition(db, order, 'returned', riderRef(riderId), {
      data: { received_by: receivedBy },
    });
    await saveProof(db, order, riderId, { kind: 'return_signature', receivedBy });
    await creditRider(db, {
      riderId,
      order: returned,
      kind: 'return',
      amountMinor: attemptPay(returned),
    });
    return returned;
  });
}

async function saveAttempt(
  db: pg.PoolClient,
  order: OrderRow,
  riderId: string,
  outcome: 'delivered' | 'failed',
  reason?: string,
  note?: string | null,
) {
  await db.query(
    `INSERT INTO delivery_attempts (id, order_id, rider_id, number, outcome, reason, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [newId('att'), order.id, riderId, order.attempts + 1, outcome, reason ?? null, note ?? null],
  );
}
