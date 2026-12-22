import type { FastifyRequest } from 'fastify';

/** v1 envelope. */
export const ok = <T>(data: T, message = 'ok') => ({ status: true, message, data });

export function pageOf(req: FastifyRequest, max = 100) {
  const query = req.query as Record<string, string | undefined>;
  const page = Math.max(1, Number.parseInt(query.page ?? '1', 10) || 1);
  const perPage = Math.min(max, Math.max(1, Number.parseInt(query.per_page ?? '20', 10) || 20));
  return { page, perPage, offset: (page - 1) * perPage };
}

export const listOf = <T>(items: T[], total: number, page: number, perPage: number) => ({
  ...ok(items),
  meta: { page, per_page: perPage, total, pages: Math.ceil(total / perPage) },
});
