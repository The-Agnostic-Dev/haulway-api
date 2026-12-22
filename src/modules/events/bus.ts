import type { Db } from '../../lib/db.js';
import { newId } from '../../lib/ids.js';
import { enqueue } from '../jobs/queue.js';

export type EventType =
  | 'order.created'
  | 'order.confirmed'
  | 'order.assigned'
  | 'order.unassigned'
  | 'order.arrived_pickup'
  | 'order.picked_up'
  | 'order.in_transit'
  | 'order.arrived_dropoff'
  | 'order.delivered'
  | 'order.failed_attempt'
  | 'order.returning'
  | 'order.returned'
  | 'order.cancelled'
  | 'payment.succeeded'
  | 'payment.failed'
  | 'refund.completed'
  | 'wallet.low_balance'
  | 'payout.paid'
  | 'payout.failed'
  | 'claim.decided'
  | 'merchant.approved'
  | 'invoice.issued';

export interface DomainEvent {
  id: string;
  type: EventType;
  occurredAt: string;
  merchantId?: string;
  riderId?: string;
  orderId?: string;
  data: Record<string, unknown>;
}

/**
 * Publishes inside the caller's transaction: the event only exists if the change is committed.
 * Every subscriber gets its own job, so one that fails is retried alone.
 */
export async function publish(
  db: Db,
  type: EventType,
  event: Omit<DomainEvent, 'id' | 'type' | 'occurredAt' | 'data'> & {
    data?: Record<string, unknown>;
  },
): Promise<DomainEvent> {
  const full: DomainEvent = {
    id: newId('evt'),
    type,
    occurredAt: new Date().toISOString(),
    ...event,
    data: event.data ?? {},
  };
  for (const name of subscribersOf(type)) {
    await enqueue(db, `event:${name}`, full, { dedupeKey: `${name}:${full.id}` });
  }
  return full;
}

const subscriptions = new Map<string, readonly EventType[] | '*'>();

export function subscribe(name: string, types: readonly EventType[] | '*') {
  subscriptions.set(name, types);
}

export function subscribersOf(type: EventType): string[] {
  return [...subscriptions].filter(([, t]) => t === '*' || t.includes(type)).map(([name]) => name);
}
