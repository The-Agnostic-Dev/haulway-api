import { expect, it } from 'vitest';
import { ORDER_STATUSES } from '../modules/orders/types.js';
import { legacyService, legacyStatus, serviceFrom, statusesFor } from './compat.js';

it('maps every state to an old one and back', () => {
  for (const status of ORDER_STATUSES) expect(statusesFor(legacyStatus(status))).toContain(status);
});

it('keeps the old name of same day deliveries', () => {
  expect(serviceFrom('express')).toBe('same_day');
  expect(legacyService('same_day')).toBe('express');
  expect(serviceFrom(undefined)).toBe('standard');
  expect(() => serviceFrom('drone')).toThrow('drone');
});
