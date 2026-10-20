import { Redis } from 'ioredis';

/** Docker healthcheck: the worker's heartbeat key must be fresh (written every 10 s, TTL 30 s). */
const service = process.env.SERVICE_NAME ?? 'workers';
const r = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', {
  lazyConnect: true,
  maxRetriesPerRequest: 1,
});
r.connect()
  .then(() => r.exists(`rq:heartbeat:${service}`))
  .then((n) => process.exit(n === 1 ? 0 : 1))
  .catch(() => process.exit(1));
