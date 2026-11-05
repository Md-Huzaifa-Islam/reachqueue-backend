import { createBullBoard } from '@bull-board/api';
import { BullMQAdapter } from '@bull-board/api/bullMQAdapter';
import { FastifyAdapter } from '@bull-board/fastify';
import cors from '@fastify/cors';
import formbody from '@fastify/formbody';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';

import { config } from '../config.js';
import { db } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { redis } from '../lib/redis.js';
import { QUEUES, queue } from '../engine/queues.js';
import { basicAdmin } from './auth.js';
import { errorHandler } from './errors.js';
import { httpDuration, registry } from './metrics.js';
import { authRoutes } from './routes/auth.js';
import { campaignRoutes } from './routes/campaigns.js';
import { contactRoutes } from './routes/contacts.js';
import { insightRoutes } from './routes/insights.js';
import { mailboxRoutes } from './routes/mailboxes.js';
import { mockRoutes } from './routes/mock.js';
import { replyRoutes } from './routes/replies.js';
import { settingsRoutes } from './routes/settings.js';
import { trackingRoutes } from './routes/tracking.js';

export async function buildApp(): Promise<FastifyInstance> {
  const cfg = config();
  const app = Fastify({
    loggerInstance: logger as unknown as FastifyBaseLogger,
    trustProxy: true,
    bodyLimit: 2 * 1024 * 1024,
    // Signed click tokens carry the target URL, so path params can be long.
    routerOptions: { maxParamLength: 4096 },
    genReqId: (req) =>
      (req.headers['x-request-id'] as string | undefined)?.slice(0, 100) ?? crypto.randomUUID(),
  }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.setErrorHandler(errorHandler);

  await app.register(helmet, {
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  });
  await app.register(cors, {
    origin: cfg.CORS_ORIGINS.split(',').map((s) => s.trim()),
    credentials: false,
  });
  await app.register(rateLimit, { global: false, redis: redis() });
  await app.register(formbody);
  await app.register(multipart, { limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
  await app.register(swagger, {
    openapi: {
      info: {
        title: 'ReachQueue API',
        version: '1.0.0',
        description:
          'Cold email sequence engine. Authenticate with `POST /api/v1/auth/login` and send `Authorization: Bearer <token>`.',
      },
      components: {
        securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
      },
      security: [{ bearer: [] }],
    },
    transform: jsonSchemaTransform,
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  app.addHook('onResponse', async (req, reply) => {
    httpDuration.observe(
      {
        method: req.method,
        route: req.routeOptions.url ?? 'unknown',
        status: String(reply.statusCode),
      },
      reply.elapsedTime / 1000,
    );
  });

  // Health
  app.get('/api/health', { schema: { hide: true } }, async () => ({ status: 'ok' }));
  app.get('/api/ready', { schema: { hide: true } }, async (_req, reply) => {
    const checks = { database: false, redis: false };
    await db().$queryRaw`SELECT 1`.then(() => (checks.database = true)).catch(() => undefined);
    await redis()
      .ping()
      .then(() => (checks.redis = true))
      .catch(() => undefined);
    const ok = checks.database && checks.redis;
    return reply.status(ok ? 200 : 503).send({
      status: ok ? 'ready' : 'degraded',
      checks,
      providers: { llm: cfg.LLM_PROVIDER, crm: cfg.CRM_PROVIDER, mx: cfg.MX_PROVIDER },
    });
  });
  app.get('/metrics', { schema: { hide: true } }, async (_req, reply) =>
    reply.header('content-type', registry.contentType).send(await registry.metrics()),
  );

  // Bull Board at /admin/queues (HTTP Basic auth with an admin account).
  const board = new FastifyAdapter();
  createBullBoard({
    queues: QUEUES.map(
      (n) => new BullMQAdapter(queue(n), { readOnlyMode: cfg.QUEUE_BOARD_READ_ONLY }),
    ),
    serverAdapter: board,
    options: { uiConfig: { boardTitle: 'ReachQueue queues' } },
  });
  board.setBasePath('/admin/queues');
  await app.register(
    async (scope) => {
      scope.addHook('onRequest', basicAdmin);
      await scope.register(board.registerPlugin());
    },
    { prefix: '/admin/queues' },
  );

  await app.register(trackingRoutes);
  await app.register(
    async (v1) => {
      await v1.register(authRoutes);
      await v1.register(settingsRoutes);
      await v1.register(mailboxRoutes);
      await v1.register(contactRoutes);
      await v1.register(campaignRoutes);
      await v1.register(replyRoutes);
      await v1.register(insightRoutes);
      await v1.register(mockRoutes);
    },
    { prefix: '/api/v1' },
  );
  return app;
}
