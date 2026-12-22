import { many, one, type Db } from '../../lib/db.js';
import { addDays, atLocalTime, businessDate, shiftDay, weekdayOf } from '../../lib/time.js';

export type Service = 'standard' | 'same_day' | 'scheduled';

export interface ServiceWindow {
  city: string;
  service: Service;
  weekday: number;
  opens_at: string;
  closes_at: string;
  cutoff_at: string | null;
  capacity: number | null;
}

export async function isHoliday(db: Db, city: string, day: string): Promise<boolean> {
  return (
    (await one(db, 'SELECT 1 FROM holidays WHERE city = $1 AND day = $2', [city, day])) !== null
  );
}

export const listHolidays = (db: Db, city: string, year: number) =>
  many<{ day: string; name: string }>(
    db,
    `SELECT day, name FROM holidays WHERE city = $1 AND extract(year FROM day) = $2 ORDER BY day`,
    [city, year],
  );

export async function windowFor(
  db: Db,
  city: string,
  service: Service,
  day: string,
): Promise<ServiceWindow | null> {
  if (await isHoliday(db, city, day)) return null;
  return one<ServiceWindow>(
    db,
    'SELECT * FROM service_windows WHERE city = $1 AND service = $2 AND weekday = $3',
    [city, service, weekdayOf(day)],
  );
}

export async function bookedOn(
  db: Db,
  city: string,
  service: Service,
  day: string,
): Promise<number> {
  const from = atLocalTime(day, '00:00', city);
  const to = atLocalTime(shiftDay(day, 1), '00:00', city);
  const row = await one<{ count: number }>(
    db,
    `SELECT count(*)::int AS count FROM orders
      WHERE city = $1 AND service = $2 AND status NOT IN ('draft', 'quoted', 'cancelled')
        AND COALESCE(scheduled_for, confirmed_at, created_at) >= $3
        AND COALESCE(scheduled_for, confirmed_at, created_at) < $4`,
    [city, service, from, to],
  );
  return row!.count;
}

export type Availability =
  | { available: true; day: string; opensAt: Date; closesAt: Date; left: number | null }
  | { available: false; reason: 'closed' | 'past_cutoff' | 'full'; nextDay: string | null };

/** Can this service still be booked for the day `at` falls on? */
export async function checkAvailability(
  db: Db,
  city: string,
  service: Service,
  at: Date,
  now = new Date(),
): Promise<Availability> {
  const day = businessDate(at, city);
  const window = await windowFor(db, city, service, day);
  const refuse = async (reason: 'closed' | 'past_cutoff' | 'full'): Promise<Availability> => ({
    available: false,
    reason,
    nextDay: await nextOpenDay(db, city, service, day),
  });
  if (!window) return refuse('closed');
  const opensAt = atLocalTime(day, window.opens_at, city);
  const closesAt = atLocalTime(day, window.closes_at, city);
  const cutoff = window.cutoff_at ? atLocalTime(day, window.cutoff_at, city) : closesAt;
  if (at >= closesAt) return refuse('closed');
  if (now >= cutoff) return refuse('past_cutoff');
  if (window.capacity === null) return { available: true, day, opensAt, closesAt, left: null };
  const left = window.capacity - (await bookedOn(db, city, service, day));
  return left > 0 ? { available: true, day, opensAt, closesAt, left } : refuse('full');
}

export async function nextOpenDay(
  db: Db,
  city: string,
  service: Service,
  after: string,
  horizonDays = 14,
): Promise<string | null> {
  for (let i = 1; i <= horizonDays; i++) {
    const day = shiftDay(after, i);
    const window = await windowFor(db, city, service, day);
    if (window && window.capacity !== 0) return day;
  }
  return null;
}

/** Monday to Friday and not a public holiday. Payouts and invoice due dates use this. */
export async function isWorkingDay(db: Db, city: string, day: string): Promise<boolean> {
  const weekday = weekdayOf(day);
  return weekday !== 0 && weekday !== 6 && !(await isHoliday(db, city, day));
}

export async function addWorkingDays(db: Db, city: string, day: string, count: number) {
  let current = day;
  let left = count;
  while (left > 0) {
    current = shiftDay(current, 1);
    if (await isWorkingDay(db, city, current)) left -= 1;
  }
  return current;
}

/** The slots the booking screen offers: every full hour a service is open, for the coming days. */
export async function scheduleSlots(db: Db, city: string, days = 5, now = new Date()) {
  const slots: { day: string; starts_at: Date; ends_at: Date }[] = [];
  for (let i = 0; i < days; i++) {
    const day = businessDate(addDays(now, i), city);
    const window = await windowFor(db, city, 'scheduled', day);
    if (!window) continue;
    const closes = atLocalTime(day, window.closes_at, city);
    let start = atLocalTime(day, window.opens_at, city);
    while (start.getTime() + 3_600_000 <= closes.getTime()) {
      const end = new Date(start.getTime() + 3_600_000);
      // Leave an hour to find a rider.
      if (start.getTime() - now.getTime() >= 3_600_000)
        slots.push({ day, starts_at: start, ends_at: end });
      start = end;
    }
  }
  return slots;
}
