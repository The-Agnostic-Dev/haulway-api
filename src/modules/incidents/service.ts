import type pg from 'pg';
import { many, one, tx, Where, type Db } from '../../lib/db.js';
import { conflict, notFound } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { cursorCondition, cursorOrder, decodeCursor, toPage } from '../../lib/pagination.js';
import { setRiderStatus } from '../riders/service.js';

export const INCIDENT_KINDS = [
  'accident',
  'theft',
  'damage',
  'conduct',
  'fraud',
  'vehicle',
  'other',
] as const;
export type IncidentKind = (typeof INCIDENT_KINDS)[number];
export type Severity = 'low' | 'medium' | 'high';

export interface IncidentRow {
  id: string;
  city: string;
  rider_id: string | null;
  order_id: string | null;
  kind: IncidentKind;
  severity: Severity;
  description: string;
  status: 'open' | 'resolved';
  reported_by: string | null;
  resolved_by: string | null;
  resolved_at: Date | null;
  created_at: Date;
}

const POINTS: Record<Severity, number> = { low: 1, medium: 2, high: 4 };
const STRIKE_DAYS = 90;
/** At this many points within 90 days a rider is suspended until ops has spoken to them. */
export const SUSPEND_AT = 5;

export async function reportIncident(
  db: Db,
  input: {
    city: string;
    riderId: string | null;
    orderId: string | null;
    kind: IncidentKind;
    severity: Severity;
    description: string;
    reportedBy: string;
  },
): Promise<IncidentRow> {
  return (await one<IncidentRow>(
    db,
    `INSERT INTO incidents (id, city, rider_id, order_id, kind, severity, description, reported_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
    [
      newId('inc'),
      input.city,
      input.riderId,
      input.orderId,
      input.kind,
      input.severity,
      input.description,
      input.reportedBy,
    ],
  ))!;
}

export async function activePoints(db: Db, riderId: string): Promise<number> {
  const row = await one<{ points: number }>(
    db,
    `SELECT COALESCE(sum(points), 0)::int AS points FROM rider_strikes WHERE rider_id = $1 AND expires_at > now()`,
    [riderId],
  );
  return row!.points;
}

async function addStrike(db: pg.PoolClient, incident: IncidentRow, reason: string) {
  await one(db, 'SELECT id FROM riders WHERE id = $1 FOR UPDATE', [incident.rider_id]);
  await db.query(
    `INSERT INTO rider_strikes (id, rider_id, incident_id, reason, points, expires_at)
     VALUES ($1, $2, $3, $4, $5, now() + make_interval(days => $6))`,
    [newId('str'), incident.rider_id, incident.id, reason, POINTS[incident.severity], STRIKE_DAYS],
  );
  const points = await activePoints(db, incident.rider_id!);
  if (points >= SUSPEND_AT) await setRiderStatus(db, incident.rider_id!, 'suspended');
  return points;
}

export async function resolveIncident(
  id: string,
  input: { by: string; strike: boolean; reason?: string },
): Promise<{ incident: IncidentRow; points: number | null }> {
  return tx(async (db) => {
    const incident = await one<IncidentRow>(
      db,
      'SELECT * FROM incidents WHERE id = $1 FOR UPDATE',
      [id],
    );
    if (!incident) throw notFound('That incident');
    if (incident.status === 'resolved')
      throw conflict('already_resolved', 'This incident is already closed');
    const resolved = await one<IncidentRow>(
      db,
      `UPDATE incidents SET status = 'resolved', resolved_by = $2, resolved_at = now() WHERE id = $1 RETURNING *`,
      [id, input.by],
    );
    const points =
      input.strike && incident.rider_id
        ? await addStrike(db, incident, input.reason ?? incident.description.slice(0, 200))
        : null;
    return { incident: resolved!, points };
  });
}

export async function listIncidents(
  db: Db,
  query: { city?: string; status?: string; riderId?: string; limit: number; cursor?: string },
) {
  const where = new Where()
    .addIf(query.city, 'i.city = ?', query.city)
    .addIf(query.status, 'i.status = ?', query.status)
    .addIf(query.riderId, 'i.rider_id = ?', query.riderId);
  const cursor = decodeCursor(query.cursor);
  if (cursor) where.add(cursorCondition('i'), cursor.at, cursor.id);
  const rows = await many<IncidentRow & { rider_name: string | null; code: string | null }>(
    db,
    `SELECT i.*, u.full_name AS rider_name, o.code FROM incidents i LEFT JOIN riders r ON r.id = i.rider_id
       LEFT JOIN users u ON u.id = r.user_id LEFT JOIN orders o ON o.id = i.order_id
       ${where.sql} ${cursorOrder('i')} LIMIT ${where.param(query.limit + 1)}`,
    where.params,
  );
  return toPage(rows, query.limit);
}

export const strikesOf = (db: Db, riderId: string) =>
  many(
    db,
    'SELECT id, reason, points, expires_at, created_at FROM rider_strikes WHERE rider_id = $1 ORDER BY created_at DESC',
    [riderId],
  );
