import { describe, expect, it } from 'vitest';
import { canCarry, radiusForRound, rank, score, type Candidate } from './scoring.js';

const rider: Candidate = {
  riderId: 'rid_a',
  vehicleType: 'motorbike',
  distanceM: 1_000,
  rating: 4.8,
  activeOrders: 0,
  idleSeconds: 600,
  recentDeclines: 0,
};

describe('score', () => {
  it('prefers the closer rider', () => {
    expect(score(rider, 6_000)).toBeGreaterThan(score({ ...rider, distanceM: 3_000 }, 6_000));
  });

  it('prefers a rider with nothing on the bike', () => {
    expect(score(rider, 6_000)).toBeGreaterThan(score({ ...rider, activeOrders: 1 }, 6_000));
  });

  it('caps the idle bonus after an hour', () => {
    const hour = score({ ...rider, idleSeconds: 3_600 }, 6_000);
    expect(score({ ...rider, idleSeconds: 90_000 }, 6_000)).toBe(hour);
  });
});

describe('rank', () => {
  it('is stable when scores tie', () => {
    const twins = [{ ...rider, riderId: 'rid_b' }, rider];
    expect(rank(twins, 6_000).map((c) => c.riderId)).toEqual(['rid_a', 'rid_b']);
  });

  it('puts the shortest travel time first even when another rider scores higher', () => {
    const slow = {
      ...rider,
      riderId: 'rid_slow',
      vehicleType: 'bicycle',
      distanceM: 2_000,
      rating: 5,
      idleSeconds: 3_600,
    };
    const fast = {
      ...rider,
      riderId: 'rid_fast',
      vehicleType: 'motorbike',
      distanceM: 1_500,
      rating: 3,
      idleSeconds: 0,
    };
    expect(rank([slow, fast], 6_000).map((c) => c.riderId)).toEqual(['rid_fast', 'rid_slow']);
  });

  it('uses active orders to break an ETA tie', () => {
    const free = { ...rider, riderId: 'rid_free', activeOrders: 0 };
    const busy = {
      ...rider,
      riderId: 'rid_busy',
      activeOrders: 2,
      rating: 5,
      idleSeconds: 3_600,
    };
    expect(rank([busy, free], 6_000).map((c) => c.riderId)).toEqual(['rid_free', 'rid_busy']);
  });
});

it('only lets cars and vans take large parcels', () => {
  expect(['bicycle', 'motorbike', 'car', 'van'].filter((v) => canCarry(v, 'large'))).toEqual([
    'car',
    'van',
  ]);
});

it('widens the search every round', () => {
  expect([1, 2, 3].map((r) => radiusForRound(6_000, r))).toEqual([6_000, 8_400, 11_760]);
});
