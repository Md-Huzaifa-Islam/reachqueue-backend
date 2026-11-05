import { simpleParser, type AddressObject, type ParsedMail } from 'mailparser';

import { db } from '../lib/db.js';
import { decryptJson } from '../lib/crypto.js';
import { normalizeEmail } from '../shared/email.js';
import type { InboundMessage } from '../shared/inbound.js';
import { extractMessageIds } from '../shared/thread-matcher.js';
import { imapClient, type ImapCredentials, type TransportMailbox } from './mail-transport.js';

export interface FetchResult {
  messages: { uid: string; raw: string | Buffer }[];
  /** Cursor to store once these messages are processed. */
  cursor: string | null;
}

/** Reads new messages since a cursor. Both readers return raw RFC 822 source. */
export interface InboxReader {
  fetchSince(cursor: string | null, limit: number): Promise<FetchResult>;
}

/** Mock mailbox: inbound `MockEmail` rows (replies, bounces, auto-replies) in `seq` order. */
export class MockInboxReader implements InboxReader {
  constructor(private readonly mailboxId: string) {}

  async fetchSince(cursor: string | null, limit: number): Promise<FetchResult> {
    const after = cursor ? Number(cursor) : 0;
    const rows = await db().mockEmail.findMany({
      where: { mailboxId: this.mailboxId, direction: 'INBOUND', seq: { gt: after } },
      orderBy: { seq: 'asc' },
      take: limit,
      select: { seq: true, raw: true },
    });
    return {
      messages: rows.filter((r) => r.raw).map((r) => ({ uid: String(r.seq), raw: r.raw! })),
      cursor: rows.length ? String(rows.at(-1)!.seq) : cursor,
    };
  }
}

/**
 * IMAP INBOX by UID. The cursor is `uidValidity:lastUid`; if UIDVALIDITY changes the mailbox was
 * rebuilt, so we restart from the last 7 days (replies are deduped by Message-ID anyway).
 */
export class ImapInboxReader implements InboxReader {
  constructor(private readonly creds: ImapCredentials) {}

  async fetchSince(cursor: string | null, limit: number): Promise<FetchResult> {
    const client = await imapClient(this.creds);
    await client.connect();
    try {
      const lock = await client.getMailboxLock('INBOX');
      try {
        const box = client.mailbox;
        const validity = box && typeof box === 'object' ? String(box.uidValidity) : '0';
        const [v, last] = (cursor ?? '').split(':');
        let range: string;
        if (cursor && v === validity) {
          range = `${Number(last) + 1}:*`;
        } else {
          const since = new Date(Date.now() - 7 * 86_400_000);
          const uids = await client.search({ since }, { uid: true });
          if (!Array.isArray(uids) || uids.length === 0) {
            return {
              messages: [],
              cursor: `${validity}:${box && typeof box === 'object' ? Number(box.uidNext) - 1 : 0}`,
            };
          }
          range = `${Math.min(...uids)}:*`;
        }
        const messages: FetchResult['messages'] = [];
        let maxUid = Number(last ?? 0);
        for await (const msg of client.fetch(range, { uid: true, source: true }, { uid: true })) {
          // "N:*" always returns the newest message even when N is beyond it.
          if (cursor && v === validity && msg.uid <= Number(last)) continue;
          if (msg.source) messages.push({ uid: String(msg.uid), raw: msg.source });
          maxUid = Math.max(maxUid, msg.uid);
          if (messages.length >= limit) break;
        }
        return { messages, cursor: `${validity}:${maxUid}` };
      } finally {
        lock.release();
      }
    } finally {
      await client.logout().catch(() => undefined);
    }
  }
}

export function inboxReaderFor(m: TransportMailbox): InboxReader {
  if (m.provider === 'MOCK') return new MockInboxReader(m.id);
  if (!m.imapEnc) throw new Error('IMAP credentials are missing');
  return new ImapInboxReader(decryptJson<ImapCredentials>(m.imapEnc));
}

const firstAddress = (a: AddressObject | AddressObject[] | undefined) =>
  (Array.isArray(a) ? a[0] : a)?.value[0];

function headerText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(headerText).join(', ');
  if (typeof value === 'object') {
    const v = value as { value?: unknown; text?: string; params?: Record<string, string> };
    if (typeof v.text === 'string') return v.text;
    if (typeof v.value === 'string') {
      const params = Object.entries(v.params ?? {})
        .map(([k, p]) => `; ${k}=${p}`)
        .join('');
      return `${v.value}${params}`;
    }
  }
  return String(value as string);
}

/** Raw RFC 822 → InboundMessage (shared by the IMAP and mock readers). */
export async function parseRaw(raw: string | Buffer, uid: string): Promise<InboundMessage> {
  const parsed: ParsedMail = await simpleParser(raw, {
    skipImageLinks: true,
    skipTextToHtml: true,
  });
  const headers: Record<string, string> = {};
  for (const [k, v] of parsed.headers) {
    if (!(k in headers)) headers[k.toLowerCase()] = headerText(v);
  }
  const from = firstAddress(parsed.from);
  const to = (Array.isArray(parsed.to) ? parsed.to : parsed.to ? [parsed.to] : [])
    .flatMap((a) => a.value)
    .map((a) => normalizeEmail(a.address ?? ''))
    .filter(Boolean);
  const refs = Array.isArray(parsed.references)
    ? parsed.references.join(' ')
    : (parsed.references ?? '');
  const parts = parsed.attachments
    .filter((a) =>
      /^(message\/delivery-status|text\/rfc822-headers|message\/rfc822)/i.test(a.contentType),
    )
    .map((a) => ({ contentType: a.contentType, content: a.content.toString('utf8') }));
  const text = parsed.text ?? (parsed.html ? String(parsed.html).replace(/<[^>]+>/g, ' ') : '');
  return {
    uid,
    messageId: parsed.messageId ?? `<no-id-${uid}@reachqueue.local>`,
    fromEmail: normalizeEmail(from?.address ?? ''),
    ...(from?.name ? { fromName: from.name } : {}),
    to,
    subject: parsed.subject ?? '',
    text: text.trim(),
    date: parsed.date ?? new Date(),
    ...(parsed.inReplyTo
      ? { inReplyTo: extractMessageIds(parsed.inReplyTo)[0] ?? parsed.inReplyTo }
      : {}),
    references: extractMessageIds(refs),
    headers,
    parts,
  };
}
