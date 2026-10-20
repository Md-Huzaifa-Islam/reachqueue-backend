import type { JobsOptions } from 'bullmq';
import type { Prisma } from '@prisma/client';

import { db } from '../src/lib/db.js';
import { redis } from '../src/lib/redis.js';
import { setEnqueueSink, type QueueName } from '../src/engine/queues.js';
import { processSend, type SendOutcome, RetryableSendError } from '../src/engine/sender.js';
import { domainOf } from '../src/shared/email.js';
import { now } from '../src/lib/clock.js';

const TABLES = [
  'Event',
  'ManualReply',
  'Reply',
  'SendAttempt',
  'Enrollment',
  'Variant',
  'Step',
  'CampaignMailbox',
  'Campaign',
  'ContactListMember',
  'ImportJob',
  'ContactList',
  'Contact',
  'Suppression',
  'MockEmail',
  'DailyMailboxCounter',
  'Mailbox',
  'Delivery',
  'Notification',
  'Setting',
  'User',
];

export async function resetAll(): Promise<void> {
  await db().$executeRawUnsafe(
    `TRUNCATE ${TABLES.map((t) => `"${t}"`).join(', ')} RESTART IDENTITY CASCADE`,
  );
  await redis().flushdb();
}

export interface CapturedJob {
  queue: QueueName;
  name: string;
  data: Record<string, any>;
  opts?: JobsOptions;
}

/** Captures every enqueue; jobs with the same jobId are deduped like BullMQ does. */
export function captureJobs() {
  const jobs: CapturedJob[] = [];
  const seen = new Set<string>();
  setEnqueueSink(async (queue, name, data, opts) => {
    if (opts?.jobId) {
      const key = `${queue}:${opts.jobId}`;
      if (seen.has(key)) return;
      seen.add(key);
    }
    jobs.push({ queue, name, data, ...(opts ? { opts } : {}) });
  });
  return {
    jobs,
    take(queue: QueueName) {
      const out = jobs.filter((j) => j.queue === queue);
      for (const j of out) {
        jobs.splice(jobs.indexOf(j), 1);
        if (j.opts?.jobId) seen.delete(`${queue}:${j.opts.jobId}`);
      }
      return out;
    },
  };
}

/** Runs captured send jobs like a BullMQ worker would (retries up to 5, deferrals ignored). */
export async function runSendJobs(jobs: CapturedJob[]): Promise<SendOutcome[]> {
  const out: SendOutcome[] = [];
  for (const j of jobs) {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        out.push(await processSend(j.data as never, { attemptsMade: attempt, maxAttempts: 5 }));
        break;
      } catch (err) {
        if (!(err instanceof RetryableSendError)) throw err;
      }
    }
  }
  return out;
}

export async function makeMailbox(over: Partial<Prisma.MailboxUncheckedCreateInput> = {}) {
  const n = Math.random().toString(36).slice(2, 8);
  return db().mailbox.create({
    data: {
      email: `sender-${n}@ours.test`,
      fromName: 'Sam Sender',
      provider: 'MOCK',
      dailyLimit: 50,
      minDelaySec: 0,
      maxDelaySec: 0,
      windowDays: [1, 2, 3, 4, 5, 6, 7],
      windowStart: '00:00',
      windowEnd: '00:00',
      timezone: 'UTC',
      ...over,
    },
  });
}

export async function makeContacts(
  count: number,
  opts: {
    listName?: string;
    emailFor?: (i: number) => string;
    firstName?: (i: number) => string | null;
  } = {},
) {
  const list = await db().contactList.create({
    data: { name: opts.listName ?? `List ${Math.random().toString(36).slice(2, 7)}` },
  });
  const rows = Array.from({ length: count }, (_, i) => {
    const email = opts.emailFor?.(i) ?? `person${i}@company${i % 37}.test`;
    return {
      email,
      domain: domainOf(email),
      firstName: opts.firstName ? opts.firstName(i) : `Person${i}`,
      company: `Company ${i % 37}`,
    };
  });
  await db().contact.createMany({ data: rows, skipDuplicates: true });
  const contacts = await db().contact.findMany({
    where: { email: { in: rows.map((r) => r.email) } },
  });
  await db().contactListMember.createMany({
    data: contacts.map((c) => ({ listId: list.id, contactId: c.id })),
  });
  return { list, contacts };
}

export async function makeCampaign(opts: {
  mailboxIds: string[];
  steps?: {
    type: 'EMAIL' | 'WAIT';
    waitDays?: number;
    sameThread?: boolean;
    variants?: { subject: string; body: string; weight?: number; label?: string }[];
  }[];
  settings?: Record<string, unknown>;
  scheduleTz?: string;
}) {
  const steps = opts.steps ?? [
    {
      type: 'EMAIL' as const,
      variants: [
        {
          subject: 'Hello {{firstName|there}}',
          body: '<p>{Hi|Hello} {{firstName|there}}, quick question about {{company|your team}}.</p>',
        },
      ],
    },
    { type: 'WAIT' as const, waitDays: 2 },
    {
      type: 'EMAIL' as const,
      sameThread: true,
      variants: [{ subject: '', body: '<p>Following up, {{firstName|there}}.</p>' }],
    },
    { type: 'WAIT' as const, waitDays: 3 },
    {
      type: 'EMAIL' as const,
      sameThread: true,
      variants: [{ subject: '', body: '<p>Last note from me.</p>' }],
    },
  ];
  return db().campaign.create({
    data: {
      name: `Campaign ${Math.random().toString(36).slice(2, 7)}`,
      scheduleTz: opts.scheduleTz ?? 'UTC',
      settings: (opts.settings ?? {
        schedule: { days: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '00:00' },
      }) as object,
      mailboxes: { create: opts.mailboxIds.map((mailboxId) => ({ mailboxId })) },
      steps: {
        create: steps.map((s, order) => ({
          order,
          type: s.type,
          waitDays: s.waitDays ?? 0,
          sameThread: s.sameThread ?? false,
          variants: {
            create: (s.variants ?? []).map((v, i) => ({
              label: v.label ?? String.fromCharCode(65 + i),
              subject: v.subject,
              body: v.body,
              weight: v.weight ?? 50,
            })),
          },
        })),
      },
    },
    include: { steps: { include: { variants: true } } },
  });
}

export const counts = async () => ({
  sent: await db().sendAttempt.count({ where: { status: 'SENT' } }),
  mock: await db().mockEmail.count({ where: { direction: 'OUTBOUND' } }),
});

export { now };
