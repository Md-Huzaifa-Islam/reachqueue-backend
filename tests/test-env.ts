// Tests use their own database and Redis db 1 on the compose Postgres/Redis (or CI services).
export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ??
  'postgresql://reachqueue:reachqueue@localhost:5445/reachqueue_test';
export const TEST_REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6395/1';
