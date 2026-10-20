import { Prisma } from '@prisma/client';

import { config } from '../config.js';
import { db } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { now } from '../lib/clock.js';
import { redis } from '../lib/redis.js';
import { inboxReaderFor, parseRaw } from '../providers/inbox-reader.js';
import { parseSettings } from '../shared/campaign-settings.js';
import { detectAutoReply, detectBounce } from '../shared/detect.js';
import { FREE_MAIL } from '../shared/email.js';
import type { InboundMessage } from '../shared/inbound.js';
import { matchReply } from '../shared/thread-matcher.js';
import { applyHardBounce } from './contacts.js';
import { enqueue, jobId } from './queues.js';

export type InboundOutcome =
  | { kind: 'bounce'; hard: boolean; sendAttemptId: string | null }
  | { kind: 'reply'; replyId: string; matched: boolean; isAuto: boolean }
  | { kind: 'duplicate' | 'ignored' };

const OOO_DEFAULT_DAYS = 7;

/** Polls one mailbox (every 2 min for IMAP, 30 s for mock, plus push nudges). */
export async function pollMailbox(
  mailboxId: string,
): Promise<{ processed: number; busy?: boolean }> {
  const lock = `rq:lock:poll:${mailboxId}`;
  if (!(await redis().set(lock, '1', 'PX', 120_000, 'NX'))) return { processed: 0, busy: true };
  try {
    const mailbox = await db().mailbox.findUnique({ where: { id: mailboxId } });
    if (!mailbox) return { processed: 0 };
    const reader = inboxReaderFor(mailbox);
    let processed = 0;
    let cursor = mailbox.pollCursor;
    for (let page = 0; page < 20; page++) {
      const batch = await reader.fetchSince(cursor, 100);
      for (const m of batch.messages) {
        const msg = await parseRaw(m.raw, m.uid);
        await processInbound(mailbox.id, mailbox.email, msg);
        processed++;
      }
      cursor = batch.cursor;
      await db().mailbox.update({
        where: { id: mailbox.id },
        data: { pollCursor: cursor, lastPolledAt: now() },
      });
      if (batch.messages.length < 100) break;
    }
    return { processed };
  } finally {
    await redis().del(lock);
  }
}

/**
 * One received email: bounces become BOUNCE events + suppression; everything else becomes a
 * Reply matched to the email we sent (headers first, then sender + subject). A matched human
 * reply stops the sequence (and the whole company when enabled); an auto-reply pauses it.
 * Then the reply is queued for classification.
 */
