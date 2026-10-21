import type { Mailbox } from '@prisma/client';

import { config } from '../config.js';
import { db } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { now } from '../lib/clock.js';
import { redis } from '../lib/redis.js';
import { parseSettings } from '../shared/campaign-settings.js';
import { isOpen, nextOpenAll, startOfNextDay, type SendWindow } from '../shared/window.js';
import { dailyLimitFor, mailboxWindow } from './mailboxes.js';
import { enqueue, jobId } from './queues.js';
import { planNext } from './sequence.js';

/** A queued send whose job vanished (e.g. Redis flushed) is released after this long. */
const STALE_QUEUE_MS = 15 * 60_000;

export interface TickResult {
  enqueued: number;
  rescheduled: number;
  resumed: number;
  completedCampaigns: number;
}

interface Slot {
  mailbox: Mailbox;
  window: SendWindow;
  /** Left today: limit − sent − already queued. */
  remaining: number;
  /** Today's cap is really used up (not just reserved by in-flight sends). */
  capFull: boolean;
  /** Left in this tick (keeps the queue only slightly ahead of the throttle). */
  budget: number;
}

/**
 * Runs every minute (spec §4.4). For each active campaign: due enrollments (`nextSendAt <= now`,
 * not already queued) get a mailbox — the sticky one for follow-ups, otherwise round-robin over
 * healthy mailboxes with an open window and capacity left — and a `send` job with
 * jobId = `${enrollmentId}-${stepId}`, so a duplicate enqueue is a no-op. Capacity counts sends
 * already queued, and the sender re-checks everything atomically before sending.
 */
export async function schedulerTick(): Promise<TickResult> {
  const lockKey = 'rq:lock:scheduler';
  const ok = await redis().set(lockKey, process.pid.toString(), 'PX', 55_000, 'NX');
  if (!ok) return { enqueued: 0, rescheduled: 0, resumed: 0, completedCampaigns: 0 };
  try {
    return await tick();
  } finally {
    await redis().del(lockKey);
  }
}

