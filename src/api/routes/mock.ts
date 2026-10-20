import type { Prisma } from '@prisma/client';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';

import { db } from '../../lib/db.js';
import { replyToMockEmail } from '../../engine/mock-mailbox.js';
import { requireAuth } from '../auth.js';
import { badRequest, notFound, paginate } from '../errors.js';

/** The recipient's side of the mock mailboxes (spec §4.7). */
export const mockRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('preHandler', requireAuth);

  app.get(
    '/mock/emails',
    {
      schema: {
        tags: ['mock'],
        querystring: z.object({
          direction: z.enum(['OUTBOUND', 'INBOUND']).default('OUTBOUND'),
          mailboxId: z.string().uuid().optional(),
          to: z.string().max(200).optional(),
          q: z.string().max(200).optional(),
          page: z.coerce.number().int().min(1).optional(),
          pageSize: z.coerce.number().int().min(1).max(100).optional(),
        }),
      },
    },
    async (req) => {
      const { skip, take, page, pageSize } = paginate(req.query);
      const q = req.query.q?.trim();
      const where: Prisma.MockEmailWhereInput = {
        direction: req.query.direction,
        ...(req.query.mailboxId ? { mailboxId: req.query.mailboxId } : {}),
        ...(req.query.to ? { to: { contains: req.query.to.toLowerCase() } } : {}),
        ...(q
          ? {
              OR: [
                { subject: { contains: q, mode: 'insensitive' } },
                { to: { contains: q, mode: 'insensitive' } },
                { fromEmail: { contains: q, mode: 'insensitive' } },
              ],
            }
          : {}),
      };
      const [items, total] = await Promise.all([
        db().mockEmail.findMany({
          where,
          skip,
          take,
          orderBy: { seq: 'desc' },
          select: {
            id: true,
            seq: true,
            mailboxId: true,
            direction: true,
            messageId: true,
            fromEmail: true,
            fromName: true,
            to: true,
            subject: true,
            text: true,
            createdAt: true,
            headers: true,
          },
        }),
        db().mockEmail.count({ where }),
      ]);
      const replied = new Set(
        (
          await db().mockEmail.findMany({
            where: {
              direction: 'INBOUND',
              headers: { path: ['in-reply-to'], string_contains: '@' },
              fromEmail: { in: items.map((i) => i.to) },
            },
            select: { headers: true },
          })
        ).map((r) => (r.headers as Record<string, string>)['in-reply-to']),
      );
      return {
        items: items.map(({ text, headers, ...e }) => ({
          ...e,
          snippet: (text ?? '').slice(0, 160),
          isFollowUp: Boolean((headers as Record<string, string>)['in-reply-to']),
          answered: replied.has(e.messageId),
        })),
        total,
        page,
        pageSize,
      };
    },
  );

  app.get(
    '/mock/emails/:id',
    { schema: { tags: ['mock'], params: z.object({ id: z.string().uuid() }) } },
    async (req) => {
      const e = await db().mockEmail.findUnique({ where: { id: req.params.id } });
      if (!e) throw notFound('Email');
      const { raw: _raw, ...rest } = e;
      const answers = await db().mockEmail.findMany({
        where: { direction: 'INBOUND', headers: { path: ['in-reply-to'], equals: e.messageId } },
        orderBy: { seq: 'asc' },
        select: { id: true, subject: true, text: true, createdAt: true },
      });
      return { ...rest, answers };
    },
  );

  /** Type a reply as the recipient; it lands in the mock mailbox and goes through the real pipeline. */
  app.post(
    '/mock/emails/:id/reply',
    {
      schema: {
        tags: ['mock'],
        params: z.object({ id: z.string().uuid() }),
        body: z.object({
          body: z.string().trim().min(1).max(10_000),
          outOfOffice: z.boolean().default(false),
        }),
      },
    },
    async (req, reply) => {
      const e = await db().mockEmail.findUnique({ where: { id: req.params.id } });
      if (!e) throw notFound('Email');
      if (e.direction !== 'OUTBOUND')
        throw badRequest('Only emails sent by a mock mailbox can be answered');
      const id = await replyToMockEmail(
        e.id,
        req.body.body,
        req.body.outOfOffice
          ? {
              autoSubmitted: true,
              subject: `Automatic reply: ${e.subject.replace(/^re:\s*/i, '')}`,
            }
          : {},
      );
      return reply.status(201).send({ id });
    },
  );
};
