import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHmac } from 'node:crypto';

import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { enrollList, launchCampaign } from '../src/engine/campaigns.js';
import { classifyReply, classifyText, parseClassification } from '../src/engine/classifier.js';
import { processDelivery } from '../src/engine/deliveries.js';
import { replyToMockEmail } from '../src/engine/mock-mailbox.js';
import { pollMailbox } from '../src/engine/poller.js';
import { setEnqueueSink } from '../src/engine/queues.js';
import { schedulerTick } from '../src/engine/scheduler.js';
import { setNotificationSettings, setLabelActions } from '../src/engine/settings.js';
import { decideFate, deliverSimulated, simulatorTick } from '../src/engine/simulator.js';
import { manualClock } from '../src/lib/clock.js';
import { db } from '../src/lib/db.js';
import type { LlmProvider } from '../src/providers/llm.js';
import { DEFAULT_LABEL_ACTIONS } from '../src/shared/labels.js';
import {
  captureJobs,
  makeCampaign,
  makeContacts,
  makeMailbox,
  resetAll,
  runSendJobs,
} from './helpers.js';

afterAll(() => setEnqueueSink(undefined));
beforeEach(async () => {
  await resetAll();
});

/** Launches a 3-step campaign and sends step 1 to everyone. */
async function sentCampaign(
  n: number,
  opts: { emailFor?: (i: number) => string; settings?: Record<string, unknown> } = {},
) {
  const mb = await makeMailbox({ dailyLimit: 500 });
  const { list, contacts } = await makeContacts(
    n,
    opts.emailFor ? { emailFor: opts.emailFor } : {},
  );
  const campaign = await makeCampaign({
    mailboxIds: [mb.id],
    ...(opts.settings
      ? {
          settings: {
            schedule: { days: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '00:00' },
            ...opts.settings,
          },
        }
      : {}),
  });
  await enrollList(campaign.id, list.id);
  await launchCampaign(campaign.id);
  const q = captureJobs();
  await schedulerTick();
  await runSendJobs(q.take('send'));
  return { mb, contacts, campaign, q };
}

async function processInbox(q: ReturnType<typeof captureJobs>, mailboxId: string) {
  q.take('inbox');
  await pollMailbox(mailboxId);
  for (const j of q.take('classify')) await classifyReply(j.data.replyId);
}

