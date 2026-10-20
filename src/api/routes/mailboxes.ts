import type { Mailbox } from '@prisma/client';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';

import { db } from '../../lib/db.js';
import { decryptJson, encryptJson } from '../../lib/crypto.js';
import { now } from '../../lib/clock.js';
import { dailyLimitFor, resumeMailbox } from '../../engine/mailboxes.js';
import { transportFor, SendError, type SmtpCredentials } from '../../providers/mail-transport.js';
import { normalizeEmail } from '../../shared/email.js';
import { isOpen } from '../../shared/window.js';
import { mailboxWindow } from '../../engine/mailboxes.js';
import { requireAdmin, requireAuth } from '../auth.js';
import { badRequest, conflict, notFound } from '../errors.js';

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'use HH:MM');
const tz = z.string().refine((v) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: v });
    return true;
  } catch {
    return false;
  }
}, 'unknown timezone');
const server = z.object({
  host: z.string().min(1).max(255),
  port: z.number().int().min(1).max(65535),
  secure: z.boolean(),
  user: z.string().min(1).max(255),
  // Omit on update to keep the stored password.
  pass: z.string().min(1).max(500).optional(),
});

const MailboxBody = z.object({
  email: z.string().email(),
  fromName: z.string().min(1).max(100),
  provider: z.enum(['SMTP', 'MOCK']).default('MOCK'),
  smtp: server.nullable().optional(),
  imap: server.nullable().optional(),
  dailyLimit: z.number().int().min(0).max(10_000).default(50),
  rampStart: z.number().int().min(0).max(10_000).nullable().optional(),
  rampTarget: z.number().int().min(0).max(10_000).nullable().optional(),
  rampDays: z.number().int().min(0).max(365).default(0),
  minDelaySec: z.number().int().min(0).max(3600).default(60),
  maxDelaySec: z.number().int().min(0).max(7200).default(180),
  windowDays: z.array(z.number().int().min(1).max(7)).max(7).default([1, 2, 3, 4, 5]),
  windowStart: hhmm.default('08:00'),
  windowEnd: hhmm.default('18:00'),
  timezone: tz.default('UTC'),
  signature: z.string().max(5000).default(''),
});

/** Credentials never leave the server; the API returns host/port/user only. */
function present(m: Mailbox, sentToday: number) {
  const { date, limit } = dailyLimitFor(m);
  const safe = (enc: string | null) => {
    if (!enc) return null;
    const c = decryptJson<SmtpCredentials>(enc);
    return {
      host: c.host,
      port: c.port,
      secure: c.secure,
      user: c.user,
      hasPassword: Boolean(c.pass),
    };
  };
  return {
    id: m.id,
    email: m.email,
    fromName: m.fromName,
    provider: m.provider,
    smtp: safe(m.smtpEnc),
    imap: safe(m.imapEnc),
    dailyLimit: m.dailyLimit,
    rampStart: m.rampStart,
    rampTarget: m.rampTarget,
    rampDays: m.rampDays,
    rampStartedAt: m.rampStartedAt,
    minDelaySec: m.minDelaySec,
    maxDelaySec: m.maxDelaySec,
    windowDays: m.windowDays,
    windowStart: m.windowStart,
    windowEnd: m.windowEnd,
    timezone: m.timezone,
    signature: m.signature,
    status: m.status,
    pausedReason: m.pausedReason,
    bounceRate: m.bounceRate,
    sentTotal: m.sentTotal,
    bouncedTotal: m.bouncedTotal,
    consecutiveFailures: m.consecutiveFailures,
    healthSent: m.healthSent,
    healthBounced: m.healthBounced,
    lastError: m.lastError,
    lastErrorAt: m.lastErrorAt,
    lastPolledAt: m.lastPolledAt,
    createdAt: m.createdAt,
    today: { date, limit, sent: sentToday, windowOpen: isOpen(now(), mailboxWindow(m)) },
  };
}

