import { many, type Db } from '../../lib/db.js';

export interface LedgerProblem {
  kind: 'unbalanced_journal' | 'wallet_drift' | 'hold_drift';
  id: string;
  difference_minor: number;
}

/** Nightly check. Any row here is a bug or a manual change to the database. */
export async function checkLedger(db: Db): Promise<LedgerProblem[]> {
  const journals = await many<{ id: string; diff: number }>(
    db,
    `SELECT journal_id AS id, sum(amount_minor)::bigint AS diff FROM ledger_entries
      GROUP BY journal_id HAVING sum(amount_minor) <> 0`,
  );
  const wallets = await many<{ id: string; diff: number }>(
    db,
    `SELECT w.id, (w.balance_minor - COALESCE(sum(e.amount_minor), 0))::bigint AS diff
       FROM wallets w LEFT JOIN ledger_entries e ON e.wallet_id = w.id
      GROUP BY w.id HAVING w.balance_minor <> COALESCE(sum(e.amount_minor), 0)`,
  );
  const holds = await many<{ id: string; diff: number }>(
    db,
    `SELECT w.id, (w.held_minor - COALESCE(sum(h.amount_minor), 0))::bigint AS diff
       FROM wallets w LEFT JOIN wallet_holds h ON h.wallet_id = w.id AND h.status = 'active'
      GROUP BY w.id HAVING w.held_minor <> COALESCE(sum(h.amount_minor), 0)`,
  );
  return [
    ...journals.map((r) => ({
      kind: 'unbalanced_journal' as const,
      id: r.id,
      difference_minor: r.diff,
    })),
    ...wallets.map((r) => ({ kind: 'wallet_drift' as const, id: r.id, difference_minor: r.diff })),
    ...holds.map((r) => ({ kind: 'hold_drift' as const, id: r.id, difference_minor: r.diff })),
  ];
}
