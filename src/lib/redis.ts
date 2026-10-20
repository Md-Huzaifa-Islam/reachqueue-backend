import { Redis } from 'ioredis';

import { config } from '../config.js';

let shared: Redis | undefined;

/** Connection for BullMQ (blocking commands need `maxRetriesPerRequest: null`). */
export function createRedis(): Redis {
  return new Redis(config().REDIS_URL, { maxRetriesPerRequest: null, lazyConnect: false });
}

export function redis(): Redis {
  shared ??= createRedis();
  return shared;
}

export async function closeRedis(): Promise<void> {
  const r = shared;
  shared = undefined;
  if (r) await r.quit().catch(() => r.disconnect());
}
