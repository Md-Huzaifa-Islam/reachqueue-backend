import { parse } from 'csv-parse/sync';
import { z } from 'zod';

import { db } from '../lib/db.js';
import { now } from '../lib/clock.js';
import { mxProvider } from '../providers/mx.js';
import { domainOf, isValidEmailSyntax, normalizeEmail } from '../shared/email.js';

/** Which CSV column feeds which contact field; anything in `vars` becomes a template variable. */
export const MappingSchema = z.object({
  email: z.string().min(1),
  firstName: z.string().optional(),
  lastName: z.string().optional(),
  company: z.string().optional(),
  title: z.string().optional(),
  vars: z
    .record(z.string().regex(/^[a-zA-Z_][\w]*$/, 'variable names: letters, digits, _'), z.string())
    .default({}),
});
export type Mapping = z.infer<typeof MappingSchema>;

export const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
export const MAX_ERROR_ROWS = 1000;

export function parseCsv(csv: string): { headers: string[]; rows: Record<string, string>[] } {
  const rows = parse(csv, {
    columns: true,
    skip_empty_lines: true,
    trim: true,
    bom: true,
    relax_column_count: true,
  }) as Record<string, string>[];
  const headers = rows[0]
    ? Object.keys(rows[0])
    : ((parse(csv, { to_line: 1, bom: true }) as string[][])[0] ?? []);
  return { headers, rows };
}

/** Header names → best-guess mapping, for the import wizard. */
export function guessMapping(headers: string[]): Mapping {
  const find = (re: RegExp) => headers.find((h) => re.test(h.toLowerCase().replace(/[^a-z]/g, '')));
  const email = find(/^(email|emailaddress|mail|workemail)$/) ?? headers[0] ?? 'email';
  const firstName = find(/^(firstname|first|givenname|fname)$/);
  const lastName = find(/^(lastname|last|surname|familyname|lname)$/);
  const company = find(/^(company|companyname|organization|organisation|account)$/);
  const title = find(/^(title|jobtitle|position|role)$/);
  const used = new Set([email, firstName, lastName, company, title].filter(Boolean));
  const vars: Record<string, string> = {};
  for (const h of headers) {
    if (used.has(h)) continue;
    const name = h
      .replace(/[^\w]+(\w)?/g, (_m, c: string | undefined) => (c ? c.toUpperCase() : ''))
      .replace(/^[^a-zA-Z_]+/, '');
    if (name) vars[name.charAt(0).toLowerCase() + name.slice(1)] = h;
  }
  return {
    email,
    ...(firstName ? { firstName } : {}),
    ...(lastName ? { lastName } : {}),
    ...(company ? { company } : {}),
    ...(title ? { title } : {}),
    vars,
  };
}

/**
 * Importer worker: validates each row (syntax, then MX per domain), dedupes by email (existing
 * contacts are updated: empty fields filled, vars merged), adds everyone valid to the list, and
 * records up to 1,000 error rows. Suppressed addresses are imported with their suppressed status.
 */