describe('reply detection and stop-on-reply', () => {
  it('a reply to step 1 means steps 2–3 are never sent to that contact', async () => {
    const clock = manualClock(new Date('2026-10-20T10:00:00Z'));
    try {
      const { mb, q } = await sentCampaign(3);
      const first = await db().mockEmail.findFirstOrThrow({
        where: { to: 'person0@company0.test' },
      });
      await replyToMockEmail(first.id, 'Sounds interesting, can we talk Tuesday?');
      await processInbox(q, mb.id);

      const reply = await db().reply.findFirstOrThrow();
      expect(reply).toMatchObject({
        matchedBy: 'HEADER',
        label: 'MEETING_REQUEST',
        classifiedBy: 'mock',
        isAuto: false,
      });
      expect(reply.suggestedReply).toMatch(/calendar invite/);
      const e = await db().enrollment.findFirstOrThrow({
        where: { contact: { email: 'person0@company0.test' } },
      });
      expect(e).toMatchObject({ status: 'REPLIED', nextSendAt: null });

      // Run the rest of the sequence to completion.
      for (let d = 0; d < 8; d++) {
        clock.advance(86_400_000);
        await schedulerTick();
        await runSendJobs(q.take('send'));
      }
      expect(
        await db().mockEmail.count({
          where: { to: 'person0@company0.test', direction: 'OUTBOUND' },
        }),
      ).toBe(1);
      expect(
        await db().mockEmail.count({
          where: { to: 'person1@company1.test', direction: 'OUTBOUND' },
        }),
      ).toBe(3);
      expect((await db().campaign.findFirstOrThrow()).status).toBe('COMPLETED');
    } finally {
      clock.restore();
    }
  });

  it('stops the whole company when enabled (but never for free-mail domains)', async () => {
    const emails = [
      'ana@acme.test',
      'bo@acme.test',
      'cy@acme.test',
      'dee@gmail.com',
      'eve@gmail.com',
      'fay@other.test',
    ];
    const { mb, q } = await sentCampaign(emails.length, {
      emailFor: (i) => emails[i]!,
      settings: { stopOnCompanyReply: true },
    });
    for (const from of ['ana@acme.test', 'dee@gmail.com']) {
      const m = await db().mockEmail.findFirstOrThrow({ where: { to: from } });
      await replyToMockEmail(m.id, 'Not interested, thanks.');
    }
    await processInbox(q, mb.id);
    const status = Object.fromEntries(
      (await db().enrollment.findMany({ include: { contact: true } })).map((e) => [
        e.contact.email,
        `${e.status}/${e.stopReason ?? ''}`,
      ]),
    );
    expect(status).toEqual({
      'ana@acme.test': 'REPLIED/REPLIED',
      'bo@acme.test': 'COMPLETED/COMPANY_REPLIED',
      'cy@acme.test': 'COMPLETED/COMPANY_REPLIED',
      'dee@gmail.com': 'REPLIED/REPLIED',
      'eve@gmail.com': 'ACTIVE/',
      'fay@other.test': 'ACTIVE/',
    });
  });

  it('falls back to sender + subject when threading headers are missing', async () => {
    const { mb, q } = await sentCampaign(2);
    const m = await db().mockEmail.findFirstOrThrow({ where: { to: 'person1@company1.test' } });
    await replyToMockEmail(m.id, 'Tell me more please', { noHeaders: true });
    await processInbox(q, mb.id);
    const reply = await db().reply.findFirstOrThrow();
    expect(reply).toMatchObject({ matchedBy: 'FALLBACK', label: 'INTERESTED' });
    expect(reply.enrollmentId).not.toBeNull();
    // Polling again does not duplicate anything.
    await pollMailbox(mb.id);
    expect(await db().reply.count()).toBe(1);
  });

  it('parses DSN bounces from the inbox and suppresses the address everywhere', async () => {
    const { mb, q } = await sentCampaign(2);
    const m = await db().mockEmail.findFirstOrThrow({ where: { to: 'person0@company0.test' } });
    await deliverSimulated({ mockEmailId: m.id, kind: 'bounce', template: 1, delayMs: 0 });
    await processInbox(q, mb.id);
    expect(await db().reply.count()).toBe(0);
    expect(await db().event.findFirstOrThrow({ where: { type: 'BOUNCE' } })).toMatchObject({
      meta: expect.objectContaining({ status: '5.1.1', at: 'dsn' }),
    });
    expect(
      await db().suppression.findUniqueOrThrow({ where: { email: 'person0@company0.test' } }),
    ).toMatchObject({ reason: 'BOUNCED' });
    expect((await db().mailbox.findUniqueOrThrow({ where: { id: mb.id } })).bouncedTotal).toBe(1);
  });

  it('out-of-office pauses until the return date, then the sequence resumes', async () => {
    const clock = manualClock(new Date('2026-10-20T10:00:00Z'));
    try {
      const { mb, q } = await sentCampaign(1);
      const m = await db().mockEmail.findFirstOrThrow();
      await deliverSimulated({
        mockEmailId: m.id,
        kind: 'ooo',
        label: 'OUT_OF_OFFICE',
        template: 1,
        delayMs: 0,
      });
      await processInbox(q, mb.id);
      const reply = await db().reply.findFirstOrThrow();
      expect(reply).toMatchObject({ isAuto: true, label: 'OUT_OF_OFFICE' });
      expect(reply.oooUntil?.toISOString().slice(0, 10)).toBe('2026-10-24'); // "back on Saturday, October 24"
      const e = await db().enrollment.findFirstOrThrow();
      expect(e).toMatchObject({ status: 'PAUSED', stopReason: 'OUT_OF_OFFICE' });

      clock.set(new Date('2026-10-23T10:00:00Z'));
      await schedulerTick();
      expect(q.take('send')).toHaveLength(0);
      clock.set(new Date('2026-10-24T12:00:00Z'));
      await schedulerTick();
      await runSendJobs(q.take('send'));
      expect(await db().enrollment.findFirstOrThrow()).toMatchObject({
        status: 'ACTIVE',
        currentStepOrder: 4,
      });
      expect(await db().mockEmail.count({ where: { direction: 'OUTBOUND' } })).toBe(2);
    } finally {
      clock.restore();
    }
  });
});

describe('classifier', () => {
  const req = { replyText: 'Can we book a call on Thursday?', subject: 'Re: hi' };
  const scripted = (outputs: (string | Error)[]): LlmProvider & { calls: number } => {
    const p = {
      name: 'scripted',
      calls: 0,
      async classify() {
        const o = outputs[p.calls++];
        if (o instanceof Error) throw o;
        return o ?? '';
      },
      async repair() {
        return p.classify();
      },
    };
    return p;
  };
  const good = JSON.stringify({
    label: 'MEETING_REQUEST',
    confidence: 0.9,
    summary: 'Wants a call',
    suggestedReply: 'Sure!',
  });

  it('accepts fenced JSON', () => {
    expect(parseClassification('```json\n' + good + '\n```')).toMatchObject({ ok: true });
    expect(parseClassification('{"label":"YES"}')).toMatchObject({ ok: false });
  });

  it('repairs invalid output once', async () => {
    const p = scripted(['Sure! The label is MEETING_REQUEST.', good]);
    expect(await classifyText(req, p)).toMatchObject({
      by: 'scripted',
      attempts: 2,
      value: { label: 'MEETING_REQUEST' },
    });
  });

  it('falls back to keywords when repair also fails', async () => {
    const p = scripted(['{"label":"MAYBE","confidence":2}', 'still not json']);
    expect(await classifyText(req, p)).toMatchObject({
      by: 'fallback',
      value: { label: 'MEETING_REQUEST' },
    });
  });

  it('provider errors are retried by the queue, and fall back on the final attempt', async () => {
    await expect(classifyText(req, scripted([new Error('503')]), false)).rejects.toThrow('503');
    expect(await classifyText(req, scripted([new Error('503')]), true)).toMatchObject({
      by: 'fallback',
    });
  });
});

