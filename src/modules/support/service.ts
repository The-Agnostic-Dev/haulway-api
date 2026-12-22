import type pg from 'pg';
import { config } from '../../lib/config.js';
import { many, one, tx, Where, type Db } from '../../lib/db.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { cursorCondition, cursorOrder, decodeCursor, toPage } from '../../lib/pagination.js';
import { getMerchant } from '../merchants/service.js';
import { sendNotification } from '../notifications/service.js';
import { deadlines, type Priority } from './sla.js';

export type TicketStatus = 'open' | 'waiting_customer' | 'waiting_internal' | 'resolved' | 'closed';
export const CATEGORIES = [
  'late_delivery',
  'lost_parcel',
  'damaged_parcel',
  'rider_conduct',
  'payment',
  'payout',
  'account',
  'api',
  'other',
] as const;
export type Category = (typeof CATEGORIES)[number];

export interface TicketRow {
  id: string;
  number: number;
  merchant_id: string | null;
  order_id: string | null;
  opened_by: string | null;
  assignee_id: string | null;
  channel: 'web' | 'email' | 'phone' | 'whatsapp';
  category: Category;
  priority: Priority;
  subject: string;
  status: TicketStatus;
  first_response_due_at: Date | null;
  first_responded_at: Date | null;
  resolve_due_at: Date | null;
  resolved_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface MessageRow {
  id: string;
  ticket_id: string;
  author_type: 'customer' | 'staff' | 'system';
  author_id: string | null;
  body: string;
  is_internal: boolean;
  created_at: Date;
}

const PRIORITY: Partial<Record<Category, Priority>> = {
  lost_parcel: 'high',
  rider_conduct: 'high',
  payout: 'high',
  late_delivery: 'normal',
};

/** A parcel that is out right now is always urgent. */
async function priorityFor(db: Db, category: Category, orderId: string | null): Promise<Priority> {
  if (orderId && ['late_delivery', 'lost_parcel'].includes(category)) {
    const order = await one<{ status: string }>(db, 'SELECT status FROM orders WHERE id = $1', [
      orderId,
    ]);
    if (order && ['picked_up', 'in_transit', 'arrived_dropoff'].includes(order.status))
      return 'urgent';
  }
  return PRIORITY[category] ?? 'normal';
}

export async function openTicket(input: {
  merchantId: string;
  orderId: string | null;
  openedBy: string | null;
  channel: TicketRow['channel'];
  category: Category;
  subject: string;
  body: string;
  byStaff: boolean;
}): Promise<TicketRow> {
  return tx(async (db) => {
    const merchant = await getMerchant(db, input.merchantId);
    if (input.orderId) {
      const owns = await one(db, 'SELECT 1 FROM orders WHERE id = $1 AND merchant_id = $2', [
        input.orderId,
        merchant.id,
      ]);
      if (!owns) throw badRequest('unknown_order', 'That delivery is not on this account');
    }
    const priority = await priorityFor(db, input.category, input.orderId);
    const due = await deadlines(db, merchant.city, priority, new Date());
    const ticket = (await one<TicketRow>(
      db,
      `INSERT INTO support_tickets (id, merchant_id, order_id, opened_by, channel, category, priority, subject,
                                    first_response_due_at, resolve_due_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
      [
        newId('tkt'),
        merchant.id,
        input.orderId,
        input.openedBy,
        input.channel,
        input.category,
        priority,
        input.subject,
        due.respondBy,
        due.resolveBy,
      ],
    ))!;
    await addMessage(db, ticket.id, {
      authorType: input.byStaff ? 'staff' : 'customer',
      authorId: input.openedBy,
      body: input.body,
      internal: false,
    });
    return ticket;
  });
}

function addMessage(
  db: Db,
  ticketId: string,
  input: {
    authorType: MessageRow['author_type'];
    authorId: string | null;
    body: string;
    internal: boolean;
  },
) {
  return one<MessageRow>(
    db,
    `INSERT INTO support_messages (id, ticket_id, author_type, author_id, body, is_internal)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [newId('msg'), ticketId, input.authorType, input.authorId, input.body, input.internal],
  );
}

async function lockTicket(
  db: pg.PoolClient,
  id: string,
  merchantId: string | null,
): Promise<TicketRow> {
  const ticket = await one<TicketRow>(
    db,
    'SELECT * FROM support_tickets WHERE id = $1 AND ($2::text IS NULL OR merchant_id = $2) FOR UPDATE',
    [id, merchantId],
  );
  if (!ticket) throw notFound('That ticket');
  return ticket;
}

/** A customer's answer reopens a ticket; an agent's answer hands it to the customer. */
export async function reply(input: {
  ticketId: string;
  merchantId: string | null;
  authorId: string;
  byStaff: boolean;
  body: string;
  internal: boolean;
}): Promise<{ ticket: TicketRow; message: MessageRow }> {
  return tx(async (db) => {
    const ticket = await lockTicket(db, input.ticketId, input.merchantId);
    if (ticket.status === 'closed')
      throw conflict('ticket_closed', 'This ticket is closed. Open a new one');
    const message = (await addMessage(db, ticket.id, {
      authorType: input.byStaff ? 'staff' : 'customer',
      authorId: input.authorId,
      body: input.body,
      internal: input.internal,
    }))!;
    if (input.internal) return { ticket, message };

    const status: TicketStatus = input.byStaff ? 'waiting_customer' : 'open';
    const updated = (await one<TicketRow>(
      db,
      `UPDATE support_tickets SET status = $2, updated_at = now(), resolved_at = NULL,
              first_responded_at = CASE WHEN $3 THEN COALESCE(first_responded_at, now()) ELSE first_responded_at END,
              assignee_id = CASE WHEN $3 THEN COALESCE(assignee_id, $4) ELSE assignee_id END
        WHERE id = $1 RETURNING *`,
      [ticket.id, status, input.byStaff, input.authorId],
    ))!;
    if (input.byStaff && ticket.merchant_id) {
      const merchant = await getMerchant(db, ticket.merchant_id);
      await sendNotification(db, {
        channel: 'email',
        template: 'support_reply',
        recipient: merchant.contact_email,
        dedupeKey: `support:${message.id}`,
        data: {
          subject: ticket.subject,
          number: ticket.number,
          body: input.body,
          link: `${config.PUBLIC_WEB_URL}/m/support/${ticket.id}`,
        },
      });
    }
    return { ticket: updated, message };
  });
}

export async function updateTicket(
  id: string,
  patch: {
    status?: TicketStatus;
    priority?: Priority;
    assignee_id?: string | null;
    category?: Category;
  },
): Promise<TicketRow> {
  return tx(async (db) => {
    const ticket = await lockTicket(db, id, null);
    let { first_response_due_at: respondBy, resolve_due_at: resolveBy } = ticket;
    if (patch.priority && patch.priority !== ticket.priority) {
      // Deadlines count from when the ticket came in, not from when somebody changed it.
      const city = ticket.merchant_id ? (await getMerchant(db, ticket.merchant_id)).city : 'lagos';
      const due = await deadlines(db, city, patch.priority, ticket.created_at);
      respondBy = due.respondBy;
      resolveBy = due.resolveBy;
    }
    const status = patch.status ?? ticket.status;
    const finished = status === 'resolved' || status === 'closed';
    return (await one<TicketRow>(
      db,
      `UPDATE support_tickets SET status = $2, priority = $3, assignee_id = $4, category = $5,
              first_response_due_at = $6, resolve_due_at = $7,
              resolved_at = CASE WHEN $8 THEN COALESCE(resolved_at, now()) END, updated_at = now()
        WHERE id = $1 RETURNING *`,
      [
        id,
        status,
        patch.priority ?? ticket.priority,
        patch.assignee_id === undefined ? ticket.assignee_id : patch.assignee_id,
        patch.category ?? ticket.category,
        respondBy,
        resolveBy,
        finished,
      ],
    ))!;
  });
}

export interface TicketListRow extends TicketRow {
  merchant_name: string | null;
  assignee_name: string | null;
  order_code: string | null;
  is_overdue: boolean;
}

export async function listTickets(
  db: Db,
  query: {
    merchantId?: string | null;
    status?: string[];
    assigneeId?: string;
    category?: string;
    q?: string;
    overdue?: boolean;
    limit: number;
    cursor?: string;
  },
) {
  const overdue = `(t.status IN ('open', 'waiting_internal') AND
    ((t.first_responded_at IS NULL AND t.first_response_due_at < now()) OR t.resolve_due_at < now()))`;
  const where = new Where()
    .addIf(query.merchantId, 't.merchant_id = ?', query.merchantId)
    .addIf(query.category, 't.category = ?', query.category);
  if (query.assigneeId === 'none') where.add('t.assignee_id IS NULL');
  else where.addIf(query.assigneeId, 't.assignee_id = ?', query.assigneeId);
  if (query.status?.length) where.add('t.status = ANY(?)', query.status);
  if (query.overdue) where.add(overdue);
  if (query.q) {
    const number = /^#?(\d+)$/.exec(query.q)?.[1];
    if (number) where.add('t.number = ?', Number(number));
    else where.add('(t.subject ILIKE ? OR m.name ILIKE ?)', `%${query.q}%`, `%${query.q}%`);
  }
  const cursor = decodeCursor(query.cursor);
  if (cursor) where.add(cursorCondition('t'), cursor.at, cursor.id);
  const rows = await many<TicketListRow>(
    db,
    `SELECT t.*, m.name AS merchant_name, u.full_name AS assignee_name, o.code AS order_code, ${overdue} AS is_overdue
       FROM support_tickets t LEFT JOIN merchants m ON m.id = t.merchant_id
       LEFT JOIN users u ON u.id = t.assignee_id LEFT JOIN orders o ON o.id = t.order_id
       ${where.sql} ${cursorOrder('t')} LIMIT ${where.param(query.limit + 1)}`,
    where.params,
  );
  return toPage(rows, query.limit);
}

export async function getTicket(db: Db, id: string, merchantId: string | null) {
  const ticket = await one<TicketListRow>(
    db,
    `SELECT t.*, m.name AS merchant_name, u.full_name AS assignee_name, o.code AS order_code, false AS is_overdue
       FROM support_tickets t LEFT JOIN merchants m ON m.id = t.merchant_id
       LEFT JOIN users u ON u.id = t.assignee_id LEFT JOIN orders o ON o.id = t.order_id
      WHERE t.id = $1 AND ($2::text IS NULL OR t.merchant_id = $2)`,
    [id, merchantId],
  );
  if (!ticket) throw notFound('That ticket');
  const messages = await many<MessageRow & { author_name: string | null }>(
    db,
    `SELECT s.*, u.full_name AS author_name FROM support_messages s LEFT JOIN users u ON u.id = s.author_id
      WHERE s.ticket_id = $1 AND ($2::text IS NULL OR NOT s.is_internal) ORDER BY s.created_at, s.id`,
    [id, merchantId],
  );
  return { ticket, messages };
}

/** Daily: tickets the customer never came back to. */
export async function closeStale(db: Db): Promise<number> {
  const { rowCount } = await db.query(
    `UPDATE support_tickets SET status = 'closed', updated_at = now(), resolved_at = COALESCE(resolved_at, now())
      WHERE (status = 'waiting_customer' AND updated_at < now() - interval '7 days')
         OR (status = 'resolved' AND updated_at < now() - interval '3 days')`,
  );
  return rowCount ?? 0;
}

export async function supportStats(db: Db, days: number) {
  return one(
    db,
    `SELECT count(*)::int AS opened,
            count(*) FILTER (WHERE resolved_at IS NOT NULL)::int AS resolved,
            count(*) FILTER (WHERE first_responded_at <= first_response_due_at)::int AS answered_in_time,
            count(*) FILTER (WHERE first_responded_at IS NOT NULL OR first_response_due_at < now())::int AS due_answers,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM first_responded_at - created_at) / 60)::int
              AS median_response_minutes
       FROM support_tickets WHERE created_at > now() - make_interval(days => $1)`,
    [days],
  );
}
