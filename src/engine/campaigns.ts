import { db } from '../lib/db.js';
import { now } from '../lib/clock.js';
import { contactContext, render } from '../shared/template.js';
import { emailSteps, planNext } from './sequence.js';
import { pickVariant, renderEmail } from './render.js';

export class CampaignError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export interface LaunchIssue {
  kind:
    | 'NO_STEPS'
    | 'NO_VARIANTS'
    | 'EMPTY_CONTENT'
    | 'NO_MAILBOXES'
    | 'NO_CONTACTS'
    | 'MISSING_VARIABLES';
  message: string;
  stepOrder?: number;
  variantId?: string;
  variable?: string;
  contacts?: number;
  sample?: string[];
}

/**
 * Everything that blocks launch. Every email step × variant is rendered for every enrolled
 * contact, so a `{{variable}}` that some contact can't fill (and that has no fallback) is caught.
 */
export async function launchIssues(campaignId: string): Promise<LaunchIssue[]> {
  const c = await db().campaign.findUniqueOrThrow({
    where: { id: campaignId },
    include: { steps: { include: { variants: true } }, mailboxes: { include: { mailbox: true } } },
  });
  const issues: LaunchIssue[] = [];
  const steps = emailSteps(c.steps);
  if (!steps.length) issues.push({ kind: 'NO_STEPS', message: 'Add at least one email step.' });
  for (const s of steps) {
    if (!s.variants.length) {
      issues.push({
        kind: 'NO_VARIANTS',
        stepOrder: s.order,
        message: `Step ${s.order + 1} has no email variant.`,
      });
    }
    for (const v of s.variants) {
      const needsSubject = !(s.sameThread && s !== steps[0]);
      if (!v.body.replace(/<[^>]+>/g, '').trim() || (needsSubject && !v.subject.trim())) {
        issues.push({
          kind: 'EMPTY_CONTENT',
          stepOrder: s.order,
          variantId: v.id,
          message: `Step ${s.order + 1} variant ${v.label} needs a subject and a body.`,
        });
      }
    }
  }
  if (!c.mailboxes.length)
    issues.push({ kind: 'NO_MAILBOXES', message: 'Choose at least one sending mailbox.' });
  const enrollments = await db().enrollment.findMany({
    where: { campaignId, status: 'ACTIVE' },
    select: { contact: true },
  });
  if (!enrollments.length) issues.push({ kind: 'NO_CONTACTS', message: 'Enroll a contact list.' });

  const sender = c.mailboxes[0]?.mailbox ?? { fromName: 'Sender', email: 'sender@example.com' };
  const missing = new Map<
    string,
    { stepOrder: number; variantId: string; variable: string; emails: string[] }
  >();
  for (const { contact } of enrollments) {
    const ctx = contactContext(contact, sender, { unsubscribeUrl: 'https://u' });
    for (const s of steps) {
      for (const v of s.variants) {
        for (const tpl of [v.subject, v.body]) {
          for (const name of render(tpl, ctx, { seed: 'check' }).missing) {
            const key = `${v.id}:${name}`;
            const m = missing.get(key) ?? {
              stepOrder: s.order,
              variantId: v.id,
              variable: name,
              emails: [],
            };
            if (!m.emails.includes(contact.email)) m.emails.push(contact.email);
            missing.set(key, m);
          }
        }
      }
    }
  }
  for (const m of missing.values()) {
    issues.push({
      kind: 'MISSING_VARIABLES',
      stepOrder: m.stepOrder,
      variantId: m.variantId,
      variable: m.variable,
      contacts: m.emails.length,
      sample: m.emails.slice(0, 5),
      message: `{{${m.variable}}} is empty for ${m.emails.length} contact(s) in step ${m.stepOrder + 1}. Add a fallback like {{${m.variable}|…}} or fill the field.`,
    });
  }
  return issues;
}

export async function launchCampaign(campaignId: string): Promise<{ scheduled: number }> {
  const c = await db().campaign.findUniqueOrThrow({
    where: { id: campaignId },
    include: { steps: true },
  });
  if (c.status !== 'DRAFT')
    throw new CampaignError(
      'INVALID_STATE',
      `Only draft campaigns can be launched (this one is ${c.status}).`,
    );
  const issues = await launchIssues(campaignId);
  if (issues.length)
    throw new CampaignError('LAUNCH_BLOCKED', 'Fix these issues before launching.', issues);
  const t = now();
  const first = planNext(c.steps, -1, t)!;
  return db().$transaction(async (tx) => {
    const r = await tx.enrollment.updateMany({
      where: { campaignId, status: 'ACTIVE' },
      data: { currentStepOrder: first.order, nextSendAt: first.at },
    });
    await tx.campaign.update({
      where: { id: campaignId },
      data: { status: 'ACTIVE', launchedAt: t },
    });
    return { scheduled: r.count };
  });
}

