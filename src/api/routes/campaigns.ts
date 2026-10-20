import type { Prisma } from '@prisma/client';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';

import { db } from '../../lib/db.js';
import { campaignAnalytics } from '../../engine/analytics.js';
import {
  enrollList,
  launchCampaign,
  launchIssues,
  pauseCampaign,
  previewCampaign,
  resumeCampaign,
} from '../../engine/campaigns.js';
import { CampaignSettingsSchema, parseSettings } from '../../shared/campaign-settings.js';
import { requireAuth } from '../auth.js';
import { badRequest, conflict, notFound, paginate } from '../errors.js';

const Id = z.object({ id: z.string().uuid() });
const tz = z.string().refine((v) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: v });
    return true;
  } catch {
    return false;
  }
}, 'unknown timezone');

const VariantBody = z.object({
  label: z.string().trim().min(1).max(20).optional(),
  subject: z.string().max(500).default(''),
  body: z.string().max(100_000).default(''),
  weight: z.number().int().min(0).max(100).default(50),
});

async function loadCampaign(id: string) {
  const c = await db().campaign.findUnique({
    where: { id },
    include: {
      steps: { include: { variants: { orderBy: { label: 'asc' } } }, orderBy: { order: 'asc' } },
      mailboxes: {
        include: { mailbox: { select: { id: true, email: true, fromName: true, status: true } } },
      },
    },
  });
  if (!c) throw notFound('Campaign');
  const counts = await db().enrollment.groupBy({
    by: ['status'],
    where: { campaignId: id },
    _count: { _all: true },
  });
  const { mailboxes, ...rest } = c;
  return {
    ...rest,
    settings: parseSettings(c.settings),
    mailboxes: mailboxes.map((m) => m.mailbox),
    enrollmentCounts: Object.fromEntries(counts.map((x) => [x.status, x._count._all])),
  };
}

/** Structural edits (add/remove/reorder steps) would strand in-flight enrollments, so only drafts and paused campaigns allow them. */
async function assertEditable(campaignId: string) {
  const c = await db().campaign.findUnique({ where: { id: campaignId }, select: { status: true } });
  if (!c) throw notFound('Campaign');
  if (c.status === 'ACTIVE' || c.status === 'COMPLETED') {
    throw conflict(
      `Pause the campaign before changing its steps (it is ${c.status.toLowerCase()}). Email content can be edited any time.`,
    );
  }
}

async function renumber(tx: Prisma.TransactionClient, campaignId: string, ids: string[]) {
  // Two passes avoid unique (campaignId, order) collisions.
  for (const [i, id] of ids.entries())
    await tx.step.update({ where: { id }, data: { order: 1000 + i } });
  for (const [i, id] of ids.entries()) await tx.step.update({ where: { id }, data: { order: i } });
  void campaignId;
}

