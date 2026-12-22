import type { FastifyReply, FastifyRequest } from 'fastify';
import { refOf, requireActor, requireMerchant } from '../../http/actor.js';
import { AppError, badRequest, notFound } from '../../lib/errors.js';
import { fromMajor } from '../../lib/money.js';
import { cancelOrder } from '../../modules/orders/cancel.js';
import { createOrder } from '../../modules/orders/create.js';
import type { PackageSize } from '../../modules/pricing/engine.js';
import { serviceFrom, statusesFor } from '../compat.js';
import { Order } from '../models/order.js';
import { listOf, ok, pageOf } from '../respond.js';

interface CreateBody {
  store_id?: string;
  reference?: string;
  recipient?: {
    name?: string;
    phone?: string;
    address?: string;
    latitude?: number | string;
    longitude?: number | string;
  };
  size?: string;
  service?: string;
  cash_on_delivery?: string | number;
  declared_value?: string | number;
  note?: string;
}

export function amount(value: string | number | undefined, field: string): number {
  if (value === undefined || value === '' || value === null) return 0;
  try {
    const minor = fromMajor(value);
    if (minor >= 0) return minor;
  } catch {
    // Falls through to the same answer as a negative amount.
  }
  throw badRequest('invalid_amount', `${field} is not a valid amount`);
}

function readBody(body: CreateBody) {
  const recipient = body.recipient ?? {};
  for (const field of ['name', 'phone', 'address', 'latitude', 'longitude'] as const) {
    if (recipient[field] === undefined || recipient[field] === '') {
      throw badRequest('missing_field', `recipient.${field} is required`);
    }
  }
  // Older plugin versions send coordinates as text.
  const dropoff = { lat: Number(recipient.latitude), lng: Number(recipient.longitude) };
  if (!Number.isFinite(dropoff.lat) || !Number.isFinite(dropoff.lng)) {
    throw badRequest('invalid_coordinates', 'latitude and longitude must be numbers');
  }
  const size = body.size ?? 'small';
  if (!['small', 'medium', 'large'].includes(size))
    throw badRequest('invalid_size', 'size must be small, medium or large');
  return { recipient, dropoff, size: size as PackageSize };
}

export async function create(req: FastifyRequest, reply: FastifyReply) {
  const actor = requireMerchant(req, { scope: 'orders:write' });
  const body = (req.body ?? {}) as CreateBody;
  const { recipient, dropoff, size } = readBody(body);
  let service;
  try {
    service = serviceFrom(body.service);
  } catch (error) {
    throw badRequest('invalid_service', (error as Error).message);
  }
  const { order } = await createOrder(
    {
      merchantId: actor.merchantId,
      storeId: body.store_id,
      recipientName: recipient.name!,
      recipientPhone: String(recipient.phone),
      dropoffAddress: recipient.address!,
      dropoff,
      dropoffNote: body.note,
      packageSize: size,
      service,
      codMinor: amount(body.cash_on_delivery, 'cash_on_delivery'),
      declaredValueMinor: amount(body.declared_value, 'declared_value'),
      merchantReference: body.reference,
    },
    refOf(actor),
    'userId' in actor ? actor.userId : null,
  );
  return reply.status(201).send(ok(new Order(order).toJSON(), 'Delivery booked'));
}

async function own(req: FastifyRequest): Promise<Order> {
  const actor = requireActor(req);
  const { id } = req.params as { id: string };
  const order = id.startsWith('ord_') ? await Order.find(id) : await Order.findByCode(id);
  if (!order) throw notFound('That delivery');
  const mayRead =
    actor.kind === 'staff' ||
    ('merchantId' in actor && actor.merchantId === order.get('merchant_id'));
  if (!mayRead) throw notFound('That delivery');
  return order;
}

export async function show(req: FastifyRequest) {
  const order = await own(req);
  const [store, rider, timeline] = await Promise.all([
    order.store(),
    order.rider(),
    order.timeline(),
  ]);
  return ok({
    ...order.toJSON(),
    store: store?.toJSON(),
    rider: rider?.toJSON() ?? null,
    timeline,
  });
}

export async function index(req: FastifyRequest) {
  const actor = requireActor(req);
  const query = req.query as Record<string, string | undefined>;
  const merchantId =
    'merchantId' in actor ? actor.merchantId : actor.kind === 'staff' ? query.merchant_id : null;
  if (merchantId === null) throw new AppError(403, 'forbidden', 'You do not have access to this');
  const { page, perPage, offset } = pageOf(req);
  const conditions = {
    merchant_id: merchantId,
    store_id: query.store_id,
    status: query.status ? statusesFor(query.status) : undefined,
  };
  const [orders, total] = await Promise.all([
    Order.where(conditions, { limit: perPage, offset, search: query.search }),
    Order.count(conditions, query.search),
  ]);
  return listOf(
    orders.map((o) => o.toJSON()),
    total,
    page,
    perPage,
  );
}

export async function cancel(req: FastifyRequest) {
  const order = await own(req);
  const reason = (req.body as { reason?: string } | null)?.reason ?? 'Cancelled by the shop';
  const result = await cancelOrder(order.id, refOf(requireActor(req)), {
    reason,
    merchantId: order.get('merchant_id'),
  });
  return ok(new Order(result.order).toJSON(), 'Delivery cancelled');
}
