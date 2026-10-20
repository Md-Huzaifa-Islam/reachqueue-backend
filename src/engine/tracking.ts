import { db } from '../lib/db.js';
import { now } from '../lib/clock.js';
import { verifyToken, type TokenPayload } from '../shared/tokens.js';
import { config } from '../config.js';
import { unsubscribe } from './contacts.js';
import { enqueue } from './queues.js';

export function readToken(token: string): TokenPayload | null {
  return verifyToken(token.replace(/\.gif$/, ''), config().TRACKING_SECRET);
}

/** Tracking endpoints only verify the HMAC and enqueue; the webhooks worker writes the event. */
export async function enqueueTrackingEvent(
  type: 'OPEN' | 'CLICK',
  sendAttemptId: string,
  meta: Record<string, unknown>,
) {
  await enqueue('tracking', type.toLowerCase(), {
    type,
    sendAttemptId,
    meta: { ...meta, at: now().toISOString() },
  });
}

export async function recordTrackingEvent(data: {
  type: 'OPEN' | 'CLICK';
  sendAttemptId: string;
  meta: Record<string, unknown>;
}) {
  const exists = await db().sendAttempt.findUnique({
    where: { id: data.sendAttemptId },
    select: { id: true },
  });
  if (!exists) return false;
  const at = typeof data.meta.at === 'string' ? new Date(data.meta.at) : now();
  await db().event.create({
    data: {
      sendAttemptId: data.sendAttemptId,
      type: data.type,
      meta: data.meta as object,
      createdAt: at,
    },
  });
  return true;
}

export async function unsubscribeByToken(
  token: string,
  source: string,
): Promise<{ email: string } | null> {
  const p = readToken(token);
  if (!p || p.k !== 'u') return null;
  const attempt = await db().sendAttempt.findUnique({
    where: { id: p.s },
    select: { id: true, toEmail: true },
  });
  if (!attempt) return null;
  await unsubscribe(attempt.toEmail, attempt.id, source);
  return { email: attempt.toEmail };
}
