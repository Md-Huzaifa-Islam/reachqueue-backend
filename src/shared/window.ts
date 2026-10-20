import { DateTime } from 'luxon';

/**
 * Sending windows: ISO weekdays (1 = Monday … 7 = Sunday) plus local "HH:MM" start (inclusive)
 * and end (exclusive) in an IANA timezone. A send is allowed only when the mailbox's window
 * and the campaign's schedule are both open.
 */
export interface SendWindow {
  days: number[];
  start: string;
  end: string;
  timezone: string;
}

const minutes = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
};

export function isOpen(at: Date, w: SendWindow): boolean {
  const local = DateTime.fromJSDate(at, { zone: w.timezone });
  if (!w.days.includes(local.weekday)) return false;
  const m = local.hour * 60 + local.minute;
  const start = minutes(w.start);
  const end = minutes(w.end);
  // end <= start means the window runs past midnight (e.g. 22:00–02:00) or all day (00:00–00:00).
  if (end <= start) return m >= start || m < end || end === start;
  return m >= start && m < end;
}

/** The first instant ≥ `from` when the window is open, or null if it never opens (no days). */
export function nextOpen(from: Date, w: SendWindow): Date | null {
  if (w.days.length === 0) return null;
  if (isOpen(from, w)) return from;
  const local = DateTime.fromJSDate(from, { zone: w.timezone });
  const [sh, sm] = w.start.split(':').map(Number);
  for (let d = 0; d <= 8; d++) {
    const candidate = local
      .plus({ days: d })
      .set({ hour: sh ?? 0, minute: sm ?? 0, second: 0, millisecond: 0 });
    // DST gaps: Luxon shifts non-existent local times forward, which is still a valid opening.
    if (candidate.toMillis() >= from.getTime() && isOpen(candidate.toJSDate(), w)) {
      return candidate.toJSDate();
    }
  }
  return null;
}

/** First instant ≥ `from` when every window is open at once. */
export function nextOpenAll(from: Date, windows: SendWindow[]): Date | null {
  let t: Date | null = from;
  for (let i = 0; i < 32 && t; i++) {
    let moved = false;
    for (const w of windows) {
      const n = nextOpen(t, w);
      if (!n) return null;
      if (n.getTime() !== t.getTime()) {
        t = n;
        moved = true;
      }
    }
    if (!moved) return t;
  }
  return null;
}

/** Mailbox-local calendar date (YYYY-MM-DD) used for daily caps. */
export function localDate(at: Date, timezone: string): string {
  return DateTime.fromJSDate(at, { zone: timezone }).toISODate()!;
}

/** Start of the next local day (when a full daily cap frees up). */
export function startOfNextDay(at: Date, timezone: string): Date {
  return DateTime.fromJSDate(at, { zone: timezone }).plus({ days: 1 }).startOf('day').toJSDate();
}
