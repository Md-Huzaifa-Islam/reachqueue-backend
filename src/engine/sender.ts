import { randomUUID } from 'node:crypto';

import { Prisma } from '@prisma/client';

import { config } from '../config.js';
import { db } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { now } from '../lib/clock.js';
import { redis } from '../lib/redis.js';
import { transportFor, SendError, type MailTransport } from '../providers/mail-transport.js';
import { parseSettings } from '../shared/campaign-settings.js';
import { takeToken } from '../shared/token-bucket.js';
import { nextOpenAll, startOfNextDay } from '../shared/window.js';
import { applyHardBounce } from './contacts.js';
import {
  dailyLimitFor,
  mailboxWindow,
  recordSendFailure,
  recordSendSuccess,
  releaseDailySlot,
  takeDailySlot,
} from './mailboxes.js';
import { messageIdFor, pickVariant, renderEmail } from './render.js';
import { planNext } from './sequence.js';

export interface SendJob {
  enrollmentId: string;
  stepId: string;
  mailboxId: string;
}

export type SendOutcome =
  | { status: 'sent'; sendAttemptId: string }
  | { status: 'recovered'; sendAttemptId: string } // crash after send: confirmed delivered, not re-sent
  | { status: 'already-sent'; sendAttemptId: string }
  | { status: 'unknown-not-resent'; sendAttemptId: string }
  | { status: 'bounced'; sendAttemptId: string }
  | { status: 'deferred'; delayMs: number; reason: string }
  | { status: 'rescheduled'; at: Date | null; reason: string }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; sendAttemptId: string; error: string };

/** Thrown for retryable failures; BullMQ retries with exponential backoff. */
export class RetryableSendError extends Error {}

export interface SendContext {
  /** Attempts already made for this job (BullMQ `attemptsMade`). */
  attemptsMade: number;
  maxAttempts: number;
  /** Test hook: runs after the transport accepted the email and before it is recorded. */
  afterTransportSend?: () => void | Promise<void>;
}

const leaseMs = () => config().SEND_LEASE_SECONDS * 1000;

async function clearQueued(enrollmentId: string, data: Prisma.EnrollmentUncheckedUpdateInput = {}) {
  await db().enrollment.update({
    where: { id: enrollmentId },
    data: { queuedAt: null, queuedMailboxId: null, ...data },
  });
}

/**
 * Sends one sequence step for one enrollment, exactly-once-ish:
 *
 *   1. reserve: one transaction takes a daily-cap slot and inserts SendAttempt(RESERVED) with a
 *      pre-generated Message-ID and a lease (unique on enrollment + step);
 *   2. send through the mailbox transport;
 *   3. commit: mark SENT and advance the enrollment.
 *
 * A crash between 2 and 3 leaves a RESERVED row. When its lease expires the retry asks the
 * transport whether that Message-ID was delivered: yes → record it without sending again; no →
 * send; can't tell (SMTP without a Sent folder) → do not resend (at-most-once, see DECISIONS.md).
 */