export async function pauseCampaign(campaignId: string) {
  const c = await db().campaign.findUniqueOrThrow({ where: { id: campaignId } });
  if (c.status !== 'ACTIVE')
    throw new CampaignError('INVALID_STATE', 'Only active campaigns can be paused.');
  // Queued jobs see the PAUSED status in the sender and skip.
  await db().campaign.update({ where: { id: campaignId }, data: { status: 'PAUSED' } });
}

export async function resumeCampaign(campaignId: string) {
  const c = await db().campaign.findUniqueOrThrow({ where: { id: campaignId } });
  if (c.status !== 'PAUSED')
    throw new CampaignError('INVALID_STATE', 'Only paused campaigns can be resumed.');
  await db().$transaction([
    db().campaign.update({ where: { id: campaignId }, data: { status: 'ACTIVE' } }),
    // Anything that became due while paused goes out now (subject to windows and caps).
    db().enrollment.updateMany({
      where: { campaignId, status: 'ACTIVE', nextSendAt: { lt: now() } },
      data: { nextSendAt: now(), queuedAt: null, queuedMailboxId: null },
    }),
  ]);
}

/**
 * Enrolls every member of a list that isn't suppressed or already in the campaign. In an active
 * campaign new enrollments are due immediately; in a draft they wait for launch.
 */
export async function enrollList(campaignId: string, listId: string) {
  const c = await db().campaign.findUniqueOrThrow({
    where: { id: campaignId },
    include: { steps: true },
  });
  if (c.status === 'COMPLETED')
    throw new CampaignError('INVALID_STATE', 'Completed campaigns cannot take new contacts.');
  const members = await db().contactListMember.findMany({
    where: { listId },
    select: { contact: { select: { id: true, email: true, status: true } } },
  });
  const suppressed = new Set(
    (
      await db().suppression.findMany({
        where: { email: { in: members.map((m) => m.contact.email) } },
        select: { email: true },
      })
    ).map((s) => s.email),
  );
  const eligible = members.filter(
    (m) => m.contact.status === 'ACTIVE' && !suppressed.has(m.contact.email),
  );
  const first = planNext(c.steps, -1, now());
  const live = c.status === 'ACTIVE' || c.status === 'PAUSED';
  const r = await db().enrollment.createMany({
    data: eligible.map((m) => ({
      campaignId,
      contactId: m.contact.id,
      createdAt: now(),
      currentStepOrder: first?.order ?? 0,
      nextSendAt: live ? (first?.at ?? null) : null,
    })),
    skipDuplicates: true,
  });
  return {
    enrolled: r.count,
    skippedSuppressed: members.length - eligible.length,
    alreadyEnrolled: eligible.length - r.count,
  };
}

/** Rendered preview of every email step for one contact, with missing variables listed. */
export async function previewCampaign(campaignId: string, contactId?: string) {
  const c = await db().campaign.findUniqueOrThrow({
    where: { id: campaignId },
    include: { steps: { include: { variants: true } }, mailboxes: { include: { mailbox: true } } },
  });
  const contact = contactId
    ? await db().contact.findUniqueOrThrow({ where: { id: contactId } })
    : ((
        await db().enrollment.findFirst({
          where: { campaignId },
          include: { contact: true },
          orderBy: { createdAt: 'asc' },
        })
      )?.contact ?? (await db().contact.findFirst({ orderBy: { createdAt: 'asc' } })));
  if (!contact) throw new CampaignError('NO_CONTACT', 'Add a contact to preview this campaign.');
  const mailbox = c.mailboxes[0]?.mailbox ?? {
    fromName: 'Your Name',
    email: 'you@example.com',
    signature: '',
  };
  const enrollmentId = `preview-${contact.id}`;
  let threadSubject: string | null = null;
  const steps = emailSteps(c.steps).map((s) => {
    const chosen = s.variants.length ? pickVariant(s.variants, enrollmentId, s.id) : null;
    const variants = s.variants.map((v) => {
      const r = renderEmail({
        campaign: c,
        step: s,
        variant: v,
        enrollmentId,
        contact,
        mailbox,
        sendAttemptId: 'preview',
        threadSubject,
        tracking: false,
        markMissing: true,
      });
      return {
        variantId: v.id,
        label: v.label,
        subject: r.subject,
        html: r.html,
        missing: r.missing,
      };
    });
    const pick = variants.find((v) => v.variantId === chosen?.id);
    if (!threadSubject && pick) threadSubject = pick.subject;
    return {
      stepId: s.id,
      order: s.order,
      sameThread: s.sameThread,
      chosenVariantId: chosen?.id ?? null,
      variants,
    };
  });
  return {
    contact: {
      id: contact.id,
      email: contact.email,
      firstName: contact.firstName,
      lastName: contact.lastName,
      company: contact.company,
    },
    from: { name: mailbox.fromName, email: mailbox.email },
    steps,
  };
}
