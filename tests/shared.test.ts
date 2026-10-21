import { describe, expect, it } from 'vitest';

import { detectAutoReply, detectBounce, parseReturnDate } from '../src/shared/detect.js';
import type { InboundMessage } from '../src/shared/inbound.js';
import { keywordClassify } from '../src/shared/keyword-classifier.js';
import { effectiveDailyLimit } from '../src/shared/ramp.js';
import { seededRandom, weightedPick } from '../src/shared/rng.js';
import { countVariations, spin } from '../src/shared/spintax.js';
import { contactContext, render, variablesIn } from '../src/shared/template.js';
import { extractMessageIds, matchReply, normalizeSubject } from '../src/shared/thread-matcher.js';
import { signToken, verifyToken } from '../src/shared/tokens.js';
import { isOpen, nextOpen, nextOpenAll } from '../src/shared/window.js';
import { isValidEmailSyntax } from '../src/shared/email.js';

const msg = (over: Partial<InboundMessage>): InboundMessage => ({
  uid: '1',
  messageId: '<r1@x.test>',
  fromEmail: 'jane@acme.test',
  to: ['me@ours.test'],
  subject: 'Re: hello',
  text: '',
  date: new Date('2026-10-20T10:00:00Z'),
  references: [],
  headers: {},
  parts: [],
  ...over,
});

describe('spintax and variables', () => {
  it('renders variables with fallbacks and reports missing ones', () => {
    const ctx = contactContext({
      email: 'a@b.test',
      firstName: '',
      company: 'Acme',
      vars: { plan: 'Pro' },
    });
    const r = render('Hi {{firstName|there}} at {{company}} on {{plan}} / {{city}}', ctx, {
      seed: 's',
    });
    expect(r.output).toBe('Hi there at Acme on Pro / ');
    expect(r.missing).toEqual(['city']);
  });

  it('spins nested spintax deterministically per seed and never touches variables', () => {
    const tpl = '{Hi|Hello|Hey} {{firstName|there}}, {quick {question|note}|one thing}';
    const ctx = contactContext({ email: 'a@b.test', firstName: 'Ana' });
    const a = render(tpl, ctx, { seed: 'enr1:step1' }).output;
    expect(render(tpl, ctx, { seed: 'enr1:step1' }).output).toBe(a);
    expect(a).toMatch(/^(Hi|Hello|Hey) Ana, (quick (question|note)|one thing)$/);
    const outputs = new Set(
      Array.from({ length: 60 }, (_, i) => render(tpl, ctx, { seed: `s${i}` }).output),
    );
    expect(outputs.size).toBeGreaterThan(4);
    expect(countVariations('{a|b} {c|d|e}')).toBe(6);
  });

  it('keeps braces without a pipe and escapes HTML in values', () => {
    expect(spin('{not spintax} {a|a}', seededRandom('x'))).toBe('{not spintax} a');
    const r = render('<p>{{company}}</p>', { company: '<Acme & Co>' }, { seed: 's', html: true });
    expect(r.output).toBe('<p>&lt;Acme &amp; Co&gt;</p>');
    expect(variablesIn('{{a}} {{b|x}}')).toEqual([{ name: 'a' }, { name: 'b', fallback: 'x' }]);
  });

  it('weighted pick follows the weights', () => {
    const rand = seededRandom('w');
    const counts = { A: 0, B: 0 };
    for (let i = 0; i < 4000; i++)
      counts[
        weightedPick(
          [
            { id: 'A', weight: 80 },
            { id: 'B', weight: 20 },
          ],
          rand,
        ).id as 'A'
      ]++;
    expect(counts.A / 4000).toBeGreaterThan(0.76);
    expect(counts.A / 4000).toBeLessThan(0.84);
  });
});

