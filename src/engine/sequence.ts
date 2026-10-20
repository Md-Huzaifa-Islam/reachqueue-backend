import type { Step } from '@prisma/client';

/**
 * Sequence planning. Steps are EMAIL or WAIT (N days); `Enrollment.currentStepOrder` always
 * points at the next EMAIL step, and `nextSendAt` already includes the waits before it.
 */
export interface Plan {
  order: number;
  stepId: string;
  at: Date;
}

const DAY = 86_400_000;

/** The next EMAIL step after `afterOrder` (-1 = start), with accumulated wait days from `base`. */
export function planNext(
  steps: Pick<Step, 'id' | 'order' | 'type' | 'waitDays'>[],
  afterOrder: number,
  base: Date,
): Plan | null {
  const sorted = [...steps].sort((a, b) => a.order - b.order);
  let wait = 0;
  for (const s of sorted) {
    if (s.order <= afterOrder) continue;
    if (s.type === 'WAIT') {
      wait += Math.max(0, s.waitDays);
      continue;
    }
    return { order: s.order, stepId: s.id, at: new Date(base.getTime() + wait * DAY) };
  }
  return null;
}

export function emailSteps<T extends Pick<Step, 'type' | 'order'>>(steps: T[]): T[] {
  return steps.filter((s) => s.type === 'EMAIL').sort((a, b) => a.order - b.order);
}
