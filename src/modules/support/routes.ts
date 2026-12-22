import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { merchantFilter, requireActor, requireStaff, requireUserId } from '../../http/actor.js';
import { data, paged } from '../../http/reply.js';
import { many, pool } from '../../lib/db.js';
import { badRequest } from '../../lib/errors.js';
import { pageQuery } from '../../lib/pagination.js';
import { boolQuery, idParam, listQuery, parse, trimmed } from '../../lib/validate.js';
import {
  CATEGORIES,
  getTicket,
  listTickets,
  openTicket,
  reply as replyTo,
  supportStats,
  updateTicket,
  type MessageRow,
  type TicketListRow,
  type TicketRow,
} from './service.js';

const statusEnum = z.enum(['open', 'waiting_customer', 'waiting_internal', 'resolved', 'closed']);
const priorityEnum = z.enum(['low', 'normal', 'high', 'urgent']);

const present = (t: TicketRow & Partial<TicketListRow>) => ({
  id: t.id,
  number: t.number,
  subject: t.subject,
  category: t.category,
  priority: t.priority,
  status: t.status,
  channel: t.channel,
  merchant: t.merchant_id && { id: t.merchant_id, name: t.merchant_name },
  order: t.order_id && { id: t.order_id, code: t.order_code },
  assignee: t.assignee_id && { id: t.assignee_id, name: t.assignee_name },
  first_response_due_at: t.first_response_due_at,
  first_responded_at: t.first_responded_at,
  resolve_due_at: t.resolve_due_at,
  resolved_at: t.resolved_at,
  is_overdue: t.is_overdue ?? false,
  created_at: t.created_at,
  updated_at: t.updated_at,
});

const presentMessage = (m: MessageRow & { author_name?: string | null }) => ({
  id: m.id,
  author: { type: m.author_type, name: m.author_name ?? null },
  body: m.body,
  is_internal: m.is_internal,
  created_at: m.created_at,
});

export async function supportRoutes(app: FastifyInstance) {
  app.post('/v2/support/tickets', async (req, reply) => {
    const actor = requireActor(req);
    const body = parse(
      z.object({
        merchant_id: z.string().optional(),
        order_id: z.string().nullable().default(null),
        category: z.enum(CATEGORIES),
        subject: trimmed(160, 3),
        body: trimmed(5_000, 3),
        channel: z.enum(['web', 'email', 'phone', 'whatsapp']).default('web'),
      }),
      req.body,
    );
    const merchantId = merchantFilter(req, body.merchant_id);
    if (!merchantId) throw badRequest('merchant_needed', 'Choose the merchant this is about');
    const ticket = await openTicket({
      merchantId,
      orderId: body.order_id,
      openedBy: 'userId' in actor ? actor.userId : null,
      channel: actor.kind === 'staff' ? body.channel : 'web',
      category: body.category,
      subject: body.subject,
      body: body.body,
      byStaff: false,
    });
    return reply.status(201).send(data(present(ticket)));
  });

  app.get('/v2/support/tickets', async (req) => {
    const query = parse(
      pageQuery.extend({
        status: listQuery.pipe(z.array(statusEnum)).optional(),
        assignee_id: z.string().optional(),
        category: z.enum(CATEGORIES).optional(),
        merchant_id: z.string().optional(),
        q: z.string().trim().max(80).optional(),
        overdue: boolQuery.optional(),
      }),
      req.query,
    );
    const { merchant_id, assignee_id, ...rest } = query;
    const page = await listTickets(pool, {
      ...rest,
      merchantId: merchantFilter(req, merchant_id),
      assigneeId: assignee_id,
    });
    return paged(page, present);
  });

  app.get('/v2/support/tickets/:id', async (req) => {
    const { ticket, messages } = await getTicket(
      pool,
      parse(idParam, req.params).id,
      merchantFilter(req),
    );
    return data({ ...present(ticket), messages: messages.map(presentMessage) });
  });

  app.post('/v2/support/tickets/:id/messages', async (req, reply) => {
    const actor = requireActor(req);
    const body = parse(
      z.object({ body: trimmed(5_000), internal: z.boolean().default(false) }),
      req.body,
    );
    const byStaff = actor.kind === 'staff';
    const result = await replyTo({
      ticketId: parse(idParam, req.params).id,
      merchantId: merchantFilter(req),
      authorId: requireUserId(req),
      byStaff,
      body: body.body,
      internal: byStaff && body.internal,
    });
    return reply
      .status(201)
      .send(data({ ticket: present(result.ticket), message: presentMessage(result.message) }));
  });

  app.patch('/v2/support/tickets/:id', async (req) => {
    requireStaff(req, 'support', 'ops', 'finance');
    const body = parse(
      z.object({
        status: statusEnum.optional(),
        priority: priorityEnum.optional(),
        assignee_id: z.string().nullable().optional(),
        category: z.enum(CATEGORIES).optional(),
      }),
      req.body,
    );
    return data(present(await updateTicket(parse(idParam, req.params).id, body)));
  });

  app.get('/v2/support/stats', async (req) => {
    requireStaff(req);
    const { days } = parse(
      z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }),
      req.query,
    );
    return data(await supportStats(pool, days));
  });

  app.get('/v2/support/agents', async (req) => {
    requireStaff(req);
    return data(
      await many(
        pool,
        `SELECT u.id, u.full_name AS name, u.role, (SELECT count(*)::int FROM support_tickets t
             WHERE t.assignee_id = u.id AND t.status IN ('open', 'waiting_internal')) AS open_tickets
           FROM users u WHERE u.role IN ('support', 'ops', 'finance', 'admin') AND u.status = 'active' ORDER BY u.full_name`,
      ),
    );
  });
}