export async function processInbound(
  mailboxId: string,
  mailboxEmail: string,
  msg: InboundMessage,
): Promise<InboundOutcome> {
  if (!msg.fromEmail || msg.fromEmail === mailboxEmail.toLowerCase()) return { kind: 'ignored' };

  const bounce = detectBounce(msg);
  if (bounce) {
    let attempt = bounce.originalMessageId
      ? await db().sendAttempt.findUnique({ where: { messageId: bounce.originalMessageId } })
      : null;
    if (!attempt && bounce.recipient) {
      attempt = await db().sendAttempt.findFirst({
        where: { toEmail: bounce.recipient, mailboxId, status: 'SENT' },
        orderBy: { sentAt: 'desc' },
      });
    }
    if (attempt && bounce.hard) {
      await applyHardBounce(attempt.id, {
        diagnostic: bounce.diagnostic ?? null,
        status: bounce.status ?? null,
        at: 'dsn',
      });
    } else if (attempt) {
      await db().event.create({
        data: {
          sendAttemptId: attempt.id,
          type: 'BOUNCE',
          meta: { soft: true, status: bounce.status ?? null },
          createdAt: now(),
        },
      });
    }
    return { kind: 'bounce', hard: bounce.hard, sendAttemptId: attempt?.id ?? null };
  }

  const auto = detectAutoReply(msg, now());
  const match = await matchReply(msg, {
    byMessageIds: (ids) =>
      db().sendAttempt.findMany({
        where: { messageId: { in: ids } },
        select: { id: true, messageId: true, enrollmentId: true, subject: true },
      }),
    sentTo: (email) =>
      db().sendAttempt.findMany({
        where: { toEmail: email, mailboxId, status: 'SENT' },
        orderBy: { sentAt: 'desc' },
        take: 20,
        select: { id: true, messageId: true, enrollmentId: true, subject: true },
      }),
  });

  let reply;
  try {
    reply = await db().reply.create({
      data: {
        mailboxId,
        enrollmentId: match?.match.enrollmentId ?? null,
        sendAttemptId: match?.match.id ?? null,
        providerMessageId: msg.messageId,
        fromEmail: msg.fromEmail,
        ...(msg.fromName ? { fromName: msg.fromName } : {}),
        subject: msg.subject.slice(0, 500),
        body: msg.text.slice(0, 20_000),
        receivedAt: now(),
        createdAt: now(),
        inReplyTo: msg.inReplyTo ?? null,
        references: msg.references.join(' ') || null,
        matchedBy: match?.matchedBy ?? null,
        isAuto: auto.isAuto,
        oooUntil: auto.returnDate ?? null,
      },
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')
      return { kind: 'duplicate' };
    throw err;
  }

  if (match) await stopOnReply(match.match.enrollmentId, auto.isAuto, auto.returnDate);
  await enqueue(
    'classify',
    'classify',
    { replyId: reply.id },
    { jobId: jobId('classify', reply.id) },
  );
  logger.info(
    {
      replyId: reply.id,
      matched: Boolean(match),
      matchedBy: match?.matchedBy,
      isAuto: auto.isAuto,
    },
    'reply received',
  );
  return { kind: 'reply', replyId: reply.id, matched: Boolean(match), isAuto: auto.isAuto };
}

async function stopOnReply(
  enrollmentId: string,
  isAuto: boolean,
  returnDate?: Date,
): Promise<void> {
  const e = await db().enrollment.findUnique({
    where: { id: enrollmentId },
    include: { campaign: true, contact: true },
  });
  if (!e || !['ACTIVE', 'PAUSED'].includes(e.status)) return;
  const t = now();
  if (isAuto) {
    // Out of office: pause until the return date (or a week), then resume the sequence.
    await db().enrollment.update({
      where: { id: e.id },
      data: {
        status: 'PAUSED',
        stopReason: 'OUT_OF_OFFICE',
        pausedUntil: returnDate ?? new Date(t.getTime() + OOO_DEFAULT_DAYS * 86_400_000),
        queuedAt: null,
        queuedMailboxId: null,
      },
    });
    return;
  }
  const settings = parseSettings(e.campaign.settings);
  if (!settings.stopOnReply) return;
  await db().enrollment.update({
    where: { id: e.id },
    data: {
      status: 'REPLIED',
      stopReason: 'REPLIED',
      nextSendAt: null,
      pausedUntil: null,
      queuedAt: null,
      queuedMailboxId: null,
    },
  });
  if (settings.stopOnCompanyReply && !FREE_MAIL.has(e.contact.domain)) {
    const r = await db().enrollment.updateMany({
      where: {
        campaignId: e.campaignId,
        id: { not: e.id },
        status: { in: ['ACTIVE', 'PAUSED'] },
        contact: { domain: e.contact.domain },
      },
      data: {
        status: 'COMPLETED',
        stopReason: 'COMPANY_REPLIED',
        nextSendAt: null,
        queuedAt: null,
        queuedMailboxId: null,
      },
    });
    if (r.count) logger.info({ domain: e.contact.domain, stopped: r.count }, 'company-level stop');
  }
}

/** Enqueues a poll for every mailbox whose interval has elapsed (mock 30 s, IMAP 2 min). */
export async function dispatchPolls(): Promise<number> {
  const t = now().getTime();
  const mailboxes = await db().mailbox.findMany({
    select: { id: true, provider: true, lastPolledAt: true },
  });
  let n = 0;
  for (const m of mailboxes) {
    const every =
      m.provider === 'MOCK'
        ? Math.min(30_000, config().INBOX_POLL_INTERVAL_MS)
        : config().INBOX_POLL_INTERVAL_MS;
    if (m.lastPolledAt && t - m.lastPolledAt.getTime() < every - 1000) continue;
    await enqueue(
      'inbox',
      'poll',
      { mailboxId: m.id },
      { jobId: jobId('poll', m.id, String(Math.floor(t / every))) },
    );
    n++;
  }
  return n;
}