export const campaignRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('preHandler', requireAuth);

  app.get('/campaigns', { schema: { tags: ['campaigns'] } }, async () => {
    const campaigns = await db().campaign.findMany({
      orderBy: { createdAt: 'desc' },
      include: {
        _count: { select: { enrollments: true, steps: true } },
        mailboxes: { select: { mailboxId: true } },
      },
    });
    const sent = await db().$queryRaw<
      { campaignId: string; sent: bigint; replied: bigint; positive: bigint }[]
    >`
      SELECT s."campaignId"::text AS "campaignId",
        count(DISTINCT a.id) FILTER (WHERE a.status = 'SENT') AS sent,
        count(DISTINCT r.id) FILTER (WHERE NOT r."isAuto") AS replied,
        count(DISTINCT r.id) FILTER (WHERE NOT r."isAuto" AND COALESCE(r."correctedLabel", r.label) IN ('INTERESTED','MEETING_REQUEST')) AS positive
      FROM "SendAttempt" a JOIN "Step" s ON s.id = a."stepId" LEFT JOIN "Reply" r ON r."sendAttemptId" = a.id
      GROUP BY 1`;
    const by = new Map(sent.map((r) => [r.campaignId, r]));
    return campaigns.map(({ _count, mailboxes, settings, ...c }) => {
      const s = by.get(c.id);
      return {
        ...c,
        settings: parseSettings(settings),
        enrolled: _count.enrollments,
        steps: _count.steps,
        mailboxes: mailboxes.length,
        sent: Number(s?.sent ?? 0),
        replied: Number(s?.replied ?? 0),
        positive: Number(s?.positive ?? 0),
      };
    });
  });

  app.post(
    '/campaigns',
    {
      schema: {
        tags: ['campaigns'],
        body: z.object({
          name: z.string().trim().min(1).max(200),
          scheduleTz: tz.default('UTC'),
          settings: CampaignSettingsSchema.partial().optional(),
          mailboxIds: z.array(z.string().uuid()).max(100).default([]),
        }),
      },
    },
    async (req, reply) => {
      const c = await db().campaign.create({
        data: {
          name: req.body.name,
          scheduleTz: req.body.scheduleTz,
          settings: CampaignSettingsSchema.parse(req.body.settings ?? {}),
          mailboxes: { create: req.body.mailboxIds.map((mailboxId) => ({ mailboxId })) },
          // A new campaign starts with one empty email step (variant A) to edit.
          steps: {
            create: [
              {
                order: 0,
                type: 'EMAIL',
                variants: { create: [{ label: 'A', subject: '', body: '', weight: 100 }] },
              },
            ],
          },
        },
      });
      return reply.status(201).send(await loadCampaign(c.id));
    },
  );

  app.get('/campaigns/:id', { schema: { tags: ['campaigns'], params: Id } }, async (req) =>
    loadCampaign(req.params.id),
  );

  app.patch(
    '/campaigns/:id',
    {
      schema: {
        tags: ['campaigns'],
        params: Id,
        body: z.object({
          name: z.string().trim().min(1).max(200).optional(),
          scheduleTz: tz.optional(),
          settings: CampaignSettingsSchema.partial().optional(),
          mailboxIds: z.array(z.string().uuid()).max(100).optional(),
        }),
      },
    },
    async (req) => {
      const prev = await db().campaign.findUnique({ where: { id: req.params.id } });
      if (!prev) throw notFound('Campaign');
      const b = req.body;
      await db().$transaction(async (tx) => {
        await tx.campaign.update({
          where: { id: prev.id },
          data: {
            ...(b.name ? { name: b.name } : {}),
            ...(b.scheduleTz ? { scheduleTz: b.scheduleTz } : {}),
            ...(b.settings
              ? {
                  settings: CampaignSettingsSchema.parse({
                    ...parseSettings(prev.settings),
                    ...b.settings,
                  }),
                }
              : {}),
          },
        });
        if (b.mailboxIds) {
          if (prev.status === 'ACTIVE' && b.mailboxIds.length === 0)
            throw badRequest('An active campaign needs at least one mailbox');
          await tx.campaignMailbox.deleteMany({ where: { campaignId: prev.id } });
          await tx.campaignMailbox.createMany({
            data: b.mailboxIds.map((mailboxId) => ({ campaignId: prev.id, mailboxId })),
          });
        }
      });
      return loadCampaign(prev.id);
    },
  );

  app.delete(
    '/campaigns/:id',
    { schema: { tags: ['campaigns'], params: Id } },
    async (req, reply) => {
      const c = await db().campaign.findUnique({ where: { id: req.params.id } });
      if (!c) throw notFound('Campaign');
      if (c.status === 'ACTIVE') throw conflict('Pause the campaign before deleting it');
      await db().campaign.delete({ where: { id: c.id } });
      return reply.status(204).send();
    },
  );

  // ---------------------------------------------------------------- lifecycle

  app.get(
    '/campaigns/:id/issues',
    { schema: { tags: ['campaigns'], params: Id } },
    async (req) => ({ issues: await launchIssues(req.params.id) }),
  );
  app.post(
    '/campaigns/:id/launch',
    { schema: { tags: ['campaigns'], params: Id } },
    async (req) => ({
      ...(await launchCampaign(req.params.id)),
      campaign: await loadCampaign(req.params.id),
    }),
  );
  app.post('/campaigns/:id/pause', { schema: { tags: ['campaigns'], params: Id } }, async (req) => {
    await pauseCampaign(req.params.id);
    return loadCampaign(req.params.id);
  });
  app.post(
    '/campaigns/:id/resume',
    { schema: { tags: ['campaigns'], params: Id } },
    async (req) => {
      await resumeCampaign(req.params.id);
      return loadCampaign(req.params.id);
    },
  );
  app.post(
    '/campaigns/:id/enroll',
    { schema: { tags: ['campaigns'], params: Id, body: z.object({ listId: z.string().uuid() }) } },
    async (req) => {
      if (!(await db().contactList.findUnique({ where: { id: req.body.listId } })))
        throw notFound('List');
      return enrollList(req.params.id, req.body.listId);
    },
  );
  app.get(
    '/campaigns/:id/preview',
    {
      schema: {
        tags: ['campaigns'],
        params: Id,
        querystring: z.object({ contactId: z.string().uuid().optional() }),
      },
    },
    async (req) => previewCampaign(req.params.id, req.query.contactId),
  );
  app.get(
    '/campaigns/:id/analytics',
    {
      schema: {
        tags: ['campaigns'],
        params: Id,
        querystring: z.object({ days: z.coerce.number().int().min(1).max(90).default(30) }),
      },
    },
    async (req) => campaignAnalytics(req.params.id, req.query.days),
  );

  app.get(
    '/campaigns/:id/enrollments',
    {
      schema: {
        tags: ['campaigns'],
        params: Id,
        querystring: z.object({
          status: z
            .enum(['ACTIVE', 'REPLIED', 'BOUNCED', 'UNSUBSCRIBED', 'COMPLETED', 'PAUSED'])
            .optional(),
          q: z.string().max(200).optional(),
          page: z.coerce.number().int().min(1).optional(),
          pageSize: z.coerce.number().int().min(1).max(100).optional(),
        }),
      },
    },
    async (req) => {
      const { skip, take, page, pageSize } = paginate(req.query);
      const where: Prisma.EnrollmentWhereInput = {
        campaignId: req.params.id,
        ...(req.query.status ? { status: req.query.status } : {}),
        ...(req.query.q
          ? { contact: { email: { contains: req.query.q.trim().toLowerCase() } } }
          : {}),
      };
      const [items, total] = await Promise.all([
        db().enrollment.findMany({
          where,
          skip,
          take,
          orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
          include: {
            contact: {
              select: { id: true, email: true, firstName: true, lastName: true, company: true },
            },
            mailbox: { select: { id: true, email: true } },
            _count: { select: { sendAttempts: { where: { status: 'SENT' } }, replies: true } },
          },
        }),
        db().enrollment.count({ where }),
      ]);
      return {
        items: items.map(({ _count, ...e }) => ({
          ...e,
          sent: _count.sendAttempts,
          replies: _count.replies,
        })),
        total,
        page,
        pageSize,
      };
    },
  );

  // ---------------------------------------------------------------- steps & variants

  app.post(
    '/campaigns/:id/steps',
    {
      schema: {
        tags: ['steps'],
        params: Id,
        body: z.object({
          type: z.enum(['EMAIL', 'WAIT']),
          waitDays: z.number().int().min(1).max(90).optional(),
          sameThread: z.boolean().default(true),
          /** Insert after this position (default: at the end). */
          afterOrder: z.number().int().min(-1).optional(),
        }),
      },
    },
    async (req, reply) => {
      await assertEditable(req.params.id);
      const b = req.body;
      const step = await db().$transaction(async (tx) => {
        const steps = await tx.step.findMany({
          where: { campaignId: req.params.id },
          orderBy: { order: 'asc' },
        });
        const isFirstEmail = b.type === 'EMAIL' && !steps.some((s) => s.type === 'EMAIL');
        const created = await tx.step.create({
          data: {
            campaignId: req.params.id,
            order: 2000 + steps.length,
            type: b.type,
            waitDays: b.type === 'WAIT' ? (b.waitDays ?? 2) : 0,
            sameThread: b.type === 'EMAIL' && !isFirstEmail && b.sameThread,
            ...(b.type === 'EMAIL'
              ? { variants: { create: [{ label: 'A', subject: '', body: '', weight: 100 }] } }
              : {}),
          },
        });
        const ids = steps.map((s) => s.id);
        const at = b.afterOrder === undefined ? ids.length : Math.min(ids.length, b.afterOrder + 1);
        ids.splice(at, 0, created.id);
        await renumber(tx, req.params.id, ids);
        return created;
      });
      return reply
        .status(201)
        .send(await db().step.findUnique({ where: { id: step.id }, include: { variants: true } }));
    },
  );

  app.patch(
    '/steps/:id',
    {
      schema: {
        tags: ['steps'],
        params: Id,
        body: z.object({
          waitDays: z.number().int().min(1).max(90).optional(),
          sameThread: z.boolean().optional(),
        }),
      },
    },
    async (req) => {
      const s = await db().step.findUnique({ where: { id: req.params.id } });
      if (!s) throw notFound('Step');
      if (req.body.waitDays !== undefined && s.type !== 'WAIT')
        throw badRequest('Only wait steps have a wait time');
      return db().step.update({
        where: { id: s.id },
        data: {
          ...(req.body.waitDays !== undefined ? { waitDays: req.body.waitDays } : {}),
          ...(req.body.sameThread !== undefined ? { sameThread: req.body.sameThread } : {}),
        },
        include: { variants: true },
      });
    },
  );

  app.delete('/steps/:id', { schema: { tags: ['steps'], params: Id } }, async (req, reply) => {
    const s = await db().step.findUnique({ where: { id: req.params.id } });
    if (!s) throw notFound('Step');
    await assertEditable(s.campaignId);
    if (await db().sendAttempt.count({ where: { stepId: s.id } }))
      throw conflict('This step has already sent emails and is kept for history');
    await db().$transaction(async (tx) => {
      await tx.step.delete({ where: { id: s.id } });
      const rest = await tx.step.findMany({
        where: { campaignId: s.campaignId },
        orderBy: { order: 'asc' },
      });
      await renumber(
        tx,
        s.campaignId,
        rest.map((r) => r.id),
      );
    });
    return reply.status(204).send();
  });

  app.post(
    '/campaigns/:id/steps/reorder',
    {
      schema: {
        tags: ['steps'],
        params: Id,
        body: z.object({ stepIds: z.array(z.string().uuid()).min(1).max(50) }),
      },
    },
    async (req) => {
      await assertEditable(req.params.id);
      const steps = await db().step.findMany({ where: { campaignId: req.params.id } });
      const ids = req.body.stepIds;
      if (ids.length !== steps.length || !steps.every((s) => ids.includes(s.id)))
        throw badRequest('stepIds must list every step of the campaign exactly once');
      await db().$transaction((tx) => renumber(tx, req.params.id, ids));
      return loadCampaign(req.params.id);
    },
  );

  app.post(
    '/steps/:id/variants',
    { schema: { tags: ['variants'], params: Id, body: VariantBody } },
    async (req, reply) => {
      const s = await db().step.findUnique({
        where: { id: req.params.id },
        include: { variants: true },
      });
      if (!s) throw notFound('Step');
      if (s.type !== 'EMAIL') throw badRequest('Only email steps have variants');
      if (s.variants.length >= 5) throw badRequest('Up to 5 variants per step');
      const used = new Set(s.variants.map((v) => v.label));
      const label =
        req.body.label ??
        'ABCDE'.split('').find((l) => !used.has(l)) ??
        `V${s.variants.length + 1}`;
      const v = await db().variant.create({
        data: {
          stepId: s.id,
          label,
          subject: req.body.subject,
          body: req.body.body,
          weight: req.body.weight,
        },
      });
      return reply.status(201).send(v);
    },
  );

  app.patch(
    '/variants/:id',
    { schema: { tags: ['variants'], params: Id, body: VariantBody.partial() } },
    async (req) => {
      const b = req.body;
      return db().variant.update({
        where: { id: req.params.id },
        data: {
          ...(b.label !== undefined ? { label: b.label } : {}),
          ...(b.subject !== undefined ? { subject: b.subject } : {}),
          ...(b.body !== undefined ? { body: b.body } : {}),
          ...(b.weight !== undefined ? { weight: b.weight } : {}),
        },
      });
    },
  );

  app.delete(
    '/variants/:id',
    { schema: { tags: ['variants'], params: Id } },
    async (req, reply) => {
      const v = await db().variant.findUnique({
        where: { id: req.params.id },
        include: { step: { include: { variants: true } } },
      });
      if (!v) throw notFound('Variant');
      if (v.step.variants.length <= 1) throw badRequest('A step needs at least one variant');
      if (await db().sendAttempt.count({ where: { variantId: v.id } })) {
        // Keep history: a variant that already sent is switched off instead of deleted.
        return db()
          .variant.update({ where: { id: v.id }, data: { weight: 0 } })
          .then(() => reply.status(200).send({ disabled: true }));
      }
      await db().variant.delete({ where: { id: v.id } });
      return reply.status(204).send();
    },
  );
};
