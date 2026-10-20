import { Settings } from 'luxon';

/**
 * The application clock. Production uses real time; tests and the seed move it to replay
 * days of sending through the real pipeline (Luxon's `DateTime.now()` follows it too).
 */
let override: (() => Date) | undefined;

export function now(): Date {
  return override ? override() : new Date();
}

export function setClock(fn: (() => Date) | undefined): void {
  override = fn;
  Settings.now = fn ? () => fn().getTime() : () => Date.now();
}

/** A manually advanced clock for tests and the seed. */
export function manualClock(start: Date) {
  let t = start.getTime();
  setClock(() => new Date(t));
  return {
    now: () => new Date(t),
    set: (d: Date) => {
      t = d.getTime();
    },
    advance: (ms: number) => {
      t += ms;
    },
    restore: () => setClock(undefined),
  };
}
