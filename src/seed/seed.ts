import { randomUUID } from 'node:crypto';

import type { JobsOptions } from 'bullmq';
import { DateTime } from 'luxon';

import { hashPassword } from '../api/auth.js';
import { closeDb, db } from '../lib/db.js';
import { manualClock } from '../lib/clock.js';
import { logger } from '../lib/logger.js';
import { closeRedis, redis } from '../lib/redis.js';
import { enrollList, launchCampaign } from '../engine/campaigns.js';
import { classifyReply, runLabelActions } from '../engine/classifier.js';
import { suppress } from '../engine/contacts.js';
import { processDelivery } from '../engine/deliveries.js';
import { processImport, guessMapping, parseCsv } from '../engine/imports.js';
import { processManualReply } from '../engine/manual-reply.js';
import { pollMailbox } from '../engine/poller.js';
import { closeQueues, setEnqueueSink, type QueueName } from '../engine/queues.js';
import { messageIdFor } from '../engine/render.js';
import { schedulerTick } from '../engine/scheduler.js';
import { resumeMailbox } from '../engine/mailboxes.js';
import { pauseAll, resetQueues, resumeAll, upsertSchedulers } from '../engine/schedules.js';
import { processSend, RetryableSendError } from '../engine/sender.js';
import { deliverSimulated, simulatorTick, type SimulatedFate } from '../engine/simulator.js';
import { DEFAULT_LABEL_ACTIONS, LABELS, type Label } from '../shared/labels.js';
import { seededRandom } from '../shared/rng.js';
import {
  ACTIVE_SEQUENCE,
  buildCsv,
  COMPLETED_SEQUENCE,
  DRAFT_SEQUENCE,
  LISTS,
  MAILBOXES,
  SIGNATURE,
} from './data.js';

/**
 * `pnpm seed`: wipes the database and rebuilds the demo by replaying history through the real
 * pipeline with a moved clock — CSV imports through the importer, sends through the scheduler
 * and sender (reservation pattern, caps, windows, rotation), replies and bounces through the
 * simulator, inbox poller and classifier, CRM pushes through the webhooks code. Workers are
 * paused meanwhile; at the end the active campaign is due "now", so running workers continue it.
 */

const DAY = 86_400_000;
const MIN = 60_000;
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

type Job = { queue: QueueName; name: string; data: Record<string, unknown>; opts?: JobsOptions };
const jobs: Job[] = [];
const resumedMailboxes: { email: string; reason: string | null; at: string }[] = [];
/** Send job ids waiting in the replay's queue (BullMQ would dedupe these). */
const fifoIds = new Set<string>();
const take = (q: QueueName) => {
  const out = jobs.filter((j) => j.queue === q);
  for (const j of out) jobs.splice(jobs.indexOf(j), 1);
  return out;
};

type Sequence = {
  type: 'EMAIL' | 'WAIT';
  waitDays?: number;
  sameThread?: boolean;
  variants?: { label: string; weight: number; subject: string; body: string }[];
}[];

async function createCampaign(
  name: string,
  sequence: Sequence,
  opts: {
    mailboxIds: string[];
    scheduleTz: string;
    schedule: { days: number[]; start: string; end: string };
    stopOnCompanyReply?: boolean;
    createdAt: Date;
  },
) {
  return db().campaign.create({
    data: {
      name,
      scheduleTz: opts.scheduleTz,
      createdAt: opts.createdAt,
      settings: {
        stopOnReply: true,
        stopOnCompanyReply: opts.stopOnCompanyReply ?? false,
        trackOpens: true,
        trackClicks: true,
        schedule: opts.schedule,
      },
      mailboxes: { create: opts.mailboxIds.map((mailboxId) => ({ mailboxId })) },
      steps: {
        create: sequence.map((s, order) => ({
          order,
          type: s.type,
          waitDays: s.waitDays ?? 0,
          sameThread: s.sameThread ?? false,
          variants: {
            create: (s.variants ?? []).map((v) => ({
              label: v.label,
              weight: v.weight,
              subject: v.subject,
              body: v.body,
            })),
          },
        })),
      },
    },
  });
}

