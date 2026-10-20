import type { Reply, ReplyLabel } from '@prisma/client';

import { db } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { now } from '../lib/clock.js';
import { llm, type ClassifyRequest, type LlmProvider } from '../providers/llm.js';
import { htmlToText } from '../shared/html.js';
import { keywordClassify } from '../shared/keyword-classifier.js';
import { ClassificationSchema, type Classification, type Label } from '../shared/labels.js';
import { unsubscribe } from './contacts.js';
import { enqueue, jobId } from './queues.js';
import { getLabelActions, getNotificationSettings } from './settings.js';

/** Pulls a JSON object out of model output (code fences, leading prose) and validates it. */
export function parseClassification(
  raw: string,
): { ok: true; value: Classification } | { ok: false; error: string } {
  const text = raw.replace(/```(?:json)?/gi, '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return { ok: false, error: 'no JSON object found' };
  let json: unknown;
  try {
    json = JSON.parse(text.slice(start, end + 1));
  } catch (e) {
    return { ok: false, error: `invalid JSON: ${(e as Error).message}` };
  }
  const r = ClassificationSchema.safeParse(json);
  if (!r.success)
    return {
      ok: false,
      error: r.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join('; '),
    };
  return { ok: true, value: r.data };
}

export interface ClassifyRun {
  value: Classification;
  by: string;
  attempts: number;
}

/** Model → validate → one repair retry → keyword fallback. Provider errors propagate (BullMQ retries) unless `final`. */
export async function classifyText(
  req: ClassifyRequest,
  provider: LlmProvider,
  final = true,
): Promise<ClassifyRun> {
  let raw = '';
  try {
    raw = await provider.classify(req);
    const first = parseClassification(raw);
    if (first.ok) return { value: first.value, by: provider.name, attempts: 1 };
    const repaired = await provider.repair(req, raw, first.error);
    const second = parseClassification(repaired);
    if (second.ok) return { value: second.value, by: provider.name, attempts: 2 };
    logger.warn(
      { provider: provider.name, error: second.error },
      'classifier output invalid after repair; using keyword fallback',
    );
    return { value: keywordClassify(req.replyText, req.firstName), by: 'fallback', attempts: 2 };
  } catch (err) {
    if (!final) throw err;
    logger.warn(
      { err, provider: provider.name },
      'classifier provider failed; using keyword fallback',
    );
    return {
      value: keywordClassify(req.replyText, req.firstName),
      by: 'fallback',
      attempts: raw ? 2 : 1,
    };
  }
}

export async function classifyReply(
  replyId: string,
  opts: { final?: boolean; provider?: LlmProvider } = {},
): Promise<Reply | null> {
  const reply = await db().reply.findUnique({
    where: { id: replyId },
    include: { enrollment: { include: { contact: true } } },
  });
  if (!reply) return null;
  if (reply.classifiedAt) return reply; // idempotent
  const attempt = reply.sendAttemptId
    ? await db().sendAttempt.findUnique({ where: { id: reply.sendAttemptId } })
    : null;
  const contact =
    reply.enrollment?.contact ??
    (await db().contact.findUnique({ where: { email: reply.fromEmail } }));
  const run = await classifyText(
    {
      replyText: reply.body,
      subject: reply.subject,
      fromName: reply.fromName,
      firstName: contact?.firstName ?? null,
      originalSubject: attempt?.subject ?? null,
      originalText: attempt?.body ? htmlToText(attempt.body) : null,
    },
    opts.provider ?? llm(),
    opts.final ?? true,
  );
  const updated = await db().reply.update({
    where: { id: reply.id },
    data: {
      label: run.value.label,
      confidence: run.value.confidence,
      summary: run.value.summary,
      suggestedReply: run.value.suggestedReply,
      classifiedBy: run.by,
      classifyAttempts: run.attempts,
      classifiedAt: now(),
    },
  });
  await runLabelActions(updated, run.value.label);
  return updated;
}

/** What a label triggers (configurable): CRM push, notification, hot lead, suppression, OOO pause. */
export async function runLabelActions(reply: Reply, label: Label | ReplyLabel): Promise<string[]> {
  const actions = (await getLabelActions())[label];
  const done: string[] = [];
  const enrollment = reply.enrollmentId
    ? await db().enrollment.findUnique({
        where: { id: reply.enrollmentId },
        include: { contact: true, campaign: true },
      })
    : null;
  const contact =
    enrollment?.contact ?? (await db().contact.findUnique({ where: { email: reply.fromEmail } }));

  for (const action of actions) {
    if (action === 'hot' && contact) {
      await db().contact.update({
        where: { id: contact.id },
        data: { hotAt: contact.hotAt ?? now() },
      });
      done.push('hot');
    }
    if (action === 'crm') {
      const payload = {
        email: reply.fromEmail,
        firstName: contact?.firstName ?? null,
        lastName: contact?.lastName ?? null,
        company: contact?.company ?? null,
        title: contact?.title ?? null,
        label,
        summary: reply.summary,
        replyText: reply.body.slice(0, 5000),
        campaign: enrollment?.campaign.name ?? null,
        replyId: reply.id,
        receivedAt: reply.receivedAt.toISOString(),
      };
      const d = await db().delivery.upsert({
        where: { kind_replyId: { kind: 'CRM', replyId: reply.id } },
        create: { kind: 'CRM', provider: 'pending', replyId: reply.id, payload, createdAt: now() },
        update: {},
      });
      await enqueue(
        'webhooks',
        'delivery',
        { deliveryId: d.id },
        { jobId: jobId('delivery', d.id) },
      );
      done.push('crm');
    }
    if (action === 'notify') {
      const who =
        [contact?.firstName, contact?.lastName].filter(Boolean).join(' ') || reply.fromEmail;
      await db().notification.create({
        data: {
          kind: 'HOT_LEAD',
          createdAt: now(),
          title: `${label === 'MEETING_REQUEST' ? 'Meeting request' : 'Interested reply'} from ${who}`,
          body: reply.summary ?? reply.body.slice(0, 200),
          link: `/unibox?reply=${reply.id}`,
        },
      });
      const { webhookUrl } = await getNotificationSettings();
      if (webhookUrl) {
        const d = await db().delivery.upsert({
          where: { kind_replyId: { kind: 'NOTIFY', replyId: reply.id } },
          create: {
            kind: 'NOTIFY',
            createdAt: now(),
            provider: 'webhook',
            target: webhookUrl,
            replyId: reply.id,
            payload: { label, replyId: reply.id, from: reply.fromEmail, summary: reply.summary },
          },
          update: {},
        });
        await enqueue(
          'webhooks',
          'delivery',
          { deliveryId: d.id },
          { jobId: jobId('delivery', d.id) },
        );
      }
      done.push('notify');
    }
    if (action === 'suppress') {
      await unsubscribe(reply.fromEmail, reply.sendAttemptId, 'reply');
      done.push('suppress');
    }
    if (
      action === 'pause_ooo' &&
      enrollment &&
      ['ACTIVE', 'PAUSED', 'REPLIED'].includes(enrollment.status)
    ) {
      // An auto-reply isn't a real answer: pause and resume after the return date (or 7 days).
      await db().enrollment.update({
        where: { id: enrollment.id },
        data: {
          status: 'PAUSED',
          stopReason: 'OUT_OF_OFFICE',
          pausedUntil: reply.oooUntil ?? new Date(reply.receivedAt.getTime() + 7 * 86_400_000),
          queuedAt: null,
          queuedMailboxId: null,
        },
      });
      done.push('pause_ooo');
    }
  }
  return done;
}
