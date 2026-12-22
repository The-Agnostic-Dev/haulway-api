import type { Column } from '../../lib/csv.js';
import { many, type Db } from '../../lib/db.js';
import { toMajorString } from '../../lib/money.js';
import { formatLocal, businessDate, businessDayRange } from '../../lib/time.js';
import { eachOrder, type OrderListRow } from '../orders/repository.js';

export interface ReportInput {
  city: string;
  from: string;
  to: string;
  merchantId: string | null;
}

export interface Report {
  title: string;
  staffOnly: boolean;
  run(db: Db, input: ReportInput): Promise<{ rows: any[]; columns: Column<any>[] }>;
}

const bounds = (input: ReportInput) => ({
  from: businessDayRange(input.from, input.city).from,
  to: businessDayRange(input.to, input.city).to,
});

const local = (value: Date | null, city: string) =>
  value ? `${businessDate(value, city)} ${formatLocal(value, city, 'time')}` : '';

export const REPORTS: Record<string, Report> = {
  deliveries: {
    title: 'Deliveries',
    staffOnly: false,
    async run(db, input) {
      const rows: OrderListRow[] = [];
      for await (const order of eachOrder(db, {
        ...bounds(input),
        city: input.city,
        merchantId: input.merchantId,
      })) {
        rows.push(order);
      }
      return {
        rows,
        columns: [
          { header: 'Code', value: (o) => o.code },
          { header: 'Reference', value: (o) => o.merchant_reference },
          { header: 'Booked', value: (o) => local(o.created_at, o.city) },
          { header: 'Status', value: (o) => o.status.replaceAll('_', ' ') },
          { header: 'Merchant', value: (o) => o.merchant_name },
          { header: 'Store', value: (o) => o.store_name },
          { header: 'Recipient', value: (o) => o.recipient_name },
          { header: 'Phone', value: (o) => o.recipient_phone },
          { header: 'Address', value: (o) => o.dropoff_address },
          { header: 'Fee', value: (o) => toMajorString(o.fee_minor) },
          { header: 'Waiting', value: (o) => toMajorString(o.waiting_minor) },
          { header: 'Cash on delivery', value: (o) => toMajorString(o.cod_minor) },
          { header: 'Currency', value: (o) => o.currency },
          { header: 'Rider', value: (o) => o.rider_name },
          { header: 'Delivered', value: (o) => local(o.delivered_at, o.city) },
          {
            header: 'On time',
            value: (o) =>
              o.delivered_at && o.promised_at
                ? o.delivered_at <= o.promised_at
                  ? 'yes'
                  : 'no'
                : '',
          },
        ],
      };
    },
  },

  cash: {
    title: 'Cash on delivery',
    staffOnly: false,
    async run(db, input) {
      const { from, to } = bounds(input);
      const rows = await many(
        db,
        `SELECT c.*, o.code, m.name AS merchant_name, u.full_name AS rider_name, l.status AS line_status, l.payout_id
           FROM cod_collections c JOIN orders o ON o.id = c.order_id JOIN merchants m ON m.id = c.merchant_id
           JOIN riders r ON r.id = c.rider_id JOIN users u ON u.id = r.user_id
           LEFT JOIN settlement_lines l ON l.order_id = c.order_id AND l.kind = 'cod'
          WHERE o.city = $1 AND c.collected_at >= $2 AND c.collected_at < $3 AND ($4::text IS NULL OR c.merchant_id = $4)
          ORDER BY c.collected_at`,
        [input.city, from, to, input.merchantId],
      );
      const stage = (r: any) =>
        r.status === 'with_rider'
          ? 'with rider'
          : r.line_status === 'settled'
            ? 'paid out'
            : 'in next payout';
      return {
        rows,
        columns: [
          { header: 'Delivery', value: (r) => r.code },
          { header: 'Collected', value: (r) => local(r.collected_at, input.city) },
          { header: 'Merchant', value: (r) => r.merchant_name },
          { header: 'Rider', value: (r) => r.rider_name },
          { header: 'Amount', value: (r) => toMajorString(r.collected_minor) },
          { header: 'Currency', value: (r) => r.currency },
          { header: 'Stage', value: stage },
          { header: 'Payout', value: (r) => r.payout_id },
        ],
      };
    },
  },

  riders: {
    title: 'Rider performance',
    staffOnly: true,
    async run(db, input) {
      const { from, to } = bounds(input);
      const rows = await many(
        db,
        `SELECT r.id, u.full_name AS name, r.vehicle_type, r.rating,
                count(o.id) FILTER (WHERE o.status = 'delivered')::int AS delivered,
                count(o.id) FILTER (WHERE o.status = 'returned')::int AS returned,
                count(o.id) FILTER (WHERE o.status = 'delivered' AND o.delivered_at <= o.promised_at)::int AS on_time,
                (SELECT count(*)::int FROM dispatch_offers d WHERE d.rider_id = r.id AND d.created_at >= $2 AND d.created_at < $3) AS offers,
                (SELECT count(*)::int FROM dispatch_offers d WHERE d.rider_id = r.id AND d.status IN ('accepted', 'dropped')
                    AND d.created_at >= $2 AND d.created_at < $3) AS accepted,
                (SELECT COALESCE(sum(e.amount_minor), 0)::bigint FROM rider_earnings e WHERE e.rider_id = r.id
                    AND e.business_date BETWEEN $4 AND $5) AS earned_minor
           FROM riders r JOIN users u ON u.id = r.user_id
           LEFT JOIN orders o ON o.rider_id = r.id AND o.picked_up_at >= $2 AND o.picked_up_at < $3
          WHERE r.city = $1 AND r.status <> 'pending' GROUP BY r.id, u.full_name ORDER BY delivered DESC, u.full_name`,
        [input.city, from, to, input.from, input.to],
      );
      const percent = (part: number, whole: number) =>
        whole ? `${Math.round((part / whole) * 100)}%` : '';
      return {
        rows,
        columns: [
          { header: 'Rider', value: (r) => r.name },
          { header: 'Vehicle', value: (r) => r.vehicle_type },
          { header: 'Rating', value: (r) => r.rating },
          { header: 'Delivered', value: (r) => r.delivered },
          { header: 'Returned', value: (r) => r.returned },
          { header: 'On time', value: (r) => percent(r.on_time, r.delivered) },
          { header: 'Accepted', value: (r) => percent(r.accepted, r.offers) },
          { header: 'Earned', value: (r) => toMajorString(r.earned_minor) },
        ],
      };
    },
  },

  revenue: {
    title: 'Revenue by merchant',
    staffOnly: true,
    async run(db, input) {
      const { from, to } = bounds(input);
      const rows = await many(
        db,
        `SELECT m.id, m.name, m.currency,
                COALESCE(sum(-e.amount_minor) FILTER (WHERE j.kind = 'delivery_fee'), 0)::bigint AS fees,
                COALESCE(sum(-e.amount_minor) FILTER (WHERE j.kind = 'waiting_fee'), 0)::bigint AS waiting,
                COALESCE(sum(e.amount_minor) FILTER (WHERE j.kind = 'delivery_fee_refund'), 0)::bigint AS refunds,
                count(DISTINCT j.order_id) FILTER (WHERE j.kind = 'delivery_fee')::int AS deliveries
           FROM merchants m JOIN wallets w ON w.owner_type = 'merchant' AND w.owner_id = m.id AND w.kind = 'main'
           JOIN ledger_entries e ON e.wallet_id = w.id AND e.created_at >= $2 AND e.created_at < $3
           JOIN ledger_journals j ON j.id = e.journal_id AND j.kind IN ('delivery_fee', 'waiting_fee', 'delivery_fee_refund')
          WHERE m.city = $1 GROUP BY m.id ORDER BY fees DESC`,
        [input.city, from, to],
      );
      return {
        rows,
        columns: [
          { header: 'Merchant', value: (r) => r.name },
          { header: 'Deliveries', value: (r) => r.deliveries },
          { header: 'Fees', value: (r) => toMajorString(r.fees) },
          { header: 'Waiting', value: (r) => toMajorString(r.waiting) },
          { header: 'Refunds', value: (r) => toMajorString(r.refunds) },
          { header: 'Net', value: (r) => toMajorString(r.fees + r.waiting - r.refunds) },
          { header: 'Currency', value: (r) => r.currency },
        ],
      };
    },
  },
};

export type ReportName = keyof typeof REPORTS;
