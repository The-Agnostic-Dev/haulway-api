import type { Currency } from '../../lib/money.js';
import type { Service } from '../calendar/service.js';
import type { PackageSize } from '../pricing/engine.js';

export const ORDER_STATUSES = [
  'draft',
  'quoted',
  'pending_payment',
  'confirmed',
  'searching',
  'assigned',
  'arrived_pickup',
  'picked_up',
  'in_transit',
  'arrived_dropoff',
  'delivered',
  'failed_attempt',
  'returning',
  'returned',
  'cancelled',
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];
export type PaymentMethod = 'wallet' | 'card' | 'invoice';

export interface OrderRow {
  id: string;
  code: string;
  merchant_id: string;
  store_id: string;
  customer_id: string | null;
  city: string;
  status: OrderStatus;
  recipient_name: string;
  recipient_phone: string;
  dropoff_address: string;
  dropoff_lat: number;
  dropoff_lng: number;
  dropoff_note: string | null;
  package_size: PackageSize;
  package_note: string | null;
  service: Service;
  currency: Currency;
  delivery_fee: string;
  fee_minor: number;
  waiting_minor: number;
  cod_minor: number;
  declared_value_minor: number;
  payment_method: PaymentMethod;
  quote_id: string | null;
  distance_m: number;
  merchant_reference: string | null;
  pickup_zone_id: string | null;
  dropoff_zone_id: string | null;
  rider_id: string | null;
  attempts: number;
  delivery_code: string | null;
  scheduled_for: Date | null;
  promised_at: Date | null;
  confirmed_at: Date | null;
  assigned_at: Date | null;
  arrived_pickup_at: Date | null;
  picked_up_at: Date | null;
  arrived_dropoff_at: Date | null;
  delivered_at: Date | null;
  returned_at: Date | null;
  cancelled_at: Date | null;
  cancel_reason: string | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

export const TERMINAL: readonly OrderStatus[] = ['delivered', 'returned', 'cancelled'];

/** The rider is on the job: these count towards how many parcels they carry. */
export const WITH_RIDER: readonly OrderStatus[] = [
  'assigned',
  'arrived_pickup',
  'picked_up',
  'in_transit',
  'arrived_dropoff',
  'failed_attempt',
  'returning',
];
