import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { buildApp } from '../src/api/app.js';
import { hashPassword } from '../src/api/auth.js';
import { classifyReply } from '../src/engine/classifier.js';
import { processImport } from '../src/engine/imports.js';
import { processManualReply } from '../src/engine/manual-reply.js';
import { pollMailbox } from '../src/engine/poller.js';
import { setEnqueueSink } from '../src/engine/queues.js';
import { schedulerTick } from '../src/engine/scheduler.js';
import { recordTrackingEvent } from '../src/engine/tracking.js';
import { db } from '../src/lib/db.js';
import { decryptJson } from '../src/lib/crypto.js';
import { captureJobs, makeContacts, makeMailbox, resetAll, runSendJobs } from './helpers.js';

let app: FastifyInstance;
let admin: string;
let member: string;

beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  setEnqueueSink(undefined);
  await app.close();
});

beforeEach(async () => {
  await resetAll();
  const passwordHash = await hashPassword('Demo1234!');
  await db().user.createMany({
    data: [
      { email: 'admin@reachqueue.dev', name: 'Ada Admin', role: 'ADMIN', passwordHash },
      { email: 'member@reachqueue.dev', name: 'Max Member', role: 'MEMBER', passwordHash },
    ],
  });
  admin = (await login('admin@reachqueue.dev')).token;
  member = (await login('member@reachqueue.dev')).token;
});

async function login(email: string) {
  const r = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { email, password: 'Demo1234!' },
  });
  expect(r.statusCode).toBe(200);
  return r.json() as { token: string };
}

const call = async (method: string, url: string, token?: string, payload?: unknown) => {
  const r = await app.inject({
    method: method as 'GET',
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  return {
    status: r.statusCode,
    body: r.body
      ? r.headers['content-type']?.toString().includes('json')
        ? r.json()
        : r.body
      : null,
    headers: r.headers,
  };
};

describe('health, auth, docs', () => {
  it('reports health/readiness and serves OpenAPI + metrics', async () => {
    expect((await call('GET', '/api/health')).body).toEqual({ status: 'ok' });
    expect((await call('GET', '/api/ready')).body).toMatchObject({
      status: 'ready',
      checks: { database: true, redis: true },
    });
    const spec = await call('GET', '/docs/json');
    expect(spec.status).toBe(200);
    expect(Object.keys((spec.body as { paths: object }).paths)).toEqual(
      expect.arrayContaining([
        '/api/v1/campaigns/{id}/launch',
        '/api/v1/replies/{id}/respond',
        '/t/c/{token}',
      ]),
    );
    const metrics = await call('GET', '/metrics');
    expect(metrics.body).toContain('reachqueue_queue_jobs');
    expect(metrics.body).toContain('reachqueue_http_request_duration_seconds');
  });

  it('rejects bad credentials and missing tokens; members cannot do admin things', async () => {
    expect(
      (
        await call('POST', '/api/v1/auth/login', undefined, {
          email: 'admin@reachqueue.dev',
          password: 'nope',
        })
      ).status,
    ).toBe(401);
    expect((await call('GET', '/api/v1/campaigns')).status).toBe(401);
    expect((await call('GET', '/api/v1/auth/me', member)).body).toMatchObject({ role: 'MEMBER' });
    const r = await call('POST', '/api/v1/mailboxes', member, {
      email: 'x@ours.test',
      fromName: 'X',
    });
    expect(r).toMatchObject({ status: 403, body: { error: { code: 'FORBIDDEN' } } });
  });

  it('validates input with field-level errors', async () => {
    const r = await call('POST', '/api/v1/mailboxes', admin, {
      email: 'not-an-email',
      fromName: '',
      windowStart: '25:00',
    });
    expect(r.status).toBe(400);
    expect((r.body as { error: { code: string; details: { path: string }[] } }).error.code).toBe(
      'VALIDATION_ERROR',
    );
    expect(
      (r.body as { error: { details: { path: string }[] } }).error.details.map((d) => d.path),
    ).toEqual(expect.arrayContaining(['email', 'fromName', 'windowStart']));
  });

  it('protects Bull Board with admin Basic auth', async () => {
    expect((await app.inject({ method: 'GET', url: '/admin/queues' })).statusCode).toBe(401);
    const basic = (u: string) => `Basic ${Buffer.from(`${u}:Demo1234!`).toString('base64')}`;
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/admin/queues',
          headers: { authorization: basic('member@reachqueue.dev') },
        })
      ).statusCode,
    ).toBe(401);
    const ok = await app.inject({
      method: 'GET',
      url: '/admin/queues',
      headers: { authorization: basic('admin@reachqueue.dev') },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toContain('ReachQueue queues');
  });
});

