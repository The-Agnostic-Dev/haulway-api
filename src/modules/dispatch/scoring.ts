import { travelMinutes } from '../../lib/geo.js';
import type { PackageSize } from '../pricing/engine.js';

export interface Candidate {
  riderId: string;
  vehicleType: string;
  distanceM: number;
  rating: number;
  activeOrders: number;
  /** Seconds since the rider's last completed trip or since they came online. */
  idleSeconds: number;
  recentDeclines: number;
}

const CARRIES: Record<PackageSize, readonly string[]> = {
  small: ['bicycle', 'motorbike', 'car', 'van'],
  medium: ['motorbike', 'car', 'van'],
  large: ['car', 'van'],
};

export const canCarry = (vehicle: string, size: PackageSize) => CARRIES[size].includes(vehicle);

/** Bicycles only take short trips. */
export const BICYCLE_MAX_TRIP_M = 6_000;

/**
 * Higher is better. Distance matters most; an idle rider gains up to 15 points over an hour so that
 * work is shared; each parcel already on the bike costs 12.
 */
export function score(c: Candidate, radiusM: number): number {
  const near = 60 * (1 - Math.min(1, c.distanceM / radiusM));
  const rated = 15 * ((Math.min(5, Math.max(3, c.rating)) - 3) / 2);
  const idle = 15 * Math.min(1, c.idleSeconds / 3_600);
  return round(near + rated + idle - 12 * c.activeOrders - 4 * Math.min(3, c.recentDeclines));
}

export function rank(candidates: Candidate[], radiusM: number): (Candidate & { score: number })[] {
  const eta = (c: Candidate) => travelMinutes(c.distanceM, c.vehicleType);
  return candidates
    .map((c) => ({ ...c, score: score(c, radiusM) }))
    .sort(
      (a, b) =>
        eta(a) - eta(b) ||
        a.activeOrders - b.activeOrders ||
        b.score - a.score ||
        a.riderId.localeCompare(b.riderId),
    );
}

/** Every round looks 40% further. */
export function radiusForRound(baseM: number, round: number): number {
  return Math.round(baseM * 1.4 ** (Math.max(1, round) - 1));
}

const round = (n: number) => Math.round(n * 100) / 100;
