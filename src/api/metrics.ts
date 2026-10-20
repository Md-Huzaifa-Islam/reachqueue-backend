import client from 'prom-client';

import { db } from '../lib/db.js';
import { QUEUES, queue } from '../engine/queues.js';

/**
 * Prometheus metrics. HTTP latency is observed in-process; queue depth and engine totals are
 * read on scrape (from Redis and Postgres), so they cover every worker process.
 */
export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry, prefix: 'reachqueue_' });

export const httpDuration = new client.Histogram({
  name: 'reachqueue_http_request_duration_seconds',
  help: 'HTTP request duration',
  labelNames: ['method', 'route', 'status'],
  buckets: [0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
  registers: [registry],
});

new client.Gauge({
  name: 'reachqueue_queue_jobs',
  help: 'BullMQ jobs by queue and state',
  labelNames: ['queue', 'state'],
  registers: [registry],
  async collect() {
    for (const name of QUEUES) {
      const counts = await queue(name).getJobCounts(
        'waiting',
        'active',
        'delayed',
        'failed',
        'completed',
        'prioritized',
      );
      for (const [state, n] of Object.entries(counts)) this.set({ queue: name, state }, n);
    }
  },
});

new client.Gauge({
  name: 'reachqueue_send_attempts',
  help: 'Send attempts by status (all time)',
  labelNames: ['status'],
  registers: [registry],
  async collect() {
    const rows = await db().sendAttempt.groupBy({ by: ['status'], _count: { _all: true } });
    this.reset();
    for (const r of rows) this.set({ status: r.status }, r._count._all);
  },
});

new client.Gauge({
  name: 'reachqueue_emails_sent_last_minute',
  help: 'Emails sent in the last 60 seconds',
  registers: [registry],
  async collect() {
    this.set(
      await db().sendAttempt.count({
        where: { status: 'SENT', sentAt: { gte: new Date(Date.now() - 60_000) } },
      }),
    );
  },
});

new client.Gauge({
  name: 'reachqueue_replies',
  help: 'Replies by label',
  labelNames: ['label'],
  registers: [registry],
  async collect() {
    const rows = await db().reply.groupBy({ by: ['label'], _count: { _all: true } });
    this.reset();
    for (const r of rows) this.set({ label: r.label ?? 'UNCLASSIFIED' }, r._count._all);
  },
});

new client.Gauge({
  name: 'reachqueue_mailboxes',
  help: 'Mailboxes by status',
  labelNames: ['status'],
  registers: [registry],
  async collect() {
    const rows = await db().mailbox.groupBy({ by: ['status'], _count: { _all: true } });
    this.reset();
    for (const r of rows) this.set({ status: r.status }, r._count._all);
  },
});
