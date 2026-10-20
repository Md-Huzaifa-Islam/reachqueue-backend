import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { enrollList, launchCampaign } from '../src/engine/campaigns.js';
import { queue, setEnqueueSink } from '../src/engine/queues.js';
import { schedulerTick } from '../src/engine/scheduler.js';
import { db } from '../src/lib/db.js';
import { makeCampaign, makeContacts, makeMailbox, resetAll } from './helpers.js';

const root = path.resolve(import.meta.dirname, '..');

/** A real sender worker process (the same entrypoint compose runs), optionally crash-prone. */
function startSender(chaos: number): ChildProcess {
  return spawn(path.join(root, 'node_modules/.bin/tsx'), ['src/workers/main.ts', 'sender'], {
    cwd: root,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      LOG_LEVEL: 'silent',
      SERVICE_NAME: 'crash-test-sender',
      CHAOS_KILL_AFTER_SEND_RATE: String(chaos),
      SEND_LEASE_SECONDS: '2',
      WORKER_LOCK_MS: '2000',
      WORKER_STALLED_INTERVAL_MS: '1000',
      SENDER_CONCURRENCY: '4',
    },
    stdio: 'ignore',
  });
}

describe('crash safety with real worker processes', () => {
  beforeAll(() => setEnqueueSink(undefined)); // real BullMQ queues
  afterAll(async () => {
    await queue('send').obliterate({ force: true });
  });

  it('SIGKILLing senders between "sent" and "recorded" never duplicates an email', async () => {
    await resetAll();
    await queue('send').obliterate({ force: true });
    const mbs = await Promise.all([0, 1].map(() => makeMailbox({ dailyLimit: 500 })));
    const { list } = await makeContacts(80);
    const c = await makeCampaign({
      mailboxIds: mbs.map((m) => m.id),
      steps: [{ type: 'EMAIL', variants: [{ subject: 'Hi {{firstName|there}}', body: 'Hello' }] }],
    });
    await enrollList(c.id, list.id);
    await launchCampaign(c.id);
    expect((await schedulerTick()).enqueued).toBe(80);

    // Crash-prone senders: each one dies (SIGKILL) after ~1 in 6 sends, mid-batch.
    let kills = 0;
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline && kills < 6) {
      const child = startSender(0.15);
      const code = await new Promise<string | null>((resolve) => {
        const timer = setTimeout(() => {
          child.kill('SIGTERM');
        }, 15_000);
        child.on('exit', (code, signal) => {
          clearTimeout(timer);
          // tsx runs the worker in a child process, so a SIGKILL surfaces as exit code 137.
          resolve(signal === 'SIGKILL' || code === 137 ? 'SIGKILL' : signal);
        });
      });
      if (code === 'SIGKILL') kills++;
      if ((await db().sendAttempt.count({ where: { status: 'SENT' } })) >= 80) break;
    }
    expect(kills).toBeGreaterThanOrEqual(3);

    // A healthy sender finishes the batch, recovering the crashed reservations.
    const healthy = startSender(0);
    try {
      while (Date.now() < deadline + 60_000) {
        const sent = await db().sendAttempt.count({ where: { status: 'SENT' } });
        if (sent >= 80) break;
        await new Promise((r) => setTimeout(r, 500));
      }
    } finally {
      healthy.kill('SIGTERM');
      await new Promise((r) => healthy.on('exit', r));
    }

    expect(await db().sendAttempt.count({ where: { status: 'SENT' } })).toBe(80);
    expect(await db().sendAttempt.count()).toBe(80); // unique (enrollment, step)
    expect(await db().mockEmail.count({ where: { direction: 'OUTBOUND' } })).toBe(80);
    const dupes = await db().$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM (SELECT "to" FROM "MockEmail" WHERE direction = 'OUTBOUND' GROUP BY 1 HAVING count(*) > 1) d`;
    expect(Number(dupes[0]!.n)).toBe(0);
    console.log(
      `crash test: ${kills} sender processes SIGKILLed mid-batch, 80/80 sent, 0 duplicates`,
    );
  }, 200_000);
});