describe('mailboxes', () => {
  it('encrypts SMTP/IMAP credentials at rest and never returns passwords', async () => {
    const r = await call('POST', '/api/v1/mailboxes', admin, {
      email: 'Sales@Acme.test',
      fromName: 'Sam',
      provider: 'SMTP',
      smtp: {
        host: 'smtp.acme.test',
        port: 587,
        secure: false,
        user: 'sales@acme.test',
        pass: 's3cret-pass',
      },
      imap: {
        host: 'imap.acme.test',
        port: 993,
        secure: true,
        user: 'sales@acme.test',
        pass: 's3cret-pass',
      },
      rampStart: 10,
      rampTarget: 60,
      rampDays: 10,
      dailyLimit: 40,
    });
    expect(r.status).toBe(201);
    expect(JSON.stringify(r.body)).not.toContain('s3cret');
    expect(r.body).toMatchObject({
      email: 'sales@acme.test',
      smtp: { host: 'smtp.acme.test', hasPassword: true },
      today: { limit: 10 },
    });
    const row = await db().mailbox.findUniqueOrThrow({ where: { email: 'sales@acme.test' } });
    expect(row.smtpEnc).toMatch(/^v1\./);
    expect(row.smtpEnc).not.toContain('s3cret');
    expect(decryptJson<{ pass: string }>(row.smtpEnc!).pass).toBe('s3cret-pass');

    // Updating without a password keeps the stored one.
    const id = (r.body as { id: string }).id;
    await call('PATCH', `/api/v1/mailboxes/${id}`, admin, {
      smtp: { host: 'smtp2.acme.test', port: 465, secure: true, user: 'sales@acme.test' },
    });
    const after = await db().mailbox.findUniqueOrThrow({ where: { id } });
    expect(decryptJson<{ host: string; pass: string }>(after.smtpEnc!)).toMatchObject({
      host: 'smtp2.acme.test',
      pass: 's3cret-pass',
    });
    // An unreachable SMTP server reports a clean failure.
    const test = await call('POST', `/api/v1/mailboxes/${id}/test`, admin);
    expect(test.body).toMatchObject({ ok: false });
  });

  it('resuming an auto-paused mailbox clears the failure state', async () => {
    const mb = await makeMailbox({
      status: 'PAUSED',
      pausedReason: 'Auto-paused after 3 consecutive SMTP failures',
      consecutiveFailures: 3,
    });
    const r = await call('PATCH', `/api/v1/mailboxes/${mb.id}`, admin, { status: 'ACTIVE' });
    expect(r.body).toMatchObject({ status: 'ACTIVE', pausedReason: null, consecutiveFailures: 0 });
  });
});

