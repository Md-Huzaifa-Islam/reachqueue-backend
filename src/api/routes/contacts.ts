import type { Prisma } from '@prisma/client';
import type { MultipartFile } from '@fastify/multipart';
import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';

import { db } from '../../lib/db.js';
import { suppress } from '../../engine/contacts.js';
import { guessMapping, MappingSchema, MAX_IMPORT_BYTES, parseCsv } from '../../engine/imports.js';
import { enqueue, jobId } from '../../engine/queues.js';
import { mxProvider } from '../../providers/mx.js';
import { domainOf, isValidEmailSyntax, normalizeEmail } from '../../shared/email.js';
import { requireAdmin, requireAuth } from '../auth.js';
import { badRequest, conflict, notFound, paginate } from '../errors.js';

const Page = z.object({
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(100).optional(),
});
const Id = z.object({ id: z.string().uuid() });
const VarsSchema = z.record(
  z.string().regex(/^[a-zA-Z_]\w*$/),
  z.union([z.string().max(1000), z.number(), z.boolean()]),
);

async function readUpload(req: FastifyRequest) {
  const file: MultipartFile | undefined = await req.file();
  if (!file) throw badRequest('Upload a CSV file in the "file" field');
  const buf = await file.toBuffer();
  if (buf.length > MAX_IMPORT_BYTES) throw badRequest('CSV is larger than 10 MB');
  const field = (name: string) => {
    const f = file.fields[name];
    const one = Array.isArray(f) ? f[0] : f;
    return one && one.type === 'field' && typeof one.value === 'string' ? one.value : undefined;
  };
  return { filename: file.filename, csv: buf.toString('utf8'), field };
}