export async function processSend(job: SendJob, ctx: SendContext): Promise<SendOutcome> {
  const t = now();
  const enrollment = await db().enrollment.findUnique({
    where: { id: job.enrollmentId },
    include: { contact: true, campaign: { include: { steps: { include: { variants: true } } } } },
  });
  if (!enrollment) return { status: 'skipped', reason: 'enrollment deleted' };
  const step = enrollment.campaign.steps.find((s) => s.id === job.stepId);
  if (!step) {
    await clearQueued(enrollment.id);
    return { status: 'skipped', reason: 'step deleted' };
  }

  const existing = await db().sendAttempt.findUnique({
    where: { enrollmentId_stepId: { enrollmentId: enrollment.id, stepId: step.id } },
  });
  const mailbox = await db().mailbox.findUnique({
    where: { id: existing?.mailboxId ?? job.mailboxId },
  });
  if (!mailbox) {
    await clearQueued(enrollment.id, { mailboxId: null });
    return { status: 'skipped', reason: 'mailbox deleted' };
  }
  const transport = transportFor(mailbox);

  // ---- Already handled, or a previous attempt crashed mid-send.
  if (existing?.status === 'SENT') {
    await advanceAfterSend(existing.id);
    return { status: 'already-sent', sendAttemptId: existing.id };
  }
  if (existing?.status === 'RESERVED') {
    const remaining = existing.leaseUntil.getTime() - t.getTime();
    if (remaining > 0)
      return { status: 'deferred', delayMs: remaining + 1000, reason: 'in flight elsewhere' };
    const check = await transport.wasDelivered(existing.messageId);
    if (check === 'delivered') {
      await markSent(existing.id, mailbox.id);
      logger.info({ sendAttemptId: existing.id }, 'recovered a send that completed before a crash');
      return { status: 'recovered', sendAttemptId: existing.id };
    }
    if (check === 'unknown') {
      await db().$transaction(async (tx) => {
        await tx.sendAttempt.update({
          where: { id: existing.id },
          data: {
            status: 'FAILED',
            error: 'Outcome unknown after a worker crash; not re-sent (at-most-once)',
          },
        });
      });
      await advanceAfterSend(existing.id, { skipped: true });
      return { status: 'unknown-not-resent', sendAttemptId: existing.id };
    }
    // not_delivered: fall through and send with the same reservation.
  }

  // ---- Still sendable? (A crashed reservation that never went out is cancelled if not.)
  const cancelReservation = async (reason: string) => {
    if (existing?.status !== 'RESERVED') return;
    await db().$transaction(async (tx) => {
      await tx.sendAttempt.update({
        where: { id: existing.id },
        data: { status: 'FAILED', error: `Cancelled: ${reason}` },
      });
      await releaseDailySlot(tx, existing.mailboxId, existing.counterDate);
    });
  };
  if (enrollment.status !== 'ACTIVE' || enrollment.campaign.status !== 'ACTIVE') {
    await cancelReservation(`enrollment ${enrollment.status}`);
    await clearQueued(enrollment.id);
    return {
      status: 'skipped',
      reason: `enrollment ${enrollment.status}, campaign ${enrollment.campaign.status}`,
    };
  }
  if (!existing && enrollment.currentStepOrder !== step.order) {
    await clearQueued(enrollment.id);
    return { status: 'skipped', reason: 'enrollment moved past this step' };
  }
  const suppressed = await db().suppression.findUnique({
    where: { email: enrollment.contact.email },
  });
  if (enrollment.contact.status !== 'ACTIVE' || suppressed) {
    await cancelReservation('contact suppressed');
    await clearQueued(enrollment.id, {
      status: 'COMPLETED',
      stopReason: 'SUPPRESSED',
      nextSendAt: null,
    });
    return { status: 'skipped', reason: 'contact suppressed' };
  }
  if (mailbox.status !== 'ACTIVE') {
    await cancelReservation(`mailbox ${mailbox.status}`);
    await clearQueued(enrollment.id);
    return { status: 'skipped', reason: `mailbox ${mailbox.status}` };
  }

  // ---- Windows (time may have passed since the scheduler queued this).
  const settings = parseSettings(enrollment.campaign.settings);
  const windows = [
    mailboxWindow(mailbox),
    { ...settings.schedule, timezone: enrollment.campaign.scheduleTz },
  ];
  const openAt = nextOpenAll(t, windows);
  if (!openAt || openAt.getTime() > t.getTime()) {
    if (existing)
      return {
        status: 'deferred',
        delayMs: Math.max(60_000, (openAt?.getTime() ?? t.getTime() + 3600_000) - t.getTime()),
        reason: 'window closed',
      };
    await clearQueued(enrollment.id, { nextSendAt: openAt });
    return { status: 'rescheduled', at: openAt, reason: 'outside sending window' };
  }

  // ---- Throttle: per-mailbox token bucket + randomised gap (Redis, atomic).
  const wait = await takeToken(redis(), `rq:throttle:${mailbox.id}`, mailbox, t.getTime());
  if (wait > 0) return { status: 'deferred', delayMs: wait, reason: 'throttled' };

  // ---- 1) Reserve.
  let attemptId = existing?.id;
  let messageId = existing?.messageId;
  let counterDate = existing?.counterDate;
  if (!existing || existing.status === 'FAILED') {
    const { date, limit } = dailyLimitFor(mailbox, t);
    const variant = pickVariant(step.variants, enrollment.id, step.id);
    if (!variant) {
      await clearQueued(enrollment.id, { status: 'PAUSED', lastError: 'Step has no variants' });
      return { status: 'skipped', reason: 'no variants' };
    }
    attemptId ??= randomUUID();
    messageId ??= messageIdFor(attemptId, mailbox.email);
    try {
      const reserved = await db().$transaction(async (tx) => {
        if (!(await takeDailySlot(tx, mailbox.id, date, limit))) return false;
        if (existing) {
          // Retry after a failure we know did not send: re-reserve the same row.
          const n = await tx.sendAttempt.updateMany({
            where: { id: existing.id, status: 'FAILED' },
            data: {
              status: 'RESERVED',
              attempt: { increment: 1 },
              leaseUntil: new Date(t.getTime() + leaseMs()),
              counterDate: date,
              reservedAt: t,
            },
          });
          if (n.count !== 1) throw new RetryableSendError('reservation changed concurrently');
        } else {
          await tx.sendAttempt.create({
            data: {
              id: attemptId!,
              enrollmentId: enrollment.id,
              stepId: step.id,
              variantId: variant.id,
              mailboxId: mailbox.id,
              messageId: messageId!,
              subject: '',
              toEmail: enrollment.contact.email,
              reservedAt: t,
              leaseUntil: new Date(t.getTime() + leaseMs()),
              counterDate: date,
            },
          });
        }
        // Follow-ups stick to the mailbox that sent step 1.
        await tx.enrollment.update({
          where: { id: enrollment.id },
          data: { mailboxId: mailbox.id },
        });
        return true;
      });
      if (!reserved) {
        const at = nextOpenAll(startOfNextDay(t, mailbox.timezone), windows);
        await clearQueued(enrollment.id, { nextSendAt: at });
        return { status: 'rescheduled', at, reason: 'daily cap reached' };
      }
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        // Another worker reserved this enrollment + step a moment ago.
        return { status: 'deferred', delayMs: leaseMs(), reason: 'reserved concurrently' };
      }
      throw err;
    }
    counterDate = date;
  } else {
    // Recovering a crashed reservation that was confirmed not delivered: take a fresh lease.
    await db().sendAttempt.update({
      where: { id: existing.id },
      data: { leaseUntil: new Date(t.getTime() + leaseMs()), attempt: { increment: 1 } },
    });
  }

  const attempt = await db().sendAttempt.findUniqueOrThrow({
    where: { id: attemptId! },
    include: { variant: true },
  });
  const rendered = renderEmail({
    campaign: enrollment.campaign,
    step,
    variant: attempt.variant,
    enrollmentId: enrollment.id,
    contact: enrollment.contact,
    mailbox,
    sendAttemptId: attempt.id,
    threadSubject: enrollment.threadSubject,
  });
  if (rendered.missing.length) {
    await db().$transaction(async (tx) => {
      await tx.sendAttempt.update({
        where: { id: attempt.id },
        data: { status: 'FAILED', error: `Missing variables: ${rendered.missing.join(', ')}` },
      });
      await releaseDailySlot(tx, mailbox.id, counterDate!);
    });
    await clearQueued(enrollment.id, {
      status: 'PAUSED',
      lastError: `Missing variables: ${rendered.missing.join(', ')}`,
    });
    return { status: 'failed', sendAttemptId: attempt.id, error: 'missing variables' };
  }
  await db().sendAttempt.update({
    where: { id: attempt.id },
    data: { subject: rendered.subject, body: rendered.html },
  });

  // ---- 2) Send.
  const sameThread = step.sameThread && enrollment.threadMessageId;
  try {
    await transport.send({
      from: { name: mailbox.fromName, email: mailbox.email },
      to: enrollment.contact.email,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      messageId: messageId!,
      ...(sameThread
        ? { inReplyTo: enrollment.threadMessageId!, references: [enrollment.threadMessageId!] }
        : {}),
      headers: rendered.headers,
    });
  } catch (err) {
    return handleSendError(err, {
      attemptId: attempt.id,
      enrollmentId: enrollment.id,
      mailboxId: mailbox.id,
      counterDate: counterDate!,
      ctx,
    });
  }
  await ctx.afterTransportSend?.();

  // ---- 3) Commit.
  await markSent(attempt.id, mailbox.id);
  return { status: 'sent', sendAttemptId: attempt.id };
}

