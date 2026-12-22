import { many, one, type Db } from '../../lib/db.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { businessDate } from '../../lib/time.js';
import type { RiderRow, VehicleType } from './service.js';

export const DOCUMENT_KINDS = [
  'national_id',
  'licence',
  'insurance',
  'vehicle_papers',
  'guarantor',
] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

export interface DocumentRow {
  id: string;
  rider_id: string;
  kind: DocumentKind;
  file_ref: string;
  status: 'submitted' | 'approved' | 'rejected';
  expires_on: string | null;
  note: string | null;
  reviewed_by: string | null;
  reviewed_at: Date | null;
  created_at: Date;
}

const NEEDED: Record<VehicleType, DocumentKind[]> = {
  bicycle: ['national_id', 'guarantor'],
  motorbike: ['national_id', 'guarantor', 'licence', 'vehicle_papers'],
  car: ['national_id', 'guarantor', 'licence', 'vehicle_papers', 'insurance'],
  van: ['national_id', 'guarantor', 'licence', 'vehicle_papers', 'insurance'],
};

const EXPIRES: DocumentKind[] = ['licence', 'insurance', 'vehicle_papers'];

export const listDocuments = (db: Db, riderId: string) =>
  many<DocumentRow>(
    db,
    'SELECT * FROM rider_documents WHERE rider_id = $1 ORDER BY kind, created_at DESC',
    [riderId],
  );

/** A document is good until the end of the day it expires on. */
export async function missingDocuments(
  db: Db,
  rider: Pick<RiderRow, 'id' | 'vehicle_type' | 'city'>,
  now = new Date(),
): Promise<DocumentKind[]> {
  const today = businessDate(now, rider.city);
  const valid = await many<{ kind: DocumentKind }>(
    db,
    `SELECT DISTINCT kind FROM rider_documents
      WHERE rider_id = $1 AND status = 'approved' AND (expires_on IS NULL OR expires_on >= $2)`,
    [rider.id, today],
  );
  const have = new Set(valid.map((d) => d.kind));
  return NEEDED[rider.vehicle_type].filter((kind) => !have.has(kind));
}

export async function submitDocument(
  db: Db,
  riderId: string,
  input: { kind: DocumentKind; file_ref: string; expires_on?: string | null },
): Promise<DocumentRow> {
  if (EXPIRES.includes(input.kind) && !input.expires_on) {
    throw badRequest('expiry_needed', 'Enter the expiry date on the document');
  }
  return (await one<DocumentRow>(
    db,
    `INSERT INTO rider_documents (id, rider_id, kind, file_ref, expires_on) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [newId('doc'), riderId, input.kind, input.file_ref, input.expires_on ?? null],
  ))!;
}

export async function reviewDocument(
  db: Db,
  id: string,
  input: { approve: boolean; note?: string | null; reviewerId: string },
): Promise<DocumentRow> {
  const doc = await one<DocumentRow>(db, 'SELECT * FROM rider_documents WHERE id = $1', [id]);
  if (!doc) throw notFound('That document');
  if (doc.status !== 'submitted')
    throw conflict('already_reviewed', 'This document was already reviewed');
  if (!input.approve && !input.note)
    throw badRequest('note_needed', 'Tell the rider what to change');
  return (await one<DocumentRow>(
    db,
    `UPDATE rider_documents SET status = $2, note = $3, reviewed_by = $4, reviewed_at = now()
      WHERE id = $1 RETURNING *`,
    [id, input.approve ? 'approved' : 'rejected', input.note ?? null, input.reviewerId],
  ))!;
}

/** For the daily reminder: approved documents that end within the given days and have no successor. */
export const expiringDocuments = (db: Db, city: string, today: string, days: number) =>
  many<DocumentRow & { user_id: string; full_name: string; email: string }>(
    db,
    `SELECT d.*, r.user_id, u.full_name, u.email FROM rider_documents d
       JOIN riders r ON r.id = d.rider_id JOIN users u ON u.id = r.user_id
      WHERE r.city = $1 AND r.status = 'active' AND d.status = 'approved'
        AND d.expires_on BETWEEN $2::date AND $2::date + $3::int
        AND NOT EXISTS (SELECT 1 FROM rider_documents n WHERE n.rider_id = d.rider_id AND n.kind = d.kind
                          AND n.status IN ('approved', 'submitted') AND n.expires_on > d.expires_on)`,
    [city, today, days],
  );