describe('contacts and imports', () => {
  it('imports a CSV in the background with mapping, custom vars, dedup, validation and error rows', async () => {
    await db().contact.create({
      data: {
        email: 'old@acme.test',
        domain: 'acme.test',
        firstName: 'Old',
        vars: { plan: 'Pro' },
      },
    });
    await db().suppression.create({ data: { email: 'gone@acme.test', reason: 'UNSUBSCRIBED' } });
    const csv = [
      'Email,First Name,Company,Plan,City',
      'ana@acme.test,Ana,Acme,Basic,Lisbon',
      'OLD@acme.test,Changed,Acme,Basic,Porto',
      'bad-email,Bob,Acme,,',
      'nomx@invalid.test,Nina,Nowhere,,',
      'ana@acme.test,Ana again,Acme,,',
      'gone@acme.test,Gone,Acme,,',
      ',Empty,,,',
    ].join('\n');
    const boundary = '----rq';
    const part = (name: string, value: string, filename?: string) =>
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"${filename ? `; filename="${filename}"\r\nContent-Type: text/csv` : ''}\r\n\r\n${value}\r\n`;
    const multipart = (parts: string[]) => ({
      payload: parts.join('') + `--${boundary}--\r\n`,
      headers: {
        'content-type': `multipart/form-data; boundary=${boundary}`,
        authorization: `Bearer ${member}`,
      },
    });

    const preview = await app.inject({
      method: 'POST',
      url: '/api/v1/imports/preview',
      ...multipart([part('file', csv, 'leads.csv')]),
    });
    expect(preview.json()).toMatchObject({
      totalRows: 7,
      mapping: {
        email: 'Email',
        firstName: 'First Name',
        company: 'Company',
        vars: { plan: 'Plan', city: 'City' },
      },
    });

    const q = captureJobs();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/imports',
      ...multipart([
        part('listName', 'Q4 Leads'),
        part('mapping', JSON.stringify(preview.json().mapping)),
        part('file', csv, 'leads.csv'),
      ]),
    });
    expect(res.statusCode).toBe(202);
    const [job] = q.take('imports');
    await processImport(job!.data.importId);
    const imp = (await call('GET', `/api/v1/imports/${res.json().id}`, member)).body as Record<
      string,
      unknown
    >;
    expect(imp).toMatchObject({
      status: 'COMPLETED',
      totalRows: 7,
      imported: 2,
      updated: 1,
      skipped: 4,
    });
    expect(
      (imp.errorRows as { row: number; error: string }[]).map((e) => `${e.row}:${e.error}`),
    ).toEqual([
      '4:Invalid email syntax',
      '5:No MX record for invalid.test',
      '6:Duplicate email in this file',
      '8:Missing email',
    ]);
    const old = await db().contact.findUniqueOrThrow({ where: { email: 'old@acme.test' } });
    expect(old).toMatchObject({ firstName: 'Old', vars: { plan: 'Pro', city: 'Porto' } }); // existing values win, new vars merge
    expect(
      await db().contact.findUniqueOrThrow({ where: { email: 'gone@acme.test' } }),
    ).toMatchObject({ status: 'UNSUBSCRIBED' });
    const lists = (await call('GET', '/api/v1/lists', member)).body as {
      name: string;
      members: number;
    }[];
    expect(lists).toEqual([expect.objectContaining({ name: 'Q4 Leads', members: 3 })]);
  });

  it('manual block suppresses a contact; admins can lift it', async () => {
    await makeContacts(1, { emailFor: () => 'x@acme.test' });
    expect(
      (await call('POST', '/api/v1/suppression', member, { email: 'X@acme.test' })).status,
    ).toBe(201);
    expect(await db().contact.findUniqueOrThrow({ where: { email: 'x@acme.test' } })).toMatchObject(
      { status: 'BLOCKED' },
    );
    expect((await call('DELETE', '/api/v1/suppression/x@acme.test', member)).status).toBe(403);
    expect((await call('DELETE', '/api/v1/suppression/x@acme.test', admin)).status).toBe(204);
    expect(await db().contact.findUniqueOrThrow({ where: { email: 'x@acme.test' } })).toMatchObject(
      { status: 'ACTIVE' },
    );
  });
});

