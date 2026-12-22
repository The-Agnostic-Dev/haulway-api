import { many, one, pool, type Db } from '../../lib/db.js';
import { newId } from '../../lib/ids.js';
import { enqueue } from '../jobs/queue.js';
import { deliverMessage } from './channels.js';
import { render, type Channel, type TemplateName } from './templates.js';

export interface NotificationRow {
  id: string;
  channel: Channel;
  recipient: string;
  template: string;
  locale: string;
  subject: string | null;
  body: string;
  data: Record<string, unknown>;
  order_id: string | null;
  user_id: string | null;
  dedupe_key: string | null;
  status: 'queued' | 'sent' | 'failed';
  attempts: number;
  sent_at: Date | null;
  read_at: Date | null;
  created_at: Date;
}

/**
 * Writes the message in the caller's transaction and queues it. The dedupe key makes a job that
 * runs twice harmless: the second insert does nothing.
 */
export async function sendNotification(
  db: Db,
  input: {
    channel: Channel;
    template: TemplateName;
    recipient: string;
    data: Record<string, unknown>;
    locale?: string;
    orderId?: string;
    userId?: string;
    dedupeKey?: string;
  },
): Promise<NotificationRow | null> {
  const locale = input.locale ?? 'en';
  const { subject, body } = render(input.template, locale, input.data);
  const row = await one<NotificationRow>(
    db,
    `INSERT INTO notifications (id, channel, recipient, template, locale, subject, body, data, order_id, user_id, dedupe_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (dedupe_key) DO NOTHING RETURNING *`,
    [
      newId('ntf'),
      input.channel,
      input.recipient,
      input.template,
      locale,
      subject ?? null,
      body,
      JSON.stringify(input.data),
      input.orderId ?? null,
      input.userId ?? null,
      input.dedupeKey ?? null,
    ],
  );
  if (row)
    await enqueue(db, 'notification.send', { id: row.id }, { dedupeKey: row.id, maxAttempts: 5 });
  return row;
}

/** Job. A message that was already sent is not sent again. */
export async function dispatchNotification(id: string) {
  const row = await one<NotificationRow>(
    pool,
    `UPDATE notifications SET attempts = attempts + 1 WHERE id = $1 AND status <> 'sent' RETURNING *`,
    [id],
  );
  if (!row) return;
  try {
    await deliverMessage(row);
    await pool.query(`UPDATE notifications SET status = 'sent', sent_at = now() WHERE id = $1`, [
      id,
    ]);
  } catch (error) {
    await pool.query(`UPDATE notifications SET status = 'failed' WHERE id = $1`, [id]);
    throw error;
  }
}

export type PreferenceEvent =
  'delivered' | 'returned' | 'failed_attempt' | 'low_balance' | 'payout' | 'invoice';
export const PREFERENCE_EVENTS: PreferenceEvent[] = [
  'delivered',
  'returned',
  'failed_attempt',
  'low_balance',
  'payout',
  'invoice',
];
/** Off until a shop asks for it: a busy shop would get hundreds a day. */
const OFF_BY_DEFAULT: PreferenceEvent[] = ['delivered'];

export async function preferences(
  db: Db,
  merchantId: string,
): Promise<Record<PreferenceEvent, boolean>> {
  const rows = await many<{ event: PreferenceEvent; enabled: boolean }>(
    db,
    `SELECT event, enabled FROM notification_preferences WHERE merchant_id = $1 AND channel = 'email'`,
    [merchantId],
  );
  const saved = new Map(rows.map((r) => [r.event, r.enabled]));
  return Object.fromEntries(
    PREFERENCE_EVENTS.map((e) => [e, saved.get(e) ?? !OFF_BY_DEFAULT.includes(e)]),
  ) as Record<PreferenceEvent, boolean>;
}

export async function savePreferences(
  db: Db,
  merchantId: string,
  changes: Partial<Record<PreferenceEvent, boolean>>,
) {
  for (const [event, enabled] of Object.entries(changes)) {
    await db.query(
      `INSERT INTO notification_preferences (merchant_id, event, channel, enabled) VALUES ($1, $2, 'email', $3)
       ON CONFLICT (merchant_id, event, channel) DO UPDATE SET enabled = excluded.enabled`,
      [merchantId, event, enabled],
    );
  }
  return preferences(db, merchantId);
}

export const inbox = (db: Db, userId: string, limit = 50) =>
  many<NotificationRow>(
    db,
    `SELECT * FROM notifications WHERE user_id = $1 AND channel = 'push' ORDER BY created_at DESC, id DESC LIMIT $2`,
    [userId, limit],
  );

export async function markRead(db: Db, userId: string, ids?: string[]) {
  const { rowCount } = await db.query(
    `UPDATE notifications SET read_at = now()
      WHERE user_id = $1 AND read_at IS NULL AND ($2::text[] IS NULL OR id = ANY($2))`,
    [userId, ids ?? null],
  );
  return rowCount ?? 0;
}
