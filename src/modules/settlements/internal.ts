import { many, one, tx, type Db } from '../../lib/db.js';
import { badRequest, conflict } from '../../lib/errors.js';
import type { SettlementLine } from './service.js';

export interface LinePage {
  lines: SettlementLine[];
  next: string | null;
}

/** Open lines up to and including a business date. Ids sort by creation time, so they page well. */
export async function openLines(
  db: Db,
  query: { businessDate: string; currency: string; cursor?: string; limit: number },
): Promise<LinePage> {
  const rows = await many<SettlementLine>(
    db,
    `SELECT sl.* FROM settlement_lines sl
      LEFT JOIN merchants m ON sl.payee_type = 'merchant' AND m.id = sl.payee_id
      WHERE sl.status = 'open' AND sl.business_date <= $1 AND sl.currency = $2
        AND ($3::text IS NULL OR sl.id > $3)
        AND (
          sl.payee_type <> 'merchant'
          OR COALESCE(m.settings->>'payout_schedule', 'daily') <> 'weekly'
          OR $1::date = (
            SELECT max(d)::date
            FROM generate_series(
              date_trunc('week', $1::date),
              date_trunc('week', $1::date) + interval '4 days',
              interval '1 day'
            ) AS d
            WHERE extract(isodow FROM d) BETWEEN 1 AND 5
              AND NOT EXISTS (
                SELECT 1 FROM holidays h WHERE h.city = m.city AND h.day = d::date
              )
          )
        )
      ORDER BY sl.id LIMIT $4`,
    [query.businessDate, query.currency, query.cursor ?? null, query.limit + 1],
  );
  const lines = rows.slice(0, query.limit);
  return { lines, next: rows.length > query.limit ? lines.at(-1)!.id : null };
}

/**
 * Ties lines to a payout before any money moves. All or nothing: if one line is already in another
 * payout nothing is claimed. Claiming again for the same payout is fine.
 */
export async function claimLines(
  payoutId: string,
  lineIds: string[],
): Promise<{ claimed: number; total_minor: number }> {
  return tx(async (db) => {
    const lines = await many<SettlementLine>(
      db,
      'SELECT * FROM settlement_lines WHERE id = ANY($1) ORDER BY id FOR UPDATE',
      [lineIds],
    );
    if (lines.length !== new Set(lineIds).size) {
      throw badRequest('unknown_lines', 'Some settlement lines do not exist');
    }
    const taken = lines.filter((l) => l.payout_id !== null && l.payout_id !== payoutId);
    if (taken.length) {
      throw conflict('lines_taken', 'Some lines belong to another payout', {
        line_ids: taken.map((l) => l.id),
      });
    }
    if (new Set(lines.map((l) => `${l.payee_type}:${l.payee_id}:${l.currency}`)).size > 1) {
      throw badRequest('mixed_payees', 'A payout is for one payee and one currency');
    }
    await db.query(
      `UPDATE settlement_lines SET status = 'claimed', payout_id = $2, claimed_at = COALESCE(claimed_at, now())
        WHERE id = ANY($1) AND status = 'open'`,
      [lineIds, payoutId],
    );
    return {
      claimed: lines.length,
      total_minor: lines.reduce((sum, l) => sum + l.amount_minor, 0),
    };
  });
}

/** A failed payout or a bank reversal after payment returns its lines to the next batch. */
export async function reopenLines(db: Db, payoutId: string) {
  await db.query(
    `UPDATE settlement_lines
      SET status = 'open', payout_id = NULL, claimed_at = NULL, settled_at = NULL
      WHERE payout_id = $1 AND status IN ('claimed', 'settled')`,
    [payoutId],
  );
}

export async function settleLines(db: Db, payoutId: string) {
  await db.query(
    `UPDATE settlement_lines SET status = 'settled', settled_at = now() WHERE payout_id = $1 AND status = 'claimed'`,
    [payoutId],
  );
}

export const payeeDetails = (db: Db, payeeType: 'merchant' | 'rider', payeeId: string) =>
  one<{ name: string; email: string; city: string; status: string }>(
    db,
    payeeType === 'merchant'
      ? 'SELECT name, contact_email AS email, city, status FROM merchants WHERE id = $1'
      : `SELECT u.full_name AS name, u.email, r.city, r.status FROM riders r JOIN users u ON u.id = r.user_id WHERE r.id = $1`,
    [payeeId],
  );
