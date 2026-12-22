import { Model } from './model.js';

export class Store extends Model {
  static override table = 'stores';
  static override searchable = ['name', 'address'];

  override toJSON() {
    const a = this.attributes;
    return {
      id: a.id,
      name: a.name,
      address: a.address,
      city: a.city,
      latitude: a.lat,
      longitude: a.lng,
      contact: { name: a.contact_name, phone: a.contact_phone },
      default: a.is_default,
      hours: { open: String(a.opens_at).slice(0, 5), close: String(a.closes_at).slice(0, 5) },
    };
  }
}