async function markSent(attemptId: string, mailboxId: string) {
  await db().$transaction(async (tx) => {
    const n = await tx.sendAttempt.updateMany({
      where: { id: attemptId, status: { not: 'SENT' } },
      data: { status: 'SENT', sentAt: now(), error: null },
    });
    if (n.count === 1) await recordSendSuccess(tx, mailboxId);
  });
  await advanceAfterSend(attemptId);
}

/** Moves the enrollment to its next email step (idempotent: only if it is still on this step). */
export async function advanceAfterSend(
  attemptId: string,
  opts: { skipped?: boolean } = {},
): Promise<void> {
  await db().$transaction(async (tx) => {
    const a = await tx.sendAttempt.findUniqueOrThrow({
      where: { id: attemptId },
      include: { step: true, enrollment: { include: { campaign: { include: { steps: true } } } } },
    });
    const e = a.enrollment;
    if (e.currentStepOrder !== a.step.order) {
      await tx.enrollment.update({
        where: { id: e.id },
        data: { queuedAt: null, queuedMailboxId: null },
      });
      return;
    }
    const next = planNext(e.campaign.steps, a.step.order, a.sentAt ?? now());
    const first = !e.threadMessageId && !opts.skipped && a.status === 'SENT';
    await tx.enrollment.update({
      where: { id: e.id },
      data: {
        queuedAt: null,
        queuedMailboxId: null,
        ...(first ? { threadMessageId: a.messageId, threadSubject: a.subject } : {}),
        ...(e.status === 'ACTIVE'
          ? next
            ? { currentStepOrder: next.order, nextSendAt: next.at }
            : {
                currentStepOrder: a.step.order + 1,
                nextSendAt: null,
                status: 'COMPLETED',
                stopReason: 'SEQUENCE_FINISHED',
              }
          : { currentStepOrder: next?.order ?? a.step.order + 1 }),
      },
    });
  });
}

