import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';

import { db } from '../../lib/db.js';
import { redis } from '../../lib/redis.js';
import {
  campaignAnalytics,
  classificationAccuracy,
  mailboxHealth,
  overviewAnalytics,
  sendRate,
} from '../../engine/analytics.js';
import { QUEUES, queue, type QueueName } from '../../engine/queues.js';
import { schedulerTick } from '../../engine/scheduler.js';
import { requireAdmin, requireAuth } from '../auth.js';
import { notFound } from '../errors.js';

const Days = z.object({ days: z.coerce.number().int().min(1).max(90).default(30) });

export const insightRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('preHandler', requireAuth);

  app.get(
    '/analytics/overview',
    { schema: { tags: ['analytics'], querystring: Days } },
    async (req) => overviewAnalytics(req.query.days),
  );
  app.get(
    '/analytics/campaigns/:id',
    {
      schema: {
        tags: ['analytics'],
        params: z.object({ id: z.string().uuid() }),
        querystring: Days,
      },
    },
    async (req) => campaignAnalytics(req.params.id, req.query.days),
  );
  app.get('/analytics/mailboxes', { schema: { tags: ['analytics'] } }, async () => mailboxHealth());
  app.get('/analytics/accuracy', { schema: { tags: ['analytics'] } }, async () =>
    classificationAccuracy(),
  );

  // ---------------------------------------------------------------- ops

  app.get('/ops/queues', { schema: { tags: ['ops'] } }, async () => {
    const queues = await Promise.all(
      QUEUES.map(async (name) => {
        const q = queue(name);
        const [counts, paused] = await Promise.all([
          q.getJobCounts('waiting', 'active', 'delayed', 'failed', 'completed', 'prioritized'),
          q.isPaused(),
        ]);
        return { name, paused, ...counts };
      }),
    );
    const keys = await redis().keys('rq:heartbeat:*');
    const workers = await Promise.all(
      keys.map(async (k) => ({
        service: k.replace('rq:heartbeat:', ''),
        lastBeat: await redis().get(k),
        ttl: await redis().ttl(k),
      })),
    );
    const inFlight = await db().enrollment.count({ where: { queuedAt: { not: null } } });
    const due = await db().enrollment.count({
      where: {
        status: 'ACTIVE',
        nextSendAt: { lte: new Date() },
        queuedAt: null,
        campaign: { status: 'ACTIVE' },
      },
    });
    return {
      queues,
      workers: workers.sort((a, b) => a.service.localeCompare(b.service)),
      sends: { inFlight, dueNotQueued: due },
    };
  });

  app.get(
    '/ops/send-rate',
    {
      schema: {
        tags: ['ops'],
        querystring: z.object({
          minutes: z.coerce
            .number()
            .int()
            .min(5)
            .max(24 * 60)
            .default(60),
        }),
      },
    },
    async (req) => {
      const series = await sendRate(req.query.minutes);
      const lastHour = series.slice(-60).reduce((s, p) => s + p.sent, 0);
      return {
        series,
        lastHour,
        perMinuteAvg: Math.round((lastHour / Math.min(60, series.length || 1)) * 10) / 10,
      };
    },
  );

  app.get(
    '/ops/failures',
    {
      schema: {
        tags: ['ops'],
        querystring: z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) }),
      },
    },
    async (req) => {
      const jobs = (
        await Promise.all(
          QUEUES.map(async (name) =>
            (await queue(name).getFailed(0, req.query.limit - 1)).map((j) => ({
              queue: name,
              id: j.id,
              name: j.name,
              data: j.data,
              failedReason: j.failedReason,
              attemptsMade: j.attemptsMade,
              failedAt: j.finishedOn ? new Date(j.finishedOn).toISOString() : null,
            })),
          ),
        )
      )
        .flat()
        .sort((a, b) => (b.failedAt ?? '').localeCompare(a.failedAt ?? ''))
        .slice(0, req.query.limit);
      const sends = await db().sendAttempt.findMany({
        where: { status: 'FAILED' },
        orderBy: { reservedAt: 'desc' },
        take: req.query.limit,
        select: {
          id: true,
          toEmail: true,
          error: true,
          attempt: true,
          reservedAt: true,
          mailbox: { select: { email: true } },
          enrollment: {
            select: { id: true, status: true, campaign: { select: { id: true, name: true } } },
          },
        },
      });
      return { jobs, sends };
    },
  );

  app.post(
    '/ops/jobs/:queue/:id/retry',
    {
      schema: {
        tags: ['ops'],
        params: z.object({ queue: z.enum(QUEUES), id: z.string().min(1).max(300) }),
      },
      preHandler: requireAdmin,
    },
    async (req) => {
      const job = await queue(req.params.queue as QueueName).getJob(req.params.id);
      if (!job) throw notFound('Job');
      await job.retry('failed');
      return { retried: true };
    },
  );

  /** Re-queues a send whose retries ran out (the enrollment was paused with SEND_FAILED). */
  app.post(
    '/ops/sends/:id/retry',
    {
      schema: { tags: ['ops'], params: z.object({ id: z.string().uuid() }) },
      preHandler: requireAdmin,
    },
    async (req) => {
      const a = await db().sendAttempt.findUnique({
        where: { id: req.params.id },
        include: { enrollment: true },
      });
      if (!a) throw notFound('Send attempt');
      if (a.status !== 'FAILED') return { retried: false, reason: `attempt is ${a.status}` };
      await db().enrollment.update({
        where: { id: a.enrollmentId },
        data: {
          status: 'ACTIVE',
          stopReason: null,
          lastError: null,
          nextSendAt: new Date(),
          queuedAt: null,
          queuedMailboxId: null,
        },
      });
      return { retried: true };
    },
  );

  app.post(
    '/ops/scheduler/run',
    { schema: { tags: ['ops'] }, preHandler: requireAdmin },
    async () => schedulerTick(),
  );
};
