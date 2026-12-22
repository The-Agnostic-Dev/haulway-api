import { beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../src/lib/db.js';
import {
  addWorkingDays,
  checkAvailability,
  isWorkingDay,
} from '../src/modules/calendar/service.js';
import { addOfficeMinutes } from '../src/modules/support/sla.js';

beforeAll(async () => {
  await pool.query(
    `UPDATE service_windows SET opens_at = '07:00', closes_at = '21:00', cutoff_at = '15:00' WHERE service = 'same_day'`,
  );
  await pool.query(
    `INSERT INTO holidays VALUES ('lagos', '2031-04-14', 'Test holiday') ON CONFLICT DO NOTHING`,
  );
});

describe('same day deliveries', () => {
  it('stop at the cutoff in local time', async () => {
    // 15:00 in Lagos is 14:00 UTC, in Nairobi 12:00 UTC. A Tuesday.
    const at = (utc: string) => new Date(`2031-04-15T${utc}:00Z`);
    expect(
      (await checkAvailability(pool, 'lagos', 'same_day', at('13:59'), at('13:59'))).available,
    ).toBe(true);
    expect(
      await checkAvailability(pool, 'lagos', 'same_day', at('14:00'), at('14:00')),
    ).toMatchObject({
      available: false,
      reason: 'past_cutoff',
      nextDay: '2031-04-16',
    });
    expect(
      (await checkAvailability(pool, 'nairobi', 'same_day', at('12:00'), at('12:00'))).available,
    ).toBe(false);
  });
});

describe('working days', () => {
  it('skip weekends and holidays of that city', async () => {
    expect(await isWorkingDay(pool, 'lagos', '2031-04-14')).toBe(false);
    // Friday plus one: Monday is a holiday in Lagos, not in Nairobi.
    expect(await addWorkingDays(pool, 'lagos', '2031-04-11', 1)).toBe('2031-04-15');
  });

  it('support time stops at night and at the weekend', async () => {
    const friday = new Date('2031-04-18T18:50:00Z'); // 19:50 in Lagos
    await pool.query(`DELETE FROM holidays WHERE day BETWEEN '2031-04-17' AND '2031-04-22'`);
    const due = await addOfficeMinutes(pool, 'lagos', friday, 30);
    expect(due.toISOString()).toBe('2031-04-21T07:20:00.000Z');
  });
});
