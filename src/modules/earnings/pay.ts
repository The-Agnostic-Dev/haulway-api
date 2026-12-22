import type { OrderRow } from '../orders/types.js';

type City = 'lagos' | 'accra' | 'nairobi';

/** What a rider earns for a trip, before bonuses. Minor units. */
const RATES: Record<City, { base: number; perKm: number; largeBonus: number }> = {
  lagos: { base: 80_000, perKm: 11_000, largeBonus: 60_000 },
  accra: { base: 1_200, perKm: 160, largeBonus: 900 },
  nairobi: { base: 14_000, perKm: 1_900, largeBonus: 10_000 },
};

type Trip = Pick<OrderRow, 'city' | 'distance_m' | 'package_size'>;

export function tripPay(order: Trip): number {
  const rate = RATES[order.city as City];
  const distance = Math.round((order.distance_m / 1000) * rate.perKm);
  return rate.base + distance + (order.package_size === 'large' ? rate.largeBonus : 0);
}

/** A failed attempt pays half; bringing the parcel back pays half again. */
export const attemptPay = (order: Trip) => Math.round(tripPay(order) / 2);

/** Riders get 70% of the waiting time a merchant is charged for. */
export const waitingPay = (waitingMinor: number) => Math.round(waitingMinor * 0.7);
