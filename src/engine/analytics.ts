import { Prisma } from '@prisma/client';

import { db } from '../lib/db.js';
import { now } from '../lib/clock.js';
import { LABELS } from '../shared/labels.js';
import { dailyLimitFor } from './mailboxes.js';

export interface FunnelStats {
  sent: number;
  delivered: number;
  bounced: number;
  opened: number;
  clicked: number;
  replied: number;
  positive: number;
  unsubscribed: number;
  openRate: number;
  clickRate: number;
  replyRate: number;
  positiveReplyRate: number;
  bounceRate: number;
}

type Row = {
  key: string | null;
  sent: bigint;
  bounced: bigint;
  opened: bigint;
  clicked: bigint;
  replied: bigint;
  positive: bigint;
  unsubscribed: bigint;
};

const rate = (n: number, d: number) => (d > 0 ? Math.round((n / d) * 10_000) / 10_000 : 0);

function toStats(r: Partial<Row> | undefined): FunnelStats {
  const n = (v: bigint | undefined) => Number(v ?? 0);
  const sent = n(r?.sent);
  const bounced = n(r?.bounced);
  const delivered = Math.max(0, sent - bounced);
  const s = {
    sent,
    bounced,
    delivered,
    opened: n(r?.opened),
    clicked: n(r?.clicked),
    replied: n(r?.replied),
    positive: n(r?.positive),
    unsubscribed: n(r?.unsubscribed),
  };
  return {
    ...s,
    openRate: rate(s.opened, delivered),
    clickRate: rate(s.clicked, delivered),
    replyRate: rate(s.replied, delivered),
    positiveReplyRate: rate(s.positive, delivered),
    bounceRate: rate(bounced, sent),
  };
}

/**
 * Per-attempt flags, then grouped. "Sent" = accepted by the server or bounced (a 5xx rejection
 * was still a send attempt to that address); replies count only human (non-auto) answers, and
 * "positive" uses the human-corrected label when there is one.
 */
const FLAGS = (where: Prisma.Sql) => Prisma.sql`
  WITH att AS (
    SELECT a.id, a."variantId", a."stepId", a.status, a."sentAt", a."reservedAt", s."campaignId",
      EXISTS (SELECT 1 FROM "Event" e WHERE e."sendAttemptId" = a.id AND e.type = 'OPEN') AS opened,
      EXISTS (SELECT 1 FROM "Event" e WHERE e."sendAttemptId" = a.id AND e.type = 'CLICK') AS clicked,
      EXISTS (SELECT 1 FROM "Event" e WHERE e."sendAttemptId" = a.id AND e.type = 'BOUNCE' AND (e.meta->>'soft') IS NULL) AS bounced,
      EXISTS (SELECT 1 FROM "Event" e WHERE e."sendAttemptId" = a.id AND e.type = 'UNSUBSCRIBE') AS unsubscribed,
      EXISTS (SELECT 1 FROM "Reply" r WHERE r."sendAttemptId" = a.id AND NOT r."isAuto") AS replied,
      EXISTS (SELECT 1 FROM "Reply" r WHERE r."sendAttemptId" = a.id AND NOT r."isAuto"
              AND COALESCE(r."correctedLabel", r.label) IN ('INTERESTED', 'MEETING_REQUEST')) AS positive
    FROM "SendAttempt" a JOIN "Step" s ON s.id = a."stepId"
    WHERE ${where}
  )`;

const AGG = Prisma.sql`
  count(*) FILTER (WHERE status = 'SENT' OR bounced) AS sent,
  count(*) FILTER (WHERE bounced) AS bounced,
  count(*) FILTER (WHERE opened) AS opened,
  count(*) FILTER (WHERE clicked) AS clicked,
  count(*) FILTER (WHERE replied) AS replied,
  count(*) FILTER (WHERE positive) AS positive,
  count(*) FILTER (WHERE unsubscribed) AS unsubscribed`;