async function handleSendError(
  err: unknown,
  x: {
    attemptId: string;
    enrollmentId: string;
    mailboxId: string;
    counterDate: string;
    ctx: SendContext;
  },
): Promise<SendOutcome> {
  const e =
    err instanceof SendError
      ? err
      : new SendError('transient', err instanceof Error ? err.message : String(err));
  if (e.kind === 'recipient') {
    // Permanent 5xx for this address: bounce + suppress everywhere. The slot stays used.
    await applyHardBounce(
      x.attemptId,
      { diagnostic: e.message, code: e.code, at: 'send' },
      { markFailed: true },
    );
    await db().enrollment.update({
      where: { id: x.enrollmentId },
      data: { queuedAt: null, queuedMailboxId: null },
    });
    return { status: 'bounced', sendAttemptId: x.attemptId };
  }
  await db().sendAttempt.update({
    where: { id: x.attemptId },
    data: { status: 'FAILED', error: e.message.slice(0, 500) },
  });
  // Our mailbox's health only suffers for mailbox-level problems (auth, policy, connection);
  // a recipient server's 4xx (greylisting, full inbox) is retried without counting.
  if (e.kind === 'mailbox' || e.code === undefined) await recordSendFailure(x.mailboxId, e.message);
  // The email did not go out, so the cap slot is returned (a retry takes it again).
  await db().$transaction((tx) => releaseDailySlot(tx, x.mailboxId, x.counterDate));
  const final = x.ctx.attemptsMade + 1 >= x.ctx.maxAttempts;
  if (!final) throw new RetryableSendError(e.message);
  await clearQueued(x.enrollmentId, {
    status: 'PAUSED',
    stopReason: 'SEND_FAILED',
    lastError: e.message.slice(0, 500),
  });
  return { status: 'failed', sendAttemptId: x.attemptId, error: e.message };
}

export type { MailTransport };
