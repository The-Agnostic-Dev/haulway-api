import { many, one, updateSet, type Db } from '../../lib/db.js';
import { conflict, isUniqueViolation, notFound } from '../../lib/errors.js';
import { insidePolygon, type LatLng } from '../../lib/geo.js';
import { newId } from '../../lib/ids.js';

export interface ZoneRow {
  id: string;
  city: string;
  name: string;
  slug: string;
  polygon: [number, number][];
  is_active: boolean;
  priority: number;
  created_at: Date;
}

const CACHE_MS = 30_000;
const cache = new Map<string, { at: number; zones: ZoneRow[] }>();

export const clearZoneCache = () => cache.clear();

export async function activeZones(db: Db, city: string): Promise<ZoneRow[]> {
  const hit = cache.get(city);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.zones;
  const zones = await many<ZoneRow>(
    db,
    'SELECT * FROM zones WHERE city = $1 AND is_active ORDER BY priority DESC, name',
    [city],
  );
  cache.set(city, { at: Date.now(), zones });
  return zones;
}

/** Zones may overlap (Eko Atlantic sits inside Victoria Island): the highest priority wins. */
export async function findZone(db: Db, city: string, point: LatLng): Promise<ZoneRow | null> {
  const zones = await activeZones(db, city);
  return zones.find((zone) => insidePolygon(point, zone.polygon)) ?? null;
}

export const listZones = (db: Db, city?: string) =>
  many<ZoneRow & { open_orders: number }>(
    db,
    `SELECT z.*, (SELECT count(*)::int FROM orders o WHERE o.pickup_zone_id = z.id
                     AND o.status IN ('confirmed', 'searching')) AS open_orders
       FROM zones z WHERE ($1::text IS NULL OR z.city = $1) ORDER BY z.city, z.name`,
    [city ?? null],
  );

export async function getZone(db: Db, id: string): Promise<ZoneRow> {
  const zone = await one<ZoneRow>(db, 'SELECT * FROM zones WHERE id = $1', [id]);
  if (!zone) throw notFound('That zone');
  return zone;
}

export interface ZoneInput {
  city: string;
  name: string;
  slug: string;
  polygon: [number, number][];
  priority: number;
}

export async function createZone(db: Db, input: ZoneInput): Promise<ZoneRow> {
  try {
    const zone = await one<ZoneRow>(
      db,
      `INSERT INTO zones (id, city, name, slug, polygon, priority)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [
        newId('zon'),
        input.city,
        input.name,
        input.slug,
        JSON.stringify(input.polygon),
        input.priority,
      ],
    );
    clearZoneCache();
    return zone!;
  } catch (error) {
    if (isUniqueViolation(error))
      throw conflict('zone_exists', 'This city has a zone with that name');
    throw error;
  }
}

export async function updateZone(
  db: Db,
  id: string,
  patch: { name?: string; polygon?: [number, number][]; priority?: number; is_active?: boolean },
): Promise<ZoneRow> {
  const zone = await getZone(db, id);
  const set = updateSet({
    ...patch,
    polygon: patch.polygon ? JSON.stringify(patch.polygon) : undefined,
  });
  if (set.empty) return zone;
  const updated = await one<ZoneRow>(db, `UPDATE zones SET ${set.sql} WHERE id = $1 RETURNING *`, [
    id,
    ...set.params,
  ]);
  clearZoneCache();
  return updated!;
}
