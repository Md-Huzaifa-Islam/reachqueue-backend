import type { SuppressionReason } from '@prisma/client';

import { db, type Tx } from '../lib/db.js';
import { now } from '../lib/clock.js';
import { normalizeEmail } from '../shared/email.js';
import { recordBounce } from './mailboxes.js';

const OPEN = ['ACTIVE', 'PAUSED'] as const;

/** Adds an address to the global suppression list (first reason wins) and updates the contact. */
export async function suppress(
  tx: Tx,
  email: string,
  reason: SuppressionReason,
  note?: string,
): Promise<void> {
  const e = normalizeEmail(email);
  await tx.suppression.upsert({
    where: { email: e },
    create: { email: e, reason, createdAt: now(), ...(note ? { note } : {}) },
    update: {},
  });
  const status =
    reason === 'BOUNCED' ? 'BOUNCED' : reason === 'UNSUBSCRIBED' ? 'UNSUBSCRIBED' : 'BLOCKED';
  const contact = await tx.contact.findUnique({ where: { email: e }, select: { id: true } });
  if (!contact) return;
  await tx.contact.update({ where: { id: contact.id }, data: { status } });
  // Stops this contact in every campaign, not just the one that bounced.
  await tx.enrollment.updateMany({
    where: { contactId: contact.id, status: { in: [...OPEN] } },
    data: {
      status: status === 'BLOCKED' ? 'COMPLETED' : status,
      stopReason: reason,
      nextSendAt: null,
      queuedAt: null,
      queuedMailboxId: null,
    },
  });
}

/** Hard bounce for a sent email: event, suppression across campaigns, mailbox bounce rate. */
export async function applyHardBounce(
  sendAttemptId: string,
  meta: Record<string, unknown>,
  opts: { markFailed?: boolean } = {},
): Promise<void> {
  await db().$transaction(async (tx) => {
    const attempt = await tx.sendAttempt.findUnique({ where: { id: sendAttemptId } });
    if (!attempt) return;
    const already = await tx.event.findFirst({
      where: { sendAttemptId, type: 'BOUNCE' },
      select: { id: true },
    });
    if (already) return;
    await tx.event.create({
      data: { sendAttemptId, type: 'BOUNCE', meta: meta as object, createdAt: now() },
    });
    if (opts.markFailed) {
      await tx.sendAttempt.update({
        where: { id: sendAttemptId },
        data: { status: 'FAILED', error: String(meta.diagnostic ?? 'bounced').slice(0, 500) },
      });
    }
    await suppress(
      tx,
      attempt.toEmail,
      'BOUNCED',
      String(meta.diagnostic ?? '').slice(0, 300) || undefined,
    );
    await recordBounce(tx, attempt.mailboxId, { rejectedAtSend: Boolean(opts.markFailed) });
  });
}

/** Unsubscribe (link, header or an UNSUBSCRIBE reply). Idempotent. */
export async function unsubscribe(
  email: string,
  sendAttemptId: string | null,
  source: string,
): Promise<void> {
  await db().$transaction(async (tx) => {
    if (sendAttemptId) {
      const already = await tx.event.findFirst({
        where: { sendAttemptId, type: 'UNSUBSCRIBE' },
        select: { id: true },
      });
      if (!already) {
        await tx.event.create({
          data: { sendAttemptId, type: 'UNSUBSCRIBE', meta: { source }, createdAt: now() },
        });
      }
    }
    await suppress(tx, email, 'UNSUBSCRIBED', source);
  });
}