/** Runs the pipeline's queued work in-process: inbox polls → classification → CRM/webhooks. */
async function drainPipeline() {
  for (let round = 0; round < 5; round++) {
    const polls = take('inbox');
    const mailboxIds = [...new Set(polls.map((p) => p.data.mailboxId as string))];
    for (const id of mailboxIds) await pollMailbox(id);
    const classify = take('classify');
    for (const j of classify) await classifyReply(j.data.replyId as string);
    const deliveries = take('webhooks');
    for (const j of deliveries) await processDelivery(j.data.deliveryId as string);
    if (!polls.length && !classify.length && !deliveries.length) break;
  }
  take('tracking');
}

/**
 * Replays [from, to) in 15-minute ticks. Each tick runs the scheduler, then at most one queued
 * send per mailbox (spacing sends like the throttle would), and delivers simulated replies whose
 * time has come (20 min – 20 h after the email, decided by the simulator).
 */
async function replay(clock: ReturnType<typeof manualClock>, from: Date, to: Date) {
  const step = 15 * MIN;
  const fifo: Job[] = [];
  const pendingReplies: { at: number; data: { mockEmailId: string } & SimulatedFate }[] = [];
  let sends = 0;
  for (let t = from.getTime(); t < to.getTime(); t += step) {
    clock.set(new Date(t));
    await schedulerTick();
    for (const j of take('send')) {
      fifo.push(j);
      fifoIds.add(j.opts!.jobId!);
    }
    // At most one real send per mailbox per tick, like the throttle would allow.
    const used = new Set<string>();
    let offset = 0;
    for (const job of [...fifo]) {
      const mailboxId = job.data.mailboxId as string;
      if (used.has(mailboxId)) continue;
      fifo.splice(fifo.indexOf(job), 1);
      fifoIds.delete(job.opts!.jobId!);
      offset += 20_000 + Math.floor(seededRandom(String(job.data.enrollmentId))() * 60_000);
      clock.set(new Date(Math.min(t + offset, t + step - 1000)));
      try {
        const r = await processSend(job.data as never, { attemptsMade: 0, maxAttempts: 5 });
        if (r.status === 'sent' || r.status === 'bounced') {
          sends++;
          used.add(mailboxId);
        }
      } catch (err) {
        if (!(err instanceof RetryableSendError)) throw err;
        fifo.push(job);
        fifoIds.add(job.opts!.jobId!);
      }
    }
    // An operator checks auto-paused mailboxes each morning (09:00 UTC) and resumes them.
    const hour = new Date(t);
    if (hour.getUTCHours() === 9 && hour.getUTCMinutes() === 0) {
      for (const m of await db().mailbox.findMany({ where: { status: 'PAUSED' } })) {
        await resumeMailbox(db(), m.id);
        resumedMailboxes.push({ email: m.email, reason: m.pausedReason, at: hour.toISOString() });
      }
    }
    // The simulator looks at what was just sent and decides replies/bounces/OOO.
    await simulatorTick();
    for (const j of take('simulator')) {
      const data = j.data as unknown as { mockEmailId: string } & SimulatedFate;
      const rand = seededRandom(`seed-reply-delay:${data.mockEmailId}`);
      const delay =
        data.kind === 'bounce'
          ? 30_000 + rand() * 5 * MIN
          : 20 * MIN + rand() * rand() * 20 * 60 * MIN;
      pendingReplies.push({ at: clock.now().getTime() + delay, data });
    }
    pendingReplies.sort((a, b) => a.at - b.at);
    while (
      pendingReplies.length &&
      pendingReplies[0]!.at <= t + step &&
      pendingReplies[0]!.at <= to.getTime()
    ) {
      const p = pendingReplies.shift()!;
      clock.set(new Date(p.at));
      await deliverSimulated(p.data);
      await drainPipeline();
    }
  }
  for (const j of fifo) fifoIds.delete(j.opts!.jobId!);
  // Anything still queued is released for the live scheduler.
  await db().enrollment.updateMany({
    where: { queuedAt: { not: null } },
    data: { queuedAt: null, queuedMailboxId: null },
  });
  return { sends, unsentQueued: fifo.length, pendingReplies: pendingReplies.length };
}

