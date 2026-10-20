import { randomUUID } from 'node:crypto';

import type { Prisma } from '@prisma/client';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';

import { db } from '../../lib/db.js';
import { now } from '../../lib/clock.js';
import { runLabelActions } from '../../engine/classifier.js';
import { enqueue, jobId } from '../../engine/queues.js';
import { messageIdFor } from '../../engine/render.js';
import { LABELS } from '../../shared/labels.js';
import { requireAuth } from '../auth.js';
import { badRequest, notFound, paginate } from '../errors.js';

const Id = z.object({ id: z.string().uuid() });
const Label = z.enum(LABELS);

export const replyRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('preHandler', requireAuth);

  app.get(
    '/replies',
    {
      schema: {
        tags: ['unibox'],
        querystring: z.object({
          label: Label.optional(),
          campaignId: z.string().uuid().optional(),
          mailboxId: z.string().uuid().optional(),
          q: z.string().max(200).optional(),
          unread: z.enum(['true', 'false']).optional(),
          includeAuto: z.enum(['true', 'false']).optional(),
          page: z.coerce.number().int().min(1).optional(),
          pageSize: z.coerce.number().int().min(1).max(100).optional(),
        }),
      },
    },
    async (req) => {
      const { skip, take, page, pageSize } = paginate(req.query);
      const q = req.query.q?.trim();
      const where: Prisma.ReplyWhereInput = {
        // The effective label is the human correction when there is one.
        ...(req.query.label
          ? {
              OR: [
                { correctedLabel: req.query.label },
                { correctedLabel: null, label: req.query.label },
              ],
            }
          : {}),
        ...(req.query.campaignId ? { enrollment: { campaignId: req.query.campaignId } } : {}),
        ...(req.query.mailboxId ? { mailboxId: req.query.mailboxId } : {}),
        ...(req.query.unread === 'true' ? { readAt: null } : {}),
        ...(req.query.includeAuto === 'false' ? { isAuto: false } : {}),
        ...(q
          ? {
              AND: [
                {
                  OR: [
                    { fromEmail: { contains: q, mode: 'insensitive' } },
                    { subject: { contains: q, mode: 'insensitive' } },
                    { body: { contains: q, mode: 'insensitive' } },
                    { fromName: { contains: q, mode: 'insensitive' } },
                  ],
                },
              ],
            }
          : {}),
      };
      const [items, total] = await Promise.all([
        db().reply.findMany({
          where,
          skip,
          take,
          orderBy: [{ receivedAt: 'desc' }, { id: 'asc' }],
          include: {
            mailbox: { select: { id: true, email: true } },
            enrollment: {
              select: {
                id: true,
                status: true,
                campaign: { select: { id: true, name: true } },
                contact: { select: { id: true, firstName: true, lastName: true, company: true } },
              },
            },
          },
        }),
        db().reply.count({ where }),
      ]);
      return {
        items: items.map((r) => ({
          ...r,
          body: r.body.slice(0, 300),
          effectiveLabel: r.correctedLabel ?? r.label,
        })),
        total,
        page,
        pageSize,
      };
    },
  );

  app.get('/replies/counts', { schema: { tags: ['unibox'] } }, async () => {
    const rows = await db().$queryRaw<{ label: string | null; n: bigint; unread: bigint }[]>`
      SELECT COALESCE("correctedLabel", label)::text AS label, count(*) AS n, count(*) FILTER (WHERE "readAt" IS NULL) AS unread
      FROM "Reply" GROUP BY 1`;
    const total = rows.reduce((s, r) => s + Number(r.n), 0);
    const unread = rows.reduce((s, r) => s + Number(r.unread), 0);
    return {
      total,
      unread,
      byLabel: Object.fromEntries(
        rows.map((r) => [
          r.label ?? 'UNCLASSIFIED',
          { total: Number(r.n), unread: Number(r.unread) },
        ]),
      ),
    };
  });

  /** The reply with its whole thread: what we sent, what they answered, and our manual replies. */
  app.get('/replies/:id', { schema: { tags: ['unibox'], params: Id } }, async (req) => {
    const reply = await db().reply.findUnique({
      where: { id: req.params.id },
      include: {
        mailbox: { select: { id: true, email: true, fromName: true } },
        enrollment: { include: { campaign: { select: { id: true, name: true } }, contact: true } },
      },
    });
    if (!reply) throw notFound('Reply');
    if (!reply.readAt)
      await db().reply.update({ where: { id: reply.id }, data: { readAt: now() } });
    const contact =
      reply.enrollment?.contact ??
      (await db().contact.findUnique({ where: { email: reply.fromEmail } }));
    const sent = reply.enrollmentId
      ? await db().sendAttempt.findMany({
          where: {
            enrollmentId: reply.enrollmentId,
            status: { in: ['SENT', 'FAILED'] },
            sentAt: { not: null },
          },
          orderBy: { sentAt: 'asc' },
          select: {
            id: true,
            subject: true,
            body: true,
            sentAt: true,
            messageId: true,
            step: { select: { order: true } },
            variant: { select: { label: true } },
          },
        })
      : [];
    const replies = await db().reply.findMany({
      where: reply.enrollmentId ? { enrollmentId: reply.enrollmentId } : { id: reply.id },
      orderBy: { receivedAt: 'asc' },
      include: { manualReplies: { orderBy: { createdAt: 'asc' } } },
    });
    const thread = [
      ...sent.map((s) => ({
        kind: 'sent' as const,
        id: s.id,
        at: s.sentAt!,
        subject: s.subject,
        html: s.body ?? '',
        step: s.step.order,
        variant: s.variant.label,
      })),
      ...replies.map((r) => ({
        kind: 'received' as const,
        id: r.id,
        at: r.receivedAt,
        subject: r.subject,
        text: r.body,
        label: r.correctedLabel ?? r.label,
        isAuto: r.isAuto,
      })),
      ...replies.flatMap((r) =>
        r.manualReplies.map((m) => ({
          kind: 'manual' as const,
          id: m.id,
          at: m.sentAt ?? m.createdAt,
          subject: m.subject,
          text: m.body,
          status: m.status,
          error: m.error,
        })),
      ),
    ].sort((a, b) => a.at.getTime() - b.at.getTime());
    return { ...reply, effectiveLabel: reply.correctedLabel ?? reply.label, contact, thread };
  });

  /** Re-label (or confirm) a reply. Stored for accuracy stats; the new label's actions run. */
  app.patch(
    '/replies/:id',
    { schema: { tags: ['unibox'], params: Id, body: z.object({ label: Label }) } },
    async (req) => {
      const reply = await db().reply.findUnique({ where: { id: req.params.id } });
      if (!reply) throw notFound('Reply');
      const previous = reply.correctedLabel ?? reply.label;
      const updated = await db().reply.update({
        where: { id: reply.id },
        data: { correctedLabel: req.body.label, reviewedAt: now() },
      });
      const actions =
        previous !== req.body.label ? await runLabelActions(updated, req.body.label) : [];
      return { ...updated, effectiveLabel: req.body.label, actions };
    },
  );

  app.post(
    '/replies/:id/read',
    { schema: { tags: ['unibox'], params: Id, body: z.object({ read: z.boolean() }) } },
    async (req) =>
      db().reply.update({
        where: { id: req.params.id },
        data: { readAt: req.body.read ? now() : null },
      }),
  );

  /** Manual reply through the same mailbox, in the same thread (sent by the sender worker). */
  app.post(
    '/replies/:id/respond',
    {
      schema: {
        tags: ['unibox'],
        params: Id,
        body: z.object({ body: z.string().trim().min(1).max(20_000) }),
      },
    },
    async (req, reply) => {
      const r = await db().reply.findUnique({
        where: { id: req.params.id },
        include: { mailbox: true },
      });
      if (!r) throw notFound('Reply');
      if (r.isAuto)
        throw badRequest('This is an automatic reply; answering it would go to a robot');
      const suppressed = await db().suppression.findUnique({ where: { email: r.fromEmail } });
      if (suppressed?.reason === 'BOUNCED') throw badRequest('This address bounces');
      const id = randomUUID();
      const subject = /^re:/i.test(r.subject) ? r.subject : `Re: ${r.subject}`;
      const mr = await db().manualReply.create({
        data: {
          id,
          replyId: r.id,
          mailboxId: r.mailboxId,
          authorId: req.user!.id,
          subject,
          body: req.body.body,
          messageId: messageIdFor(`m.${id}`, r.mailbox.email),
          createdAt: now(),
        },
      });
      await enqueue(
        'send',
        'manual-reply',
        { manualReplyId: mr.id },
        { jobId: jobId('manual', mr.id) },
      );
      return reply.status(202).send(mr);
    },
  );
};
