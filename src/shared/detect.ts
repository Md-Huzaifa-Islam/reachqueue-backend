import * as chrono from 'chrono-node';

import { extractMessageIds } from './thread-matcher.js';
import type { InboundMessage } from './inbound.js';

/** Delivery Status Notification (RFC 3464) or a classic mailer-daemon bounce. */
export interface BounceInfo {
  hard: boolean;
  status?: string; // e.g. 5.1.1
  recipient?: string;
  diagnostic?: string;
  originalMessageId?: string;
}

const field = (text: string, name: string) =>
  new RegExp(`^${name}:\\s*(.+(?:\\r?\\n[ \\t].+)*)$`, 'im')
    .exec(text)?.[1]
    ?.replace(/\s+/g, ' ')
    .trim();

export function detectBounce(msg: InboundMessage): BounceInfo | null {
  const ct = msg.headers['content-type'] ?? '';
  const isReport = /multipart\/report/i.test(ct) && /delivery-status/i.test(ct);
  const daemon = /^(mailer-daemon|postmaster)@/i.test(msg.fromEmail);
  const subjectLooksBounced =
    /(undeliver|delivery (status notification|failure)|returned mail|failure notice|mail delivery failed)/i.test(
      msg.subject,
    );
  const statusPart = msg.parts.find((p) => /message\/delivery-status/i.test(p.contentType));
  if (!isReport && !statusPart && !(daemon && subjectLooksBounced)) return null;

  const report = statusPart?.content ?? msg.text;
  const status = field(report, 'Status');
  const recipient = field(report, 'Final-Recipient')
    ?.replace(/^rfc822;\s*/i, '')
    .toLowerCase();
  const diagnostic = field(report, 'Diagnostic-Code')?.replace(/^smtp;\s*/i, '');
  const headersPart = msg.parts.find((p) =>
    /(text\/rfc822-headers|message\/rfc822)/i.test(p.contentType),
  );
  const originalMessageId =
    extractMessageIds(field(headersPart?.content ?? '', 'Message-ID'))[0] ??
    extractMessageIds(field(msg.text, 'Message-ID'))[0];
  const action = field(report, 'Action');
  // Hard = permanent 5.x.x status (or "failed" action / a classic daemon bounce without codes).
  const hard = status ? status.startsWith('5') : action ? /failed/i.test(action) : true;
  return {
    hard,
    ...(status ? { status } : {}),
    ...(recipient ? { recipient } : {}),
    ...(diagnostic ? { diagnostic } : {}),
    ...(originalMessageId ? { originalMessageId } : {}),
  };
}

const OOO_SUBJECT =
  /(out of (the )?office|automatic reply|auto(matic)?[- ]?reply|autoreply|abwesenheit|absence|on (annual )?leave|vacation|away from (the )?office|^ooo\b)/i;
const OOO_BODY =
  /(out of (the )?office|i am (currently )?(away|on (annual )?leave|on vacation|travell?ing)|limited access to (my )?email|will (be )?(back|return)|returning on|back in the office)/i;

export interface AutoReplyInfo {
  isAuto: boolean;
  isOutOfOffice: boolean;
  returnDate?: Date;
}

/** Auto-replies: RFC 3834 `Auto-Submitted`, vendor headers, and common out-of-office wording. */
export function detectAutoReply(msg: InboundMessage, receivedAt = msg.date): AutoReplyInfo {
  const h = msg.headers;
  const autoSubmitted = h['auto-submitted'] && !/^no\b/i.test(h['auto-submitted']);
  const vendor =
    Boolean(h['x-autoreply'] || h['x-autorespond'] || h['x-autoresponse']) ||
    /auto[_-]?reply/i.test(h['precedence'] ?? '') ||
    /^(oof|autoreply)/i.test(h['x-auto-response-suppress'] ?? '');
  const oooWords = OOO_SUBJECT.test(msg.subject) || OOO_BODY.test(msg.text.slice(0, 1500));
  const isAuto = Boolean(autoSubmitted || vendor || OOO_SUBJECT.test(msg.subject));
  const isOutOfOffice = (isAuto && oooWords) || OOO_SUBJECT.test(msg.subject);
  const returnDate = isOutOfOffice ? parseReturnDate(msg.text, receivedAt) : undefined;
  return { isAuto, isOutOfOffice, ...(returnDate ? { returnDate } : {}) };
}

/** "I'll be back on Monday 14 October" → that date (must be in the future, within 120 days). */
export function parseReturnDate(text: string, ref: Date): Date | undefined {
  const sentence =
    /(back|return(ing)?|until|resume|reachable again|in the office)[^.\n]{0,80}/i.exec(text)?.[0];
  if (!sentence) return undefined;
  const parsed = chrono.parseDate(sentence, ref, { forwardDate: true });
  if (!parsed) return undefined;
  const days = (parsed.getTime() - ref.getTime()) / 86_400_000;
  return days > 0 && days <= 120 ? parsed : undefined;
}
