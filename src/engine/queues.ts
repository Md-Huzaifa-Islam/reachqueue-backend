import { Queue, type JobsOptions } from 'bullmq';

import { config } from '../config.js';
import { createRedis } from '../lib/redis.js';

/**
 * BullMQ queues. Each worker process consumes one (or a few) of them:
 * scheduler → `schedule` (tick), sender → `send`, inbox-poller → `inbox`, classifier →
 * `classify`, webhooks → `webhooks` + `tracking`, reply-simulator → `simulator`,
 * importer → `imports`.
 */
export const QUEUES = [
  'schedule',
  'send',
  'inbox',
  'classify',
  'webhooks',
  'tracking',
  'simulator',
  'imports',
] as const;
export type QueueName = (typeof QUEUES)[number];

const DEFAULTS: Record<QueueName, JobsOptions> = {
  schedule: { removeOnComplete: { count: 100 }, removeOnFail: { count: 100 } },
  // Sender retries: transient SMTP errors back off exponentially, max 5 attempts (spec §4.4).
  // Completed jobs are dropped after 30 s: BullMQ ignores an add whose id still exists, and a
  // step that was rescheduled (window/cap) must be enqueueable again under the same id later.
  send: {
    attempts: 5,
    backoff: { type: 'exponential', delay: 30_000 },
    removeOnComplete: { age: 30, count: 5000 },
    removeOnFail: { age: 7 * 24 * 3600 },
  },
  inbox: {
    attempts: 3,
    backoff: { type: 'exponential', delay: 10_000 },
    removeOnComplete: { count: 500 },
    removeOnFail: { count: 1000 },
  },
  classify: {
    attempts: 3,
    backoff: { type: 'exponential', delay: 5_000 },
    removeOnComplete: { count: 5000 },
    removeOnFail: { age: 7 * 24 * 3600 },
  },
  webhooks: {
    attempts: 6,
    backoff: { type: 'exponential', delay: 10_000 },
    removeOnComplete: { count: 5000 },
    removeOnFail: { age: 7 * 24 * 3600 },
  },
  tracking: {
    attempts: 3,
    backoff: { type: 'fixed', delay: 2_000 },
    removeOnComplete: { count: 1000 },
    removeOnFail: { count: 1000 },
  },
  simulator: {
    attempts: 3,
    backoff: { type: 'fixed', delay: 5_000 },
    removeOnComplete: { count: 2000 },
    removeOnFail: { count: 1000 },
  },
  imports: {
    attempts: 2,
    backoff: { type: 'fixed', delay: 5_000 },
    removeOnComplete: { count: 100 },
    removeOnFail: { count: 100 },
  },
};

const queues = new Map<QueueName, Queue>();
let connection: ReturnType<typeof createRedis> | undefined;

export function queueConnection() {
  connection ??= createRedis();
  return connection;
}

export function queue(name: QueueName): Queue {
  let q = queues.get(name);
  if (!q) {
    q = new Queue(name, {
      connection: queueConnection(),
      prefix: config().QUEUE_PREFIX,
      defaultJobOptions: DEFAULTS[name],
    });
    queues.set(name, q);
  }
  return q;
}

export type EnqueueFn = (
  name: QueueName,
  jobName: string,
  data: Record<string, unknown>,
  opts?: JobsOptions,
) => Promise<void>;

const realEnqueue: EnqueueFn = async (name, jobName, data, opts) => {
  await queue(name).add(jobName, data, opts);
};

let sink: EnqueueFn = realEnqueue;

/** Every producer goes through here, so tests can capture jobs and run them explicitly. */
export function enqueue(...args: Parameters<EnqueueFn>): Promise<void> {
  return sink(...args);
}

export function setEnqueueSink(fn: EnqueueFn | undefined): void {
  sink = fn ?? realEnqueue;
}

export async function closeQueues(): Promise<void> {
  await Promise.allSettled([...queues.values()].map((q) => q.close()));
  queues.clear();
  const c = connection;
  connection = undefined;
  if (c) await c.quit().catch(() => c.disconnect());
}

/** BullMQ forbids ":" in custom job ids, so ids join parts with "-". */
export const jobId = (...parts: string[]) => parts.join('-');