async function sentTodayFor(mailboxes: Mailbox[]) {
  const pairs = mailboxes.map((m) => ({ mailboxId: m.id, date: dailyLimitFor(m).date }));
  const rows = pairs.length
    ? await db().dailyMailboxCounter.findMany({ where: { OR: pairs } })
    : [];
  return new Map(rows.map((r) => [`${r.mailboxId}:${r.date}`, r.sent]));
}

function credentials(
  body: z.infer<typeof server> | null | undefined,
  previous: string | null,
): string | null {
  if (!body) return null;
  const pass = body.pass ?? (previous ? decryptJson<SmtpCredentials>(previous).pass : undefined);
  if (!pass) throw badRequest('A password is required for new SMTP/IMAP credentials');
  return encryptJson({
    host: body.host,
    port: body.port,
    secure: body.secure,
    user: body.user,
    pass,
  });
}

function validate(b: Partial<z.infer<typeof MailboxBody>>) {
  if (b.minDelaySec !== undefined && b.maxDelaySec !== undefined && b.maxDelaySec < b.minDelaySec) {
    throw badRequest('maxDelaySec must be ≥ minDelaySec');
  }
  if (b.rampDays && (b.rampStart == null || b.rampTarget == null))
    throw badRequest('Warmup needs a start and a target limit');
}

