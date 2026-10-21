import type { Campaign, Contact, Mailbox, Step, Variant } from '@prisma/client';

import { config } from '../config.js';
import { parseSettings } from '../shared/campaign-settings.js';
import { ensureHtml, htmlToText, rewriteLinks } from '../shared/html.js';
import { seededRandom, weightedPick } from '../shared/rng.js';
import { contactContext, render } from '../shared/template.js';
import { signToken } from '../shared/tokens.js';

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
  headers: Record<string, string>;
  missing: string[];
}

/** A/B: weighted, but deterministic per enrollment + step (retries pick the same variant). */
export function pickVariant<V extends Pick<Variant, 'id' | 'weight'>>(
  variants: V[],
  enrollmentId: string,
  stepId: string,
): V {
  const sorted = [...variants].sort((a, b) => a.id.localeCompare(b.id));
  return weightedPick(sorted, seededRandom(`${enrollmentId}:${stepId}:variant`));
}

export const trackingUrls = (sendAttemptId: string) => {
  const base = config().PUBLIC_API_URL.replace(/\/$/, '');
  const secret = config().TRACKING_SECRET;
  return {
    open: `${base}/t/o/${signToken({ k: 'o', s: sendAttemptId }, secret)}.gif`,
    click: (url: string) =>
      `${base}/t/c/${signToken({ k: 'c', s: sendAttemptId, u: url }, secret)}`,
    unsubscribe: `${base}/u/${signToken({ k: 'u', s: sendAttemptId }, secret)}`,
  };
};

/**
 * Renders one step for one contact: variables + spintax (seeded), signature, unsubscribe link
 * (footer unless the body uses `{{unsubscribeUrl}}`), click-tracking redirects, open pixel and
 * the `List-Unsubscribe` / one-click headers. Same-thread steps reuse the first subject.
 */
export function renderEmail(input: {
  campaign: Pick<Campaign, 'settings'>;
  step: Pick<Step, 'id' | 'sameThread'>;
  variant: Pick<Variant, 'subject' | 'body'>;
  enrollmentId: string;
  contact: Pick<
    Contact,
    'email' | 'firstName' | 'lastName' | 'company' | 'domain' | 'title' | 'vars'
  >;
  mailbox: Pick<Mailbox, 'fromName' | 'email' | 'signature'>;
  sendAttemptId: string;
  threadSubject?: string | null;
  tracking?: boolean;
  markMissing?: boolean;
}): RenderedEmail {
  const settings = parseSettings(input.campaign.settings);
  const urls = trackingUrls(input.sendAttemptId);
  const ctx = contactContext(input.contact, input.mailbox, { unsubscribeUrl: urls.unsubscribe });
  const seed = `${input.enrollmentId}:${input.step.id}`;

  const sameThread = input.step.sameThread && input.threadSubject;
  const subjectR = sameThread
    ? null
    : render(input.variant.subject, ctx, {
        seed: `${seed}:subject`,
        markMissing: input.markMissing ?? false,
      });
  const subject = sameThread
    ? /^re:/i.test(input.threadSubject!)
      ? input.threadSubject!
      : `Re: ${input.threadSubject}`
    : subjectR!.output.replace(/\s+/g, ' ').trim();

  const bodyR = render(input.variant.body, ctx, {
    seed: `${seed}:body`,
    html: true,
    markMissing: input.markMissing ?? false,
  });
  let html = ensureHtml(bodyR.output);
  const sig = input.mailbox.signature.trim();
  if (sig) {
    const sigR = render(sig, ctx, { seed: `${seed}:sig`, html: true });
    html += `<div class="signature">${ensureHtml(sigR.output)}</div>`;
  }
  if (!/\{\{\s*unsubscribeUrl/.test(input.variant.body)) {
    html += `<p style="font-size:12px;color:#888">Not interested? <a href="${urls.unsubscribe}">Unsubscribe</a>.</p>`;
  }
  const track = input.tracking !== false;
  if (track && settings.trackClicks) html = rewriteLinks(html, urls.click, [urls.unsubscribe]);
  const text = htmlToText(html);
  if (track && settings.trackOpens) {
    html += `<img src="${urls.open}" width="1" height="1" alt="" style="display:none">`;
  }
  return {
    subject,
    html,
    text,
    headers: {
      'List-Unsubscribe': `<${urls.unsubscribe}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
    missing: [...new Set([...(subjectR?.missing ?? []), ...bodyR.missing])],
  };
}

/** Message-IDs are generated before sending so a retry can check whether it went out. */
export function messageIdFor(sendAttemptId: string, mailboxEmail: string): string {
  const domain = mailboxEmail.split('@')[1] ?? 'reachqueue.local';
  return `<rq.${sendAttemptId}@${domain}>`;
}
