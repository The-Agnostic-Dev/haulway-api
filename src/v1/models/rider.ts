import { pool } from '../../lib/db.js';
import { Model } from './model.js';

export class Rider extends Model {
  static override table = 'riders';

  static override async find<T extends typeof Model>(
    this: T,
    id: string,
  ): Promise<InstanceType<T> | null> {
    const { rows } = await pool.query(
      `SELECT r.*, u.full_name, u.phone, u.email FROM riders r JOIN users u ON u.id = r.user_id WHERE r.id = $1`,
      [id],
    );
    return rows[0] ? (new this(rows[0]) as InstanceType<T>) : null;
  }

  static async list(
    city: string | undefined,
    online: boolean | undefined,
    limit: number,
    offset: number,
  ) {
    const { rows } = await pool.query(
      `SELECT r.*, u.full_name, u.phone, u.email FROM riders r JOIN users u ON u.id = r.user_id
        WHERE ($1::text IS NULL OR r.city = $1) AND ($2::boolean IS NULL OR r.is_online = $2)
        ORDER BY u.full_name, r.id LIMIT $3 OFFSET $4`,
      [city ?? null, online ?? null, limit, offset],
    );
    return rows.map((row) => new Rider(row));
  }

  override toJSON() {
    const a = this.attributes;
    return {
      id: a.id,
      name: a.full_name,
      phone: a.phone,
      city: a.city,
      vehicle: a.vehicle_type === 'motorbike' ? 'bike' : a.vehicle_type,
      plate: a.plate_number,
      active: a.status === 'active',
      online: a.is_online,
      rating: Number(a.rating).toFixed(1),
    };
  }
}
