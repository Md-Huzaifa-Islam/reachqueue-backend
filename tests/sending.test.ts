import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { launchCampaign, enrollList, launchIssues } from '../src/engine/campaigns.js';
import { schedulerTick } from '../src/engine/scheduler.js';
import { processSend } from '../src/engine/sender.js';
import { recordSendSuccess, resumeMailbox } from '../src/engine/mailboxes.js';
import { setEnqueueSink } from '../src/engine/queues.js';
import { manualClock } from '../src/lib/clock.js';
import { db } from '../src/lib/db.js';
import { setTransportFactory, MockTransport, SendError } from '../src/providers/mail-transport.js';
import {
  captureJobs,
  counts,
  makeCampaign,
  makeContacts,
  makeMailbox,
  resetAll,
  runSendJobs,
} from './helpers.js';

afterAll(() => {
  setEnqueueSink(undefined);
  setTransportFactory(undefined);
});

beforeEach(async () => {
  await resetAll();
  setTransportFactory(undefined);
});

describe('idempotent sending (reservation pattern)', () => {
  it('a crash after the transport accepted the email never produces a duplicate', async () => {
    const clock = manualClock(new Date('2026-10-20T10:00:00Z'));
    try {
      const mb = await makeMailbox();
      const { list } = await makeContacts(20);
      const c = await makeCampaign({ mailboxIds: [mb.id] });
      await enrollList(c.id, list.id);
      await launchCampaign(c.id);
      const q = captureJobs();
      await schedulerTick();
      const jobs = q.take('send');
      expect(jobs).toHaveLength(20);

      // Worker "dies" after sending every third email, before recording it.
      let i = 0;
      const crashed: typeof jobs = [];
      for (const j of jobs) {
        const crash = i++ % 3 === 0;
        try {
          await processSend(j.data as never, {
            attemptsMade: 0,
            maxAttempts: 5,
            ...(crash
              ? {
                  afterTransportSend: () => {
                    throw new Error('SIGKILL');
                  },
                }
              : {}),
          });
        } catch (e) {
          expect((e as Error).message).toBe('SIGKILL');
          crashed.push(j);
        }
      }
      expect(crashed.length).toBe(7);
      expect(await db().sendAttempt.count({ where: { status: 'RESERVED' } })).toBe(7);

      // BullMQ redelivers the stalled jobs right away: the lease is still held → deferred.
      for (const j of crashed) {
        expect(
          (await processSend(j.data as never, { attemptsMade: 0, maxAttempts: 5 })).status,
        ).toBe('deferred');
      }
      // After the lease expires the retry finds the Message-ID delivered and records it.
      clock.advance(121_000);
      const outcomes = await runSendJobs(crashed);
      expect(outcomes.map((o) => o.status)).toEqual(Array(7).fill('recovered'));
      // Running every job yet again is harmless.
      expect(
        (await runSendJobs(jobs)).every((o) => ['already-sent', 'skipped'].includes(o.status)),
      ).toBe(true);

      expect(await counts()).toEqual({ sent: 20, mock: 20 });
      const dupes = await db().$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM (SELECT "to", subject FROM "MockEmail" GROUP BY 1, 2 HAVING count(*) > 1) d`;
      expect(Number(dupes[0]!.n)).toBe(0);
      // Every enrollment advanced exactly once, to step 3 (index 2) two days later.
      const e = await db().enrollment.findMany();
      expect(e.every((x) => x.currentStepOrder === 2 && x.queuedAt === null)).toBe(true);
      expect(await db().dailyMailboxCounter.findFirst()).toMatchObject({ sent: 20 });
    } finally {
      clock.restore();
    }
  });

  it('when delivery cannot be confirmed (SMTP without a Sent folder) the email is not re-sent', async () => {
    const clock = manualClock(new Date('2026-10-20T10:00:00Z'));
    try {
      const mb = await makeMailbox();
      const { list } = await makeContacts(1);
      const c = await makeCampaign({ mailboxIds: [mb.id] });
      await enrollList(c.id, list.id);
      await launchCampaign(c.id);
      const q = captureJobs();
      await schedulerTick();
      const [job] = q.take('send');
      let sends = 0;
      setTransportFactory((m) => {
        const mock = new MockTransport(m);
        return {
          kind: 'smtp',
          verify: async () => {},
          send: async (mail) => {
            sends++;
            return mock.send(mail);
          },
          wasDelivered: async () => 'unknown',
        };
      });
      await expect(
        processSend(job!.data as never, {
          attemptsMade: 0,
          maxAttempts: 5,
          afterTransportSend: () => {
            throw new Error('crash');
          },
        }),
      ).rejects.toThrow('crash');
      clock.advance(200_000);
      expect(
        (await processSend(job!.data as never, { attemptsMade: 0, maxAttempts: 5 })).status,
      ).toBe('unknown-not-resent');
      expect(sends).toBe(1);
      const e = await db().enrollment.findFirstOrThrow();
      expect(e.currentStepOrder).toBe(2); // moved on; no duplicate
    } finally {
      clock.restore();
    }
  });
});

describe('daily caps, windows and rotation', () => {
  it('3 mailboxes capped at 50/day with 500 enrollments never exceed 50 each per day', async () => {
    const clock = manualClock(new Date('2026-10-20T06:00:00Z'));
    try {
      const mbs = await Promise.all([0, 1, 2].map(() => makeMailbox({ dailyLimit: 50 })));
      const { list } = await makeContacts(500);
      const c = await makeCampaign({ mailboxIds: mbs.map((m) => m.id) });
      await enrollList(c.id, list.id);
      await launchCampaign(c.id);
      const q = captureJobs();

      // A whole day of minute ticks, running every queued job (plus re-running some twice).
      for (let minute = 0; minute < 18 * 60; minute += 1) {
        await schedulerTick();
        const jobs = q.take('send');
        await runSendJobs(jobs);
        if (jobs.length) await runSendJobs(jobs.slice(0, 3));
        clock.advance(60_000);
      }
      const perMailbox = await db().sendAttempt.groupBy({
        by: ['mailboxId'],
        where: { status: 'SENT' },
        _count: { _all: true },
      });
      expect(perMailbox.map((p) => p._count._all).sort()).toEqual([50, 50, 50]);
      const counters = await db().dailyMailboxCounter.findMany();
      expect(counters.every((x) => x.sent === 50 && x.date === '2026-10-20')).toBe(true);
      expect((await counts()).mock).toBe(150);

      // The next day frees new capacity; follow-ups stay on the mailbox that sent step 1.
      clock.set(new Date('2026-10-21T00:05:00Z'));
      await schedulerTick();
      await runSendJobs(q.take('send'));
      const day2 = await db().dailyMailboxCounter.findMany({ where: { date: '2026-10-21' } });
      expect(day2.every((x) => x.sent <= 50)).toBe(true);
      expect(day2.reduce((s, x) => s + x.sent, 0)).toBe(150);
    } finally {
      clock.restore();
    }
  });

  it('respects the mailbox sending window and the campaign schedule', async () => {
    // Tuesday 2026-10-20 07:00 in New York (11:00 UTC); window 09:00–17:00 weekdays.
    const clock = manualClock(new Date('2026-10-20T11:00:00Z'));
    try {
      const mb = await makeMailbox({
        timezone: 'America/New_York',
        windowDays: [1, 2, 3, 4, 5],
        windowStart: '09:00',
        windowEnd: '17:00',
      });
      const { list } = await makeContacts(10);
      const c = await makeCampaign({
        mailboxIds: [mb.id],
        settings: { schedule: { days: [2, 3], start: '00:00', end: '00:00' } },
      });
      await enrollList(c.id, list.id);
      await launchCampaign(c.id);
      const q = captureJobs();

      await schedulerTick();
      expect(q.take('send')).toHaveLength(0);
      const e = await db().enrollment.findFirstOrThrow();
      expect(e.nextSendAt?.toISOString()).toBe('2026-10-20T13:00:00.000Z'); // 09:00 EDT

      clock.set(new Date('2026-10-20T13:00:00Z'));
      await schedulerTick();
      await runSendJobs(q.take('send'));
      const sent = await db().sendAttempt.findMany({ where: { status: 'SENT' } });
      expect(sent).toHaveLength(10);
      for (const s of sent) {
        const local = new Date(s.sentAt!.getTime() - 4 * 3600_000);
        expect(local.getUTCHours()).toBeGreaterThanOrEqual(9);
        expect(local.getUTCHours()).toBeLessThan(17);
      }

      // Step 2 is due Thursday (+2 days), which is outside the campaign's Tue/Wed schedule.
      clock.set(new Date('2026-10-22T14:00:00Z'));
      await schedulerTick();
      expect(q.take('send')).toHaveLength(0);
      const next = await db().enrollment.findFirstOrThrow();
      expect(next.nextSendAt?.toISOString()).toBe('2026-10-27T13:00:00.000Z'); // next Tuesday 09:00 EDT
    } finally {
      clock.restore();
    }
  });

  it('rotates first emails round-robin and keeps follow-ups on the same mailbox and thread', async () => {
    const clock = manualClock(new Date('2026-10-20T10:00:00Z'));
    try {
      const mbs = await Promise.all([0, 1, 2].map(() => makeMailbox({ dailyLimit: 100 })));
      const { list } = await makeContacts(30);
      const c = await makeCampaign({ mailboxIds: mbs.map((m) => m.id) });
      await enrollList(c.id, list.id);
      await launchCampaign(c.id);
      const q = captureJobs();
      await schedulerTick();
      await runSendJobs(q.take('send'));
      const firstBy = await db().sendAttempt.groupBy({ by: ['mailboxId'], _count: { _all: true } });
      expect(firstBy.map((f) => f._count._all)).toEqual([10, 10, 10]);

      clock.advance(2 * 86_400_000 + 60_000);
      await schedulerTick();
      await runSendJobs(q.take('send'));
      const attempts = await db().sendAttempt.findMany({
        include: { step: true, enrollment: true },
      });
      const byEnrollment = new Map<string, typeof attempts>();
      for (const a of attempts)
        byEnrollment.set(a.enrollmentId, [...(byEnrollment.get(a.enrollmentId) ?? []), a]);
      for (const list of byEnrollment.values()) {
        expect(list).toHaveLength(2);
        expect(new Set(list.map((a) => a.mailboxId)).size).toBe(1);
      }
      const followUp = await db().mockEmail.findFirstOrThrow({
        where: { subject: { startsWith: 'Re: ' } },
      });
      const original = attempts.find((a) => a.step.order === 0 && a.toEmail === followUp.to)!;
      expect(followUp.subject).toBe(`Re: ${original.subject}`);
      expect((followUp.headers as Record<string, string>)['in-reply-to']).toBe(original.messageId);
    } finally {
      clock.restore();
    }
  });
});

describe('failures', () => {
  it('a 5xx bounce suppresses the contact across every campaign', async () => {
    const mb = await makeMailbox();
    const { list } = await makeContacts(3, {
      emailFor: (i) => (i === 0 ? 'ghost@bounce.test' : `ok${i}@acme.test`),
    });
    const c1 = await makeCampaign({ mailboxIds: [mb.id] });
    const c2 = await makeCampaign({ mailboxIds: [mb.id] });
    for (const c of [c1, c2]) {
      await enrollList(c.id, list.id);
    }
    await launchCampaign(c1.id);
    const q = captureJobs();
    await schedulerTick();
    const outcomes = await runSendJobs(q.take('send'));
    expect(outcomes.filter((o) => o.status === 'bounced')).toHaveLength(1);
    expect(
      await db().suppression.findUnique({ where: { email: 'ghost@bounce.test' } }),
    ).toMatchObject({ reason: 'BOUNCED' });
    const ghost = await db().contact.findUniqueOrThrow({
      where: { email: 'ghost@bounce.test' },
      include: { enrollments: true },
    });
    expect(ghost.status).toBe('BOUNCED');
    expect(ghost.enrollments.map((e) => e.status)).toEqual(['BOUNCED', 'BOUNCED']);
    expect(await db().event.count({ where: { type: 'BOUNCE' } })).toBe(1);
    // A later list enrollment skips it too.
    const c3 = await makeCampaign({ mailboxIds: [mb.id] });
    expect(await enrollList(c3.id, list.id)).toMatchObject({ enrolled: 2, skippedSuppressed: 1 });
  });

  it('retries a transient 4xx and succeeds on the next attempt', async () => {
    const mb = await makeMailbox();
    const { list } = await makeContacts(1, { emailFor: () => 'once@tempfail.test' });
    const c = await makeCampaign({ mailboxIds: [mb.id] });
    await enrollList(c.id, list.id);
    await launchCampaign(c.id);
    const q = captureJobs();
    await schedulerTick();
    expect((await runSendJobs(q.take('send'))).map((o) => o.status)).toEqual(['sent']);
    expect(await db().sendAttempt.findFirstOrThrow()).toMatchObject({ status: 'SENT', attempt: 2 });
    expect(await db().mailbox.findUniqueOrThrow({ where: { id: mb.id } })).toMatchObject({
      status: 'ACTIVE',
      consecutiveFailures: 0,
    });
    expect((await db().dailyMailboxCounter.findFirstOrThrow()).sent).toBe(1);
  });

  it('gives up after 5 attempts and returns the cap slot (recipient 4xx does not hurt the mailbox)', async () => {
    const mb = await makeMailbox();
    const { list } = await makeContacts(1, { emailFor: () => 'always@greylist.test' });
    const c = await makeCampaign({ mailboxIds: [mb.id] });
    await enrollList(c.id, list.id);
    await launchCampaign(c.id);
    const q = captureJobs();
    await schedulerTick();
    expect((await runSendJobs(q.take('send'))).map((o) => o.status)).toEqual(['failed']);
    expect(await db().sendAttempt.findFirstOrThrow()).toMatchObject({
      status: 'FAILED',
      attempt: 5,
    });
    expect((await db().dailyMailboxCounter.findFirstOrThrow()).sent).toBe(0);
    expect(await db().enrollment.findFirstOrThrow()).toMatchObject({
      status: 'PAUSED',
      stopReason: 'SEND_FAILED',
    });
    expect(await db().mailbox.findUniqueOrThrow({ where: { id: mb.id } })).toMatchObject({
      status: 'ACTIVE',
      consecutiveFailures: 0,
    });
  });

  it('pauses the mailbox after 3 consecutive mailbox-level SMTP failures', async () => {
    const mb = await makeMailbox();
    const { list } = await makeContacts(2);
    const c = await makeCampaign({ mailboxIds: [mb.id] });
    await enrollList(c.id, list.id);
    await launchCampaign(c.id);
    setTransportFactory((m) => {
      const mock = new MockTransport(m);
      return {
        ...mock,
        kind: 'smtp',
        verify: async () => {},
        wasDelivered: (id) => mock.wasDelivered(id),
        send: async () => {
          throw new SendError('mailbox', '535 5.7.8 Authentication failed', 535);
        },
      };
    });
    const q = captureJobs();
    await schedulerTick();
    expect((await runSendJobs(q.take('send'))).map((o) => o.status)).toEqual([
      'skipped',
      'skipped',
    ]);
    const mailbox = await db().mailbox.findUniqueOrThrow({ where: { id: mb.id } });
    expect(mailbox).toMatchObject({
      status: 'PAUSED',
      consecutiveFailures: 3,
      lastError: '535 5.7.8 Authentication failed',
    });
    expect(mailbox.pausedReason).toMatch(/3 consecutive SMTP failures/);
    // Nothing was sent, so no cap was used, and both contacts wait for the mailbox.
    expect((await db().dailyMailboxCounter.findFirstOrThrow()).sent).toBe(0);
    expect((await db().enrollment.findMany()).map((e) => e.status)).toEqual(['ACTIVE', 'ACTIVE']);
  });

  it('auto-pauses a mailbox whose bounce rate goes above 5% (after 50 sends), and resume starts a fresh window', async () => {
    const mb = await makeMailbox({ dailyLimit: 100 });
    const { list } = await makeContacts(60, {
      emailFor: (i) => (i % 10 === 0 ? `x${i}@bounce.test` : `p${i}@acme.test`),
    });
    const c = await makeCampaign({ mailboxIds: [mb.id] });
    await enrollList(c.id, list.id);
    await launchCampaign(c.id);
    const q = captureJobs();
    await schedulerTick();
    await runSendJobs(q.take('send'));
    const m = await db().mailbox.findUniqueOrThrow({ where: { id: mb.id } });
    expect(m.status).toBe('PAUSED');
    expect(m.pausedReason).toMatch(/bounce rate/);
    expect(m.healthSent).toBeGreaterThanOrEqual(50);
    expect(m.bounceRate).toBeGreaterThan(0.05);
    // The old rate doesn't re-pause a resumed mailbox on its next send.
    await resumeMailbox(db(), mb.id);
    await db().$transaction((tx) => recordSendSuccess(tx, mb.id));
    expect(await db().mailbox.findUniqueOrThrow({ where: { id: mb.id } })).toMatchObject({
      status: 'ACTIVE',
      healthSent: 1,
      healthBounced: 0,
    });
  });

  it('does not pause on a small sample (2 bounces in the first 20 sends)', async () => {
    const mb = await makeMailbox({ dailyLimit: 100 });
    const { list } = await makeContacts(20, {
      emailFor: (i) => (i < 2 ? `x${i}@bounce.test` : `p${i}@acme.test`),
    });
    const c = await makeCampaign({ mailboxIds: [mb.id] });
    await enrollList(c.id, list.id);
    await launchCampaign(c.id);
    const q = captureJobs();
    await schedulerTick();
    await runSendJobs(q.take('send'));
    expect(await db().mailbox.findUniqueOrThrow({ where: { id: mb.id } })).toMatchObject({
      status: 'ACTIVE',
      bouncedTotal: 2,
    });
  });

  it('blocks launch when a variable has no value and no fallback', async () => {
    const mb = await makeMailbox();
    const { list } = await makeContacts(4, { firstName: (i) => (i < 2 ? null : 'Ana') });
    const c = await makeCampaign({
      mailboxIds: [mb.id],
      steps: [
        {
          type: 'EMAIL',
          variants: [{ subject: 'Hi {{firstName}}', body: 'About {{company|you}}' }],
        },
      ],
    });
    await enrollList(c.id, list.id);
    const issues = await launchIssues(c.id);
    expect(issues).toEqual([
      expect.objectContaining({ kind: 'MISSING_VARIABLES', variable: 'firstName', contacts: 2 }),
    ]);
    await expect(launchCampaign(c.id)).rejects.toMatchObject({ code: 'LAUNCH_BLOCKED' });
  });
});

describe('transport error classification', () => {
  it('maps SMTP codes', async () => {
    const { classifySmtpError } = await import('../src/providers/mail-transport.js');
    const e = (o: object) => classifySmtpError(Object.assign(new Error('x'), o));
    expect(e({ responseCode: 550, code: 'EENVELOPE' }).kind).toBe('recipient');
    expect(e({ responseCode: 535, code: 'EAUTH' }).kind).toBe('mailbox');
    expect(e({ responseCode: 451 }).kind).toBe('transient');
    expect(e({ code: 'ETIMEDOUT' }).kind).toBe('transient');
    expect(new SendError('recipient', 'x').kind).toBe('recipient');
  });
});
