import type { ActorRef } from '../../http/actor.js';
import { one, tx, updateSet } from '../../lib/db.js';
import { badRequest, conflict } from '../../lib/errors.js';
import { normalisePhone } from '../../lib/phone.js';
import { checkAvailability } from '../calendar/service.js';
import { scheduleDispatch } from '../dispatch/schedule.js';
import { cancelJobs } from '../jobs/queue.js';
import { recordEvent, transition } from './machine.js';
import { lockOrder } from './repository.js';
import type { OrderRow } from './types.js';

export interface OrderPatch {
  recipient_name?: string;
  recipient_phone?: string;
  dropoff_note?: string | null;
  package_note?: string | null;
  merchant_reference?: string | null;
  scheduled_for?: Date;
}

const BEFORE_PICKUP = [
  'quoted',
  'pending_payment',
  'confirmed',
  'searching',
  'assigned',
  'arrived_pickup',
];

/** The address and the price are fixed once booked. Contact details may change until pickup. */
export async function updateOrder(
  id: string,
  merchantId: string,
  patch: OrderPatch,
  actor: ActorRef,
): Promise<OrderRow> {
  return tx(async (db) => {
    const order = await lockOrder(db, id);
    if (order.merchant_id !== merchantId) throw conflict('not_yours', 'This is not your delivery');
    if (!BEFORE_PICKUP.includes(order.status)) {
      throw conflict('too_late', 'The parcel is already on its way');
    }
    const { scheduled_for: scheduledFor, ...rest } = patch;
    const next: Record<string, unknown> = { ...rest };
    let reschedule = false;
    if (scheduledFor !== undefined) {
      if (order.service !== 'scheduled') {
        throw conflict('not_scheduled', 'Only a scheduled delivery can be moved to another time');
      }
      if (order.status !== 'confirmed') {
        throw conflict('search_started', 'A rider is already being looked for');
      }
      const slot = (await checkAvailability(db, order.city, 'scheduled', scheduledFor)) as any;
      const available = slot?.available ?? slot?.ok ?? slot?.open;
      if (available === false) {
        throw conflict(
          slot.code ?? 'slot_unavailable',
          slot.message ?? 'That time is not available',
          { reason: slot.reason, next_day: slot.next_day },
        );
      }
      const travelMs =
        order.promised_at && order.scheduled_for
          ? order.promised_at.getTime() - order.scheduled_for.getTime()
          : 30 * 60 * 1000;
      next.scheduled_for = scheduledFor;
      next.promised_at = new Date(scheduledFor.getTime() + travelMs);
      reschedule = true;
    }
    if (next.recipient_phone) {
      const phone = normalisePhone(next.recipient_phone as string, order.city);
      if (!phone) throw badRequest('invalid_phone', 'Enter a mobile number in your city');
      next.recipient_phone = phone;
    }
    const set = updateSet(next);
    if (set.empty) return order;
    const updated = await one<OrderRow>(
      db,
      `UPDATE orders SET ${set.sql}, updated_at = now() WHERE id = $1 RETURNING *`,
      [id, ...set.params],
    );
    const changed = Object.keys(next).filter(
      (key) => (order as any)[key] !== (updated as any)[key],
    );
    if (changed.length)
      await recordEvent(db, id, { type: 'details_changed', actor, data: { changed } });
    if (reschedule) {
      await cancelJobs(db, 'dispatch.start', order.id);
      await scheduleDispatch(db, updated!);
    }
    return updated!;
  });
}

/** For merchants who dispatch by hand, and to try again after no rider was found. */
export async function requestRider(id: string, merchantId: string | null): Promise<OrderRow> {
  return tx(async (db) => {
    const order = await lockOrder(db, id);
    if (merchantId && order.merchant_id !== merchantId)
      throw conflict('not_yours', 'This is not your delivery');
    if (order.status !== 'confirmed') {
      throw conflict('not_waiting', 'This delivery is not waiting for a rider');
    }
    await scheduleDispatch(db, { ...order, scheduled_for: null });
    return order;
  });
}

export async function requestReturn(
  id: string,
  actor: ActorRef,
  reason: string,
): Promise<OrderRow> {
  return tx(async (db) => {
    const order = await lockOrder(db, id);
    return transition(db, order, 'returning', actor, { data: { reason } });
  });
}
