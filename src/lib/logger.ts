import { pino } from 'pino';

export const logger = pino({
  level: process.env.NODE_ENV === 'test' ? 'silent' : (process.env.LOG_LEVEL ?? 'info'),
  base: { service: process.env.SERVICE_NAME ?? 'reachqueue' },
  redact: ['req.headers.authorization', 'req.headers.cookie', 'password', '*.pass'],
});
