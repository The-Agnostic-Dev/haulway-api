import type { Db } from '../../lib/db.js';
import { addMinutes } from '../../lib/time.js';
import { enqueue } from '../jobs/queue.js';
import type { OrderRow } from '../orders/types.js';

/** Start looking for a rider this long before the slot. */
export const SCHEDULED_LEAD_MINUTES = 45;

export async function scheduleDispatch(
  db: Db,
  order: Pick<OrderRow, 'id' | 'scheduled_for'>,
): Promise<void> {
  const runAt = order.scheduled_for
    ? addMinutes(order.scheduled_for, -SCHEDULED_LEAD_MINUTES)
    : new Date();
  await enqueue(
    db,
    'dispatch.start',
    { orderId: order.id },
    { dedupeKey: order.id, runAt: runAt > new Date() ? runAt : undefined },
  );
}