export async function campaignAnalytics(campaignId: string, days = 30) {
  const campaign = await db().campaign.findUniqueOrThrow({
    where: { id: campaignId },
    include: { steps: { include: { variants: true }, orderBy: { order: 'asc' } } },
  });
  const where = Prisma.sql`s."campaignId" = ${campaignId}::uuid`;
  const [totals] = await db().$queryRaw<Row[]>`${FLAGS(where)} SELECT NULL AS key, ${AGG} FROM att`;
  const byVariant = await db().$queryRaw<
    Row[]
  >`${FLAGS(where)} SELECT "variantId"::text AS key, ${AGG} FROM att GROUP BY "variantId"`;
  const byStep = await db().$queryRaw<
    Row[]
  >`${FLAGS(where)} SELECT "stepId"::text AS key, ${AGG} FROM att GROUP BY "stepId"`;
  const since = new Date(now().getTime() - days * 86_400_000);
  const daily = await db().$queryRaw<(Row & { day: string })[]>`
    ${FLAGS(Prisma.sql`${where} AND COALESCE(a."sentAt", a."reservedAt") >= ${since}`)}
    SELECT to_char(date_trunc('day', COALESCE("sentAt", "reservedAt")), 'YYYY-MM-DD') AS day, NULL AS key, ${AGG}
    FROM att GROUP BY 1 ORDER BY 1`;
  const enrollment = await db().enrollment.groupBy({
    by: ['status'],
    where: { campaignId },
    _count: { _all: true },
  });
  const labels = await db().$queryRaw<{ label: string; n: bigint }[]>`
    SELECT COALESCE(r."correctedLabel", r.label)::text AS label, count(*) AS n
    FROM "Reply" r JOIN "Enrollment" e ON e.id = r."enrollmentId"
    WHERE e."campaignId" = ${campaignId}::uuid AND r.label IS NOT NULL
    GROUP BY 1`;
  const vIndex = new Map(byVariant.map((r) => [r.key, r]));
  const sIndex = new Map(byStep.map((r) => [r.key, r]));
  return {
    totals: toStats(totals),
    enrollments: Object.fromEntries(enrollment.map((e) => [e.status, e._count._all])),
    steps: campaign.steps
      .filter((s) => s.type === 'EMAIL')
      .map((s) => ({
        stepId: s.id,
        order: s.order,
        stats: toStats(sIndex.get(s.id)),
        variants: s.variants.map((v) => ({
          variantId: v.id,
          label: v.label,
          subject: v.subject,
          weight: v.weight,
          stats: toStats(vIndex.get(v.id)),
        })),
      })),
    daily: fillDays(daily, days).map((d) => ({ day: d.day, ...toStats(d.row) })),
    labels: Object.fromEntries(labels.map((l) => [l.label, Number(l.n)])),
  };
}

function fillDays<T extends { day: string }>(
  rows: T[],
  days: number,
): { day: string; row: T | undefined }[] {
  const byDay = new Map(rows.map((r) => [r.day, r]));
  const out: { day: string; row: T | undefined }[] = [];
  const end = now();
  for (let i = days - 1; i >= 0; i--) {
    const day = new Date(end.getTime() - i * 86_400_000).toISOString().slice(0, 10);
    out.push({ day, row: byDay.get(day) });
  }
  return out;
}

export async function overviewAnalytics(days = 30) {
  const since = new Date(now().getTime() - days * 86_400_000);
  const [totals] = await db().$queryRaw<
    Row[]
  >`${FLAGS(Prisma.sql`TRUE`)} SELECT NULL AS key, ${AGG} FROM att`;
  const daily = await db().$queryRaw<(Row & { day: string })[]>`
    ${FLAGS(Prisma.sql`COALESCE(a."sentAt", a."reservedAt") >= ${since}`)}
    SELECT to_char(date_trunc('day', COALESCE("sentAt", "reservedAt")), 'YYYY-MM-DD') AS day, NULL AS key, ${AGG}
    FROM att GROUP BY 1 ORDER BY 1`;
  const byCampaign = await db().$queryRaw<
    Row[]
  >`${FLAGS(Prisma.sql`TRUE`)} SELECT "campaignId"::text AS key, ${AGG} FROM att GROUP BY "campaignId"`;
  const campaigns = await db().campaign.findMany({
    orderBy: { createdAt: 'asc' },
    select: { id: true, name: true, status: true },
  });
  const cIndex = new Map(byCampaign.map((r) => [r.key, r]));
  return {
    totals: toStats(totals),
    daily: fillDays(daily, days).map((d) => ({ day: d.day, ...toStats(d.row) })),
    campaigns: campaigns.map((c) => ({ ...c, stats: toStats(cIndex.get(c.id)) })),
    labels: await labelDistribution(),
    accuracy: await classificationAccuracy(),
  };
}

