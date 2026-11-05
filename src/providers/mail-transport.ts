import nodemailer from 'nodemailer';
import { ImapFlow } from 'imapflow';

import { db } from '../lib/db.js';
import { decryptJson } from '../lib/crypto.js';
import { assertPublicHost } from '../lib/net-guard.js';
import { now } from '../lib/clock.js';
import { redis } from '../lib/redis.js';
import { domainOf } from '../shared/email.js';

/** One outgoing email, fully rendered. `messageId` is generated before sending. */
export interface OutgoingEmail {
  from: { name: string; email: string };
  to: string;
  subject: string;
  html: string;
  text: string;
  messageId: string;
  inReplyTo?: string;
  references?: string[];
  headers?: Record<string, string>;
}

/**
 * Why a send failed decides what happens next:
 * - `recipient`: permanent rejection of this address (5xx at RCPT) → bounce + suppress;
 * - `mailbox`: our account is the problem (auth, policy) → retry, counts toward auto-pause;
 * - `transient`: 4xx or network → retry with backoff.
 */
export type SendErrorKind = 'recipient' | 'mailbox' | 'transient';

export class SendError extends Error {
  constructor(
    readonly kind: SendErrorKind,
    message: string,
    readonly code?: number,
  ) {
    super(message);
    this.name = 'SendError';
  }
}

export type DeliveryCheck = 'delivered' | 'not_delivered' | 'unknown';

export interface MailTransport {
  readonly kind: 'mock' | 'smtp';
  send(mail: OutgoingEmail): Promise<{ response?: string }>;
  /** Connection/auth check for `POST /mailboxes/:id/test`. */
  verify(): Promise<void>;
  /**
   * After a crash between "sent" and "recorded", was this Message-ID delivered? Mock answers
   * definitively; SMTP can only confirm via the Sent folder over IMAP, otherwise "unknown".
   */
  wasDelivered(messageId: string): Promise<DeliveryCheck>;
}

export interface SmtpCredentials {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
}
export type ImapCredentials = SmtpCredentials;

export interface TransportMailbox {
  id: string;
  email: string;
  provider: 'SMTP' | 'MOCK';
  smtpEnc: string | null;
  imapEnc: string | null;
}

// ---------------------------------------------------------------- mock

/**
 * The Mock Mailbox: "sending" stores the email in `MockEmail` (the recipient's view). Like a
 * real server it happily accepts duplicates, so idempotency is the engine's job, not the mock's.
 * Test domains make failures reproducible: `*@bounce.test` → 550, `*@tempfail.test` → 451 on
 * the first attempt of each message, `*@greylist.test` → 451 always.
 */
export class MockTransport implements MailTransport {
  readonly kind = 'mock' as const;
  constructor(private readonly mailbox: TransportMailbox) {}

  async send(mail: OutgoingEmail) {
    const domain = domainOf(mail.to);
    if (domain === 'bounce.test') {
      throw new SendError(
        'recipient',
        `550 5.1.1 <${mail.to}>: Recipient address rejected: User unknown`,
        550,
      );
    }
    if (domain === 'greylist.test') {
      throw new SendError('transient', '451 4.7.1 Greylisted, please try again later', 451);
    }
    if (domain === 'tempfail.test') {
      const n = await redis().incr(`rq:mock:tempfail:${mail.messageId}`);
      await redis().expire(`rq:mock:tempfail:${mail.messageId}`, 86_400);
      if (n === 1) throw new SendError('transient', '451 4.3.0 Temporary local problem', 451);
    }
    await db().mockEmail.create({
      data: {
        mailboxId: this.mailbox.id,
        direction: 'OUTBOUND',
        createdAt: now(),
        messageId: mail.messageId,
        fromEmail: mail.from.email,
        fromName: mail.from.name,
        to: mail.to,
        subject: mail.subject,
        body: mail.html,
        text: mail.text,
        headers: {
          'message-id': mail.messageId,
          ...(mail.inReplyTo ? { 'in-reply-to': mail.inReplyTo } : {}),
          ...(mail.references?.length ? { references: mail.references.join(' ') } : {}),
          ...lowerKeys(mail.headers ?? {}),
        },
      },
    });
    return { response: '250 2.0.0 OK queued (mock)' };
  }

  async verify() {}

  async wasDelivered(messageId: string): Promise<DeliveryCheck> {
    const hit = await db().mockEmail.findFirst({
      where: { messageId, direction: 'OUTBOUND', mailboxId: this.mailbox.id },
      select: { id: true },
    });
    return hit ? 'delivered' : 'not_delivered';
  }
}

const lowerKeys = (h: Record<string, string>) =>
  Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));

// ---------------------------------------------------------------- smtp