describe('label actions', () => {
  it('INTERESTED pushes to the CRM, notifies (in-app + signed webhook) and marks the lead hot', async () => {
    const received: { body: string; sig: string }[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        received.push({ body, sig: String(req.headers['x-reachqueue-signature']) });
        res.end('ok');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
      await setNotificationSettings({ webhookUrl: url });
      const { mb, q } = await sentCampaign(1);
      const m = await db().mockEmail.findFirstOrThrow();
      await replyToMockEmail(m.id, 'Interesting, could you send me some pricing details?');
      await processInbox(q, mb.id);

      const contact = await db().contact.findFirstOrThrow();
      expect(contact.hotAt).not.toBeNull();
      expect(await db().notification.findFirstOrThrow()).toMatchObject({ kind: 'HOT_LEAD' });
      const deliveries = q.take('webhooks');
      expect(deliveries).toHaveLength(2);
      for (const d of deliveries)
        expect(await processDelivery(d.data.deliveryId)).toBe('delivered');
      expect(await db().delivery.findMany({ orderBy: { kind: 'asc' } })).toEqual([
        expect.objectContaining({ kind: 'CRM', provider: 'mock', status: 'DELIVERED' }),
        expect.objectContaining({ kind: 'NOTIFY', status: 'DELIVERED' }),
      ]);
      expect(received).toHaveLength(1);
      const expected = `sha256=${createHmac(
        'sha256',
        process.env.WEBHOOK_SIGNING_SECRET ?? 'dev-only-webhook-secret-change-me',
      )
        .update(received[0]!.body)
        .digest('hex')}`;
      expect(received[0]!.sig).toBe(expected);
      expect(JSON.parse(received[0]!.body)).toMatchObject({
        event: 'reply.hot',
        data: { from: 'person0@company0.test' },
      });
    } finally {
      server.close();
    }
  });

  it('UNSUBSCRIBE suppresses the contact; actions are configurable', async () => {
    await setLabelActions({ ...DEFAULT_LABEL_ACTIONS, INTERESTED: [] });
    const { mb, q } = await sentCampaign(2);
    const [a, b] = await db().mockEmail.findMany({ orderBy: { to: 'asc' } });
    await replyToMockEmail(a!.id, 'Please remove me from your list.');
    await replyToMockEmail(b!.id, 'Interesting, tell me more');
    await processInbox(q, mb.id);
    expect(await db().suppression.findUniqueOrThrow({ where: { email: a!.to } })).toMatchObject({
      reason: 'UNSUBSCRIBED',
    });
    expect(await db().event.count({ where: { type: 'UNSUBSCRIBE' } })).toBe(1);
    expect(await db().delivery.count()).toBe(0); // INTERESTED actions were switched off
  });
});

describe('reply simulator', () => {
  it('replies to ~8% of mock emails, bounces ~2% and sends a few OOO', () => {
    const n = 20_000;
    const tally = { reply: 0, bounce: 0, ooo: 0 };
    const labels = new Set<string>();
    for (let i = 0; i < n; i++) {
      const f = decideFate(`<m${i}@x>`, false);
      if (f) {
        tally[f.kind]++;
        if (f.label) labels.add(f.label);
      }
    }
    expect(tally.reply / n).toBeGreaterThan(0.07);
    expect(tally.reply / n).toBeLessThan(0.09);
    expect(tally.bounce / n).toBeGreaterThan(0.01);
    expect(tally.bounce / n).toBeLessThan(0.03);
    expect(tally.ooo / n).toBeGreaterThan(0.005);
    expect(labels.size).toBe(8);
    expect([...Array(500)].every((_, i) => decideFate(`<f${i}@x>`, true)?.kind !== 'bounce')).toBe(
      true,
    );
  });

  it('end to end: simulated replies are matched, classified and stop sequences', async () => {
    const { mb, q } = await sentCampaign(300);
    const r = await simulatorTick({ immediate: true });
    expect(r.scanned).toBe(300);
    await processInbox(q, mb.id);
    const replies = await db().reply.findMany();
    const bounces = await db().event.count({ where: { type: 'BOUNCE' } });
    expect(replies.length + bounces).toBe(r.scheduled);
    expect(replies.every((x) => x.label && x.enrollmentId)).toBe(true);
    // Human replies stop; OOO pauses.
    const stopped = await db().enrollment.count({
      where: { status: { in: ['REPLIED', 'PAUSED', 'UNSUBSCRIBED', 'BOUNCED'] } },
    });
    expect(stopped).toBe(r.scheduled);
    // A second tick has nothing new.
    expect((await simulatorTick({ immediate: true })).scanned).toBe(0);
  });
});
