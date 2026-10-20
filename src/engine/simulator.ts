import { DateTime } from 'luxon';

import { config } from '../config.js';
import { db } from '../lib/db.js';
import { now } from '../lib/clock.js';
import { seededRandom, weightedPick } from '../shared/rng.js';
import type { Label } from '../shared/labels.js';
import { buildDsn } from './mime.js';
import { deliverInbound, replyToMockEmail } from './mock-mailbox.js';
import { enqueue } from './queues.js';
import {
  BOUNCE_REASONS,
  LABEL_MIX,
  OOO_TEMPLATES,
  REPLY_TEMPLATES,
} from './simulator-templates.js';

export type SimulatedKind = 'reply' | 'ooo' | 'bounce';

export interface SimulatedFate {
  kind: SimulatedKind;
  label?: Label;
  template: number;
  delayMs: number;
}

/**
 * Decides, deterministically per Message-ID, what happens to a mock-sent email: ~2% bounce
 * (first emails only — a dead address dies on the first send), ~1% out-of-office, ~8% human
 * reply across every label, the rest silence.
 */
export function decideFate(messageId: string, isFollowUp: boolean): SimulatedFate | null {
  const c = config();
  const rand = seededRandom(`sim:${messageId}`);
  const r = rand();
  const delayMs = Math.round(
    (c.REPLY_SIM_MIN_DELAY_S + (c.REPLY_SIM_MAX_DELAY_S - c.REPLY_SIM_MIN_DELAY_S) * rand()) * 1000,
  );
  const bounce = isFollowUp ? 0 : c.REPLY_SIM_BOUNCE_RATE;
  if (r < bounce)
    return { kind: 'bounce', template: Math.floor(rand() * BOUNCE_REASONS.length), delayMs };
  if (r < bounce + c.REPLY_SIM_OOO_RATE)
    return {
      kind: 'ooo',
      label: 'OUT_OF_OFFICE',
      template: Math.floor(rand() * OOO_TEMPLATES.length),
      delayMs,
    };
  if (r < bounce + c.REPLY_SIM_OOO_RATE + c.REPLY_SIM_REPLY_RATE) {
    const picked = weightedPick(
      LABEL_MIX.map(([l, weight]) => ({ l, weight })),
      rand,
    ).l;
    return {
      kind: 'reply',
      label: picked,
      template: Math.floor(rand() * REPLY_TEMPLATES[picked].length),
      delayMs,
    };
  }
  return null;
}

/** Simulator tick: looks at new mock-sent emails and schedules their replies/bounces. */
export async function simulatorTick(
  opts: { immediate?: boolean } = {},
): Promise<{ scanned: number; scheduled: number }> {
  if (!config().REPLY_SIMULATOR) return { scanned: 0, scheduled: 0 };
  const emails = await db().mockEmail.findMany({
    where: { direction: 'OUTBOUND', simulatedAt: null },
    orderBy: { seq: 'asc' },
    take: 1000,
    select: { id: true, messageId: true, headers: true },
  });
  let scheduled = 0;
  for (const e of emails) {
    const isFollowUp = Boolean((e.headers as Record<string, string>)['in-reply-to']);
    const fate = decideFate(e.messageId, isFollowUp);
    if (fate) {
      scheduled++;
      const data = { mockEmailId: e.id, ...fate };
      if (opts.immediate) await deliverSimulated(data);
      else
        await enqueue('simulator', 'deliver', data, { delay: fate.delayMs, jobId: `sim-${e.id}` });
    }
  }
  if (emails.length) {
    await db().mockEmail.updateMany({
      where: { id: { in: emails.map((e) => e.id) } },
      data: { simulatedAt: now() },
    });
  }
  return { scanned: emails.length, scheduled };
}

export async function deliverSimulated(
  data: { mockEmailId: string } & SimulatedFate,
): Promise<void> {
  const original = await db().mockEmail.findUnique({ where: { id: data.mockEmailId } });
  if (!original) return;
  const contact = await db().contact.findUnique({ where: { email: original.to } });
  const senderFirst = (original.fromName ?? '').split(/\s+/)[0] || 'there';
  if (data.kind === 'bounce') {
    const reason = BOUNCE_REASONS[data.template % BOUNCE_REASONS.length]!;
    const dsn = buildDsn({
      mailboxEmail: original.fromEmail,
      recipient: original.to,
      originalMessageId: original.messageId,
      originalSubject: original.subject,
      status: reason.status,
      diagnostic: reason.diagnostic.replace('{email}', original.to),
      date: now(),
    });
    await deliverInbound({
      mailboxId: original.mailboxId,
      raw: dsn.raw,
      messageId: dsn.messageId,
      fromEmail: `mailer-daemon@mx.${original.fromEmail.split('@')[1]}`,
      fromName: 'Mail Delivery System',
      to: original.fromEmail,
      subject: dsn.subject,
      text: dsn.text,
      meta: { 'x-simulated': 'bounce' },
    });
    return;
  }
  if (data.kind === 'ooo') {
    const back = DateTime.fromJSDate(now())
      .plus({ days: 3 + (data.template % 5) })
      .toFormat('cccc, LLLL d');
    const text = OOO_TEMPLATES[data.template % OOO_TEMPLATES.length]!.replace(
      '{date}',
      back,
    ).replace('{domain}', original.to.split('@')[1] ?? 'example.com');
    await replyToMockEmail(original.id, text, {
      autoSubmitted: true,
      subject: `Automatic reply: ${original.subject.replace(/^re:\s*/i, '')}`,
      meta: { 'x-simulated-label': 'OUT_OF_OFFICE' },
    });
    return;
  }
  const label = data.label as Exclude<Label, 'OUT_OF_OFFICE'>;
  const templates = REPLY_TEMPLATES[label];
  const body = templates[data.template % templates.length]!.replace('{sender}', senderFirst);
  const sign = contact?.firstName ? `\n\n${contact.firstName}` : '';
  await replyToMockEmail(original.id, `${body}${sign}`, { meta: { 'x-simulated-label': label } });
}
