import { config } from '../config.js';
import { QUEUES, queue } from './queues.js';

/** Repeatable jobs: scheduler tick (1 min), poll dispatch (10 s), reply simulator tick (15 s). */
export async function upsertSchedulers(
  which: ('scheduler' | 'inbox' | 'simulator')[] = ['scheduler', 'inbox', 'simulator'],
) {
  const c = config();
  if (which.includes('scheduler')) {
    await queue('schedule').upsertJobScheduler(
      'scheduler-tick',
      { every: c.SCHEDULER_INTERVAL_MS },
      { name: 'tick' },
    );
  }
  if (which.includes('inbox')) {
    await queue('inbox').upsertJobScheduler(
      'poll-dispatch',
      { every: 10_000 },
      { name: 'dispatch' },
    );
  }
  if (which.includes('simulator')) {
    if (c.REPLY_SIMULATOR) {
      await queue('simulator').upsertJobScheduler(
        'simulator-tick',
        { every: c.REPLY_SIM_INTERVAL_MS },
        { name: 'tick' },
      );
    } else {
      await queue('simulator').removeJobScheduler('simulator-tick');
    }
  }
}

/** Pauses every queue (workers stop taking jobs) — used while the seed rewrites the data. */
export async function pauseAll() {
  await Promise.all(QUEUES.map((n) => queue(n).pause()));
}

/** Drops every job (including repeatable ones) and resumes; schedulers must be re-created after. */
export async function resetQueues() {
  for (const n of QUEUES) {
    await queue(n).obliterate({ force: true });
  }
}

export async function resumeAll() {
  await Promise.all(QUEUES.map((n) => queue(n).resume()));
}
