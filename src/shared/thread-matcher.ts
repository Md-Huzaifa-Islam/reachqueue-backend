import type { InboundMessage } from './inbound.js';

/**
 * Matches a received email to the email we sent. Primary: `In-Reply-To`, then `References`
 * (newest first) against stored Message-IDs. Fallback, for clients that drop those headers:
 * the sender's address plus the normalised subject of an email we sent to that address.
 */
export function extractMessageIds(header: string | undefined | null): string[] {
  if (!header) return [];
  return [...header.matchAll(/<([^<>\s]+)>/g)].map((m) => `<${m[1]}>`);
}

const PREFIX =
  /^\s*((re|fwd?|aw|wg|sv|vs|antw|tr|rif|ref)\s*(\[\d+\])?\s*:\s*|\[[^\]]{1,20}\]\s*)/i;

export function normalizeSubject(subject: string): string {
  let s = subject;
  for (let i = 0; i < 20; i++) {
    const next = s.replace(PREFIX, '');
    if (next === s) break;
    s = next;
  }
  return s.replace(/\s+/g, ' ').trim().toLowerCase();
}

export interface MatchLookup<T> {
  /** Sent emails with any of these Message-IDs. */
  byMessageIds(ids: string[]): Promise<(T & { messageId: string })[]>;
  /** Sent emails to this address, newest first, with their subjects. */
  sentTo(email: string): Promise<(T & { subject: string })[]>;
}

export type MatchResult<T> = { match: T; matchedBy: 'HEADER' | 'FALLBACK' } | null;

export async function matchReply<T>(
  msg: Pick<InboundMessage, 'inReplyTo' | 'references' | 'fromEmail' | 'subject'>,
  lookup: MatchLookup<T>,
): Promise<MatchResult<T>> {
  const ids = [...extractMessageIds(msg.inReplyTo), ...[...msg.references].reverse()];
  const unique = [...new Set(ids)];
  if (unique.length) {
    const found = await lookup.byMessageIds(unique);
    // Respect header priority: In-Reply-To, then the newest reference.
    for (const id of unique) {
      const hit = found.find((f) => f.messageId === id);
      if (hit) return { match: hit, matchedBy: 'HEADER' };
    }
  }
  const subject = normalizeSubject(msg.subject);
  if (!subject) return null;
  const sent = await lookup.sentTo(msg.fromEmail);
  const hit = sent.find((s) => normalizeSubject(s.subject) === subject);
  return hit ? { match: hit, matchedBy: 'FALLBACK' } : null;
}
