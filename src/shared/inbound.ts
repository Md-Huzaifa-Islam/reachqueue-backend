/**
 * A received email, normalised the same way for IMAP and the mock mailbox: both hand raw
 * RFC 822 source to mailparser (see providers/inbox), so bounce, auto-reply and thread matching
 * run on identical input in tests, the demo and production.
 */
export interface InboundMessage {
  /** Provider cursor (IMAP UID or mock sequence). */
  uid: string;
  messageId: string;
  fromEmail: string;
  fromName?: string;
  to: string[];
  subject: string;
  text: string;
  date: Date;
  inReplyTo?: string;
  references: string[];
  /** Lower-cased header name → value (first occurrence, flattened to text). */
  headers: Record<string, string>;
  /** Non-body MIME parts (DSN reports, attached original headers). */
  parts: { contentType: string; content: string }[];
}
