import { pino } from 'pino';
import { config } from './config.js';

export const logger = pino({
  level: config.NODE_ENV === 'test' ? 'silent' : config.LOG_LEVEL,
  redact: ['req.headers.authorization', 'req.headers["x-api-key"]', '*.password', '*.secret'],
  ...(config.NODE_ENV === 'development' && process.stdout.isTTY
    ? { transport: { target: 'pino-pretty' } }
    : {}),
});

export type Logger = typeof logger;