describe('sending windows and ramp', () => {
  const w = { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00', timezone: 'America/New_York' };

  it('checks local weekday and hours', () => {
    expect(isOpen(new Date('2026-10-20T14:00:00Z'), w)).toBe(true); // Tue 10:00 EDT
    expect(isOpen(new Date('2026-10-20T12:30:00Z'), w)).toBe(false); // 08:30
    expect(isOpen(new Date('2026-10-20T21:00:00Z'), w)).toBe(false); // 17:00 (end exclusive)
    expect(isOpen(new Date('2026-10-24T14:00:00Z'), w)).toBe(false); // Saturday
  });

  it('finds the next opening across weekends and combines windows', () => {
    expect(nextOpen(new Date('2026-10-23T22:00:00Z'), w)?.toISOString()).toBe(
      '2026-10-26T13:00:00.000Z',
    ); // Fri evening → Mon 09:00 EDT
    const campaign = { days: [2, 4], start: '12:00', end: '14:00', timezone: 'UTC' };
    expect(nextOpenAll(new Date('2026-10-19T10:00:00Z'), [w, campaign])?.toISOString()).toBe(
      '2026-10-20T13:00:00.000Z',
    );
    const disjoint = { days: [2, 4], start: '12:00', end: '13:00', timezone: 'UTC' };
    expect(nextOpenAll(new Date('2026-10-19T10:00:00Z'), [w, disjoint])).toBeNull();
  });

  it('ramps the daily limit linearly and caps at dailyLimit', () => {
    const m = {
      dailyLimit: 40,
      rampStart: 10,
      rampTarget: 50,
      rampDays: 10,
      rampStartedAt: new Date('2026-10-01'),
    };
    expect(effectiveDailyLimit(m, '2026-10-01')).toBe(10);
    expect(effectiveDailyLimit(m, '2026-10-06')).toBe(30);
    expect(effectiveDailyLimit(m, '2026-10-30')).toBe(40);
    expect(effectiveDailyLimit({ ...m, rampDays: 0 }, '2026-10-01')).toBe(40);
  });
});

describe('tracking tokens', () => {
  const secret = 'k'.repeat(40);
  it('round-trips and rejects tampering', () => {
    const token = signToken({ k: 'c', s: 'attempt-1', u: 'https://acme.test/x' }, secret);
    expect(verifyToken(token, secret)).toEqual({
      k: 'c',
      s: 'attempt-1',
      u: 'https://acme.test/x',
    });
    const [data, sig] = token.split('.');
    const forged = Buffer.from(
      JSON.stringify({ k: 'c', s: 'attempt-2', u: 'https://evil.test' }),
    ).toString('base64url');
    expect(verifyToken(`${forged}.${sig}`, secret)).toBeNull();
    expect(verifyToken(`${data}.${sig!.slice(0, -2)}AA`, secret)).toBeNull();
    expect(verifyToken(token, 'x'.repeat(40))).toBeNull();
    expect(verifyToken('garbage', secret)).toBeNull();
  });
});

describe('thread matching', () => {
  const sent = [
    { id: 'a1', messageId: '<rq.a1@ours.test>', subject: 'Quick question about Acme' },
    { id: 'a2', messageId: '<rq.a2@ours.test>', subject: 'Re: Quick question about Acme' },
  ];
  const lookup = {
    byMessageIds: async (ids: string[]) => sent.filter((s) => ids.includes(s.messageId)),
    sentTo: async () => [...sent].reverse(),
  };

  it('matches In-Reply-To first, then References', async () => {
    expect(await matchReply(msg({ inReplyTo: '<rq.a2@ours.test>' }), lookup)).toMatchObject({
      match: { id: 'a2' },
      matchedBy: 'HEADER',
    });
    expect(
      await matchReply(msg({ references: ['<other@x>', '<rq.a1@ours.test>'] }), lookup),
    ).toMatchObject({ match: { id: 'a1' }, matchedBy: 'HEADER' });
  });

  it('falls back to sender + normalised subject', async () => {
    const r = await matchReply(
      msg({ subject: 'RE: Fwd: [EXT] quick question about acme ' }),
      lookup,
    );
    expect(r).toMatchObject({ matchedBy: 'FALLBACK' });
    expect(await matchReply(msg({ subject: 'Something else' }), lookup)).toBeNull();
    expect(normalizeSubject('Re: RE[2]: AW: Hello  World')).toBe('hello world');
    expect(extractMessageIds('<a@b> <c@d>')).toEqual(['<a@b>', '<c@d>']);
  });
});

describe('bounce and auto-reply detection', () => {
  it('parses a DSN report', () => {
    const b = detectBounce(
      msg({
        fromEmail: 'mailer-daemon@ours.test',
        subject: 'Undelivered Mail Returned to Sender',
        headers: { 'content-type': 'multipart/report; report-type=delivery-status' },
        parts: [
          {
            contentType: 'message/delivery-status',
            content:
              'Reporting-MTA: dns; mx.ours.test\n\nFinal-Recipient: rfc822; Bob@Acme.test\nAction: failed\nStatus: 5.1.1\nDiagnostic-Code: smtp; 550 5.1.1 User unknown',
          },
          {
            contentType: 'text/rfc822-headers',
            content: 'Message-ID: <rq.a1@ours.test>\nSubject: hi',
          },
        ],
      }),
    );
    expect(b).toEqual({
      hard: true,
      status: '5.1.1',
      recipient: 'bob@acme.test',
      diagnostic: '550 5.1.1 User unknown',
      originalMessageId: '<rq.a1@ours.test>',
    });
  });

  it('treats 4.x.x as soft and ignores normal replies', () => {
    const soft = detectBounce(
      msg({
        headers: { 'content-type': 'multipart/report; report-type=delivery-status' },
        parts: [
          { contentType: 'message/delivery-status', content: 'Status: 4.2.2\nAction: delayed' },
        ],
      }),
    );
    expect(soft?.hard).toBe(false);
    expect(detectBounce(msg({ text: 'Sounds great' }))).toBeNull();
  });

  it('detects auto-replies and parses the return date', () => {
    const ooo = detectAutoReply(
      msg({
        subject: 'Automatic reply: Quick question',
        headers: { 'auto-submitted': 'auto-replied' },
        text: 'I am out of the office and will be back on November 3.',
      }),
    );
    expect(ooo.isAuto && ooo.isOutOfOffice).toBe(true);
    expect(ooo.returnDate?.toISOString().slice(0, 10)).toBe('2026-11-03');
    expect(detectAutoReply(msg({ text: 'Thanks, interested!' })).isAuto).toBe(false);
    expect(
      parseReturnDate('Back tomorrow', new Date('2026-10-20T10:00:00Z'))
        ?.toISOString()
        .slice(0, 10),
    ).toBe('2026-10-21');
  });
});

describe('keyword classifier', () => {
  it.each([
    ['Sounds interesting, can we talk Tuesday?', 'MEETING_REQUEST'],
    ['Not interested, thanks.', 'NOT_INTERESTED'],
    ['Please remove me from your list', 'UNSUBSCRIBE'],
    ['Interesting, could you send me some pricing details?', 'INTERESTED'],
    ['Bad timing for us, maybe next quarter.', 'NOT_NOW'],
    ["I'm not the right person, you should contact Maria.", 'WRONG_PERSON'],
    ['I am out of the office until Monday.', 'OUT_OF_OFFICE'],
    ['Who are you?', 'OTHER'],
  ])('%s → %s', (text, label) => {
    expect(keywordClassify(text).label).toBe(label);
  });

  it('handles typographic apostrophes', () => {
    expect(keywordClassify('Sure, let’s set up a call. Are you free Thursday at 2pm?').label).toBe('MEETING_REQUEST');
    expect(keywordClassify('I’m not the right person for this.').label).toBe('WRONG_PERSON');
  });

  it('ignores quoted history', () => {
    expect(
      keywordClassify('No thanks.\n\nOn Mon, Jane wrote:\n> Interested in a quick call?').label,
    ).toBe('NOT_INTERESTED');
  });
});

describe('email syntax', () => {
  it.each([
    ['jane.doe+x@acme.co.uk', true],
    ['bad@', false],
    ['no-at.example.com', false],
    ['a@b', false],
    ['a..b@x.com', false],
  ])('%s', (e, ok) => expect(isValidEmailSyntax(e)).toBe(ok));
});

describe('preview markers', () => {
  it('shows missing variables as markers instead of blanks', () => {
    const r = render(
      'Hi {{firstName}} from {{city|your city}}',
      { firstName: '' },
      { seed: 's', html: true, markMissing: true },
    );
    expect(r.output).toBe(
      'Hi <mark title="No value for this contact">{{firstName}}</mark> from your city',
    );
    expect(r.missing).toEqual(['firstName']);
    expect(render('{{x}}', {}, { seed: 's', markMissing: true }).output).toBe('{{x}}');
  });
});
