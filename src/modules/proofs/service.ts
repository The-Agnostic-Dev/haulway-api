import type pg from 'pg';
import { many, one, type Db } from '../../lib/db.js';
import { badRequest, conflict } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { CODE_NEEDED_FROM } from '../../lib/limits.js';
import { safeEqual } from '../../lib/crypto.js';
import type { OrderRow } from '../orders/types.js';

export type ProofKind = 'code' | 'photo' | 'signature' | 'pickup_photo' | 'return_signature';

export interface ProofInput {
  kind: ProofKind;
  code?: string;
  receivedBy?: string | null;
  photoRef?: string | null;
  lat?: number | null;
  lng?: number | null;
  codCollectedMinor?: number | null;
  note?: string | null;
}

/** Valuable parcels need the recipient's code; a photo is not enough. */
export function assertProof(order: OrderRow, proof: ProofInput) {
  if (proof.kind === 'code') {
    if (!proof.code || !order.delivery_code || !safeEqual(proof.code.trim(), order.delivery_code)) {
      throw badRequest('wrong_code', 'That is not the code for this delivery');
    }
  } else if (order.declared_value_minor >= CODE_NEEDED_FROM[order.currency]) {
    throw badRequest('code_needed', 'Ask the recipient for their delivery code');
  } else if (proof.kind === 'photo' && !proof.photoRef) {
    throw badRequest('photo_needed', 'Take a photo of the parcel');
  } else if (proof.kind === 'signature' && !proof.receivedBy) {
    throw badRequest('name_needed', 'Enter the name of the person who signed');
  }
  if (order.cod_minor > 0 && proof.codCollectedMinor == null) {
    throw badRequest('cash_needed', 'Enter the cash you collected');
  }
  if (order.cod_minor === 0 && proof.codCollectedMinor) {
    throw conflict('no_cash_expected', 'No cash is due on this delivery');
  }
}

export async function saveProof(
  db: pg.PoolClient,
  order: OrderRow,
  riderId: string,
  proof: ProofInput,
) {
  return one(
    db,
    `INSERT INTO delivery_proofs (id, order_id, rider_id, kind, received_by, photo_ref, lat, lng,
                                  cod_collected_minor, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
    [
      newId('prf'),
      order.id,
      riderId,
      proof.kind,
      proof.receivedBy ?? null,
      proof.photoRef ?? null,
      proof.lat ?? null,
      proof.lng ?? null,
      proof.codCollectedMinor ?? null,
      proof.note ?? null,
    ],
  );
}

export const proofsFor = (db: Db, orderId: string) =>
  many(
    db,
    `SELECT id, kind, received_by, photo_ref, lat, lng, cod_collected_minor, note, created_at
       FROM delivery_proofs WHERE order_id = $1 ORDER BY created_at`,
    [orderId],
  );
