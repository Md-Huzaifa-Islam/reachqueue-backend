import { DelayedError, Worker, type Job, type Processor } from 'bullmq';

import { config } from '../config.js';
import { closeDb } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { closeRedis, redis } from '../lib/redis.js';
import { classifyReply } from '../engine/classifier.js';
import { processDelivery } from '../engine/deliveries.js';
import { processImport } from '../engine/imports.js';
import { processManualReply } from '../engine/manual-reply.js';
import { dispatchPolls, pollMailbox } from '../engine/poller.js';
import { closeQueues, queue, queueConnection, type QueueName } from '../engine/queues.js';
import { schedulerTick } from '../engine/scheduler.js';
import { processSend, type SendJob } from '../engine/sender.js';
import { deliverSimulated, simulatorTick } from '../engine/simulator.js';
import { recordTrackingEvent } from '../engine/tracking.js';

/**
 * One binary, many roles (spec §2: separate processes). Compose runs one container per role;
 * `all` runs every role in one process for local development.
 */
export const ROLES = [
  'scheduler',
  'sender',
  'inbox-poller',
  'classifier',
  'webhooks',
  'reply-simulator',
  'importer',
] as const;
type Role = (typeof ROLES)[number];

const isFinal = (job: Job) => job.attemptsMade + 1 >= (job.opts.attempts ?? 1);

const workers: Worker[] = [];

function work(name: QueueName, processor: Processor, concurrency = 1) {
  const w = new Worker(name, processor, {
    connection: queueConnection(),
    prefix: config().QUEUE_PREFIX,
    concurrency,
    // A crashed worker's active jobs are moved back to waiting after this interval.
    stalledInterval: 30_000,
    maxStalledCount: 3,
  });
  w.on('failed', (job, err) => {
    if (!(err instanceof DelayedError))
      logger.warn(
        { queue: name, jobId: job?.id, attempts: job?.attemptsMade, err: err.message },
        'job failed',
      );
  });
  w.on('error', (err) => logger.error({ queue: name, err }, 'worker error'));
  workers.push(w);
}

async function start(role: Role) {
  const c = config();
  switch (role) {
    case 'scheduler':
      await queue('schedule').upsertJobScheduler(
        'scheduler-tick',
        { every: c.SCHEDULER_INTERVAL_MS },
        { name: 'tick' },
      );
      work('schedule', () => schedulerTick());
      break;
    case 'sender':
      await queue('send').setGlobalConcurrency(c.SENDER_GLOBAL_CONCURRENCY);
      work(
        'send',
        async (job, token) => {
          if (job.name === 'manual-reply')
            return processManualReply(job.data.manualReplyId as string, { final: isFinal(job) });
          const outcome = await processSend(job.data as SendJob, {
            attemptsMade: job.attemptsMade,
            maxAttempts: job.opts.attempts ?? 5,
          });
          if (outcome.status === 'deferred') {
            // Throttled / leased elsewhere: park the job without using a retry attempt.
            await job.moveToDelayed(Date.now() + outcome.delayMs, token);
            throw new DelayedError();
          }
          return outcome;
        },
        c.SENDER_CONCURRENCY,
      );
      break;
    case 'inbox-poller':
      await queue('inbox').upsertJobScheduler(
        'poll-dispatch',
        { every: 10_000 },
        { name: 'dispatch' },
      );
      work(
        'inbox',
        async (job) => {
          if (job.name === 'dispatch') return dispatchPolls();
          const r = await pollMailbox(job.data.mailboxId as string);
          if (r.busy) {
            await queue('inbox').add('poll', { mailboxId: job.data.mailboxId }, { delay: 3000 });
          }
          return r;
        },
        4,
      );
      break;
    case 'classifier':
      work(
        'classify',
        (job) =>
          classifyReply(job.data.replyId as string, { final: isFinal(job) }).then(
            (r) => r?.label ?? null,
          ),
        4,
      );
      break;
    case 'webhooks':
      work('webhooks', (job) => processDelivery(job.data.deliveryId as string, isFinal(job)), 4);
      work('tracking', (job) => recordTrackingEvent(job.data as never), 8);
      break;
    case 'reply-simulator':
      if (c.REPLY_SIMULATOR) {
        await queue('simulator').upsertJobScheduler(
          'simulator-tick',
          { every: c.REPLY_SIM_INTERVAL_MS },
          { name: 'tick' },
        );
      } else {
        await queue('simulator').removeJobScheduler('simulator-tick');
      }
      work(
        'simulator',
        (job) => (job.name === 'tick' ? simulatorTick() : deliverSimulated(job.data as never)),
        4,
      );
      break;
    case 'importer':
      work('imports', (job) => processImport(job.data.importId as string));
      break;
  }
}

async function main() {
  const arg = process.argv[2] ?? 'all';
  const roles = (arg === 'all' ? [...ROLES] : arg.split(',')) as Role[];
  for (const r of roles)
    if (!ROLES.includes(r)) throw new Error(`Unknown role "${r}". Roles: ${ROLES.join(', ')}`);
  for (const r of roles) await start(r);
  const service = process.env.SERVICE_NAME ?? `workers-${roles.join('+')}`;
  const beat = () =>
    redis()
      .set(`rq:heartbeat:${service}`, new Date().toISOString(), 'EX', 30)
      .catch(() => undefined);
  await beat();
  const timer = setInterval(beat, 10_000);
  logger.info({ roles, service }, 'workers started');

  const shutdown = async () => {
    logger.info('shutting down workers');
    clearInterval(timer);
    await Promise.allSettled(workers.map((w) => w.close()));
    await Promise.allSettled([closeQueues(), closeRedis(), closeDb()]);
    process.exit(0);
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

main().catch((err: unknown) => {
  logger.fatal({ err }, 'workers failed to start');
  process.exit(1);
});
