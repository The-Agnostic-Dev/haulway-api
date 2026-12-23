import { many, one, type Db } from '../../lib/db.js';
import { cityOf } from '../../lib/cities.js';
import { businessDate, businessDayRange, shiftDay, startOfBusinessDay } from '../../lib/time.js';

/** Start screen of the ops console: one city, one day. */
export async function cityOverview(db: Db, city: string, day: string) {
  const { from, to } = businessDayRange(day, city);
  const orders = await one(
    db,
    `SELECT count(*) FILTER (WHERE status NOT IN ('draft', 'quoted'))::int AS booked,
            count(*) FILTER (WHERE status = 'delivered')::int AS delivered,
            count(*) FILTER (WHERE status = 'cancelled')::int AS cancelled,
            count(*) FILTER (WHERE status IN ('returning', 'returned'))::int AS returned,
            count(*) FILTER (WHERE status IN ('confirmed', 'searching'))::int AS waiting,
            count(*) FILTER (WHERE status = 'delivered' AND delivered_at <= promised_at)::int AS on_time,
            COALESCE(sum(fee_minor + waiting_minor) FILTER (WHERE picked_up_at IS NOT NULL), 0)::bigint AS revenue_minor
       FROM orders WHERE city = $1 AND created_at >= $2 AND created_at < $3`,
    [city, from, to],
  );
  const riders = await one(
    db,
    `SELECT count(*) FILTER (WHERE is_online)::int AS online, count(*)::int AS active FROM riders
      WHERE city = $1 AND status = 'active'`,
    [city],
  );
  const pickup = await one<{ minutes: number | null }>(
    db,
    `SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM assigned_at - confirmed_at) / 60)::float AS minutes
       FROM orders WHERE city = $1 AND assigned_at >= $2 AND assigned_at < $3 AND scheduled_for IS NULL`,
    [city, from, to],
  );
  return {
    city,
    day,
    currency: cityOf(city).currency,
    ...orders,
    on_time_rate: orders.delivered ? orders.on_time / orders.delivered : null,
    riders_online: riders.online,
    riders_active: riders.active,
    median_minutes_to_rider:
      pickup?.minutes === null ? null : Math.round(pickup!.minutes * 10) / 10,
  };
}

export async function merchantDashboard(
  db: Db,
  merchantId: string,
  city: string,
  days: number,
  now = new Date(),
) {
  const today = businessDate(now, city);
  const first = shiftDay(today, 1 - days);
  const from = startOfBusinessDay(first, city);
  const { timezone } = cityOf(city);
  const totals = await one(
    db,
    `SELECT count(*) FILTER (WHERE status NOT IN ('draft', 'quoted', 'cancelled'))::int AS orders,
            count(*) FILTER (WHERE status = 'delivered')::int AS delivered,
            count(*) FILTER (WHERE status = 'returned')::int AS returned,
            count(*) FILTER (WHERE status = 'delivered' AND delivered_at <= promised_at)::int AS on_time,
            COALESCE(sum(fee_minor + waiting_minor) FILTER (WHERE picked_up_at IS NOT NULL), 0)::bigint AS spent_minor,
            COALESCE(sum(cod_minor) FILTER (WHERE status = 'delivered'), 0)::bigint AS cod_minor
       FROM orders WHERE merchant_id = $1 AND created_at >= $2`,
    [merchantId, from],
  );
  const perDay = await many<{ day: string; orders: number; delivered: number }>(
    db,
    `SELECT to_char(created_at AT TIME ZONE $3, 'YYYY-MM-DD') AS day,
            count(*) FILTER (WHERE status NOT IN ('draft', 'quoted', 'cancelled'))::int AS orders,
            count(*) FILTER (WHERE status = 'delivered')::int AS delivered
       FROM orders WHERE merchant_id = $1 AND created_at >= $2 GROUP BY 1`,
    [merchantId, from, timezone],
  );
  const byDay = new Map(perDay.map((d) => [d.day, d]));
  const topAreas = await many(
    db,
    `SELECT z.name, count(*)::int AS orders FROM orders o JOIN zones z ON z.id = o.dropoff_zone_id
      WHERE o.merchant_id = $1 AND o.created_at >= $2 AND o.status NOT IN ('draft', 'quoted', 'cancelled')
      GROUP BY z.name ORDER BY orders DESC, z.name LIMIT 5`,
    [merchantId, from],
  );
  const everBooked = await one<{ booked: number }>(
    db,
    `SELECT count(*)::int AS booked FROM orders
      WHERE merchant_id = $1 AND status NOT IN ('draft', 'quoted')`,
    [merchantId],
  );
  return {
    ...totals,
    hasEverBooked: Boolean(everBooked?.booked),
    on_time_rate: totals.delivered ? totals.on_time / totals.delivered : null,
    days: Array.from({ length: days }, (_, i) => {
      const day = shiftDay(first, i);
      return byDay.get(day) ?? { day, orders: 0, delivered: 0 };
    }),
    top_areas: topAreas,
  };
}