/** Opens and clicks for sent emails (the only part not driven by the pipeline: recipients' clicks). */
async function simulateEngagement(until: Date) {
  const attempts = await db().sendAttempt.findMany({
    where: { status: 'SENT' },
    select: {
      id: true,
      sentAt: true,
      body: true,
      toEmail: true,
      step: { select: { order: true } },
    },
  });
  const repliedAttempts = new Set(
    (
      await db().reply.findMany({
        where: { sendAttemptId: { not: null }, isAuto: false },
        select: { sendAttemptId: true },
      })
    ).map((r) => r.sendAttemptId),
  );
  const events: { sendAttemptId: string; type: 'OPEN' | 'CLICK'; meta: object; createdAt: Date }[] =
    [];
  for (const a of attempts) {
    const rand = seededRandom(`seed-engagement:${a.id}`);
    const opened = repliedAttempts.has(a.id) || rand() < 0.46 - a.step.order * 0.04;
    if (!opened) continue;
    const opens = 1 + Math.floor(rand() * rand() * 4);
    let at = a.sentAt!.getTime();
    for (let i = 0; i < opens; i++) {
      at += 3 * MIN + rand() * rand() * 30 * 60 * MIN;
      if (at > until.getTime()) break;
      events.push({
        sendAttemptId: a.id,
        type: 'OPEN',
        meta: { ua: 'Mozilla/5.0 (seed)' },
        createdAt: new Date(at),
      });
    }
    const link = /\/t\/c\/([^"]+)"/.exec(a.body ?? '');
    if (link && rand() < 0.2) {
      const clickAt = a.sentAt!.getTime() + 10 * MIN + rand() * 24 * 60 * MIN;
      if (clickAt <= until.getTime()) {
        const url =
          /https:\/\/example\.(com|net)\/[\w-]+/.exec(a.body ?? '')?.[0] ?? 'https://example.com';
        events.push({
          sendAttemptId: a.id,
          type: 'CLICK',
          meta: { url, ua: 'Mozilla/5.0 (seed)' },
          createdAt: new Date(clickAt),
        });
      }
    }
  }
  for (let i = 0; i < events.length; i += 1000)
    await db().event.createMany({ data: events.slice(i, i + 1000) });
  return events.length;
}

/** A sales rep reviews most replies: confirms or corrects the label (this is what accuracy measures). */
async function humanReview(clock: ReturnType<typeof manualClock>, until: Date) {
  const replies = await db().reply.findMany({
    where: { label: { not: null } },
    orderBy: { receivedAt: 'asc' },
  });
  let reviewed = 0;
  let corrected = 0;
  for (const r of replies) {
    const rand = seededRandom(`seed-review:${r.id}`);
    const at = new Date(r.receivedAt.getTime() + 30 * MIN + rand() * 6 * 60 * MIN);
    if (at > until) continue;
    if (rand() > 0.7) continue;
    const mock = await db().mockEmail.findFirst({
      where: { messageId: r.providerMessageId, direction: 'INBOUND' },
      select: { headers: true },
    });
    const truth = (mock?.headers as Record<string, string> | undefined)?.['x-simulated-label'] as
      Label | undefined;
    if (!truth || !LABELS.includes(truth)) continue;
    clock.set(at);
    const updated = await db().reply.update({
      where: { id: r.id },
      data: { correctedLabel: truth, reviewedAt: at, readAt: r.readAt ?? at },
    });
    reviewed++;
    if (truth !== r.label) {
      corrected++;
      await runLabelActions(updated, truth);
    }
  }
  return { reviewed, corrected };
}

/** The rep answers a few hot leads from the Unibox (sent through the same mailbox, in thread). */
async function manualReplies(clock: ReturnType<typeof manualClock>, admin: string, until: Date) {
  const hot = await db().reply.findMany({
    where: {
      isAuto: false,
      OR: [
        { correctedLabel: { in: ['MEETING_REQUEST', 'INTERESTED'] } },
        { correctedLabel: null, label: { in: ['MEETING_REQUEST', 'INTERESTED'] } },
      ],
    },
    orderBy: { receivedAt: 'asc' },
    include: { mailbox: true },
    take: 10,
  });
  let n = 0;
  for (const r of hot) {
    const at = new Date(r.receivedAt.getTime() + 47 * MIN);
    if (at > until) continue;
    clock.set(at);
    const id = randomUUID();
    const body = (
      r.suggestedReply || 'Thanks for getting back to me! What does your week look like?'
    ).replace(/\n+Best,\s*$/, `\n\nBest,\n${r.mailbox.fromName.split(' ')[0]}`);
    await db().manualReply.create({
      data: {
        id,
        replyId: r.id,
        mailboxId: r.mailboxId,
        authorId: admin,
        subject: /^re:/i.test(r.subject) ? r.subject : `Re: ${r.subject}`,
        body,
        messageId: messageIdFor(`m.${id}`, r.mailbox.email),
        createdAt: at,
      },
    });
    if ((await processManualReply(id, { final: true })) === 'sent') n++;
    await db().reply.update({ where: { id: r.id }, data: { readAt: r.readAt ?? at } });
  }
  return n;
}

async function main() {
  const started = Date.now();
  const end = new Date(Math.floor((Date.now() - 2 * MIN) / MIN) * MIN);
  // Pause the live workers and clear their queues while the history is rebuilt.
  await pauseAll();
  await resetQueues();
  const keys = await redis().keys('rq:*');
  if (keys.length) await redis().del(...keys);
  await db().$executeRawUnsafe(
    `TRUNCATE ${TABLES.map((t) => `"${t}"`).join(', ')} RESTART IDENTITY CASCADE`,
  );
  // Like BullMQ, an add whose job id is still pending is ignored.
  setEnqueueSink(async (queue, name, data, opts) => {
    if (opts?.jobId && jobs.some((j) => j.queue === queue && j.opts?.jobId === opts.jobId)) return;
    if (opts?.jobId && queue === 'send' && fifoIds.has(opts.jobId)) return;
    jobs.push({ queue, name, data, ...(opts ? { opts } : {}) });
  });

  const day0 = new Date(end.getTime() - 36 * DAY);
  day0.setUTCHours(9, 0, 0, 0);
  const clock = manualClock(day0);

  // ---- Users and settings
  const passwordHash = await hashPassword('Demo1234!');
  const admin = await db().user.create({
    data: {
      email: 'admin@reachqueue.dev',
      name: 'Morgan Admin',
      role: 'ADMIN',
      passwordHash,
      createdAt: day0,
    },
  });
  await db().user.create({
    data: {
      email: 'member@reachqueue.dev',
      name: 'Riley Member',
      role: 'MEMBER',
      passwordHash,
      createdAt: day0,
    },
  });
  await db().setting.create({ data: { key: 'labelActions', value: DEFAULT_LABEL_ACTIONS } });
  await db().setting.create({ data: { key: 'notifications', value: { webhookUrl: null } } });

  // ---- Mailboxes (replay settings: no throttle — the replay spaces sends itself)
  const mailboxes: { id: string }[] = [];
  for (const m of MAILBOXES) {
    const us = m.group === 'us';
    mailboxes.push(
      await db().mailbox.create({
        data: {
          email: m.email,
          fromName: m.fromName,
          provider: 'MOCK',
          dailyLimit: us ? 40 : 50,
          ...('ramp' in m && m.ramp
            ? {
                rampStart: 15,
                rampTarget: 50,
                rampDays: 14,
                rampStartedAt: new Date(end.getTime() - 7 * DAY),
              }
            : {}),
          minDelaySec: 0,
          maxDelaySec: 0,
          windowDays: us ? [1, 2, 3, 4, 5] : [1, 2, 3, 4, 5, 6, 7],
          windowStart: '08:00',
          windowEnd: us ? '18:00' : '20:00',
          timezone: us ? 'America/New_York' : 'Europe/London',
          signature: SIGNATURE,
          createdAt: day0,
        },
      }),
    );
  }
  const usBoxes = mailboxes.slice(0, 5).map((m) => m.id);
  const ukBoxes = mailboxes.slice(5).map((m) => m.id);

  // ---- Contacts: real CSV imports through the importer worker code
  const lists: { id: string; name: string }[] = [];
  for (const [i, spec] of LISTS.entries()) {
    clock.set(new Date(day0.getTime() + i * 3 * 60 * MIN));
    const list = await db().contactList.create({
      data: { name: spec.name, createdAt: clock.now() },
    });
    const csv = buildCsv(spec, i);
    const job = await db().importJob.create({
      data: {
        listId: list.id,
        filename: `${spec.name
          .toLowerCase()
          .replace(/[^a-z]+/g, '-')
          .replace(/-$/, '')}.csv`,
        csv,
        mapping: guessMapping(parseCsv(csv).headers),
        createdAt: clock.now(),
      },
    });
    await processImport(job.id);
    await db().importJob.update({
      where: { id: job.id },
      data: { completedAt: new Date(clock.now().getTime() + 40_000) },
    });
    await db().contact.updateMany({
      where: { lists: { some: { listId: list.id } } },
      data: { createdAt: clock.now() },
    });
    lists.push(list);
  }
  // A few addresses blocked by hand (a competitor's domain and a do-not-contact request).
  await db().$transaction(async (tx) => {
    const sample = await tx.contact.findMany({
      where: { lists: { some: { listId: lists[2]!.id } } },
      orderBy: { email: 'asc' },
      take: 3,
    });
    for (const c of sample)
      await suppress(tx, c.email, 'BLOCKED', 'Do not contact (requested by phone)');
  });

  // ---- Campaign 1: completed, rich history (US founders, business hours in New York)
  clock.set(new Date(day0.getTime() + 2 * DAY));
  const completed = await createCampaign('SaaS Founders — RevOps Q3', COMPLETED_SEQUENCE, {
    mailboxIds: usBoxes,
    scheduleTz: 'America/New_York',
    schedule: { days: [1, 2, 3, 4, 5], start: '08:00', end: '18:00' },
    stopOnCompanyReply: true,
    createdAt: clock.now(),
  });
  await enrollList(completed.id, lists[0]!.id);
  clock.set(new Date(day0.getTime() + 3 * DAY));
  await launchCampaign(completed.id);
  const r1 = await replay(clock, clock.now(), new Date(end.getTime() - 5 * DAY));
  logger.warn({ ...r1 }, 'completed campaign replayed');

  // ---- Campaign 2: active, started two days ago; continues live when workers run
  const activeStart = new Date(end.getTime() - 2 * DAY);
  activeStart.setUTCHours(6, 0, 0, 0);
  clock.set(new Date(activeStart.getTime() - DAY));
  const active = await createCampaign('Agency Partner Program — UK', ACTIVE_SEQUENCE, {
    mailboxIds: ukBoxes,
    scheduleTz: 'Europe/London',
    schedule: { days: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '00:00' },
    createdAt: clock.now(),
  });
  await enrollList(active.id, lists[1]!.id);
  clock.set(activeStart);
  await launchCampaign(active.id);
  // History stops at the start of today (London), so today's caps are free for the live demo.
  const todayLondon = DateTime.fromJSDate(end, { zone: 'Europe/London' }).startOf('day').toJSDate();
  const r2 = await replay(clock, activeStart, todayLondon);
  logger.warn({ ...r2 }, 'active campaign replayed');

  // ---- Campaign 3: draft with A/B/C variants; one variant uses {{city}} with no fallback,
  // which some contacts don't have, so launch shows the highlighted blocker.
  clock.set(new Date(end.getTime() - 20 * 60 * MIN));
  const draft = await createCampaign('E-commerce Ops — Holiday Peak', DRAFT_SEQUENCE, {
    mailboxIds: ukBoxes.slice(0, 3),
    scheduleTz: 'Europe/Berlin',
    schedule: { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' },
    createdAt: clock.now(),
  });
  await enrollList(draft.id, lists[2]!.id);

  // ---- People: opens/clicks, review and manual replies
  const events = await simulateEngagement(end);
  const review = await humanReview(clock, end);
  const manual = await manualReplies(clock, admin.id, end);
  await drainPipeline();
  // Older replies and notifications have been read; the last few stay unread.
  await db().reply.updateMany({
    where: { readAt: null, receivedAt: { lt: new Date(end.getTime() - 20 * 60 * MIN) } },
    data: { readAt: new Date(end.getTime() - 19 * 60 * MIN) },
  });
  const recentNotes = await db().notification.findMany({
    orderBy: { createdAt: 'desc' },
    take: 5,
    select: { id: true },
  });
  await db().notification.updateMany({
    where: { id: { notIn: recentNotes.map((n) => n.id) } },
    data: { readAt: end },
  });

  // ---- Live settings: human-like pacing; the active campaign's mailboxes send around the clock
  // so the live demo moves whenever it is opened.
  for (const m of mailboxes) {
    const us = usBoxes.includes(m.id);
    await db().mailbox.update({
      where: { id: m.id },
      data: us
        ? { minDelaySec: 60, maxDelaySec: 180 }
        : {
            minDelaySec: 45,
            maxDelaySec: 120,
            windowDays: [1, 2, 3, 4, 5, 6, 7],
            windowStart: '00:00',
            windowEnd: '00:00',
          },
    });
  }
  // Contacts waiting for capacity, or pushed to this morning's window opening, are due now.
  await db().enrollment.updateMany({
    where: { campaignId: active.id, status: 'ACTIVE', sendAttempts: { none: {} } },
    data: { nextSendAt: end },
  });
  await db().enrollment.updateMany({
    where: {
      campaignId: active.id,
      status: 'ACTIVE',
      nextSendAt: { gt: end, lte: new Date(todayLondon.getTime() + 8 * 60 * MIN) },
    },
    data: { nextSendAt: end },
  });

  clock.restore();
  setEnqueueSink(undefined);
  await upsertSchedulers();
  await resumeAll();

  const summary = {
    users: await db().user.count(),
    mailboxes: await db().mailbox.count(),
    contacts: await db().contact.count(),
    lists: lists.length,
    campaigns: await db()
      .campaign.groupBy({ by: ['status'], _count: { _all: true } })
      .then((r) => Object.fromEntries(r.map((x) => [x.status, x._count._all]))),
    sent: await db().sendAttempt.count({ where: { status: 'SENT' } }),
    replies: await db().reply.count(),
    classified: await db().reply.count({ where: { label: { not: null } } }),
    bounces: await db().event.count({ where: { type: 'BOUNCE' } }),
    unsubscribes: await db().event.count({ where: { type: 'UNSUBSCRIBE' } }),
    opensAndClicks: events,
    reviewed: review,
    manualReplies: manual,
    suppressed: await db().suppression.count(),
    autoPausedThenResumed: resumedMailboxes,
    seconds: Math.round((Date.now() - started) / 1000),
  };
  console.log(JSON.stringify(summary, null, 2));
}

main()
  .catch((err: unknown) => {
    logger.error({ err }, 'seed failed');
    process.exitCode = 1;
  })
  .finally(async () => {
    await Promise.allSettled([closeQueues(), closeRedis(), closeDb()]);
  });