export async function labelDistribution() {
  const rows = await db().$queryRaw<{ label: string; n: bigint }[]>`
    SELECT COALESCE("correctedLabel", label)::text AS label, count(*) AS n FROM "Reply" WHERE label IS NOT NULL GROUP BY 1`;
  const map = Object.fromEntries(rows.map((r) => [r.label, Number(r.n)]));
  return LABELS.map((l) => ({ label: l, count: map[l] ?? 0 }));
}

/**
 * Accuracy against human review: every reply a person re-labelled or confirmed (PATCH
 * /replies/:id) counts; agreement = the model's label equals the human's.
 */
export async function classificationAccuracy() {
  const reviewed = await db().reply.findMany({
    where: { correctedLabel: { not: null }, label: { not: null } },
    select: { label: true, correctedLabel: true, classifiedBy: true },
  });
  const total = await db().reply.count({ where: { label: { not: null } } });
  const agree = reviewed.filter((r) => r.label === r.correctedLabel).length;
  const perLabel = LABELS.map((l) => {
    const truth = reviewed.filter((r) => r.correctedLabel === l);
    const predicted = reviewed.filter((r) => r.label === l);
    const tp = truth.filter((r) => r.label === l).length;
    return {
      label: l,
      reviewed: truth.length,
      precision: rate(tp, predicted.length),
      recall: rate(tp, truth.length),
    };
  });
  const confusion = reviewed
    .filter((r) => r.label !== r.correctedLabel)
    .reduce<Record<string, number>>((acc, r) => {
      const k = `${r.label}→${r.correctedLabel}`;
      acc[k] = (acc[k] ?? 0) + 1;
      return acc;
    }, {});
  return {
    classified: total,
    reviewed: reviewed.length,
    agreed: agree,
    accuracy: rate(agree, reviewed.length),
    perLabel,
    corrections: Object.entries(confusion)
      .map(([pair, count]) => ({ pair, count }))
      .sort((a, b) => b.count - a.count),
  };
}

export async function mailboxHealth() {
  const mailboxes = await db().mailbox.findMany({ orderBy: { email: 'asc' } });
  const since = new Date(now().getTime() - 7 * 86_400_000);
  const week = await db().sendAttempt.groupBy({
    by: ['mailboxId'],
    where: { status: 'SENT', sentAt: { gte: since } },
    _count: { _all: true },
  });
  const weekBy = new Map(week.map((w) => [w.mailboxId, w._count._all]));
  const replies = await db().reply.groupBy({
    by: ['mailboxId'],
    where: { isAuto: false, receivedAt: { gte: since } },
    _count: { _all: true },
  });
  const repliesBy = new Map(replies.map((r) => [r.mailboxId, r._count._all]));
  const out = [];
  for (const m of mailboxes) {
    const { date, limit } = dailyLimitFor(m);
    const counter = await db().dailyMailboxCounter.findUnique({
      where: { mailboxId_date: { mailboxId: m.id, date } },
    });
    out.push({
      id: m.id,
      email: m.email,
      provider: m.provider,
      status: m.status,
      pausedReason: m.pausedReason,
      sentToday: counter?.sent ?? 0,
      limitToday: limit,
      dailyLimit: m.dailyLimit,
      warmingUp: m.rampDays > 0 && limit < m.dailyLimit,
      sent7d: weekBy.get(m.id) ?? 0,
      replies7d: repliesBy.get(m.id) ?? 0,
      sentTotal: m.sentTotal,
      bouncedTotal: m.bouncedTotal,
      bounceRate: m.bounceRate,
      consecutiveFailures: m.consecutiveFailures,
      lastError: m.lastError,
      lastErrorAt: m.lastErrorAt,
    });
  }
  return out;
}

/** Sends per minute over the last N minutes (the /ops chart). */
export async function sendRate(minutes = 60) {
  const since = new Date(now().getTime() - minutes * 60_000);
  const rows = await db().$queryRaw<{ minute: Date; n: bigint }[]>`
    SELECT date_trunc('minute', "sentAt") AS minute, count(*) AS n FROM "SendAttempt"
    WHERE status = 'SENT' AND "sentAt" >= ${since} GROUP BY 1 ORDER BY 1`;
  const by = new Map(rows.map((r) => [r.minute.toISOString(), Number(r.n)]));
  const out: { minute: string; sent: number }[] = [];
  const start = Math.floor(since.getTime() / 60_000) * 60_000;
  for (let t = start + 60_000; t <= now().getTime(); t += 60_000) {
    const k = new Date(t).toISOString();
    out.push({ minute: k, sent: by.get(k) ?? 0 });
  }
  return out;
}