async function tick(): Promise<TickResult> {
  const t = now();
  const cfg = config();
  const result: TickResult = { enqueued: 0, rescheduled: 0, resumed: 0, completedCampaigns: 0 };

  // Out-of-office pauses whose return date has passed.
  const resumed = await db().enrollment.updateMany({
    where: { status: 'PAUSED', stopReason: 'OUT_OF_OFFICE', pausedUntil: { lte: t } },
    data: { status: 'ACTIVE', stopReason: null, pausedUntil: null, nextSendAt: t },
  });
  result.resumed = resumed.count;
  await db().enrollment.updateMany({
    where: { queuedAt: { lt: new Date(t.getTime() - STALE_QUEUE_MS) } },
    data: { queuedAt: null, queuedMailboxId: null },
  });

  const campaigns = await db().campaign.findMany({
    where: { status: 'ACTIVE' },
    include: { mailboxes: { include: { mailbox: true } }, steps: true },
    orderBy: { createdAt: 'asc' },
  });
  if (!campaigns.length) return result;

  // Capacity per mailbox, shared by every campaign in this tick.
  const slots = new Map<string, Slot>();
  const pending = await db().enrollment.groupBy({
    by: ['queuedMailboxId'],
    where: { queuedAt: { not: null } },
    _count: { _all: true },
  });
  const pendingBy = new Map(pending.map((p) => [p.queuedMailboxId, p._count._all]));
  const slotFor = async (m: Mailbox): Promise<Slot> => {
    let s = slots.get(m.id);
    if (!s) {
      const { date, limit } = dailyLimitFor(m, t);
      const counter = await db().dailyMailboxCounter.findUnique({
        where: { mailboxId_date: { mailboxId: m.id, date } },
      });
      const remaining = Math.max(0, limit - (counter?.sent ?? 0) - (pendingBy.get(m.id) ?? 0));
      const perTick =
        m.minDelaySec > 0
          ? Math.ceil(cfg.SCHEDULER_INTERVAL_MS / (m.minDelaySec * 1000)) + 1
          : remaining;
      s = {
        mailbox: m,
        window: mailboxWindow(m),
        remaining,
        capFull: (counter?.sent ?? 0) >= limit,
        budget: Math.min(remaining, perTick),
      };
      slots.set(m.id, s);
    }
    return s;
  };

  for (const campaign of campaigns) {
    const settings = parseSettings(campaign.settings);
    const campaignWindow: SendWindow = { ...settings.schedule, timezone: campaign.scheduleTz };
    const pool = campaign.mailboxes
      .map((cm) => cm.mailbox)
      .sort((a, b) => a.email.localeCompare(b.email));

    const due = await db().enrollment.findMany({
      where: { campaignId: campaign.id, status: 'ACTIVE', nextSendAt: { lte: t }, queuedAt: null },
      orderBy: { nextSendAt: 'asc' },
      take: cfg.SCHEDULER_BATCH,
      include: { mailbox: true },
    });
    if (!due.length) continue;

    if (!isOpen(t, campaignWindow)) {
      // Follow-ups also wait for their sticky mailbox's window.
      const groups = new Map<string, { at: Date | null; ids: string[] }>();
      for (const e of due) {
        const at = nextOpenAll(
          t,
          e.mailbox ? [campaignWindow, mailboxWindow(e.mailbox)] : [campaignWindow],
        );
        const key = at?.toISOString() ?? 'null';
        const g = groups.get(key) ?? { at, ids: [] };
        g.ids.push(e.id);
        groups.set(key, g);
      }
      for (const g of groups.values()) {
        const r = await db().enrollment.updateMany({
          where: { id: { in: g.ids } },
          data: { nextSendAt: g.at },
        });
        result.rescheduled += r.count;
      }
      continue;
    }

    let rr = Number(await redis().incr(`rq:rr:${campaign.id}`));
    const jobs: { enrollmentId: string; stepId: string; mailboxId: string }[] = [];
    const reschedule = new Map<string, string[]>(); // ISO date (or "null") → enrollment ids
    const later = (id: string, at: Date | null) => {
      const key = at ? at.toISOString() : 'null';
      reschedule.set(key, [...(reschedule.get(key) ?? []), id]);
    };

    for (const e of due) {
      const step = campaign.steps.find((s) => s.order === e.currentStepOrder && s.type === 'EMAIL');
      if (!step) {
        // The sequence was edited under this enrollment: move to the next email step, or finish.
        const next = planNext(campaign.steps, e.currentStepOrder - 1, t);
        await db().enrollment.update({
          where: { id: e.id },
          data: next
            ? { currentStepOrder: next.order, nextSendAt: next.at }
            : { status: 'COMPLETED', stopReason: 'SEQUENCE_FINISHED', nextSendAt: null },
        });
        continue;
      }

      let chosen: Slot | undefined;
      if (e.mailbox) {
        // Thread consistency: follow-ups only ever go out from the mailbox that sent step 1.
        const s = await slotFor(e.mailbox);
        if (s.mailbox.status !== 'ACTIVE') continue; // waits for the mailbox to be resumed
        if (!isOpen(t, s.window)) {
          later(e.id, nextOpenAll(t, [s.window, campaignWindow]));
          continue;
        }
        if (s.remaining <= 0) {
          // In-flight sends may still end without sending; only a used-up cap means tomorrow.
          if (!s.capFull) continue;
          later(
            e.id,
            nextOpenAll(startOfNextDay(t, s.mailbox.timezone), [s.window, campaignWindow]),
          );
          continue;
        }
        if (s.budget <= 0) continue; // next tick
        chosen = s;
      } else {
        const candidates: Slot[] = [];
        for (const m of pool) {
          if (m.status !== 'ACTIVE') continue;
          const s = await slotFor(m);
          if (isOpen(t, s.window) && s.budget > 0) candidates.push(s);
        }
        if (!candidates.length) {
          // Only tick budgets exhausted → next tick. Otherwise wait for the earliest opening.
          const active = await Promise.all(pool.filter((m) => m.status === 'ACTIVE').map(slotFor));
          if (active.some((s) => isOpen(t, s.window) && !s.capFull)) continue;
          const openings = active
            .map((s) =>
              nextOpenAll(!s.capFull ? t : startOfNextDay(t, s.mailbox.timezone), [
                s.window,
                campaignWindow,
              ]),
            )
            .filter((d): d is Date => d !== null)
            .sort((a, b) => a.getTime() - b.getTime());
          if (active.length) later(e.id, openings[0] ?? null);
          continue;
        }
        chosen = candidates[rr++ % candidates.length]!;
      }
      chosen.budget -= 1;
      chosen.remaining -= 1;
      jobs.push({ enrollmentId: e.id, stepId: step.id, mailboxId: chosen.mailbox.id });
    }

    for (const [key, ids] of reschedule) {
      const r = await db().enrollment.updateMany({
        where: { id: { in: ids } },
        data: { nextSendAt: key === 'null' ? null : new Date(key) },
      });
      result.rescheduled += r.count;
    }
    await redis().set(`rq:rr:${campaign.id}`, String(rr));

    // Mark as queued (capacity accounting), then enqueue with dedupe ids.
    const byMailbox = new Map<string, string[]>();
    for (const j of jobs)
      byMailbox.set(j.mailboxId, [...(byMailbox.get(j.mailboxId) ?? []), j.enrollmentId]);
    for (const [mailboxId, ids] of byMailbox) {
      await db().enrollment.updateMany({
        where: { id: { in: ids } },
        data: { queuedAt: t, queuedMailboxId: mailboxId },
      });
    }
    for (let i = 0; i < jobs.length; i += 500) {
      await Promise.all(
        jobs
          .slice(i, i + 500)
          .map((j) =>
            enqueue('send', 'send', { ...j }, { jobId: jobId(j.enrollmentId, j.stepId) }),
          ),
      );
    }
    result.enqueued += jobs.length;
  }

  // Campaigns with nothing left to send are completed.
  for (const campaign of campaigns) {
    const open = await db().enrollment.count({
      where: { campaignId: campaign.id, status: { in: ['ACTIVE', 'PAUSED'] } },
    });
    const total = await db().enrollment.count({ where: { campaignId: campaign.id } });
    if (total > 0 && open === 0) {
      await db().campaign.update({
        where: { id: campaign.id },
        data: { status: 'COMPLETED', completedAt: t },
      });
      result.completedCampaigns += 1;
    }
  }
  if (result.enqueued || result.rescheduled || result.resumed)
    logger.info(result, 'scheduler tick');
  return result;
}
