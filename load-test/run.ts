/**
 * `pnpm loadtest` → docs/throughput-report.md
 *
 * Runs the real, built worker processes against an isolated database (`reachqueue_loadtest`)
 * and Redis db 2 on the compose Postgres/Redis:
 *   A. paced: 20 mock mailboxes at human-like 5–7 s gaps for N minutes (sustained sends/hour,
 *      minimum gap per mailbox, reply → classified latency with the simulator running);
 *   B. caps under crashes: 20 mailboxes capped at 500/day, 12,000 enrollments, no throttle,
 *      3 senders, one of which SIGKILLs itself between "sent" and "recorded" and is restarted;
 *   C. tracking: 2,000 open-pixel requests against the real API process.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const base = new URL(
  process.env.DATABASE_URL ?? 'postgresql://reachqueue:reachqueue@localhost:5445/reachqueue',
);
const LOAD_DB = Object.assign(new URL(base), { pathname: '/reachqueue_loadtest' }).toString();
const redisBase = new URL(process.env.REDIS_URL ?? 'redis://localhost:6395');
const LOAD_REDIS = Object.assign(new URL(redisBase), { pathname: '/2' }).toString();
const PACED_MINUTES = Number(process.env.LOADTEST_PACED_MINUTES ?? 10);
const API_PORT = 4099;

Object.assign(process.env, {
  NODE_ENV: 'production',
  LOG_LEVEL: 'warn',
  DATABASE_URL: LOAD_DB,
  REDIS_URL: LOAD_REDIS,
  QUEUE_PREFIX: 'rqload',
  JWT_SECRET: process.env.JWT_SECRET ?? 'loadtest-secret-loadtest-secret-0123456789',
  CREDENTIALS_KEY: process.env.CREDENTIALS_KEY ?? Buffer.alloc(32, 3).toString('base64'),
  TRACKING_SECRET: process.env.TRACKING_SECRET ?? 'loadtest-tracking-secret-0123456789abcdef',
  PUBLIC_API_URL: `http://127.0.0.1:${API_PORT}`,
  LLM_PROVIDER: 'mock',
  CRM_PROVIDER: 'mock',
  MX_PROVIDER: 'mock',
});

const { db, closeDb } = await import('../src/lib/db.js');
const { redis, closeRedis } = await import('../src/lib/redis.js');
const { enrollList, launchCampaign } = await import('../src/engine/campaigns.js');
const { closeQueues, queue, QUEUES } = await import('../src/engine/queues.js');
const { PrismaClient } = await import('@prisma/client');
const { domainOf } = await import('../src/shared/email.js');
const { trackingUrls } = await import('../src/engine/render.js');

const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TABLES = [
  'Event',
  'ManualReply',
  'Reply',
  'SendAttempt',
  'Enrollment',
  'Variant',
  'Step',
  'CampaignMailbox',
  'Campaign',
  'ContactListMember',
  'ImportJob',
  'ContactList',
  'Contact',
  'Suppression',
  'MockEmail',
  'DailyMailboxCounter',
  'Mailbox',
  'Delivery',
  'Notification',
  'Setting',
  'User',
];

// ------------------------------------------------------------------ setup

async function createDatabase() {
  const admin = new PrismaClient({
    datasourceUrl: Object.assign(new URL(LOAD_DB), { pathname: '/postgres' }).toString(),
  });
  await admin.$executeRawUnsafe('DROP DATABASE IF EXISTS "reachqueue_loadtest" WITH (FORCE)');
  await admin.$executeRawUnsafe('CREATE DATABASE "reachqueue_loadtest"');
  await admin.$disconnect();
  execFileSync(path.join(root, 'node_modules/.bin/prisma'), ['migrate', 'deploy'], {
    cwd: root,
    env: process.env,
    stdio: 'pipe',
  });
}

async function resetData() {
  await db().$executeRawUnsafe(
    `TRUNCATE ${TABLES.map((t) => `"${t}"`).join(', ')} RESTART IDENTITY CASCADE`,
  );
  for (const q of QUEUES) await queue(q).obliterate({ force: true });
  await redis().flushdb();
}

async function buildScenario(opts: {
  mailboxes: number;
  dailyLimit: number;
  minDelaySec: number;
  maxDelaySec: number;
  contacts: number;
}) {
  const mailboxIds: string[] = [];
  for (let i = 0; i < opts.mailboxes; i++) {
    const m = await db().mailbox.create({
      data: {
        email: `sender${String(i + 1).padStart(2, '0')}@load.example.com`,
        fromName: `Sender ${i + 1}`,
        provider: 'MOCK',
        dailyLimit: opts.dailyLimit,
        minDelaySec: opts.minDelaySec,
        maxDelaySec: opts.maxDelaySec,
        windowDays: [1, 2, 3, 4, 5, 6, 7],
        windowStart: '00:00',
        windowEnd: '00:00',
        timezone: 'UTC',
      },
    });
    mailboxIds.push(m.id);
  }
  const list = await db().contactList.create({ data: { name: 'Load test' } });
  for (let i = 0; i < opts.contacts; i += 2000) {
    const rows = Array.from({ length: Math.min(2000, opts.contacts - i) }, (_, k) => {
      const email = `lead${i + k}@company${(i + k) % 997}.test`;
      return {
        email,
        domain: domainOf(email),
        firstName: `Lead${i + k}`,
        company: `Company ${(i + k) % 997}`,
      };
    });
    await db().contact.createMany({ data: rows });
  }
  const contacts = await db().contact.findMany({ select: { id: true } });
  for (let i = 0; i < contacts.length; i += 5000) {
    await db().contactListMember.createMany({
      data: contacts.slice(i, i + 5000).map((c) => ({ listId: list.id, contactId: c.id })),
    });
  }
  const campaign = await db().campaign.create({
    data: {
      name: 'Load test',
      settings: { schedule: { days: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '00:00' } },
      mailboxes: { create: mailboxIds.map((mailboxId) => ({ mailboxId })) },
      steps: {
        create: [
          {
            order: 0,
            type: 'EMAIL',
            variants: {
              create: [
                {
                  label: 'A',
                  subject: '{Quick|Short} question, {{firstName|there}}',
                  body: '<p>Hi {{firstName|there}}, see <a href="https://example.com/x">this</a>.</p>',
                  weight: 100,
                },
              ],
            },
          },
        ],
      },
    },
  });
  await enrollList(campaign.id, list.id);
  await launchCampaign(campaign.id);
  return { mailboxIds, campaignId: campaign.id };
}

// ------------------------------------------------------------------ processes

interface Proc {
  role: string;
  child: ChildProcess;
  kills: number;
  recovered: number;
  stopping: boolean;
}

function spawnWorker(roles: string, env: Record<string, string>, supervise = false): Proc {
  const p: Proc = {
    role: roles,
    child: undefined as never,
    kills: 0,
    recovered: 0,
    stopping: false,
  };
  const start = () => {
    p.child = spawn(process.execPath, ['dist/workers/main.js', roles], {
      cwd: root,
      env: { ...process.env, LOG_LEVEL: 'info', SERVICE_NAME: `load-${roles}`, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    p.child.stdout!.on('data', (b: Buffer) => {
      p.recovered += (b.toString().match(/recovered a send/g) ?? []).length;
    });
    p.child.on('exit', (code, signal) => {
      if (p.stopping) return;
      if (signal === 'SIGKILL' || code === 137) {
        p.kills++;
        // Like Docker's restart policy, bring the crashed sender back.
        if (supervise) setTimeout(start, 500);
      }
    });
  };
  start();
  return p;
}

async function stopAll(procs: Proc[]) {
  for (const p of procs) {
    p.stopping = true;
    p.child.kill('SIGTERM');
  }
  await Promise.all(
    procs.map((p) =>
      p.child.exitCode === null && p.child.signalCode === null
        ? new Promise((r) => p.child.on('exit', r))
        : null,
    ),
  );
}

// ------------------------------------------------------------------ measurements

const sentCount = () => db().sendAttempt.count({ where: { status: 'SENT' } });

async function duplicates() {
  const rows = await db().$queryRaw<{ n: bigint }[]>`
    SELECT count(*) AS n FROM (SELECT "to" FROM "MockEmail" WHERE direction = 'OUTBOUND' GROUP BY 1 HAVING count(*) > 1) d`;
  return Number(rows[0]!.n);
}

async function perMailboxDay() {
  return db().$queryRaw<
    { email: string; date: string; sent: bigint; counter: number; cap: number }[]
  >`
    SELECT m.email, a."counterDate" AS date, count(*) AS sent, c.sent AS counter, m."dailyLimit" AS cap
    FROM "SendAttempt" a JOIN "Mailbox" m ON m.id = a."mailboxId"
    LEFT JOIN "DailyMailboxCounter" c ON c."mailboxId" = a."mailboxId" AND c.date = a."counterDate"
    WHERE a.status = 'SENT' GROUP BY 1, 2, 4, 5 ORDER BY 1, 2`;
}

async function gaps() {
  const rows = await db().$queryRaw<{ min_gap: number; avg_gap: number; n: bigint }[]>`
    SELECT min(gap) AS min_gap, avg(gap) AS avg_gap, count(*) AS n FROM (
      SELECT extract(epoch FROM "reservedAt" - lag("reservedAt") OVER (PARTITION BY "mailboxId" ORDER BY "reservedAt")) AS gap
      FROM "SendAttempt" WHERE status = 'SENT') g WHERE gap IS NOT NULL`;
  return { min: Number(rows[0]!.min_gap), avg: Number(rows[0]!.avg_gap), n: Number(rows[0]!.n) };
}

const pct = (sorted: number[], p: number) =>
  sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;

// ------------------------------------------------------------------ phase A

async function phaseA() {
  log(`Phase A: 20 mailboxes, 5–7 s gaps, ${PACED_MINUTES} min, reply pipeline running`);
  await resetData();
  await buildScenario({
    mailboxes: 20,
    dailyLimit: 2000,
    minDelaySec: 5,
    maxDelaySec: 7,
    contacts: 12_000,
  });
  const env = {
    SCHEDULER_INTERVAL_MS: '60000',
    SENDER_CONCURRENCY: '20',
    SENDER_GLOBAL_CONCURRENCY: '40',
    REPLY_SIM_MIN_DELAY_S: '5',
    REPLY_SIM_MAX_DELAY_S: '20',
  };
  const procs = [
    spawnWorker('scheduler', env),
    spawnWorker('sender', env),
    spawnWorker('sender', env),
    spawnWorker('inbox-poller', env),
    spawnWorker('classifier', env),
    spawnWorker('webhooks', env),
    spawnWorker('reply-simulator', env),
  ];
  const started = Date.now();
  const series: number[] = [];
  let last = 0;
  while (Date.now() - started < PACED_MINUTES * 60_000) {
    await sleep(60_000);
    const s = await sentCount();
    series.push(s - last);
    last = s;
    log(`  minute ${series.length}: ${series.at(-1)} sent (total ${s})`);
  }
  await stopAll(procs);
  const total = await sentCount();
  // Steady state: skip the first minute (the scheduler's first tick and process start-up).
  const steady = series.slice(1);
  const steadyPerHour = Math.round((steady.reduce((a, b) => a + b, 0) / steady.length) * 60);
  const g = await gaps();
  const replies = await db().$queryRaw<{ latency: number }[]>`
    SELECT extract(epoch FROM r."classifiedAt" - m."createdAt") AS latency
    FROM "Reply" r JOIN "MockEmail" m ON m."messageId" = r."providerMessageId" AND m.direction = 'INBOUND'
    WHERE r."classifiedAt" IS NOT NULL`;
  const lat = replies.map((r) => Number(r.latency)).sort((a, b) => a - b);
  const matched = await db().reply.count({ where: { enrollmentId: { not: null } } });
  return {
    total,
    series,
    steadyPerHour,
    gaps: g,
    replies: lat.length,
    latency: { p50: pct(lat, 50), p95: pct(lat, 95), max: lat.at(-1) ?? 0 },
    matched,
    duplicates: await duplicates(),
  };
}

// ------------------------------------------------------------------ phase B

async function phaseB() {
  log('Phase B: 20 mailboxes capped at 500/day, 12,000 enrollments, 3 senders (one crash-prone)');
  await resetData();
  await buildScenario({
    mailboxes: 20,
    dailyLimit: 500,
    minDelaySec: 0,
    maxDelaySec: 0,
    contacts: 12_000,
  });
  const env = {
    SCHEDULER_INTERVAL_MS: '10000',
    SCHEDULER_BATCH: '2000',
    SENDER_CONCURRENCY: '10',
    SENDER_GLOBAL_CONCURRENCY: '30',
    SEND_LEASE_SECONDS: '10',
    WORKER_LOCK_MS: '5000',
    WORKER_STALLED_INTERVAL_MS: '2000',
    REPLY_SIMULATOR: 'false',
  };
  const procs = [
    spawnWorker('scheduler', env),
    spawnWorker('sender', env),
    spawnWorker('sender', env),
    spawnWorker('sender', { ...env, CHAOS_KILL_AFTER_SEND_RATE: '0.002' }, true),
  ];
  const started = Date.now();
  let lastProgress = Date.now();
  let last = -1;
  let firstSend = 0;
  let reached = 0;
  while (Date.now() - started < 15 * 60_000) {
    await sleep(2000);
    const s = await sentCount();
    if (s > 0 && !firstSend) firstSend = Date.now();
    if (s !== last) {
      last = s;
      lastProgress = Date.now();
      if (s >= 10_000 && !reached) reached = Date.now();
    }
    if (reached && Date.now() - reached > 30_000) break; // keep running 30 s past the cap
    if (Date.now() - lastProgress > 60_000) break;
  }
  const kills = procs.reduce((s, p) => s + p.kills, 0);
  const recovered = procs.reduce((s, p) => s + p.recovered, 0);
  await stopAll(procs);
  const total = await sentCount();
  const rows = await perMailboxDay();
  const seconds = ((reached || Date.now()) - firstSend) / 1000;
  const waiting = await db().enrollment.count({
    where: { status: 'ACTIVE', sendAttempts: { none: {} } },
  });
  const attempts = await db().sendAttempt.count();
  return {
    total,
    attempts,
    seconds: Math.round(seconds),
    perHour: Math.round((Math.min(total, 10_000) / seconds) * 3600),
    maxPerMailboxDay: Math.max(...rows.map((r) => Number(r.sent))),
    capViolations: rows.filter((r) => Number(r.sent) > r.cap || r.counter > r.cap).length,
    mailboxesAtCap: rows.filter((r) => Number(r.sent) === r.cap).length,
    waiting,
    kills,
    recovered,
    duplicates: await duplicates(),
  };
}

// ------------------------------------------------------------------ phase C

async function phaseC() {
  log('Phase C: tracking endpoint latency (2,000 open-pixel requests, 20 concurrent)');
  const api = spawn(process.execPath, ['dist/api/main.js'], {
    cwd: root,
    env: { ...process.env, PORT: String(API_PORT), LOG_LEVEL: 'warn' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 60; i++) {
    const ok = await fetch(`http://127.0.0.1:${API_PORT}/api/health`)
      .then((r) => r.ok)
      .catch(() => false);
    if (ok) break;
    await sleep(500);
  }
  const attempts = await db().sendAttempt.findMany({
    where: { status: 'SENT' },
    take: 2000,
    select: { id: true },
  });
  const urls = attempts.map((a) => trackingUrls(a.id).open);
  const lat: number[] = [];
  for (const u of urls.slice(0, 50)) await fetch(u); // warm-up
  let i = 0;
  await Promise.all(
    Array.from({ length: 20 }, async () => {
      while (i < urls.length) {
        const u = urls[i++]!;
        const t0 = performance.now();
        const r = await fetch(u);
        await r.arrayBuffer();
        lat.push(performance.now() - t0);
        if (r.status !== 200) throw new Error(`pixel ${r.status}`);
      }
    }),
  );
  const tampered = await fetch(urls[0]!.replace(/\.([\w-]{4})/, '.AAAA')).then((r) => r.status);
  api.kill('SIGTERM');
  const sorted = lat.sort((a, b) => a - b);
  const queued = await queue('tracking').getJobCounts('waiting', 'delayed', 'active', 'completed');
  return {
    requests: sorted.length,
    p50: pct(sorted, 50),
    p95: pct(sorted, 95),
    p99: pct(sorted, 99),
    max: sorted.at(-1) ?? 0,
    tampered,
    queued: Object.values(queued).reduce((x, y) => x + (y ?? 0), 0),
  };
}

// ------------------------------------------------------------------ main

log('Building…');
execFileSync('pnpm', ['build'], { cwd: root, stdio: 'ignore' });
await createDatabase();
const ONLY = (process.env.LOADTEST_ONLY ?? 'A,B,C').split(',');
const a = ONLY.includes('A') ? await phaseA() : null!;
log('A:', JSON.stringify(a));
const b = ONLY.includes('B') ? await phaseB() : null!;
log('B:', JSON.stringify(b));
const c = await phaseC();
log('C:', JSON.stringify(c));

const passA = a.steadyPerHour >= 10_000 && a.duplicates === 0 && a.gaps.min >= 5 - 0.05;
const passB =
  b.total === 10_000 &&
  b.capViolations === 0 &&
  b.mailboxesAtCap === 20 &&
  b.duplicates === 0 &&
  b.attempts === b.total;
const passC = c.p95 < 20 && c.tampered !== 200;
const f1 = (n: number) => n.toFixed(1);
const report = `# Throughput report

Generated by \`pnpm loadtest\` on ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC.
Machine: ${os.cpus().length} vCPU (${os.cpus()[0]?.model.trim()}), ${Math.round(os.totalmem() / 1e9)} GB RAM, Node ${process.version}; Postgres 16 and Redis 7 from the compose stack.
Everything runs as real processes from \`dist/\` (the same entrypoints as the Docker image), against an isolated
database (\`reachqueue_loadtest\`) and Redis db 2, with mock mailboxes.

**Verdict: ${passA && passB && passC ? 'PASS' : 'FAIL'}** — spec §8: 10,000 sends/hour across 20 mailboxes without breaking per-mailbox limits; zero duplicates under worker restarts; tracking under 20 ms.

## A. Sustained, human-paced sending — ${passA ? 'PASS' : 'FAIL'}

20 mock mailboxes, randomised gap 5–7 s between sends per mailbox (token bucket + gap in Redis), scheduler ticking every 60 s (spec), 2 sender processes, and the reply simulator → inbox poller → classifier pipeline running alongside.

| Metric | Result |
|---|---|
| Duration | ${PACED_MINUTES} min |
| Emails sent | ${a.total.toLocaleString('en')} |
| Sends per minute | ${a.series.join(', ')} |
| **Sustained rate (steady state, minute 2 onwards)** | **${a.steadyPerHour.toLocaleString('en')} sends/hour** (theoretical max at 5–7 s gaps: ≈ ${Math.round((20 * 3600) / 6).toLocaleString('en')}/h) |
| Minimum gap between two sends of one mailbox | ${f1(a.gaps.min)} s (average ${f1(a.gaps.avg)} s over ${a.gaps.n.toLocaleString('en')} pairs) |
| Replies detected and classified | ${a.replies} (matched to the email they answer: ${a.matched}) |
| Reply arrival → classified (p50 / p95 / max) | ${f1(a.latency.p50)} s / ${f1(a.latency.p95)} s / ${f1(a.latency.max)} s |
| Duplicate emails | ${a.duplicates} |

## B. Daily caps under worker crashes — ${passB ? 'PASS' : 'FAIL'}

20 mailboxes capped at 500/day, 12,000 enrollments (2,000 more than the caps allow), no throttle, scheduler every 10 s, 3 sender processes (concurrency 10 each, global limit 30). One sender SIGKILLs itself right after the transport accepted an email and before it is recorded (≈ 1 in 500 sends) and is restarted, like Docker's restart policy.

| Metric | Result |
|---|---|
| Emails sent | ${b.total.toLocaleString('en')} (send attempts: ${b.attempts.toLocaleString('en')}) |
| Time to reach the caps | ${b.seconds} s → **${b.perHour.toLocaleString('en')} sends/hour** capacity |
| Max sent by one mailbox in one day | ${b.maxPerMailboxDay} (cap 500); mailboxes exactly at cap: ${b.mailboxesAtCap}/20 |
| Cap violations | ${b.capViolations} |
| Enrollments waiting for tomorrow's capacity | ${b.waiting.toLocaleString('en')} |
| Sender processes killed mid-send | ${b.kills} |
| Crashed sends recovered without re-sending | ${b.recovered} |
| **Duplicate emails** | **${b.duplicates}** |

## C. Tracking endpoints — ${passC ? 'PASS' : 'FAIL'}

The real API process; 2,000 signed open-pixel requests, 20 concurrent, over HTTP on localhost. The endpoint verifies the HMAC and enqueues the event; the webhooks worker writes it.

| Metric | Result |
|---|---|
| Requests | ${c.requests.toLocaleString('en')} |
| Latency p50 / p95 / p99 / max | ${f1(c.p50)} ms / ${f1(c.p95)} ms / ${f1(c.p99)} ms / ${f1(c.max)} ms |
| Tampered token | HTTP ${c.tampered} (rejected) |
| Events enqueued | ${c.queued.toLocaleString('en')} |

## How to reproduce

\`\`\`bash
docker compose up -d postgres redis
pnpm loadtest            # LOADTEST_PACED_MINUTES=10 by default
\`\`\`
`;
writeFileSync(path.join(root, 'docs/throughput-report.md'), report);
log(`Report written: docs/throughput-report.md (${passA && passB && passC ? 'PASS' : 'FAIL'})`);
await Promise.allSettled([closeQueues(), closeRedis(), closeDb()]);
process.exit(passA && passB && passC ? 0 : 1);
