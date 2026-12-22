import { one, type Db } from '../../lib/db.js';
import { newId } from '../../lib/ids.js';
import type { Currency } from '../../lib/money.js';

export interface SettlementLine {
  id: string;
  payee_type: 'merchant' | 'rider';
  payee_id: string;
  order_id: string | null;
  kind: string;
  currency: Currency;
  amount_minor: number;
  business_date: string;
  status: 'open' | 'claimed' | 'settled';
  payout_id: string | null;
  claimed_at: Date | null;
  settled_at: Date | null;
  created_at: Date;
}

export async function addSettlementLine(
  db: Db,
  input: {
    payeeType: 'merchant' | 'rider';
    payeeId: string;
    orderId: string | null;
    kind: string;
    currency: Currency;
    amountMinor: number;
    businessDate: string;
  },
): Promise<SettlementLine | null> {
  if (input.amountMinor === 0) return null;
  return one<SettlementLine>(
    db,
    `INSERT INTO settlement_lines (id, payee_type, payee_id, order_id, kind, currency, amount_minor, business_date)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (order_id, payee_type, payee_id, kind) DO NOTHING RETURNING *`,
    [
      newId('stl'),
      input.payeeType,
      input.payeeId,
      input.orderId,
      input.kind,
      input.currency,
      input.amountMinor,
      input.businessDate,
    ],
  );
}
