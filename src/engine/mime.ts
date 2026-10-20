import { randomUUID } from 'node:crypto';

/**
 * Minimal RFC 822 builders for mail that arrives in a mock mailbox (replies, auto-replies,
 * bounces). The mock inbox reader hands this raw source to the same parser IMAP uses.
 */
const encodeWord = (s: string) =>
  /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;
const address = (name: string | undefined, email: string) =>
  name ? `"${encodeWord(name).replace(/"/g, '')}" <${email}>` : `<${email}>`;
const rfcDate = (d: Date) => d.toUTCString().replace('GMT', '+0000');

export function newMessageId(domain: string): string {
  return `<${randomUUID()}@${domain}>`;
}

export function buildTextMessage(m: {
  from: { name?: string; email: string };
  to: string;
  subject: string;
  text: string;
  messageId: string;
  date: Date;
  inReplyTo?: string;
  references?: string[];
  extraHeaders?: Record<string, string>;
}): string {
  const headers = [
    `From: ${address(m.from.name, m.from.email)}`,
    `To: <${m.to}>`,
    `Subject: ${encodeWord(m.subject)}`,
    `Date: ${rfcDate(m.date)}`,
    `Message-ID: ${m.messageId}`,
    ...(m.inReplyTo ? [`In-Reply-To: ${m.inReplyTo}`] : []),
    ...(m.references?.length ? [`References: ${m.references.join(' ')}`] : []),
    ...Object.entries(m.extraHeaders ?? {}).map(([k, v]) => `${k}: ${v}`),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
  ];
  const body = Buffer.from(m.text, 'utf8')
    .toString('base64')
    .replace(/.{1,76}/g, '$&\r\n');
  return `${headers.join('\r\n')}\r\n\r\n${body}`;
}

/** RFC 3464 delivery status notification, as a receiving MTA would send it. */
export function buildDsn(m: {
  mailboxEmail: string;
  recipient: string;
  originalMessageId: string;
  originalSubject: string;
  status: string; // e.g. 5.1.1
  diagnostic: string;
  date: Date;
}): { raw: string; messageId: string; subject: string; text: string } {
  const domain = m.mailboxEmail.split('@')[1] ?? 'example.com';
  const boundary = `dsn-${randomUUID()}`;
  const messageId = newMessageId(`mx.${domain}`);
  const subject = 'Undelivered Mail Returned to Sender';
  const text = `This is the mail system at host mx.${domain}.\r\n\r\nI'm sorry to have to inform you that your message could not be delivered to one or more recipients.\r\n\r\n<${m.recipient}>: ${m.diagnostic}\r\n`;
  const raw = [
    `From: "Mail Delivery System" <MAILER-DAEMON@mx.${domain}>`,
    `To: <${m.mailboxEmail}>`,
    `Subject: ${subject}`,
    `Date: ${rfcDate(m.date)}`,
    `Message-ID: ${messageId}`,
    'Auto-Submitted: auto-replied',
    'MIME-Version: 1.0',
    `Content-Type: multipart/report; report-type=delivery-status; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=us-ascii',
    '',
    text,
    `--${boundary}`,
    'Content-Type: message/delivery-status',
    '',
    `Reporting-MTA: dns; mx.${domain}`,
    `Arrival-Date: ${rfcDate(m.date)}`,
    '',
    `Final-Recipient: rfc822; ${m.recipient}`,
    `Original-Recipient: rfc822; ${m.recipient}`,
    'Action: failed',
    `Status: ${m.status}`,
    `Diagnostic-Code: smtp; ${m.diagnostic}`,
    '',
    `--${boundary}`,
    'Content-Type: text/rfc822-headers',
    '',
    `From: <${m.mailboxEmail}>`,
    `To: <${m.recipient}>`,
    `Subject: ${encodeWord(m.originalSubject)}`,
    `Message-ID: ${m.originalMessageId}`,
    '',
    `--${boundary}--`,
    '',
  ].join('\r\n');
  return { raw, messageId, subject, text };
}