interface NodemailerError extends Error {
  code?: string;
  responseCode?: number;
  command?: string;
}

export function classifySmtpError(err: NodemailerError): SendError {
  const code = err.responseCode;
  const msg = err.message.slice(0, 500);
  if (!code) return new SendError('transient', msg); // network, timeout, TLS
  if (code >= 400 && code < 500) return new SendError('transient', msg, code);
  // 5xx at RCPT (or an enhanced 5.1.x/5.2.x status) is about the recipient address.
  const rcpt =
    err.code === 'EENVELOPE' || /RCPT/i.test(err.command ?? '') || /\b5\.[12]\.\d\b/.test(msg);
  if (rcpt && ![530, 534, 535].includes(code)) return new SendError('recipient', msg, code);
  return new SendError('mailbox', msg, code);
}

export class SmtpTransport implements MailTransport {
  readonly kind = 'smtp' as const;
  constructor(
    private readonly smtp: SmtpCredentials,
    private readonly imap: ImapCredentials | null,
  ) {}

  private async transporter() {
    try {
      await assertPublicHost(this.smtp.host);
    } catch (err) {
      throw new SendError('mailbox', (err as Error).message);
    }
    return nodemailer.createTransport({
      host: this.smtp.host,
      port: this.smtp.port,
      secure: this.smtp.secure,
      auth: { user: this.smtp.user, pass: this.smtp.pass },
      connectionTimeout: 15_000,
      greetingTimeout: 10_000,
      socketTimeout: 30_000,
    });
  }

  async send(mail: OutgoingEmail) {
    const t = await this.transporter();
    try {
      const info = await t.sendMail({
        from: { name: mail.from.name, address: mail.from.email },
        to: mail.to,
        subject: mail.subject,
        html: mail.html,
        text: mail.text,
        messageId: mail.messageId,
        ...(mail.inReplyTo ? { inReplyTo: mail.inReplyTo } : {}),
        ...(mail.references?.length ? { references: mail.references } : {}),
        headers: mail.headers ?? {},
      });
      if (info.rejected?.length) {
        throw new SendError(
          'recipient',
          `Rejected: ${String(info.response ?? '')}`.slice(0, 500),
          550,
        );
      }
      return { response: String(info.response ?? '') };
    } catch (err) {
      if (err instanceof SendError) throw err;
      throw classifySmtpError(err as NodemailerError);
    } finally {
      t.close();
    }
  }

  async verify() {
    const t = await this.transporter();
    try {
      await t.verify();
    } catch (err) {
      throw classifySmtpError(err as NodemailerError);
    } finally {
      t.close();
    }
    if (this.imap) {
      const client = await imapClient(this.imap);
      await client.connect();
      await client.logout();
    }
  }

  /** Looks for the Message-ID in the Sent folder; absence is not proof, so it stays "unknown". */
  async wasDelivered(messageId: string): Promise<DeliveryCheck> {
    if (!this.imap) return 'unknown';
    const client = await imapClient(this.imap).catch(() => null);
    if (!client) return 'unknown';
    try {
      await client.connect();
      const boxes = await client.list();
      const sent = boxes.find((b) => b.specialUse === '\\Sent');
      if (!sent) return 'unknown';
      const lock = await client.getMailboxLock(sent.path);
      try {
        const uids = await client.search({ header: { 'message-id': messageId } }, { uid: true });
        return Array.isArray(uids) && uids.length > 0 ? 'delivered' : 'unknown';
      } finally {
        lock.release();
      }
    } catch {
      return 'unknown';
    } finally {
      await client.logout().catch(() => undefined);
    }
  }
}

export async function imapClient(c: ImapCredentials): Promise<ImapFlow> {
  await assertPublicHost(c.host);
  return new ImapFlow({
    host: c.host,
    port: c.port,
    secure: c.secure,
    auth: { user: c.user, pass: c.pass },
    logger: false,
    connectionTimeout: 15_000,
  });
}

// ---------------------------------------------------------------- factory

type Factory = (mailbox: TransportMailbox) => MailTransport;

const defaultFactory: Factory = (m) => {
  if (m.provider === 'MOCK') return new MockTransport(m);
  if (!m.smtpEnc) throw new SendError('mailbox', 'SMTP credentials are missing');
  return new SmtpTransport(
    decryptJson<SmtpCredentials>(m.smtpEnc),
    m.imapEnc ? decryptJson<ImapCredentials>(m.imapEnc) : null,
  );
};

let factory: Factory = defaultFactory;

export function transportFor(mailbox: TransportMailbox): MailTransport {
  return factory(mailbox);
}

/** Tests swap the transport (crash injection, failure scripts). */
export function setTransportFactory(f: Factory | undefined): void {
  factory = f ?? defaultFactory;
}
