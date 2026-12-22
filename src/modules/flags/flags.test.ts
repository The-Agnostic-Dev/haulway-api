import { describe, expect, it } from 'vitest';
import { bucketOf, isOn, type FlagRow } from './service.js';

const flag: FlagRow = {
  key: 'new_checkout',
  description: '',
  enabled: true,
  rollout_bps: 0,
  cities: [],
  merchant_ids: [],
  updated_by: null,
  updated_at: new Date(),
};
const shop = { merchantId: 'mer_1', city: 'lagos' };

describe('isOn', () => {
  it('is off for everyone when disabled', () => {
    expect(
      isOn({ ...flag, enabled: false, rollout_bps: 10_000, merchant_ids: ['mer_1'] }, shop),
    ).toBe(false);
  });
  it('is on for a named merchant at 0%', () => {
    expect(isOn({ ...flag, merchant_ids: ['mer_1'] }, shop)).toBe(true);
  });
  it('stays off outside the listed cities at 100%', () => {
    expect(isOn({ ...flag, cities: ['accra'], rollout_bps: 10_000 }, shop)).toBe(false);
  });
});

it('spreads merchants evenly', () => {
  const inFirstHalf = Array.from({ length: 2_000 }, (_, i) => bucketOf('x', `mer_${i}`)).filter(
    (b) => b < 5_000,
  );
  expect(inFirstHalf.length).toBeGreaterThan(900);
  expect(inFirstHalf.length).toBeLessThan(1_100);
});
