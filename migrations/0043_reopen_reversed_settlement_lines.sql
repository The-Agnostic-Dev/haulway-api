UPDATE settlement_lines
SET status = 'open', payout_id = NULL, claimed_at = NULL, settled_at = NULL
WHERE status = 'settled'
  AND payout_id IN (
    SELECT p.id
      FROM payouts p
      JOIN ledger_journals j ON j.kind = 'payout_reversal' AND j.reference = p.id
     WHERE p.status = 'reversed'
  );