export async function processImport(importId: string): Promise<void> {
  const job = await db().importJob.findUnique({ where: { id: importId } });
  if (!job || job.status === 'COMPLETED') return;
  await db().importJob.update({ where: { id: job.id }, data: { status: 'RUNNING', error: null } });
  try {
    const mapping = MappingSchema.parse(job.mapping);
    const { rows } = parseCsv(job.csv);
    const mx = mxProvider();
    const mxCache = new Map<string, boolean>();
    const errors: { row: number; email: string; error: string }[] = [];
    let imported = 0;
    let updated = 0;
    let skipped = 0;
    const seen = new Set<string>();

    const valid: { row: number; email: string; data: Record<string, unknown> }[] = [];
    for (const [i, r] of rows.entries()) {
      const rowNo = i + 2; // header is row 1
      const email = normalizeEmail(r[mapping.email] ?? '');
      const fail = (error: string) => {
        skipped++;
        if (errors.length < MAX_ERROR_ROWS) errors.push({ row: rowNo, email, error });
      };
      if (!email) {
        fail('Missing email');
        continue;
      }
      if (!isValidEmailSyntax(email)) {
        fail('Invalid email syntax');
        continue;
      }
      if (seen.has(email)) {
        fail('Duplicate email in this file');
        continue;
      }
      seen.add(email);
      const domain = domainOf(email);
      if (!mxCache.has(domain)) mxCache.set(domain, await mx.hasMx(domain));
      if (!mxCache.get(domain)) {
        fail(`No MX record for ${domain}`);
        continue;
      }
      const vars: Record<string, string> = {};
      for (const [name, col] of Object.entries(mapping.vars)) {
        const v = r[col]?.trim();
        if (v) vars[name] = v;
      }
      const pick = (col?: string) => (col ? r[col]?.trim() || null : null);
      valid.push({
        row: rowNo,
        email,
        data: {
          firstName: pick(mapping.firstName),
          lastName: pick(mapping.lastName),
          company: pick(mapping.company),
          title: pick(mapping.title),
          vars,
          domain,
        },
      });
    }

    const suppressed = new Map(
      (
        await db().suppression.findMany({ where: { email: { in: valid.map((v) => v.email) } } })
      ).map((s) => [s.email, s.reason]),
    );
    for (let i = 0; i < valid.length; i += 500) {
      const chunk = valid.slice(i, i + 500);
      const existing = new Map(
        (await db().contact.findMany({ where: { email: { in: chunk.map((c) => c.email) } } })).map(
          (c) => [c.email, c],
        ),
      );
      await db().$transaction(
        async (tx) => {
          for (const v of chunk) {
            const d = v.data as {
              firstName: string | null;
              lastName: string | null;
              company: string | null;
              title: string | null;
              vars: Record<string, string>;
              domain: string;
            };
            const prev = existing.get(v.email);
            const reason = suppressed.get(v.email);
            const status =
              reason === 'BOUNCED'
                ? 'BOUNCED'
                : reason === 'UNSUBSCRIBED'
                  ? 'UNSUBSCRIBED'
                  : reason
                    ? 'BLOCKED'
                    : undefined;
            let id: string;
            if (prev) {
              const prevVars = (
                prev.vars && typeof prev.vars === 'object' ? prev.vars : {}
              ) as Record<string, string>;
              await tx.contact.update({
                where: { id: prev.id },
                data: {
                  firstName: prev.firstName ?? d.firstName,
                  lastName: prev.lastName ?? d.lastName,
                  company: prev.company ?? d.company,
                  title: prev.title ?? d.title,
                  vars: { ...d.vars, ...prevVars },
                },
              });
              id = prev.id;
              updated++;
            } else {
              const c = await tx.contact.create({
                data: {
                  email: v.email,
                  domain: d.domain,
                  firstName: d.firstName,
                  lastName: d.lastName,
                  company: d.company,
                  title: d.title,
                  vars: d.vars,
                  ...(status ? { status } : {}),
                },
              });
              id = c.id;
              imported++;
            }
            await tx.contactListMember.upsert({
              where: { listId_contactId: { listId: job.listId, contactId: id } },
              create: { listId: job.listId, contactId: id },
              update: {},
            });
          }
          // ~1000 sequential queries per 500-row chunk: Prisma's 5 s default is too tight on a
          // busy server (the VPS seed hit 5003 ms).
        },
        { timeout: 60_000, maxWait: 10_000 },
      );
      await db().importJob.update({
        where: { id: job.id },
        data: { imported, updated, skipped, totalRows: rows.length },
      });
    }
    await db().importJob.update({
      where: { id: job.id },
      data: {
        status: 'COMPLETED',
        totalRows: rows.length,
        imported,
        updated,
        skipped,
        errorRows: errors,
        completedAt: now(),
        csv: '',
      },
    });
  } catch (err) {
    await db().importJob.update({
      where: { id: importId },
      data: {
        status: 'FAILED',
        error: (err instanceof Error ? err.message : String(err)).slice(0, 500),
      },
    });
    throw err;
  }
}
