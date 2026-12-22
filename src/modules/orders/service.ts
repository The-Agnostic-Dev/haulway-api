import type { ActorRef } from '../../http/actor.js';
import { config } from '../../lib/config.js';
import { one, tx, updateSet } from '../../lib/db.js';
import { badRequest, conflict } from '../../lib/errors.js';
import { normalisePhone } from '../../lib/phone.js';
import { addMinutes, atLocalTime } from '../../lib/time.js';
import { scheduleDispatch } from '../dispatch/schedule.js';
import { cancelJobs } from '../jobs/queue.js';
import { getMerchant, settingsOf } from '../merchants/service.js';
import { checkAvailability } from '../calendar/service.js';
import { estimatedMinutes } from '../quotes/service.js';
import { recordEvent, transition } from './machine.js';
import { lockOrder } from './repository.js';
import { WITH_RIDER, type OrderRow } from './types.js';

export interface OrderPatch {
  recipient_name?: string;
  recipient_phone?: string;
  dropoff_note?: string | null;
  package_note?: string | null;
  merchant_reference?: string | null;
}

export interface PickupSlot {
  date: string;
  startTime: string;
  endTime: string;
}

export interface RescheduledPickup {
  orderId: string;
  trackingUrl: string;
  pickupDate: string;
  pickupStartTime: string;
  pickupEndTime: string;
  priceMinor: number;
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
    const next = { ...patch };
    if (next.recipient_phone) {
      const phone = normalisePhone(next.recipient_phone, order.city);
      if (!phone) throw badRequest('invalid_phone', 'Enter a mobile number in your city');
      next.recipient_phone = phone;
    }
    const set = updateSet({ ...next });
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
    return updated!;
  });
}

export async function reschedulePickup(
  id: string,
  merchantId: string,
  slot: PickupSlot,
  actor: ActorRef,
): Promise<RescheduledPickup> {
  return tx(async (db) => {
    const order = await lockOrder(db, id);
    if (order.merchant_id !== merchantId) throw conflict('not_yours', 'This is not your delivery');
    if (order.service !== 'scheduled' || order.scheduled_for === null) {
      throw conflict('not_scheduled', 'This delivery does not have a scheduled pickup');
    }
    if (order.rider_id || WITH_RIDER.includes(order.status)) {
      throw conflict('already_assigned', 'A rider has already been assigned to this delivery');
    }
    if (order.status !== 'confirmed') {
      throw conflict('not_waiting', 'This delivery is not waiting for a rider');
    }
    if (slot.endTime <= slot.startTime) {
      throw badRequest('invalid_slot', 'The pickup slot must end after it starts');
    }
    const start = atLocalTime(slot.date, slot.startTime, order.city);
    const availability = await checkAvailability(db, order.city, 'scheduled', start);
    if (!availability.available) {
      const code =
        availability.reason === 'closed'
          ? 'service_closed'
          : availability.reason === 'past_cutoff'
            ? 'service_past_cutoff'
            : 'service_full';
      const message =
        availability.reason === 'closed'
          ? 'The service is closed at that time'
          : availability.reason === 'past_cutoff'
            ? 'That pickup is past the booking cut-off'
            : 'That pickup slot is full';
      throw conflict(code, message, { next_day: availability.nextDay });
    }
    const promisedAt = addMinutes(start, estimatedMinutes(order.distance_m));
    await db.query(
      'UPDATE orders SET scheduled_for = $2, promised_at = $3, updated_at = now() WHERE id = $1',
      [id, start, promisedAt],
    );
    await recordEvent(db, id, {
      type: 'rescheduled',
      actor,
      data: { scheduled_for: start, pickup_slot: slot },
    });
    await cancelJobs(db, 'dispatch.start', order.id);
    const merchant = await getMerchant(db, merchantId);
    if (settingsOf(merchant).auto_dispatch) {
      await scheduleDispatch(db, { ...order, scheduled_for: start });
    }
    return {
      orderId: order.id,
      trackingUrl: `${config.PUBLIC_WEB_URL}/t/${order.code}`,
      pickupDate: slot.date,
      pickupStartTime: slot.startTime,
      pickupEndTime: slot.endTime,
      priceMinor: order.fee_minor,
    };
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