describe('campaign builder → launch → reply → Unibox', () => {
  it('runs the full flow through the API', async () => {
    const mb = await makeMailbox({ fromName: 'Sam Sender' });
    const { list } = await makeContacts(3, { firstName: (i) => (i === 0 ? null : `P${i}`) });
    let r = await call('POST', '/api/v1/campaigns', member, {
      name: 'Q4 Outreach',
      mailboxIds: [mb.id],
      settings: { schedule: { days: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '00:00' } },
    });
    expect(r.status).toBe(201);
    const c = r.body as { id: string; steps: { id: string; variants: { id: string }[] }[] };
    const step1 = c.steps[0]!;
    await call('PATCH', `/api/v1/variants/${step1.variants[0]!.id}`, member, {
      subject: '{Quick|Short} question, {{firstName}}',
      body: '<p>Hi {{firstName}}, see <a href="https://acme.test/demo">our demo</a>.</p>',
    });
    expect(
      (
        await call('POST', `/api/v1/steps/${step1.id}/variants`, member, {
          subject: 'Idea for {{company|your team}}',
          body: '<p>Hey {{firstName|there}}! Here is <a href="https://acme.test/demo">our demo</a>.</p>',
          weight: 50,
        })
      ).status,
    ).toBe(201);
    await call('POST', `/api/v1/campaigns/${c.id}/steps`, member, { type: 'WAIT', waitDays: 3 });
    await call('POST', `/api/v1/campaigns/${c.id}/steps`, member, { type: 'EMAIL' });
    const full = (await call('GET', `/api/v1/campaigns/${c.id}`, member)).body as {
      steps: { type: string; sameThread: boolean; variants: { id: string }[] }[];
    };
    expect(full.steps.map((s) => s.type)).toEqual(['EMAIL', 'WAIT', 'EMAIL']);
    expect(full.steps[2]!.sameThread).toBe(true);
    await call('PATCH', `/api/v1/variants/${full.steps[2]!.variants[0]!.id}`, member, {
      body: 'Bumping this, {{firstName|there}}.',
    });

    expect(
      (await call('POST', `/api/v1/campaigns/${c.id}/enroll`, member, { listId: list.id })).body,
    ).toMatchObject({ enrolled: 3 });
    // {{firstName}} without a fallback is empty for one contact → launch is blocked and highlighted.
    r = await call('POST', `/api/v1/campaigns/${c.id}/launch`, member);
    expect(r.status).toBe(422);
    expect(
      (r.body as { error: { details: { variable: string; contacts: number }[] } }).error.details,
    ).toEqual([
      expect.objectContaining({ kind: 'MISSING_VARIABLES', variable: 'firstName', contacts: 1 }),
    ]);
    const nameless = await db().contact.findFirstOrThrow({ where: { firstName: null } });
    const preview = (
      await call('GET', `/api/v1/campaigns/${c.id}/preview?contactId=${nameless.id}`, member)
    ).body as { steps: { variants: { missing: string[]; subject: string }[] }[] };
    expect(preview.steps[0]!.variants[0]!.missing).toEqual(['firstName']);

    await call('PATCH', `/api/v1/variants/${step1.variants[0]!.id}`, member, {
      subject: '{Quick|Short} question, {{firstName|there}}',
      body: '<p>Hi {{firstName|there}}, see <a href="https://acme.test/demo">our demo</a>.</p>',
    });
    r = await call('POST', `/api/v1/campaigns/${c.id}/launch`, member);
    expect(r).toMatchObject({
      status: 200,
      body: { scheduled: 3, campaign: { status: 'ACTIVE' } },
    });
    expect(
      (await call('POST', `/api/v1/campaigns/${c.id}/steps`, member, { type: 'EMAIL' })).status,
    ).toBe(409); // structure locked while active

    const q = captureJobs();
    await schedulerTick();
    await runSendJobs(q.take('send'));
    const sent = await db().mockEmail.findMany({ where: { direction: 'OUTBOUND' } });
    expect(sent).toHaveLength(3);
    const html = sent[0]!.body; // both variants contain the link
    expect(html).toMatch(/https:\/\/t\.example\.test\/t\/c\/[\w-]+\.[\w-]+/); // click-tracked link
    expect(html).toMatch(/\/t\/o\/[\w-]+\.[\w-]+\.gif/); // open pixel
    expect((sent[0]!.headers as Record<string, string>)['list-unsubscribe-post']).toBe(
      'List-Unsubscribe=One-Click',
    );

    // The recipient answers in the Mock Inbox.
    const mock = (await call('GET', '/api/v1/mock/emails', member)).body as {
      items: { id: string; to: string }[];
    };
    expect(mock.items).toHaveLength(3);
    expect(
      (
        await call('POST', `/api/v1/mock/emails/${mock.items[0]!.id}/reply`, member, {
          body: 'Sounds interesting, can we talk Tuesday?',
        })
      ).status,
    ).toBe(201);
    q.take('inbox');
    await pollMailbox(mb.id);
    for (const j of q.take('classify')) await classifyReply(j.data.replyId);

    const unibox = (await call('GET', '/api/v1/replies', member)).body as {
      items: { id: string; effectiveLabel: string; enrollment: { status: string } }[];
    };
    expect(unibox.items).toEqual([
      expect.objectContaining({
        effectiveLabel: 'MEETING_REQUEST',
        enrollment: expect.objectContaining({ status: 'REPLIED' }),
      }),
    ]);
    const replyId = unibox.items[0]!.id;
    const detail = (await call('GET', `/api/v1/replies/${replyId}`, member)).body as {
      thread: { kind: string }[];
      suggestedReply: string;
      readAt: string | null;
    };
    expect(detail.thread.map((t) => t.kind)).toEqual(['sent', 'received']);
    expect(detail.suggestedReply).toBeTruthy();

    // Re-label (stored for accuracy) and respond through the same mailbox.
    expect(
      (await call('PATCH', `/api/v1/replies/${replyId}`, member, { label: 'INTERESTED' })).body,
    ).toMatchObject({ effectiveLabel: 'INTERESTED', correctedLabel: 'INTERESTED' });
    const acc = (await call('GET', '/api/v1/analytics/accuracy', member)).body;
    expect(acc).toMatchObject({
      reviewed: 1,
      agreed: 0,
      accuracy: 0,
      corrections: [{ pair: 'MEETING_REQUEST→INTERESTED', count: 1 }],
    });
    r = await call('POST', `/api/v1/replies/${replyId}/respond`, member, {
      body: 'Tuesday 10am works. Invite on its way!',
    });
    expect(r.status).toBe(202);
    const [manual] = q.take('send');
    expect(await processManualReply(manual!.data.manualReplyId, { final: true })).toBe('sent');
    const out = await db().mockEmail.findFirstOrThrow({
      where: { direction: 'OUTBOUND', subject: { startsWith: 'Re: ' } },
    });
    expect(out.mailboxId).toBe(mb.id);
    expect((out.headers as Record<string, string>)['in-reply-to']).toMatch(/^<.+>$/);

    // Analytics per variant.
    const stats = (await call('GET', `/api/v1/analytics/campaigns/${c.id}`, member)).body as {
      totals: { sent: number; replied: number; positive: number };
      steps: { variants: { stats: { sent: number } }[] }[];
    };
    expect(stats.totals).toMatchObject({ sent: 3, replied: 1, positive: 1 });
    expect(stats.steps[0]!.variants.reduce((s, v) => s + v.stats.sent, 0)).toBe(3);
    expect((await call('GET', '/api/v1/analytics/overview', member)).status).toBe(200);
    expect((await call('GET', '/api/v1/analytics/mailboxes', member)).body).toEqual([
      expect.objectContaining({ sentToday: 3 }),
    ]);
    expect((await call('GET', '/api/v1/ops/queues', member)).status).toBe(200);
    expect((await call('GET', '/api/v1/ops/send-rate', member)).body).toMatchObject({
      lastHour: 3,
    });
  });
});