export const mailboxRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('preHandler', requireAuth);

  app.get('/mailboxes', { schema: { tags: ['mailboxes'] } }, async () => {
    const list = await db().mailbox.findMany({ orderBy: { email: 'asc' } });
    const sent = await sentTodayFor(list);
    return list.map((m) => present(m, sent.get(`${m.id}:${dailyLimitFor(m).date}`) ?? 0));
  });

  app.get(
    '/mailboxes/:id',
    { schema: { tags: ['mailboxes'], params: z.object({ id: z.string().uuid() }) } },
    async (req) => {
      const m = await db().mailbox.findUnique({ where: { id: req.params.id } });
      if (!m) throw notFound('Mailbox');
      const sent = await sentTodayFor([m]);
      return present(m, sent.get(`${m.id}:${dailyLimitFor(m).date}`) ?? 0);
    },
  );

  app.post(
    '/mailboxes',
    { schema: { tags: ['mailboxes'], body: MailboxBody }, preHandler: requireAdmin },
    async (req, reply) => {
      const b = req.body;
      validate(b);
      const email = normalizeEmail(b.email);
      if (await db().mailbox.findUnique({ where: { email } }))
        throw conflict('This mailbox already exists');
      if (b.provider === 'SMTP' && !b.smtp)
        throw badRequest('SMTP mailboxes need SMTP credentials');
      const m = await db().mailbox.create({
        data: {
          email,
          fromName: b.fromName,
          provider: b.provider,
          smtpEnc: b.provider === 'SMTP' ? credentials(b.smtp, null) : null,
          imapEnc: b.provider === 'SMTP' ? credentials(b.imap, null) : null,
          dailyLimit: b.dailyLimit,
          rampStart: b.rampStart ?? null,
          rampTarget: b.rampTarget ?? null,
          rampDays: b.rampDays,
          rampStartedAt: b.rampDays > 0 ? now() : null,
          minDelaySec: b.minDelaySec,
          maxDelaySec: b.maxDelaySec,
          windowDays: b.windowDays,
          windowStart: b.windowStart,
          windowEnd: b.windowEnd,
          timezone: b.timezone,
          signature: b.signature,
        },
      });
      return reply.status(201).send(present(m, 0));
    },
  );

  app.patch(
    '/mailboxes/:id',
    {
      schema: {
        tags: ['mailboxes'],
        params: z.object({ id: z.string().uuid() }),
        body: MailboxBody.omit({ email: true, provider: true })
          .partial()
          .extend({ status: z.enum(['ACTIVE', 'PAUSED']).optional() }),
      },
      preHandler: requireAdmin,
    },
    async (req) => {
      const prev = await db().mailbox.findUnique({ where: { id: req.params.id } });
      if (!prev) throw notFound('Mailbox');
      const b = req.body;
      validate({
        minDelaySec: b.minDelaySec ?? prev.minDelaySec,
        maxDelaySec: b.maxDelaySec ?? prev.maxDelaySec,
        rampDays: b.rampDays ?? prev.rampDays,
        rampStart: b.rampStart !== undefined ? b.rampStart : prev.rampStart,
        rampTarget: b.rampTarget !== undefined ? b.rampTarget : prev.rampTarget,
      });
      const resumed = b.status === 'ACTIVE' && prev.status !== 'ACTIVE';
      let m = await db().mailbox.update({
        where: { id: prev.id },
        data: {
          ...(b.fromName !== undefined ? { fromName: b.fromName } : {}),
          ...(b.dailyLimit !== undefined ? { dailyLimit: b.dailyLimit } : {}),
          ...(b.rampStart !== undefined ? { rampStart: b.rampStart } : {}),
          ...(b.rampTarget !== undefined ? { rampTarget: b.rampTarget } : {}),
          ...(b.rampDays !== undefined
            ? {
                rampDays: b.rampDays,
                rampStartedAt: b.rampDays > 0 ? (prev.rampStartedAt ?? now()) : null,
              }
            : {}),
          ...(b.minDelaySec !== undefined ? { minDelaySec: b.minDelaySec } : {}),
          ...(b.maxDelaySec !== undefined ? { maxDelaySec: b.maxDelaySec } : {}),
          ...(b.windowDays !== undefined ? { windowDays: b.windowDays } : {}),
          ...(b.windowStart !== undefined ? { windowStart: b.windowStart } : {}),
          ...(b.windowEnd !== undefined ? { windowEnd: b.windowEnd } : {}),
          ...(b.timezone !== undefined ? { timezone: b.timezone } : {}),
          ...(b.signature !== undefined ? { signature: b.signature } : {}),
          ...(b.smtp !== undefined && prev.provider === 'SMTP'
            ? { smtpEnc: credentials(b.smtp, prev.smtpEnc) }
            : {}),
          ...(b.imap !== undefined && prev.provider === 'SMTP'
            ? { imapEnc: credentials(b.imap, prev.imapEnc) }
            : {}),
          ...(b.status
            ? {
                status: b.status,
                ...(b.status === 'PAUSED' ? { pausedReason: 'Paused manually' } : {}),
              }
            : {}),
        },
      });
      // Resuming clears the auto-pause state and starts a fresh health window.
      if (resumed) m = await resumeMailbox(db(), m.id);
      const sent = await sentTodayFor([m]);
      return present(m, sent.get(`${m.id}:${dailyLimitFor(m).date}`) ?? 0);
    },
  );

  app.delete(
    '/mailboxes/:id',
    {
      schema: { tags: ['mailboxes'], params: z.object({ id: z.string().uuid() }) },
      preHandler: requireAdmin,
    },
    async (req, reply) => {
      const used = await db().sendAttempt.count({ where: { mailboxId: req.params.id } });
      if (used)
        throw conflict(
          'This mailbox has sent emails; pause it instead of deleting it to keep history',
        );
      const r = await db().mailbox.deleteMany({ where: { id: req.params.id } });
      if (!r.count) throw notFound('Mailbox');
      return reply.status(204).send();
    },
  );

  app.post(
    '/mailboxes/:id/test',
    { schema: { tags: ['mailboxes'], params: z.object({ id: z.string().uuid() }) } },
    async (req) => {
      const m = await db().mailbox.findUnique({ where: { id: req.params.id } });
      if (!m) throw notFound('Mailbox');
      const started = Date.now();
      try {
        await transportFor(m).verify();
        return {
          ok: true,
          ms: Date.now() - started,
          message:
            m.provider === 'MOCK'
              ? 'Mock mailbox: always reachable'
              : 'SMTP login OK' + (m.imapEnc ? ', IMAP login OK' : ''),
        };
      } catch (err) {
        const message =
          err instanceof SendError || err instanceof Error ? err.message : String(err);
        return { ok: false, ms: Date.now() - started, message: message.slice(0, 300) };
      }
    },
  );
};