export const contactRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('preHandler', requireAuth);

  // ---------------------------------------------------------------- contacts

  app.get(
    '/contacts',
    {
      schema: {
        tags: ['contacts'],
        querystring: Page.extend({
          q: z.string().max(200).optional(),
          status: z.enum(['ACTIVE', 'BOUNCED', 'UNSUBSCRIBED', 'BLOCKED']).optional(),
          listId: z.string().uuid().optional(),
          hot: z.enum(['true', 'false']).optional(),
        }),
      },
    },
    async (req) => {
      const { skip, take, page, pageSize } = paginate(req.query);
      const q = req.query.q?.trim();
      const where: Prisma.ContactWhereInput = {
        ...(req.query.status ? { status: req.query.status } : {}),
        ...(req.query.listId ? { lists: { some: { listId: req.query.listId } } } : {}),
        ...(req.query.hot === 'true' ? { hotAt: { not: null } } : {}),
        ...(q
          ? {
              OR: [
                { email: { contains: q, mode: 'insensitive' } },
                { firstName: { contains: q, mode: 'insensitive' } },
                { lastName: { contains: q, mode: 'insensitive' } },
                { company: { contains: q, mode: 'insensitive' } },
              ],
            }
          : {}),
      };
      const [items, total] = await Promise.all([
        db().contact.findMany({
          where,
          skip,
          take,
          orderBy: [
            { hotAt: { sort: 'desc', nulls: 'last' } },
            { createdAt: 'desc' },
            { email: 'asc' },
          ],
          include: {
            lists: { select: { list: { select: { id: true, name: true } } } },
            _count: { select: { enrollments: true } },
          },
        }),
        db().contact.count({ where }),
      ]);
      return {
        items: items.map(({ lists, _count, ...c }) => ({
          ...c,
          lists: lists.map((l) => l.list),
          enrollments: _count.enrollments,
        })),
        total,
        page,
        pageSize,
      };
    },
  );

  app.get('/contacts/:id', { schema: { tags: ['contacts'], params: Id } }, async (req) => {
    const c = await db().contact.findUnique({
      where: { id: req.params.id },
      include: {
        lists: { select: { list: { select: { id: true, name: true } } } },
        enrollments: {
          include: { campaign: { select: { id: true, name: true, status: true } } },
          orderBy: { createdAt: 'desc' },
        },
      },
    });
    if (!c) throw notFound('Contact');
    const [replies, suppression] = await Promise.all([
      db().reply.findMany({
        where: { fromEmail: c.email },
        orderBy: { receivedAt: 'desc' },
        take: 20,
        select: { id: true, subject: true, label: true, receivedAt: true },
      }),
      db().suppression.findUnique({ where: { email: c.email } }),
    ]);
    return { ...c, lists: c.lists.map((l) => l.list), replies, suppression };
  });

  app.post(
    '/contacts',
    {
      schema: {
        tags: ['contacts'],
        body: z.object({
          email: z.string(),
          firstName: z.string().max(100).nullish(),
          lastName: z.string().max(100).nullish(),
          company: z.string().max(200).nullish(),
          title: z.string().max(200).nullish(),
          vars: VarsSchema.default({}),
          listId: z.string().uuid().optional(),
        }),
      },
    },
    async (req, reply) => {
      const email = normalizeEmail(req.body.email);
      if (!isValidEmailSyntax(email)) throw badRequest('Invalid email address');
      if (!(await mxProvider().hasMx(domainOf(email))))
        throw badRequest(`No MX record for ${domainOf(email)}`);
      if (await db().contact.findUnique({ where: { email } }))
        throw conflict('A contact with this email already exists');
      const suppressed = await db().suppression.findUnique({ where: { email } });
      const c = await db().contact.create({
        data: {
          email,
          domain: domainOf(email),
          firstName: req.body.firstName ?? null,
          lastName: req.body.lastName ?? null,
          company: req.body.company ?? null,
          title: req.body.title ?? null,
          vars: req.body.vars,
          ...(suppressed
            ? {
                status:
                  suppressed.reason === 'BOUNCED'
                    ? 'BOUNCED'
                    : suppressed.reason === 'UNSUBSCRIBED'
                      ? 'UNSUBSCRIBED'
                      : 'BLOCKED',
              }
            : {}),
          ...(req.body.listId ? { lists: { create: { listId: req.body.listId } } } : {}),
        },
      });
      return reply.status(201).send(c);
    },
  );

  app.patch(
    '/contacts/:id',
    {
      schema: {
        tags: ['contacts'],
        params: Id,
        body: z.object({
          firstName: z.string().max(100).nullish(),
          lastName: z.string().max(100).nullish(),
          company: z.string().max(200).nullish(),
          title: z.string().max(200).nullish(),
          vars: VarsSchema.optional(),
        }),
      },
    },
    async (req) => {
      const b = req.body;
      return db().contact.update({
        where: { id: req.params.id },
        data: {
          ...(b.firstName !== undefined ? { firstName: b.firstName } : {}),
          ...(b.lastName !== undefined ? { lastName: b.lastName } : {}),
          ...(b.company !== undefined ? { company: b.company } : {}),
          ...(b.title !== undefined ? { title: b.title } : {}),
          ...(b.vars !== undefined ? { vars: b.vars } : {}),
        },
      });
    },
  );

  app.delete(
    '/contacts/:id',
    { schema: { tags: ['contacts'], params: Id } },
    async (req, reply) => {
      const r = await db().contact.deleteMany({ where: { id: req.params.id } });
      if (!r.count) throw notFound('Contact');
      return reply.status(204).send();
    },
  );

  // ---------------------------------------------------------------- lists

  app.get('/lists', { schema: { tags: ['lists'] } }, async () => {
    const lists = await db().contactList.findMany({
      orderBy: { createdAt: 'asc' },
      include: { _count: { select: { members: true } } },
    });
    return lists.map(({ _count, ...l }) => ({ ...l, members: _count.members }));
  });

  app.post(
    '/lists',
    { schema: { tags: ['lists'], body: z.object({ name: z.string().trim().min(1).max(100) }) } },
    async (req, reply) => {
      if (await db().contactList.findUnique({ where: { name: req.body.name } }))
        throw conflict('A list with this name already exists');
      return reply
        .status(201)
        .send(await db().contactList.create({ data: { name: req.body.name } }));
    },
  );

  app.patch(
    '/lists/:id',
    {
      schema: {
        tags: ['lists'],
        params: Id,
        body: z.object({ name: z.string().trim().min(1).max(100) }),
      },
    },
    async (req) =>
      db().contactList.update({ where: { id: req.params.id }, data: { name: req.body.name } }),
  );

  app.delete('/lists/:id', { schema: { tags: ['lists'], params: Id } }, async (req, reply) => {
    const r = await db().contactList.deleteMany({ where: { id: req.params.id } });
    if (!r.count) throw notFound('List');
    return reply.status(204).send();
  });

  // ---------------------------------------------------------------- imports

  app.post(
    '/imports/preview',
    { schema: { tags: ['imports'], consumes: ['multipart/form-data'] } },
    async (req) => {
      const { csv, filename } = await readUpload(req);
      let parsed;
      try {
        parsed = parseCsv(csv);
      } catch (err) {
        throw badRequest(`Could not parse the CSV: ${(err as Error).message}`);
      }
      if (!parsed.headers.length) throw badRequest('The CSV has no header row');
      return {
        filename,
        headers: parsed.headers,
        totalRows: parsed.rows.length,
        sample: parsed.rows.slice(0, 5),
        mapping: guessMapping(parsed.headers),
      };
    },
  );

  /** Multipart: `file` (CSV), `mapping` (JSON), and `listId` or `listName`. Runs in the importer worker. */
  app.post(
    '/imports',
    { schema: { tags: ['imports'], consumes: ['multipart/form-data'] } },
    async (req, reply) => {
      const { csv, filename, field } = await readUpload(req);
      let mapping;
      try {
        mapping = MappingSchema.parse(
          JSON.parse(field('mapping') ?? 'null') ?? guessMapping(parseCsv(csv).headers),
        );
      } catch (err) {
        throw badRequest(
          'Invalid column mapping',
          err instanceof z.ZodError ? err.issues : String(err),
        );
      }
      const listId = field('listId');
      const listName = field('listName')?.trim();
      let list;
      if (listId) {
        list = await db().contactList.findUnique({ where: { id: listId } });
        if (!list) throw notFound('List');
      } else if (listName) {
        list = await db().contactList.upsert({
          where: { name: listName },
          create: { name: listName },
          update: {},
        });
      } else {
        throw badRequest('Choose a list (listId) or name a new one (listName)');
      }
      const headers = parseCsv(csv).headers;
      const missingCols = [
        mapping.email,
        mapping.firstName,
        mapping.lastName,
        mapping.company,
        mapping.title,
        ...Object.values(mapping.vars),
      ].filter((c): c is string => Boolean(c) && !headers.includes(c!));
      if (missingCols.length) throw badRequest(`Columns not in the CSV: ${missingCols.join(', ')}`);
      const job = await db().importJob.create({
        data: { listId: list.id, filename: filename.slice(0, 200), csv, mapping },
      });
      await enqueue('imports', 'import', { importId: job.id }, { jobId: jobId('import', job.id) });
      return reply.status(202).send({ id: job.id, status: job.status, listId: list.id });
    },
  );

  app.get('/imports', { schema: { tags: ['imports'] } }, async () =>
    db().importJob.findMany({
      orderBy: { createdAt: 'desc' },
      take: 20,
      select: {
        id: true,
        filename: true,
        status: true,
        totalRows: true,
        imported: true,
        updated: true,
        skipped: true,
        error: true,
        createdAt: true,
        completedAt: true,
        list: { select: { id: true, name: true } },
      },
    }),
  );

  app.get('/imports/:id', { schema: { tags: ['imports'], params: Id } }, async (req) => {
    const job = await db().importJob.findUnique({
      where: { id: req.params.id },
      include: { list: { select: { id: true, name: true } } },
    });
    if (!job) throw notFound('Import');
    const { csv: _csv, ...rest } = job;
    return rest;
  });

  // ---------------------------------------------------------------- suppression

  app.get(
    '/suppression',
    {
      schema: {
        tags: ['suppression'],
        querystring: Page.extend({
          q: z.string().max(200).optional(),
          reason: z.enum(['UNSUBSCRIBED', 'BOUNCED', 'BLOCKED']).optional(),
        }),
      },
    },
    async (req) => {
      const { skip, take, page, pageSize } = paginate(req.query);
      const where: Prisma.SuppressionWhereInput = {
        ...(req.query.reason ? { reason: req.query.reason } : {}),
        ...(req.query.q ? { email: { contains: req.query.q.trim().toLowerCase() } } : {}),
      };
      const [items, total] = await Promise.all([
        db().suppression.findMany({ where, skip, take, orderBy: { createdAt: 'desc' } }),
        db().suppression.count({ where }),
      ]);
      return { items, total, page, pageSize };
    },
  );

  app.post(
    '/suppression',
    {
      schema: {
        tags: ['suppression'],
        body: z.object({ email: z.string().email(), note: z.string().max(300).optional() }),
      },
    },
    async (req, reply) => {
      const email = normalizeEmail(req.body.email);
      await db().$transaction((tx) =>
        suppress(tx, email, 'BLOCKED', req.body.note ?? 'Blocked manually'),
      );
      return reply.status(201).send(await db().suppression.findUnique({ where: { email } }));
    },
  );

  app.delete(
    '/suppression/:email',
    {
      schema: { tags: ['suppression'], params: z.object({ email: z.string().min(3) }) },
      preHandler: requireAdmin,
    },
    async (req, reply) => {
      const email = normalizeEmail(req.params.email);
      const s = await db().suppression.findUnique({ where: { email } });
      if (!s) throw notFound('Suppression');
      await db().$transaction([
        db().suppression.delete({ where: { email } }),
        db().contact.updateMany({ where: { email }, data: { status: 'ACTIVE' } }),
      ]);
      return reply.status(204).send();
    },
  );
};
