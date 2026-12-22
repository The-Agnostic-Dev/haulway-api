import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireRider, requireStaff } from '../../http/actor.js';
import { data, paged } from '../../http/reply.js';
import { CITY_SLUGS } from '../../lib/cities.js';
import { pool, tx } from '../../lib/db.js';
import { pageQuery } from '../../lib/pagination.js';
import { boolQuery, dayString, idParam, parse, trimmed } from '../../lib/validate.js';
import { audit, auditTrail } from '../audit/index.js';
import { email, password } from '../auth/schema.js';
import { earningsByDay, recentEarnings } from '../earnings/service.js';
import { listRatings } from '../ratings/service.js';
import {
  DOCUMENT_KINDS,
  listDocuments,
  missingDocuments,
  reviewDocument,
  submitDocument,
} from './documents.js';
import {
  getRider,
  listRiders,
  registerRider,
  setOnline,
  setRiderStatus,
  updateRider,
  type RiderProfile,
} from './service.js';

const vehicle = z.enum(['bicycle', 'motorbike', 'car', 'van']);

export const presentRider = (r: RiderProfile) => ({
  id: r.id,
  name: r.full_name,
  email: r.email,
  phone: r.phone,
  city: r.city,
  vehicle_type: r.vehicle_type,
  plate_number: r.plate_number,
  status: r.status,
  is_online: r.is_online,
  rating: Number(r.rating),
  ratings_count: r.ratings_count,
  created_at: r.created_at,
});

export async function riderRoutes(app: FastifyInstance) {
  app.post('/v2/riders/register', async (req, reply) => {
    const body = parse(
      z.object({
        full_name: trimmed(120, 2),
        email,
        phone: trimmed(24, 7),
        password,
        city: z.enum(CITY_SLUGS),
        vehicle_type: vehicle,
        plate_number: trimmed(16, 3).nullable().optional(),
      }),
      req.body,
    );
    return reply.status(201).send(data(presentRider(await registerRider(body))));
  });

  app.get('/v2/rider/me', async (req) => {
    const { riderId } = requireRider(req);
    const rider = await getRider(pool, riderId);
    return data({ ...presentRider(rider), missing_documents: await missingDocuments(pool, rider) });
  });

  app.post('/v2/rider/online', async (req) => {
    const { riderId } = requireRider(req);
    const { online } = parse(z.object({ online: z.boolean() }), req.body);
    return data(presentRider(await setOnline(riderId, online)));
  });

  app.get('/v2/rider/documents', async (req) =>
    data(await listDocuments(pool, requireRider(req).riderId)),
  );

  app.post('/v2/rider/documents', async (req, reply) => {
    const { riderId } = requireRider(req);
    const body = parse(
      z.object({
        kind: z.enum(DOCUMENT_KINDS),
        file_ref: trimmed(200, 3),
        expires_on: dayString.nullable().optional(),
      }),
      req.body,
    );
    return reply.status(201).send(data(await submitDocument(pool, riderId, body)));
  });

  app.get('/v2/rider/earnings', async (req) => {
    const { riderId } = requireRider(req);
    const { days } = parse(
      z.object({ days: z.coerce.number().int().min(1).max(90).default(14) }),
      req.query,
    );
    const rider = await getRider(pool, riderId);
    const [byDay, recent] = await Promise.all([
      earningsByDay(pool, riderId, rider.city, days),
      recentEarnings(pool, riderId),
    ]);
    return data({
      days: byDay,
      total_minor: byDay.reduce((sum, d) => sum + d.total_minor, 0),
      recent,
    });
  });

  app.get('/v2/ops/riders', async (req) => {
    requireStaff(req);
    const query = parse(
      pageQuery.extend({
        q: z.string().trim().max(80).optional(),
        city: z.enum(CITY_SLUGS).optional(),
        status: z.enum(['pending', 'active', 'suspended']).optional(),
        online: boolQuery.optional(),
      }),
      req.query,
    );
    return paged(await listRiders(pool, query), (r) => ({
      ...presentRider(r),
      trips_30d: r.trips_30d,
      active_orders: r.active_orders,
    }));
  });

  app.get('/v2/ops/riders/:id', async (req) => {
    requireStaff(req);
    const rider = await getRider(pool, parse(idParam, req.params).id);
    const [documents, missing, days, ratings, trail] = await Promise.all([
      listDocuments(pool, rider.id),
      missingDocuments(pool, rider),
      earningsByDay(pool, rider.id, rider.city, 14),
      listRatings(pool, rider.id, 20),
      auditTrail(pool, 'rider', rider.id, 50),
    ]);
    return data({
      ...presentRider(rider),
      documents,
      missing_documents: missing,
      earnings: days,
      ratings,
      audit: trail,
    });
  });

  app.patch('/v2/ops/riders/:id', async (req) => {
    const actor = requireStaff(req, 'ops');
    const { id } = parse(idParam, req.params);
    const body = parse(
      z.object({
        vehicle_type: vehicle.optional(),
        plate_number: trimmed(16, 3).nullable().optional(),
        city: z.enum(CITY_SLUGS).optional(),
      }),
      req.body,
    );
    const rider = await tx(async (db) => {
      const updated = await updateRider(db, id, body);
      await audit(db, actor, {
        action: 'rider.updated',
        entityType: 'rider',
        entityId: id,
        after: body,
      });
      return updated;
    });
    return data(presentRider(rider));
  });

  app.post('/v2/ops/riders/:id/status', async (req) => {
    const actor = requireStaff(req, 'ops');
    const { id } = parse(idParam, req.params);
    const body = parse(
      z.object({ status: z.enum(['active', 'suspended']), reason: trimmed(300).optional() }),
      req.body,
    );
    const rider = await tx(async (db) => {
      const updated = await setRiderStatus(db, id, body.status);
      await audit(db, actor, {
        action: `rider.${body.status}`,
        entityType: 'rider',
        entityId: id,
        after: body,
      });
      return updated;
    });
    return data(presentRider(rider));
  });

  app.post('/v2/ops/documents/:id/review', async (req) => {
    const actor = requireStaff(req, 'ops');
    const body = parse(
      z.object({ approve: z.boolean(), note: trimmed(300).nullable().optional() }),
      req.body,
    );
    const document = await tx(async (db) => {
      const doc = await reviewDocument(db, parse(idParam, req.params).id, {
        ...body,
        reviewerId: actor.userId,
      });
      await audit(db, actor, {
        action: `document.${doc.status}`,
        entityType: 'rider',
        entityId: doc.rider_id,
        after: { kind: doc.kind, note: doc.note },
      });
      return doc;
    });
    return data(document);
  });
}
