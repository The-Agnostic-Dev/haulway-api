import type pg from 'pg';
import type { ActorRef } from '../../http/actor.js';
import { one, updateSet } from '../../lib/db.js';
import { conflict } from '../../lib/errors.js';
import { publish, type EventType } from '../events/bus.js';
import type { OrderRow, OrderStatus } from './types.js';

const TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  draft: ['quoted', 'pending_payment', 'confirmed', 'cancelled'],
  quoted: ['pending_payment', 'confirmed', 'cancelled'],
  pending_payment: ['confirmed', 'cancelled'],
  confirmed: ['searching', 'assigned', 'cancelled'],
  searching: ['confirmed', 'assigned', 'cancelled'],
  assigned: ['arrived_pickup', 'searching', 'cancelled'],
  arrived_pickup: ['picked_up', 'searching', 'cancelled'],
  picked_up: ['in_transit', 'returning'],
  in_transit: ['arrived_dropoff', 'returning'],
  arrived_dropoff: ['delivered', 'failed_attempt', 'returning'],
  failed_attempt: ['in_transit', 'returning'],
  returning: ['returned'],
  delivered: [],
  returned: [],
  cancelled: [],
};

const STAMPS: Partial<Record<OrderStatus, keyof OrderRow>> = {
  confirmed: 'confirmed_at',
  assigned: 'assigned_at',
  arrived_pickup: 'arrived_pickup_at',
  picked_up: 'picked_up_at',
  arrived_dropoff: 'arrived_dropoff_at',
  delivered: 'delivered_at',
  returned: 'returned_at',
  cancelled: 'cancelled_at',
};

const EVENTS: Partial<Record<OrderStatus, EventType>> = {
  confirmed: 'order.confirmed',
  assigned: 'order.assigned',
  arrived_pickup: 'order.arrived_pickup',
  picked_up: 'order.picked_up',
  in_transit: 'order.in_transit',
  arrived_dropoff: 'order.arrived_dropoff',
  delivered: 'order.delivered',
  failed_attempt: 'order.failed_attempt',
  returning: 'order.returning',
  returned: 'order.returned',
  cancelled: 'order.cancelled',
};

export const canMove = (from: OrderStatus, to: OrderStatus) => TRANSITIONS[from].includes(to);

export interface TransitionOptions {
  /** Other columns that change together with the status. */
  set?: Partial<Record<keyof OrderRow, unknown>>;
  data?: Record<string, unknown>;
  /** Going back to `confirmed` or `searching` is housekeeping, customers need not hear about it. */
  silent?: boolean;
}

/**
 * Moves an order that the caller has locked. Writes the history row and publishes the event in the
 * same transaction. Every status change goes through here.
 */
export async function transition(
  db: pg.PoolClient,
  order: OrderRow,
  to: OrderStatus,
  actor: ActorRef,
  options: TransitionOptions = {},
): Promise<OrderRow> {
  if (!canMove(order.status, to)) {
    throw conflict(
      'invalid_transition',
      `A delivery that is ${label(order.status)} cannot become ${label(to)}`,
      {
        from: order.status,
        to,
      },
    );
  }
  const stamp = STAMPS[to];
  const now = new Date();
  const set = updateSet({
    status: to,
    ...(stamp ? { [stamp]: now } : {}),
    ...options.set,
    updated_at: now,
  });
  const updated = (await one<OrderRow>(
    db,
    `UPDATE orders SET ${set.sql} WHERE id = $1 RETURNING *`,
    [order.id, ...set.params],
  ))!;
  await recordEvent(db, order.id, {
    type: 'status_changed',
    from: order.status,
    to,
    actor,
    data: options.data,
  });
  const event = EVENTS[to];
  if (event && !options.silent) {
    await publish(db, event, {
      orderId: updated.id,
      merchantId: updated.merchant_id,
      riderId: updated.rider_id ?? undefined,
      data: { code: updated.code, from: order.status, ...options.data },
    });
  }
  return updated;
}

export async function recordEvent(
  db: pg.PoolClient,
  orderId: string,
  event: {
    type: string;
    from?: OrderStatus;
    to?: OrderStatus;
    actor: ActorRef;
    data?: Record<string, unknown>;
  },
) {
  await db.query(
    `INSERT INTO order_events (order_id, type, from_state, to_state, actor_type, actor_id, data)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      orderId,
      event.type,
      event.from ?? null,
      event.to ?? null,
      event.actor.type,
      event.actor.id,
      JSON.stringify(event.data ?? {}),
    ],
  );
}

export const label = (status: OrderStatus) => status.replaceAll('_', ' ');
