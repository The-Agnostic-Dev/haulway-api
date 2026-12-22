import { one, type Db } from '../../lib/db.js';
import { sendNotification } from '../notifications/service.js';
import type { TemplateName } from '../notifications/templates.js';
import type { OrderRow } from '../orders/types.js';

export async function notifyRider(
  db: Db,
  riderId: string,
  template: TemplateName,
  input: { order?: OrderRow; dedupeKey?: string; data?: Record<string, unknown> },
) {
  const rider = await one<{ user_id: string; phone: string | null; full_name: string }>(
    db,
    `SELECT r.user_id, u.phone, u.full_name FROM riders r JOIN users u ON u.id = r.user_id WHERE r.id = $1`,
    [riderId],
  );
  if (!rider) return;
  await sendNotification(db, {
    channel: 'push',
    template,
    recipient: rider.user_id,
    userId: rider.user_id,
    orderId: input.order?.id,
    dedupeKey: input.dedupeKey,
    data: {
      name: rider.full_name,
      code: input.order?.code,
      currency: input.order?.currency,
      address: input.order?.dropoff_address,
      ...input.data,
    },
  });
}
