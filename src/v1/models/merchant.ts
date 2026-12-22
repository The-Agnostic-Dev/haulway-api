import { toMajorString } from '../../lib/money.js';
import { Model } from './model.js';

export class Merchant extends Model {
  static override table = 'merchants';
  static override searchable = ['name', 'contact_email', 'contact_phone'];
  static override hidden = ['settings'];

  override toJSON() {
    const a = this.attributes;
    return {
      id: a.id,
      name: a.name,
      email: a.contact_email,
      phone: a.contact_phone,
      city: a.city,
      currency: a.currency,
      status: a.status,
      credit_limit: toMajorString(a.credit_limit_minor),
      created_at: a.created_at,
    };
  }
}
