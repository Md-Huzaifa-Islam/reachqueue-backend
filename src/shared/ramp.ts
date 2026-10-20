/**
 * Warmup-lite: the daily limit grows linearly from `rampStart` to `rampTarget` over `rampDays`
 * days (day 0 = the ramp's first day), never above the mailbox's `dailyLimit`.
 */
export interface RampSettings {
  dailyLimit: number;
  rampStart: number | null;
  rampTarget: number | null;
  rampDays: number;
  rampStartedAt: Date | null;
}

export function effectiveDailyLimit(m: RampSettings, today: string): number {
  if (m.rampDays <= 0 || m.rampStart === null || m.rampTarget === null || !m.rampStartedAt) {
    return m.dailyLimit;
  }
  const startDay = m.rampStartedAt.toISOString().slice(0, 10);
  const day = Math.max(
    0,
    Math.round(
      (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${startDay}T00:00:00Z`)) / 86_400_000,
    ),
  );
  const progress = Math.min(day / m.rampDays, 1);
  const limit = Math.round(m.rampStart + (m.rampTarget - m.rampStart) * progress);
  return Math.max(0, Math.min(limit, m.dailyLimit));
}
