import { config } from '../config.js';
import { db } from '../lib/db.js';
import { now } from '../lib/clock.js';
import { transportFor, SendError } from '../providers/mail-transport.js';
import { ensureHtml, htmlToText } from '../shared/html.js';
import { extractMessageIds } from '../shared/thread-matcher.js';
import { RetryableSendError } from './sender.js';

/**
 * A rep's reply from the Unibox, sent through the mailbox that received the reply, in the same
 * thread. Same reservation idea as sequence sends: the row is created RESERVED with its
 * Message-ID, so a retry after a crash checks delivery instead of sending twice.
 */
export async function processManualReply(
  id: string,
  opts: { final: boolean },
): Promise<'sent' | 'already' | 'recovered' | 'unknown' | 'failed'> {
  const mr = await db().manualReply.findUnique({
    where: { id },
    include: { reply: true, mailbox: true },
  });
  if (!mr || mr.status === 'SENT') return 'already';
  const transport = transportFor(mr.mailbox);
  // A recorded transport error means the last try definitely didn't send. An old reservation
  // without one may be a crash after sending, so ask the transport first.
  const leaseOver = now().getTime() - mr.createdAt.getTime() > config().SEND_LEASE_SECONDS * 1000;
  if (mr.error === null && leaseOver) {
    const check = await transport.wasDelivered(mr.messageId);
    if (check === 'delivered') {
      await db().manualReply.update({ where: { id }, data: { status: 'SENT', sentAt: now() } });
      return 'recovered';
    }
    if (check === 'unknown') {
      await db().manualReply.update({
        where: { id },
        data: { status: 'FAILED', error: 'Outcome unknown after a crash; not re-sent' },
      });
      return 'unknown';
    }
  }
  const html = ensureHtml(mr.body);
  const refs = [...extractMessageIds(mr.reply.references), mr.reply.providerMessageId];
  try {
    await transport.send({
      from: { name: mr.mailbox.fromName, email: mr.mailbox.email },
      to: mr.reply.fromEmail,
      subject: mr.subject,
      html,
      text: htmlToText(html),
      messageId: mr.messageId,
      inReplyTo: mr.reply.providerMessageId,
      references: refs,
    });
  } catch (err) {
    const e = err instanceof SendError ? err : new SendError('transient', String(err));
    const final = opts.final || e.kind === 'recipient';
    await db().manualReply.update({
      where: { id },
      data: { error: e.message.slice(0, 500), ...(final ? { status: 'FAILED' } : {}) },
    });
    if (!final) throw new RetryableSendError(e.message);
    return 'failed';
  }
  await db().manualReply.update({
    where: { id },
    data: { status: 'SENT', sentAt: now(), error: null },
  });
  return 'sent';
}
