import { TEST_DATABASE_URL, TEST_REDIS_URL } from './test-env.js';

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: TEST_DATABASE_URL,
  REDIS_URL: TEST_REDIS_URL,
  JWT_SECRET: 'test-secret-test-secret-test-secret-0123',
  CREDENTIALS_KEY: Buffer.alloc(32, 7).toString('base64'),
  TRACKING_SECRET: 'test-tracking-secret-test-tracking-secret',
  QUEUE_PREFIX: `rqtest${process.pid}`,
  APP_URL: 'http://localhost:3050',
  PUBLIC_API_URL: 'https://t.example.test',
  LLM_PROVIDER: 'mock',
  CRM_PROVIDER: 'mock',
  MX_PROVIDER: 'mock',
  SEND_LEASE_SECONDS: '120',
  LOGIN_RATE_LIMIT_PER_MINUTE: '1000',
  ALLOW_PRIVATE_URLS: 'true',
});
