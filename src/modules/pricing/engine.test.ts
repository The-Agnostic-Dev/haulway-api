import { describe, expect, it } from 'vitest';
import {
  applyPromo,
  codFee,
  price,
  surchargeApplies,
  type PriceInput,
  type Surcharge,
} from './engine.js';

const base: PriceInput = {
  card: {
    id: 'rate_1',
    city: 'lagos',
    name: 'Lagos standard',
    currency: 'NGN',
    service: 'standard',
    base_minor: 120_000,
    per_km_minor: 15_000,
    included_km: '2.00',
    minimum_minor: 150_000,
    size_multipliers: { small: 1, medium: 1.25, large: 1.6 },
  },
  distanceM: 8_000,
  size: 'small',
  surcharges: [],
  zoneSlugs: ['yaba', 'lekki'],
  localMinutes: 14 * 60,
  weekday: 2,
  merchantDiscountBps: 0,
  codMinor: 0,
};

const night: Surcharge = {
  id: 'sur_1',
  kind: 'night',
  label: 'Night',
  amount_minor: 50_000,
  percent_bps: 0,
  rule: { from: 22 * 60, to: 5 * 60 },
};

describe('price', () => {
  it('charges the base plus the kilometres past the included ones', () => {
    expect(price(base).totalMinor).toBe(120_000 + 6 * 15_000);
  });

  it('lifts short trips to the minimum fare', () => {
    const result = price({ ...base, distanceM: 1_000 });
    expect(result.totalMinor).toBe(150_000);
    expect(result.lines.at(-1)).toMatchObject({ kind: 'minimum', amount_minor: 30_000 });
  });

  it('multiplies base and distance by the parcel size', () => {
    expect(price({ ...base, size: 'large' }).totalMinor).toBe(336_000);
  });

  it('adds percentage surcharges on the fare', () => {
    const peak: Surcharge = {
      ...night,
      kind: 'peak',
      amount_minor: 0,
      percent_bps: 1_500,
      rule: {},
    };
    expect(price({ ...base, surcharges: [peak] }).surchargeMinor).toBe(31_500);
  });

  it('keeps the negotiated discount off surcharges', () => {
    const result = price({
      ...base,
      merchantDiscountBps: 1_000,
      localMinutes: 23 * 60,
      surcharges: [night],
    });
    expect(result.discountMinor).toBe(21_000);
    expect(result.totalMinor).toBe(210_000 + 50_000 - 21_000);
  });

  it('has lines that add up to the total', () => {
    const result = price({
      ...base,
      size: 'medium',
      codMinor: 4_000_000,
      merchantDiscountBps: 750,
    });
    expect(result.lines.reduce((sum, line) => sum + line.amount_minor, 0)).toBe(result.totalMinor);
  });
});

describe('surchargeApplies', () => {
  it.each([
    [21 * 60 + 59, false],
    [22 * 60, true],
    [2 * 60, true],
    [5 * 60, false],
  ])('handles a window over midnight at minute %i', (localMinutes, expected) => {
    expect(surchargeApplies(night, { ...base, localMinutes })).toBe(expected);
  });

  it('needs one of the zones when the rule names zones', () => {
    const zone: Surcharge = { ...night, rule: { zones: ['ikorodu'] } };
    expect(surchargeApplies(zone, base)).toBe(false);
  });
});

describe('codFee', () => {
  it('is one percent between a floor and a ceiling', () => {
    expect([0, 500_000, 3_000_000, 50_000_000].map((cod) => codFee(cod, 'NGN'))).toEqual([
      0, 10_000, 30_000, 100_000,
    ]);
  });
});

describe('applyPromo', () => {
  it('never takes the total below zero', () => {
    expect(applyPromo(price(base), 'FREE', 9_999_999).totalMinor).toBe(0);
  });
});
