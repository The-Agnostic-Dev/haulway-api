import { pool } from '../../lib/db.js';
import { toMajorString } from '../../lib/money.js';
import { legacyService, legacyStatus } from '../compat.js';
import { Model } from './model.js';
import { Rider } from './rider.js';
import { Store } from './store.js';

export class Order extends Model {
  static override table = 'orders';
  static override searchable = ['code', 'recipient_name', 'recipient_phone', 'merchant_reference'];

  static async findByCode(code: string): Promise<Order | null> {
    const { rows } = await pool.query('SELECT * FROM orders WHERE code = $1', [code.toUpperCase()]);
    return rows[0] ? new Order(rows[0]) : null;
  }

  store = () => Store.find(this.get('store_id'));
  rider = async () => (this.get('rider_id') ? Rider.find(this.get('rider_id')) : null);

  async timeline() {
    const { rows } = await pool.query(
      `SELECT to_state, created_at FROM order_events WHERE order_id = $1 AND to_state IS NOT NULL ORDER BY id`,
      [this.id],
    );
    const steps = rows.map((row) => ({ status: legacyStatus(row.to_state), at: row.created_at }));
    // Several new states map to one old state. The plugin shows each only once.
    return steps.filter((step, i) => step.status !== steps[i - 1]?.status);
  }

  override toJSON() {
    const a = this.attributes;
    return {
      id: a.id,
      tracking_number: a.code,
      reference: a.merchant_reference,
      status: legacyStatus(a.status),
      service: legacyService(a.service),
      store_id: a.store_id,
      recipient: { name: a.recipient_name, phone: a.recipient_phone, address: a.dropoff_address },
      size: a.package_size,
      currency: a.currency,
      delivery_fee: toMajorString(a.fee_minor),
      waiting_fee: toMajorString(a.waiting_minor),
      cash_on_delivery: toMajorString(a.cod_minor),
      rider_id: a.rider_id,
      note: a.dropoff_note,
      created_at: a.created_at,
      delivered_at: a.delivered_at,
      cancelled_at: a.cancelled_at,
    };
  }
}
