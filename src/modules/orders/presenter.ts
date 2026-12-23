import type { OrderEventRow, OrderListRow } from './repository.js';
import type { OrderRow } from './types.js';

export const presentOrder = (o: OrderRow) => ({
  id: o.id,
  code: o.code,
  status: o.status,
  store_id: o.store_id,
  customer_id: o.customer_id,
  city: o.city,
  service: o.service,
  recipient: { name: o.recipient_name, phone: o.recipient_phone },
  dropoff: {
    address: o.dropoff_address,
    lat: o.dropoff_lat,
    lng: o.dropoff_lng,
    note: o.dropoff_note,
  },
  package: {
    size: o.package_size,
    note: o.package_note,
    declared_value_minor: o.declared_value_minor,
  },
  currency: o.currency,
  fee_minor: o.fee_minor,
  quote_id: o.quote_id,
  waiting_minor: o.waiting_minor,
  cod_minor: o.cod_minor,
  payment_method: o.payment_method,
  merchant_reference: o.merchant_reference,
  distance_m: o.distance_m,
  rider_id: o.rider_id,
  attempts: o.attempts,
  scheduled_for: o.scheduled_for,
  promised_at: o.promised_at,
  confirmed_at: o.confirmed_at,
  assigned_at: o.assigned_at,
  picked_up_at: o.picked_up_at,
  delivered_at: o.delivered_at,
  returned_at: o.returned_at,
  cancelled_at: o.cancelled_at,
  cancel_reason: o.cancel_reason,
  created_at: o.created_at,
});

export const presentListRow = (o: OrderListRow) => ({
  ...presentOrder(o),
  store_name: o.store_name,
  merchant: { id: o.merchant_id, name: o.merchant_name },
  rider_name: o.rider_name,
  is_late:
    o.promised_at !== null &&
    o.promised_at < new Date() &&
    !['delivered', 'returned', 'cancelled'].includes(o.status),
});

export const presentEvent = (e: OrderEventRow) => ({
  id: e.id,
  type: e.type,
  from: e.from_state,
  to: e.to_state,
  actor: e.actor_type,
  data: e.data,
  at: e.created_at,
});
