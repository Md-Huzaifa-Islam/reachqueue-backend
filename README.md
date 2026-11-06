# ReachQueue — Cold Email Sequence Engine

A lightweight SmartLead/Instantly-style engine: multi-step email sequences sent safely across many mailboxes, with throttling, reply detection, AI reply classification, auto-pausing, and hot leads pushed to the CRM. It focuses on the hard parts: **queues, rate limits, idempotency and reply handling.**

This repo is the API and the worker processes (Node.js, Fastify, BullMQ, Redis, PostgreSQL, Prisma). The web app is [`reachqueue-frontend`](https://github.com/Md-Huzaifa-Islam/reachqueue-frontend).

**Measured results** (details in [`docs/throughput-report.md`](docs/throughput-report.md)):

|                                                                                             |                                                                       |
| ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Sustained sending, 20 mailboxes with human-like 5–7 s gaps                                  | **11,556 sends/hour** (target 10,000), minimum gap per mailbox 5.02 s |
| Daily caps under worker crashes (20 × 500/day, 12,000 contacts, senders SIGKILLed mid-send) | **exactly 10,000 sent, every mailbox exactly at 500, 0 duplicates**   |
| Real sender processes SIGKILLed between "sent" and "recorded" (test suite)                  | **80/80 sent, 0 duplicates**                                          |
| Tracking endpoints (2,000 requests, 20 concurrent)                                          | p95 **9.8 ms** (target < 20 ms)                                       |
| Reply arrival → matched, sequence stopped, classified (mock mailbox)                        | p50 0.03 s, p95 0.06 s                                                |

![Unibox](https://raw.githubusercontent.com/Md-Huzaifa-Islam/reachqueue-frontend/main/docs/screenshots/unibox.png)

## Architecture

One Docker image runs as the API and as six worker processes, each in its own container:

```mermaid
flowchart LR
  web[Web app] --> api[API · Fastify<br/>REST · OpenAPI · Bull Board · /metrics]
  rcpt[Recipients] --> trk[Tracking · /t/o /t/c /u]
  api --> pg[(PostgreSQL)]
  api --> q[(Redis · BullMQ)]
  trk --> q
  sch[scheduler<br/>every minute] --> q
  q --> snd[sender ×N] --> mb[Mailboxes<br/>SMTP/IMAP or Mock]
  snd <--> tb[(Redis token buckets · Lua)]
  snd --> pg
  mb --> pol[inbox-poller] --> pg
  pol --> q --> cls[classifier] --> llm[LLM · OpenAI / Anthropic / Mock]
  cls --> q --> whk[webhooks] --> crm[CRM · HubSpot / webhook / Mock]
  sim[reply-simulator] -. replies .-> mb
```

| Process                    | Job                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **scheduler** (+ importer) | Every minute: finds enrollments whose `nextSendAt` has passed, checks sending windows and daily caps (counting sends already queued), picks a mailbox (round-robin; follow-ups stick to the mailbox that sent step 1) and enqueues a `send` job with `jobId = enrollmentId-stepId` so a duplicate enqueue is a no-op. Also resumes out-of-office pauses and runs CSV imports. |
| **sender**                 | Throttle (Redis token bucket + randomised gap) → reserve → send → commit. Transient (4xx) errors retry with exponential backoff, 5 attempts; permanent (5xx) errors bounce and suppress the contact everywhere.                                                                                                                                                               |
| **inbox-poller**           | Reads IMAP every 2 min (mock mailboxes every 30 s plus an instant nudge on arrival), detects bounces (RFC 3464 DSN) and auto-replies (`Auto-Submitted`, out-of-office wording, return dates), matches replies by `In-Reply-To`/`References` (fallback: sender + subject), stops the sequence (and the whole company if enabled).                                              |
| **classifier**             | LLM label + confidence + summary + suggested reply as strict JSON, validated with Zod, one repair retry, keyword fallback. Then the label's actions: CRM push, notification, hot lead, suppression, out-of-office pause.                                                                                                                                                      |
| **webhooks**               | CRM pushes (HubSpot upsert + note, or a signed webhook), notification webhooks, open/click events.                                                                                                                                                                                                                                                                            |
| **reply-simulator**        | Demo only: replies to ~8% of mock-sent emails across every label, bounces ~2%, sends a few out-of-office replies.                                                                                                                                                                                                                                                             |

More detail, including the send sequence diagram and the data model: [`docs/architecture.md`](docs/architecture.md).

## Exactly-once-ish sending

Email can't be sent "exactly once": the SMTP server can accept a message and the worker can die before writing that down. ReachQueue makes duplicates impossible and losses rare and visible:

1. **Reserve.** In one transaction the sender takes a slot of the mailbox's daily cap (`INSERT … ON CONFLICT DO UPDATE SET sent = sent + 1 WHERE sent < limit`, so concurrent senders can't exceed a cap) and inserts `SendAttempt(RESERVED)` with a **pre-generated Message-ID** and a **lease** (2 minutes, longer than any SMTP timeout). `unique(enrollmentId, stepId)` means a second reservation for the same step is impossible.
2. **Send** through the mailbox with that Message-ID.
3. **Commit.** Mark the attempt `SENT` and move the enrollment to its next step.

If a worker dies between 2 and 3, BullMQ redelivers the job. While the lease is held, the job waits (it might still be running elsewhere). After the lease expires, the retry asks the mailbox whether that Message-ID went out:

| Answer                                                                 | Action                                                            |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Delivered (mock: definitive; SMTP: found in the Sent folder over IMAP) | Record it as sent. **Nothing is sent again.**                     |
| Not delivered                                                          | Send with the same reservation.                                   |
| Can't tell (SMTP account without a Sent copy)                          | **Don't resend**: mark it failed ("outcome unknown") and move on. |

**The trade-off:** when the outcome is truly unknown, ReachQueue prefers losing one email over sending a duplicate. A duplicate cold email damages sender reputation and annoys the prospect; a skipped step is cheap and shows up in `/ops`. This is proven by tests that SIGKILL real sender processes mid-batch (`tests/crash.test.ts`, and phase B of the load test).

Other guarantees that rely on the database rather than on luck: replies are unique per `(mailbox, Message-ID)` so polling twice is harmless; CRM pushes are unique per reply; caps are counted per mailbox-local day.

## Run it

You need Docker. No API keys: mailboxes, the LLM and the CRM are mocks by default.

```bash
git clone https://github.com/Md-Huzaifa-Islam/reachqueue-backend.git
cd reachqueue-backend
docker compose up -d --build --wait     # postgres :5445, redis :6395, api :4050, 6 workers
pnpm seed                               # = docker compose exec api node dist/seed/seed.js (~1.5 min)
```

Then start the [web app](https://github.com/Md-Huzaifa-Islam/reachqueue-frontend) and open http://localhost:3050 (`admin@reachqueue.dev` / `Demo1234!`, or `member@reachqueue.dev`).

| URL                                |                                                                                                                     |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| http://localhost:4050/docs         | OpenAPI (Swagger UI)                                                                                                |
| http://localhost:4050/admin/queues | Bull Board (HTTP Basic: an admin account)                                                                           |
| http://localhost:4050/metrics      | Prometheus metrics: queue depth by state, sends by status, sends in the last minute, replies by label, HTTP latency |
| http://localhost:4050/api/ready    | Readiness (Postgres, Redis, providers)                                                                              |

**What the seed builds.** It replays 30 days of history **through the real pipeline** with a moved clock: CSV imports through the importer (with real rejected rows), then the scheduler, sender, reply simulator, inbox poller, classifier and webhooks code: 10 mock mailboxes, 2,000 contacts in 3 lists, a **completed** campaign with full stats, an **active** campaign that keeps sending in real time while the workers run, and a **draft** with A/B/C variants whose `{{city}}` variable blocks launch for 33 contacts. About 150 classified replies; a simulated rep reviewed most of them, so the accuracy stats are real (the keyword classifier agrees with human review on 89% of 111 reviewed replies at the time of writing). The bounce simulator also tripped the 5% auto-pause on a few mailboxes, which a simulated operator resumed.

### Local development

```bash
pnpm install
cp .env.example .env
docker compose up -d postgres redis
pnpm db:deploy && pnpm seed:local
pnpm dev                # API on :4050
pnpm dev:workers        # all worker roles in one process
```

## Tests

```bash
pnpm lint && pnpm typecheck
pnpm test        # 70 tests; needs the compose Postgres + Redis (uses database reachqueue_test and Redis db 1)
pnpm loadtest    # ~13 min, writes docs/throughput-report.md (keep the machine otherwise idle)
```

What the suite proves (spec §10):

- **Idempotency:** a crash after the transport accepted the email (in-process and with real SIGKILLed worker processes) never produces a duplicate `SENT` row or a duplicate email; unknown outcomes are not re-sent.
- **Rate limits:** 3 mailboxes capped at 50/day with 500 enrollments never exceed 50 per mailbox per day, across a whole simulated day and the next; mailbox windows and campaign schedules are respected (moved clock, including timezones and weekends).
- **Stop on reply:** a reply to step 1 means steps 2–3 are never sent; company-level stop works and skips free-mail domains.
- **Bounces:** a 5xx suppresses the contact across all campaigns; DSN reports from the inbox do the same; > 5% bounces (after 50 sends) pauses the mailbox, and resuming starts a fresh window.
- **Thread matching:** `In-Reply-To`, then `References`, then sender + normalised subject.
- **Classifier:** JSON repair, keyword fallback, provider errors retried; label actions fire (CRM push, signed webhook, suppression, out-of-office pause and resume).
- **Rendering:** spintax (nested, seeded), variables with fallbacks, missing variables block launch.
- **Tracking:** tampered tokens are rejected (no open redirect), one-click unsubscribe works, endpoints only enqueue.
- **API:** auth and roles, validation errors, encrypted credentials never returned, CSV import with mapping and error rows, the full builder → launch → reply → Unibox → manual reply flow.

The web app's Playwright test covers the spec's end-to-end flow in a browser.

## Configuration

Everything is in [`.env.example`](.env.example). The important ones:

| Variable                                                  | Default                 |                                                                                                                                              |
| --------------------------------------------------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `LLM_PROVIDER`                                            | `mock`                  | `openai` (`OPENAI_API_KEY`, `OPENAI_MODEL`) or `anthropic` (`ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`, default `claude-opus-5-5` at low effort) |
| `CRM_PROVIDER`                                            | `mock`                  | `hubspot` (`HUBSPOT_TOKEN`, private app with contacts write) or `webhook` (`CRM_WEBHOOK_URL`)                                                |
| `MX_PROVIDER`                                             | `mock`                  | `dns` for real MX lookups at import                                                                                                          |
| `CREDENTIALS_KEY`                                         | dev value               | 32 random bytes, base64: AES-256-GCM key for mailbox credentials                                                                             |
| `TRACKING_SECRET`, `JWT_SECRET`, `WEBHOOK_SIGNING_SECRET` | dev values              | Set real secrets in production                                                                                                               |
| `PUBLIC_API_URL`                                          | `http://localhost:4050` | Public https URL recipients reach for tracking and unsubscribe links                                                                         |
| `SCHEDULER_INTERVAL_MS` / `INBOX_POLL_INTERVAL_MS`        | 60 s / 2 min            | Spec defaults                                                                                                                                |
| `SENDER_CONCURRENCY` / `SENDER_GLOBAL_CONCURRENCY`        | 10 / 20                 | Per process / across all sender processes                                                                                                    |
| `REPLY_SIMULATOR`                                         | `true`                  | Mock mailboxes only                                                                                                                          |

### Real mailboxes

Add a mailbox with type **SMTP + IMAP** in the web app (credentials are encrypted at rest and never returned by the API) and press the plug icon to test the login. For Gmail/Google Workspace use `smtp.gmail.com:465` (TLS) and `imap.gmail.com:993` with an app password; for Microsoft 365, `smtp.office365.com:587` and `outlook.office365.com:993`. The IMAP login is used for reply detection and for the crash-recovery check in the Sent folder. Set `PUBLIC_API_URL` to a public https URL so open/click/unsubscribe links work, and configure SPF, DKIM and DMARC for the sending domain at your mail provider.

## Project layout

```
src/api        Fastify app, auth, routes (OpenAPI), metrics, Bull Board
src/workers    worker entrypoint (roles) and healthcheck
src/engine     scheduler, sender, poller, classifier, deliveries, imports, simulator, analytics
src/shared     pure modules: template + spintax, windows, ramp, tokens, thread matcher, DSN/OOO detection, token-bucket Lua
src/providers  mail transport (mock/SMTP), inbox reader (mock/IMAP), LLM, CRM, MX
src/seed       demo seed (replays history through the pipeline)
prisma/        schema and migrations
load-test/     pnpm loadtest
tests/         Vitest suites
```

Why things are the way they are: [`DECISIONS.md`](DECISIONS.md). Build log: [`PROGRESS.md`](PROGRESS.md). Checklist: [`docs/CHECKLIST.md`](docs/CHECKLIST.md). Portfolio material: [`docs/portfolio.md`](docs/portfolio.md).
