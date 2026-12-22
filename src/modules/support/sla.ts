import type { Db } from '../../lib/db.js';
import { atLocalTime, businessDate, shiftDay } from '../../lib/time.js';
import { isWorkingDay } from '../calendar/service.js';

export type Priority = 'low' | 'normal' | 'high' | 'urgent';

/** Minutes of support time. Urgent runs around the clock, the rest only while support is open. */
const TARGETS: Record<Priority, { respond: number; resolve: number; clock: 'always' | 'office' }> =
  {
    urgent: { respond: 15, resolve: 4 * 60, clock: 'always' },
    high: { respond: 60, resolve: 8 * 60, clock: 'office' },
    normal: { respond: 4 * 60, resolve: 24 * 60, clock: 'office' },
    low: { respond: 8 * 60, resolve: 40 * 60, clock: 'office' },
  };

const OPENS = '08:00';
const CLOSES = '20:00';

/** Adds support minutes to a time: 30 minutes from 19:50 on Friday is 08:20 on Monday. */
export async function addOfficeMinutes(
  db: Db,
  city: string,
  from: Date,
  minutes: number,
): Promise<Date> {
  let day = businessDate(from, city);
  let cursor = from;
  let left = minutes * 60_000;
  for (let i = 0; i < 60; i++) {
    if (await isWorkingDay(db, city, day)) {
      const opens = atLocalTime(day, OPENS, city);
      const closes = atLocalTime(day, CLOSES, city);
      if (cursor < opens) cursor = opens;
      const room = closes.getTime() - cursor.getTime();
      if (room > 0) {
        if (left <= room) return new Date(cursor.getTime() + left);
        left -= room;
      }
    }
    day = shiftDay(day, 1);
    cursor = atLocalTime(day, OPENS, city);
  }
  throw new Error('No working day within 60 days');
}

export async function deadlines(db: Db, city: string, priority: Priority, from: Date) {
  const target = TARGETS[priority];
  if (target.clock === 'always') {
    return {
      respondBy: new Date(from.getTime() + target.respond * 60_000),
      resolveBy: new Date(from.getTime() + target.resolve * 60_000),
    };
  }
  return {
    respondBy: await addOfficeMinutes(db, city, from, target.respond),
    resolveBy: await addOfficeMinutes(db, city, from, target.resolve),
  };
}
