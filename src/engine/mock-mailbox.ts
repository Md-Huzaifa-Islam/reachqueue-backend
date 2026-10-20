import { db } from '../lib/db.js';
import { now } from '../lib/clock.js';
import { quoteText } from '../shared/html.js';
import { buildTextMessage, newMessageId } from './mime.js';
import { enqueue, jobId } from './queues.js';

/** Stores mail arriving in a mock mailbox and nudges its poller (an IDLE-like push). */
export async function deliverInbound(m: {
  mailboxId: string;
  raw: string;
  messageId: string;
  fromEmail: string;
  fromName?: string;
  to: string;
  subject: string;
  text: string;
  meta?: Record<string, string>;
}): Promise<string> {
  const row = await db().mockEmail.create({
    data: {
      mailboxId: m.mailboxId,
      direction: 'INBOUND',
      createdAt: now(),
      messageId: m.messageId,
      fromEmail: m.fromEmail,
      ...(m.fromName ? { fromName: m.fromName } : {}),
      to: m.to,
      subject: m.subject,
      body: m.text,
      text: m.text,
      raw: m.raw,
      headers: m.meta ?? {},
    },
  });
  await nudgePoll(m.mailboxId);
  return row.id;
}

/** Deduped per 5-second bucket, so bursts of arrivals trigger one poll. */
export async function nudgePoll(mailboxId: string): Promise<void> {
  await enqueue(
    'inbox',
    'poll',
    { mailboxId },
    { jobId: jobId('poll', mailboxId, String(Math.floor(Date.now() / 5000))) },
  );
}

/**
 * The recipient answers one of our mock-sent emails (Mock Inbox page or the simulator). A real
 * mail client would quote the original and set In-Reply-To/References, so we do too.
 */
export async function replyToMockEmail(
  mockEmailId: string,
  text: string,
  opts: {
    autoSubmitted?: boolean;
    subject?: string;
    meta?: Record<string, string>;
    noHeaders?: boolean;
  } = {},
): Promise<string> {
  const original = await db().mockEmail.findUniqueOrThrow({ where: { id: mockEmailId } });
  if (original.direction !== 'OUTBOUND')
    throw new Error('Only emails sent by a mock mailbox can be answered');
  const contact = await db().contact.findUnique({ where: { email: original.to } });
  const name = [contact?.firstName, contact?.lastName].filter(Boolean).join(' ') || undefined;
  const subject =
    opts.subject ?? (/^re:/i.test(original.subject) ? original.subject : `Re: ${original.subject}`);
  const domain = original.to.split('@')[1] ?? 'example.com';
  const messageId = newMessageId(domain);
  const headers = original.headers as Record<string, string>;
  const refs = [...(headers.references?.split(/\s+/).filter(Boolean) ?? []), original.messageId];
  const sentAt = original.createdAt.toUTCString();
  const quoted = `${text.trim()}\n\nOn ${sentAt}, ${original.fromName ?? original.fromEmail} <${original.fromEmail}> wrote:\n${quoteText(original.text ?? '')}`;
  const raw = buildTextMessage({
    from: { ...(name ? { name } : {}), email: original.to },
    to: original.fromEmail,
    subject,
    text: opts.autoSubmitted ? text.trim() : quoted,
    messageId,
    date: now(),
    // Some clients drop threading headers; the poller then falls back to sender + subject.
    ...(opts.noHeaders ? {} : { inReplyTo: original.messageId, references: refs }),
    ...(opts.autoSubmitted
      ? { extraHeaders: { 'Auto-Submitted': 'auto-replied', 'X-Autoreply': 'yes' } }
      : {}),
  });
  return deliverInbound({
    mailboxId: original.mailboxId,
    raw,
    messageId,
    fromEmail: original.to,
    ...(name ? { fromName: name } : {}),
    to: original.fromEmail,
    subject,
    text: text.trim(),
    meta: { 'in-reply-to': original.messageId, ...(opts.meta ?? {}) },
  });
}
