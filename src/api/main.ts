import { config } from '../config.js';
import { closeDb } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { closeRedis } from '../lib/redis.js';
import { closeQueues } from '../engine/queues.js';
import { buildApp } from './app.js';

async function main() {
  const cfg = config();
  const app = await buildApp();
  await app.listen({ port: cfg.PORT, host: '0.0.0.0' });
  logger.info({ port: cfg.PORT, llm: cfg.LLM_PROVIDER, crm: cfg.CRM_PROVIDER }, 'api listening');
  const shutdown = async () => {
    logger.info('shutting down');
    await app.close();
    await Promise.allSettled([closeQueues(), closeRedis(), closeDb()]);
    process.exit(0);
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

main().catch((err: unknown) => {
  logger.fatal({ err }, 'api failed to start');
  process.exit(1);
});
