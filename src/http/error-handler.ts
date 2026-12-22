import type { FastifyInstance } from 'fastify';
import { AppError } from '../lib/errors.js';

export function registerErrorHandler(app: FastifyInstance) {
  app.setErrorHandler((error: Error & { statusCode?: number; code?: string }, req, reply) => {
    const isV1 = req.url.startsWith('/v1/');
    if (error instanceof AppError) {
      if (error.status >= 500) req.log.error({ err: error }, 'request failed');
      return reply
        .status(error.status)
        .send(
          isV1
            ? { status: false, message: error.message, code: error.code }
            : { error: { code: error.code, message: error.message, details: error.details } },
        );
    }
    const status = error.statusCode && error.statusCode < 500 ? error.statusCode : 500;
    if (status === 500) req.log.error({ err: error }, 'unhandled error');
    const message = status === 500 ? 'Something went wrong on our side' : error.message;
    const code = status === 429 ? 'rate_limited' : status === 500 ? 'internal' : 'bad_request';
    return reply
      .status(status)
      .send(isV1 ? { status: false, message, code } : { error: { code, message } });
  });

  app.setNotFoundHandler((req, reply) =>
    reply
      .status(404)
      .send(
        req.url.startsWith('/v1/')
          ? { status: false, message: 'Route not found', code: 'not_found' }
          : { error: { code: 'not_found', message: 'There is nothing at this address' } },
      ),
  );
}
