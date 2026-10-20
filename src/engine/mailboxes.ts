import type { Mailbox } from '@prisma/client';

import { db, type Tx } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { now } from '../lib/clock.js';
import { effectiveDailyLimit } from '../shared/ramp.js';
import { localDate, type SendWindow } from '../shared/window.js';

export const AUTO_PAUSE_BOUNCE_RATE = 0.05;
/** Bounce rate is only meaningful after this many sends (2 bounces in 20 sends is noise). */
export const BOUNCE_RATE_MIN_SENDS = 50;
export const AUTO_PAUSE_CONSECUTIVE_FAILURES = 3;

export function mailboxWindow(
  m: Pick<Mailbox, 'windowDays' | 'windowStart' | 'windowEnd' | 'timezone'>,
): SendWindow {
  return { days: m.windowDays, start: m.windowStart, end: m.windowEnd, timezone: m.timezone };
}

export function dailyLimitFor(m: Mailbox, at = now()): { date: string; limit: number } {
  const date = localDate(at, m.timezone);
  return { date, limit: effectiveDailyLimit(m, date) };
}

/**
 * Takes one slot of today's cap atomically: the conditional upsert only increments while
 * `sent < limit`, so concurrent senders can never push a mailbox past its daily cap.
 */
export async function takeDailySlot(
  tx: Tx,
  mailboxId: string,
  date: string,
  limit: number,
): Promise<boolean> {
  if (limit <= 0) return false;
  const rows = await tx.$queryRaw<{ sent: number }[]>`
    INSERT INTO "DailyMailboxCounter" ("mailboxId", "date", "sent")
    VALUES (${mailboxId}::uuid, ${date}, 1)
    ON CONFLICT ("mailboxId", "date") DO UPDATE
      SET "sent" = "DailyMailboxCounter"."sent" + 1
      WHERE "DailyMailboxCounter"."sent" < ${limit}
    RETURNING "sent"`;
  return rows.length === 1;
}

/** Gives a slot back when a send definitely did not happen (retries exhausted). */
export async function releaseDailySlot(tx: Tx, mailboxId: string, date: string): Promise<void> {
  await tx.$executeRaw`
    UPDATE "DailyMailboxCounter" SET "sent" = GREATEST("sent" - 1, 0)
    WHERE "mailboxId" = ${mailboxId}::uuid AND "date" = ${date}`;
}

export async function sentToday(mailboxId: string, date: string): Promise<number> {
  const row = await db().dailyMailboxCounter.findUnique({
    where: { mailboxId_date: { mailboxId, date } },
  });
  return row?.sent ?? 0;
}

export async function recordSendSuccess(tx: Tx, mailboxId: string): Promise<void> {
  const m = await tx.mailbox.update({
    where: { id: mailboxId },
    data: { sentTotal: { increment: 1 }, healthSent: { increment: 1 }, consecutiveFailures: 0 },
  });
  await applyBounceRate(tx, m);
}

/** SMTP/connection failure: three in a row pause the mailbox. */
export async function recordSendFailure(mailboxId: string, error: string): Promise<void> {
  const m = await db().mailbox.update({
    where: { id: mailboxId },
    data: {
      consecutiveFailures: { increment: 1 },
      lastError: error.slice(0, 500),
      lastErrorAt: now(),
    },
  });
  if (m.status === 'ACTIVE' && m.consecutiveFailures >= AUTO_PAUSE_CONSECUTIVE_FAILURES) {
    await db().mailbox.update({
      where: { id: mailboxId },
      data: {
        status: 'PAUSED',
        pausedReason: `Auto-paused after ${m.consecutiveFailures} consecutive SMTP failures`,
      },
    });
    logger.warn({ mailboxId, error }, 'mailbox auto-paused (consecutive failures)');
  }
}

/**
 * A hard bounce. `rejectedAtSend` = the server refused it synchronously (5xx), so it also counts
 * as a send in the denominator; asynchronous DSNs refer to emails already counted.
 */
export async function recordBounce(
  tx: Tx,
  mailboxId: string,
  opts: { rejectedAtSend?: boolean } = {},
): Promise<void> {
  const m = await tx.mailbox.update({
    where: { id: mailboxId },
    data: {
      bouncedTotal: { increment: 1 },
      healthBounced: { increment: 1 },
      ...(opts.rejectedAtSend ? { sentTotal: { increment: 1 }, healthSent: { increment: 1 } } : {}),
    },
  });
  await applyBounceRate(tx, m);
}

/**
 * Lifetime bounce rate is shown; the auto-pause rule (> 5% after 50 sends) uses the sends and
 * bounces since the mailbox was last (re)activated, so resuming starts a fresh health window.
 */
async function applyBounceRate(tx: Tx, m: Mailbox): Promise<void> {
  const rate = m.sentTotal > 0 ? m.bouncedTotal / m.sentTotal : 0;
  const windowRate = m.healthSent > 0 ? m.healthBounced / m.healthSent : 0;
  const pause =
    m.status === 'ACTIVE' &&
    m.healthSent >= BOUNCE_RATE_MIN_SENDS &&
    windowRate > AUTO_PAUSE_BOUNCE_RATE;
  if (!pause && Math.abs(rate - m.bounceRate) < 1e-9) return;
  await tx.mailbox.update({
    where: { id: m.id },
    data: {
      bounceRate: rate,
      ...(pause
        ? {
            status: 'PAUSED',
            pausedReason: `Auto-paused: bounce rate ${(windowRate * 100).toFixed(1)}% is above 5%`,
          }
        : {}),
    },
  });
  if (pause)
    logger.warn({ mailboxId: m.id, rate: windowRate }, 'mailbox auto-paused (bounce rate)');
}

/** Manual resume: clears the failure streak and starts a new health window. */
export async function resumeMailbox(tx: Tx, mailboxId: string): Promise<Mailbox> {
  return tx.mailbox.update({
    where: { id: mailboxId },
    data: {
      status: 'ACTIVE',
      pausedReason: null,
      consecutiveFailures: 0,
      healthSent: 0,
      healthBounced: 0,
    },
  });
}
