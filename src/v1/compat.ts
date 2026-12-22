import type { OrderStatus } from '../modules/orders/types.js';
import type { Service } from '../modules/calendar/service.js';

/** The plugin knows six states and two services. This file is the only place that translates. */
export type LegacyStatus =
  'pending' | 'searching' | 'assigned' | 'in_transit' | 'delivered' | 'returned' | 'cancelled';

const TO_LEGACY: Record<OrderStatus, LegacyStatus> = {
  draft: 'pending',
  quoted: 'pending',
  pending_payment: 'pending',
  confirmed: 'pending',
  searching: 'searching',
  assigned: 'assigned',
  arrived_pickup: 'assigned',
  picked_up: 'in_transit',
  in_transit: 'in_transit',
  arrived_dropoff: 'in_transit',
  failed_attempt: 'in_transit',
  delivered: 'delivered',
  returning: 'in_transit',
  returned: 'returned',
  cancelled: 'cancelled',
};

export const legacyStatus = (status: OrderStatus): LegacyStatus => TO_LEGACY[status];

/** The other way round, for the status filter on lists. */
export function statusesFor(legacy: string): OrderStatus[] {
  return (Object.keys(TO_LEGACY) as OrderStatus[]).filter((status) => TO_LEGACY[status] === legacy);
}

/** HW-402: "express" is called "same_day" now. */
export function serviceFrom(value: string | undefined): Service {
  if (!value || value === 'standard') return 'standard';
  if (value === 'express' || value === 'same_day') return 'same_day';
  throw new Error(`Unknown service "${value}"`);
}

export const legacyService = (service: Service) => (service === 'same_day' ? 'express' : service);
