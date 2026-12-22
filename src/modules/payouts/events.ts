import type pg from 'pg';
import { z } from 'zod';
import { one, tx } from '../../lib/db.js';
import { logger } from '../../lib/logger.js';
import { dayString } from '../../lib/validate.js';
import { publish } from '../events/bus.js';
import { postJournal } from '../ledger/journal.js';
import { payable, platform } from '../ledger/wallets.js';
import { reopenLines, settleLines } from '../settlements/internal.js';
import type { PayoutRow, PayoutStatus } from './service.js';

export const payoutEventBody = z.object({
  event_id: z.string(),
  /** Counts up per payout. Events can arrive late or twice. */
  sequence: z.number().int().min(1),
  payout: z.object({
    id: z.string(),
    payee_type: z.enum(['merchant', 'rider']),
    payee_id: z.string(),
    currency: z.enum(['NGN', 'GHS', 'KES']),
    gross_minor: z.number().int(),
    fee_minor: z.number().int().min(0),
    net_minor: z.number().int(),
    status: z.enum(['pending', 'processing', 'sent', 'paid', 'failed', 'reversed', 'held']),
    provider: z.string().nullable().default(null),
    provider_ref: z.string().nullable().default(null),
    bank_name: z.string().nullable().default(null),
    account_last4: z.string().nullable().default(null),
    failure_reason: z.string().nullable().default(null),
    business_date: dayString,
    paid_at: z.coerce.date().nullable().default(null),
  }),
});

export type PayoutEvent = z.output<typeof payoutEventBody>;

export async function applyPayoutEvent(event: PayoutEvent): Promise<{ applied: boolean }> {
  return tx(async (db) => {
    const incoming = event.payout;
    await db.query(
      `INSERT INTO payouts (id, payee_type, payee_id, currency, gross_minor, fee_minor, net_minor, status, business_date)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8) ON CONFLICT (id) DO NOTHING`,
      [
        incoming.id,
        incoming.payee_type,
        incoming.payee_id,
        incoming.currency,
        incoming.gross_minor,
        incoming.fee_minor,
        incoming.net_minor,
        incoming.business_date,
      ],
    );
    const current = (await one<PayoutRow>(db, 'SELECT * FROM payouts WHERE id = $1 FOR UPDATE', [
      incoming.id,
    ]))!;
    if (event.sequence <= current.last_sequence) {
      if (incoming.status === 'reversed' && current.status === 'reversed') {
        await onStatusChange(db, current.status, event);
        return { applied: true };
      }
      logger.info({ payout: incoming.id, sequence: event.sequence }, 'old payout event ignored');
      return { applied: false };
    }
    await db.query(
      `UPDATE payouts SET status = $2, provider = $3, provider_ref = $4, bank_name = $5, account_last4 = $6,
              failure_reason = $7, paid_at = COALESCE($8, paid_at), gross_minor = $9, fee_minor = $10, net_minor = $11,
              last_sequence = $12, updated_at = now() WHERE id = $1`,
      [
        incoming.id,
        incoming.status,
        incoming.provider,
        incoming.provider_ref,
        incoming.bank_name,
        incoming.account_last4,
        incoming.failure_reason,
        incoming.paid_at,
        incoming.gross_minor,
        incoming.fee_minor,
        incoming.net_minor,
        event.sequence,
      ],
    );
    await onStatusChange(db, current.status, event);
    return { applied: true };
  });
}

async function onStatusChange(db: pg.PoolClient, before: PayoutStatus, event: PayoutEvent) {
  const p = event.payout;
  if (p.status === before && p.status !== 'reversed') return;
  const wallet = payable(p.payee_type, p.payee_id, p.currency);
  const owner = p.payee_type === 'merchant' ? { merchantId: p.payee_id } : { riderId: p.payee_id };
  const details = {
    payout_id: p.id,
    amount_minor: p.net_minor,
    currency: p.currency,
    bank: p.bank_name,
    last4: p.account_last4,
  };
  if (p.status === 'paid') {
    await postJournal(db, {
      kind: 'payout',
      reference: p.id,
      description: `Payout to ${p.bank_name ?? 'bank'} ${p.account_last4 ?? ''}`.trim(),
      movements: [
        { wallet, amountMinor: -p.gross_minor },
        { wallet: platform('revenue', p.currency), amountMinor: p.fee_minor },
        { wallet: platform('cash', p.currency), amountMinor: p.net_minor },
      ],
    });
    await settleLines(db, p.id);
    await publish(db, 'payout.paid', { ...owner, data: details });
  } else if (p.status === 'failed') {
    await reopenLines(db, p.id);
    await publish(db, 'payout.failed', {
      ...owner,
      data: { ...details, reason: p.failure_reason },
    });
  } else if (p.status === 'reversed') {
    // The bank sent the money back after we had marked it paid.
    if (before === 'paid') {
      await postJournal(db, {
        kind: 'payout_reversal',
        reference: p.id,
        description: 'Payout returned by the bank',
        movements: [
          { wallet, amountMinor: p.gross_minor },
          { wallet: platform('revenue', p.currency), amountMinor: -p.fee_minor },
          { wallet: platform('cash', p.currency), amountMinor: -p.net_minor },
        ],
      });
    }
    await reopenLines(db, p.id);
    if (p.status !== before) {
      await publish(db, 'payout.failed', {
        ...owner,
        data: { ...details, reason: p.failure_reason },
      });
    }
  }
}