describe('tracking endpoints', () => {
  it('records opens and clicks, rejects tampered tokens, and unsubscribes in one click', async () => {
    const mb = await makeMailbox();
    const { list } = await makeContacts(1);
    const c = (
      await call('POST', '/api/v1/campaigns', admin, {
        name: 'T',
        mailboxIds: [mb.id],
        settings: { schedule: { days: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '00:00' } },
      })
    ).body as { id: string; steps: { variants: { id: string }[] }[] };
    await call('PATCH', `/api/v1/variants/${c.steps[0]!.variants[0]!.id}`, admin, {
      subject: 'Hi',
      body: '<p><a href="https://acme.test/pricing?a=1&amp;b=2">Pricing</a></p>',
    });
    await call('POST', `/api/v1/campaigns/${c.id}/enroll`, admin, { listId: list.id });
    await call('POST', `/api/v1/campaigns/${c.id}/launch`, admin);
    const q = captureJobs();
    await schedulerTick();
    await runSendJobs(q.take('send'));
    const html = (await db().mockEmail.findFirstOrThrow()).body;
    const open = new URL(/src="([^"]+\.gif)"/.exec(html)![1]!).pathname;
    const click = new URL(/href="(https:\/\/t\.example\.test\/t\/c\/[^"]+)"/.exec(html)![1]!)
      .pathname;
    const unsub = new URL(/href="(https:\/\/t\.example\.test\/u\/[^"]+)"/.exec(html)![1]!).pathname;

    const o = await app.inject({ method: 'GET', url: open });
    expect(o.statusCode).toBe(200);
    expect(o.headers['content-type']).toBe('image/gif');
    const k = await app.inject({ method: 'GET', url: click });
    expect(k.statusCode).toBe(302);
    expect(k.headers.location).toBe('https://acme.test/pricing?a=1&b=2');
    for (const j of q.take('tracking')) await recordTrackingEvent(j.data as never);
    expect((await db().event.findMany({ orderBy: { type: 'asc' } })).map((e) => e.type)).toEqual([
      'OPEN',
      'CLICK',
    ]);

    // Tampering: change one character of the payload, or swap the redirect target.
    const token = click.split('/').pop()!;
    const [data, sig] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ k: 'c', s: 'x', u: 'https://evil.test' })).toString(
      'base64url',
    );
    expect((await app.inject({ method: 'GET', url: `/t/c/${forged}.${sig}` })).statusCode).toBe(
      400,
    );
    expect(
      (await app.inject({ method: 'GET', url: `/t/c/${data!.slice(0, -1)}A.${sig}` })).statusCode,
    ).toBe(400);
    expect((await app.inject({ method: 'GET', url: `/t/o/${forged}.${sig}.gif` })).statusCode).toBe(
      404,
    );

    expect((await app.inject({ method: 'GET', url: unsub })).body).toContain(
      '<form method="post">',
    );
    const u = await app.inject({
      method: 'POST',
      url: unsub,
      payload: 'List-Unsubscribe=One-Click',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    expect(u.statusCode).toBe(200);
    expect(u.body).toContain("You're unsubscribed");
    expect(await db().suppression.findFirstOrThrow()).toMatchObject({ reason: 'UNSUBSCRIBED' });
    expect(await db().event.findFirstOrThrow({ where: { type: 'UNSUBSCRIBE' } })).toMatchObject({
      meta: expect.objectContaining({ source: 'one-click' }),
    });

    // Tracking requests only verify + enqueue: time 200 of them.
    const t0 = performance.now();
    for (let i = 0; i < 200; i++) await app.inject({ method: 'GET', url: open });
    expect((performance.now() - t0) / 200).toBeLessThan(20);
  });
});
