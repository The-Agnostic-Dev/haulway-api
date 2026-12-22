import { one, pool } from '../lib/db.js';
import { atLocalTime, businessDate, localMinutes, shiftDay } from '../lib/time.js';
import { windowFor } from '../modules/calendar/service.js';
import { scheduleDispatch } from '../modules/dispatch/schedule.js';
import type { OrderRow } from '../modules/orders/types.js';
import {
  finish,
  seedInvoices,
  seedPayouts,
  seedRatings,
  seedSupport,
  seedToday,
} from './extras.js';
import { seedHistory } from './history.js';
import { seedMerchants, seedRiders, seedStaff } from './people.js';
import { randomFrom } from './random.js';
import { seedReference } from './reference.js';

/** A moment today (or the last open day) when booking is possible, whatever time the seed runs. */
async function bookableMoment(now: Date): Promise<Date> {
  const today = businessDate(now, 'lagos');
  const open = await windowFor(pool, 'lagos', 'standard', today);
  if (open && localMinutes(now, 'lagos') > 10 * 60 && localMinutes(now, 'lagos') < 19 * 60)
    return now;
  for (let i = open ? 0 : 1; ; i++) {
    const day = shiftDay(today, -i);
    if (await windowFor(pool, 'lagos', 'standard', day)) return atLocalTime(day, '12:00', 'lagos');
  }
}

export async function seed(log: (message: string) => void = () => undefined, now = new Date()) {
  const existing = await one<{ count: number }>(pool, 'SELECT count(*)::int AS count FROM users');
  if (existing!.count > 0) {
    log('there is data already, nothing seeded');
    return false;
  }
  const random = randomFrom(20_260_401);
  await seedReference(pool, now);
  const staff = await seedStaff(pool);
  const merchants = await seedMerchants(random, now);
  const riders = await seedRiders(random, now, staff.ops);
  log(`${merchants.size} merchants, ${riders.length} riders`);
  log(`${await seedHistory(random, now, merchants, riders, staff.finance)} past deliveries`);
  await seedRatings(random, riders);
  log(`${await seedPayouts(now)} payouts`);
  await seedInvoices(merchants.get('kola')!, now, staff.finance);
  await seedToday(random, merchants, riders, await bookableMoment(now));
  await seedSupport(merchants, staff.support, staff.ops);
  await finish();
  const searching = await pool.query<OrderRow>(`SELECT * FROM orders WHERE status = 'confirmed'`);
  for (const order of searching.rows) await scheduleDispatch(pool, order);
  return true;
}
