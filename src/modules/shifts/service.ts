import { many, one, tx, type Db } from '../../lib/db.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { businessDayRange, minutesBetween } from '../../lib/time.js';

export interface ShiftRow {
  id: string;
  rider_id: string;
  zone_id: string | null;
  starts_at: Date;
  ends_at: Date;
  status: 'planned' | 'started' | 'finished' | 'missed' | 'cancelled';
  clocked_in_at: Date | null;
  clocked_out_at: Date | null;
  created_at: Date;
}

const EARLY_CLOCK_IN_MINUTES = 15;
const LATE_AFTER_MINUTES = 10;
const MAX_SHIFT_HOURS = 12;

export async function planShift(input: {
  riderId: string;
  zoneId: string | null;
  startsAt: Date;
  endsAt: Date;
}): Promise<ShiftRow> {
  const hours = minutesBetween(input.startsAt, input.endsAt) / 60;
  if (hours <= 0) throw badRequest('invalid_shift', 'A shift must end after it starts');
  if (hours > MAX_SHIFT_HOURS)
    throw badRequest('shift_too_long', 'A shift can last 12 hours at most');
  return tx(async (db) => {
    await one(db, 'SELECT id FROM riders WHERE id = $1 FOR UPDATE', [input.riderId]);
    const overlapping = await one(
      db,
      `SELECT 1 FROM rider_shifts WHERE rider_id = $1 AND status IN ('planned', 'started')
          AND starts_at < $3 AND ends_at > $2`,
      [input.riderId, input.startsAt, input.endsAt],
    );
    if (overlapping) throw conflict('shift_overlap', 'This rider already has a shift at that time');
    return (await one<ShiftRow>(
      db,
      `INSERT INTO rider_shifts (id, rider_id, zone_id, starts_at, ends_at) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [newId('shf'), input.riderId, input.zoneId, input.startsAt, input.endsAt],
    ))!;
  });
}

export async function clockIn(db: Db, riderId: string, now = new Date()): Promise<ShiftRow> {
  const shift = await one<ShiftRow>(
    db,
    `UPDATE rider_shifts SET status = 'started', clocked_in_at = $2
      WHERE id = (SELECT id FROM rider_shifts WHERE rider_id = $1 AND status = 'planned'
                     AND starts_at <= $2::timestamptz + make_interval(mins => $3) AND ends_at > $2
                   ORDER BY starts_at LIMIT 1)
      RETURNING *`,
    [riderId, now, EARLY_CLOCK_IN_MINUTES],
  );
  if (!shift) throw conflict('no_shift', 'You have no shift starting now');
  return shift;
}

export async function clockOut(db: Db, riderId: string, now = new Date()): Promise<ShiftRow> {
  const shift = await one<ShiftRow>(
    db,
    `UPDATE rider_shifts SET status = 'finished', clocked_out_at = $2
      WHERE rider_id = $1 AND status = 'started' RETURNING *`,
    [riderId, now],
  );
  if (!shift) throw conflict('not_clocked_in', 'You are not clocked in');
  return shift;
}

export async function cancelShift(db: Db, id: string): Promise<ShiftRow> {
  const shift = await one<ShiftRow>(
    db,
    `UPDATE rider_shifts SET status = 'cancelled' WHERE id = $1 AND status = 'planned' RETURNING *`,
    [id],
  );
  if (!shift) throw notFound('A planned shift with that id');
  return shift;
}

export async function shiftsOn(db: Db, city: string, day: string) {
  const { from, to } = businessDayRange(day, city);
  const rows = await many<ShiftRow & { rider_name: string; zone_name: string | null }>(
    db,
    `SELECT sh.*, u.full_name AS rider_name, z.name AS zone_name
       FROM rider_shifts sh JOIN riders r ON r.id = sh.rider_id JOIN users u ON u.id = r.user_id
       LEFT JOIN zones z ON z.id = sh.zone_id
      WHERE r.city = $1 AND sh.starts_at < $3 AND sh.ends_at > $2 AND sh.status <> 'cancelled'
      ORDER BY sh.starts_at, u.full_name`,
    [city, from, to],
  );
  return rows.map((row) => ({
    ...row,
    late_minutes:
      row.clocked_in_at && minutesBetween(row.starts_at, row.clocked_in_at) > LATE_AFTER_MINUTES
        ? Math.floor(minutesBetween(row.starts_at, row.clocked_in_at))
        : 0,
  }));
}

export const riderShifts = (db: Db, riderId: string) =>
  many<ShiftRow>(
    db,
    `SELECT * FROM rider_shifts WHERE rider_id = $1 AND ends_at > now() - interval '7 days'
      ORDER BY starts_at`,
    [riderId],
  );

/** Hourly: shifts nobody clocked in for, and riders who forgot to clock out. */
export async function closeShifts(db: Db, now = new Date()) {
  const missed = await db.query(
    `UPDATE rider_shifts SET status = 'missed' WHERE status = 'planned' AND ends_at <= $1`,
    [now],
  );
  const forgotten = await db.query(
    `UPDATE rider_shifts SET status = 'finished', clocked_out_at = ends_at
      WHERE status = 'started' AND ends_at <= $1::timestamptz - interval '2 hours'`,
    [now],
  );
  return { missed: missed.rowCount ?? 0, closed: forgotten.rowCount ?? 0 };
}
