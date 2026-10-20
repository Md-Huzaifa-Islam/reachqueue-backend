# ReachQueue: Cold Outreach Sequence Engine
> Build spec and PRD. Place this file in an empty repo as `SPEC.md`.

---

## 0. Prompts

### Master Prompt (paste into Claude Code)
```
You are a senior backend-heavy full-stack engineer. Read SPEC.md in this repository completely before writing any code.

Build the entire ReachQueue project exactly as specified, following the phases in section 12 (Build Plan) in order.

Rules:
- Do not ask me questions. When something is ambiguous, choose the simplest production-sensible option and record it in DECISIONS.md.
- After each phase: install, lint, typecheck, tests. Fix every failure before moving on. Append to PROGRESS.md.
- Email sending/receiving, the LLM and CRM push go through provider interfaces. Default mocks: a built-in "Mock Mailbox" that receives sent emails and can generate realistic replies (section 4.7), so the whole system is demoable with `docker compose up` and zero API keys.
- Reliability is the point of this project: idempotent sends, throttling, retries with backoff, crash safety. Prove it with the tests in section 10.
- Never commit secrets. Provide a documented .env.example.
- Finish with every item in section 13 and the README in section 14.

Start now with Phase 1.
```

### Resume Prompt
```
Read SPEC.md, PROGRESS.md and DECISIONS.md. Continue from the next unfinished phase in section 12 with the same rules.
```

---

## 1. Product Overview
**One-liner:** A lightweight SmartLead/Instantly-style engine. Multi-step email sequences sent safely across multiple mailboxes, with throttling, reply detection, AI reply classification, auto-pausing, and hot leads pushed to the CRM.

**Portfolio story:** "I've worked with outbound tools like SmartLead in production. I wanted to understand them deeply, so I built one, focusing on the hard parts: queues, rate limits, idempotency and reply handling."

## 2. Tech Stack (fixed)
- **Monorepo:** pnpm + Turborepo
- **API:** Node.js + **Fastify** + TypeScript, Zod, OpenAPI (fastify-swagger)
- **Workers:** **BullMQ** on Redis. Separate processes: `scheduler`, `sender`, `inbox-poller`, `classifier`, `webhooks`
- **DB:** PostgreSQL + Prisma
- **Web:** Next.js 15, Tailwind, shadcn/ui, Recharts, TipTap (email editor)
- **Email:**
  - `MailTransport`: SMTP via nodemailer, or Mock.
  - `InboxReader`: IMAP via imapflow, or Mock.
- **LLM:** `LlmProvider` (OpenAI/Anthropic) with Mock (keyword/regex classifier)
- **CRM push:** `CrmProvider` (HubSpot or generic webhook) with Mock
- **Observability:** Bull Board mounted at `/admin/queues`. Prometheus metrics endpoint `/metrics`.
- **Infra:** Docker Compose (postgres, redis, api, workers, web), CI

## 3. Users
Single team workspace. Roles: Admin, Member. Seeded logins.

## 4. Features

### 4.1 Mailboxes (sending accounts)
- Add SMTP/IMAP credentials, or a mock mailbox. Credentials encrypted at rest (AES-256-GCM with a key from env).
- Per-mailbox settings: daily send limit, min/max delay between sends (randomized), sending window (days + hours + timezone), signature.
- **Warmup-lite ramp:** daily limit grows from X to Y over N days (configurable).
- **Health:** bounce rate, last error, auto-pause if bounce rate goes above 5% or 3 consecutive SMTP failures.

### 4.2 Contacts & Lists
- CSV import (map columns, custom fields into a `jsonb vars` column) as a background job with error rows.
- Dedup by email. Global suppression list (unsubscribed, bounced, manually blocked).
- Email syntax validation and MX check (MX behind a provider; mock = always valid except `*@invalid.test`).

### 4.3 Sequences (campaigns)
- Steps: `email` (subject + body with `{{firstName|there}}` variables and spintax `{Hi|Hello}`), `wait N days`. Step 2+ can be "reply in same thread".
- **A/B variants** per step (weight split), with stats per variant.
- **Settings:** mailboxes to rotate across, schedule, stop-on-reply (default on), stop-on-company-reply, track opens (pixel) and clicks (redirect links): toggles.
- Unsubscribe link with a one-click endpoint, plus a `List-Unsubscribe` header.
- Preview rendered for a sample contact. Variables that can't be filled are highlighted and block launch.
- Campaign states: Draft → Active ↔ Paused → Completed.

### 4.4 Sending Engine (core)
- **Scheduler** (every minute): for each active campaign, find enrollments whose `nextSendAt <= now`, respect mailbox windows and daily caps, and enqueue `send` jobs with **jobId = `${enrollmentId}:${stepId}`** for dedupe.
- **Sender worker:**
  - In a transaction, mark `SendAttempt` RESERVED, then send via transport, then mark SENT with the messageId. Then advance the enrollment and compute the next `nextSendAt`.
  - A crash between send and commit is handled with an outbox/reservation pattern, so no duplicate email is sent on retry (document the trade-off in DECISIONS.md).
- **Throttling:** per-mailbox token bucket in Redis (Lua script) plus randomized gaps. A global concurrency limit.
- **Mailbox rotation:** round-robin across healthy mailboxes with remaining capacity. Follow-ups stick to the mailbox that sent step 1 (thread consistency).
- **Retries:** transient SMTP errors (4xx) get exponential backoff, max 5. Permanent (5xx) marks the contact bounced and suppresses it.

### 4.5 Reply & Bounce Detection
- **Inbox poller** (every 2 min per mailbox): fetch new messages, match to sent messages via `In-Reply-To`/`References` headers (fallback: sender email + subject).
- Detect bounces (DSN parsing) and auto-replies (`Auto-Submitted` header, common OOO patterns).
- Matched reply → stop the sequence for that contact (and the whole company domain if enabled) → enqueue classification.

### 4.6 AI Reply Classification
- **Labels:** `INTERESTED`, `MEETING_REQUEST`, `NOT_NOW`, `NOT_INTERESTED`, `UNSUBSCRIBE`, `OUT_OF_OFFICE`, `WRONG_PERSON`, `OTHER`.
- Strict JSON output `{label, confidence, summary, suggestedReply}`, validated with Zod, with a repair retry and keyword fallback.
- **Actions per label (configurable):**
  - INTERESTED/MEETING_REQUEST: push to CRM, notify (webhook/email), mark lead hot.
  - UNSUBSCRIBE: add to suppression.
  - OUT_OF_OFFICE: pause and resume after the return date if parsed, else after 7 days.
- **Unified Inbox (Unibox)** UI: all replies, filter by label, read the thread, send a manual reply (through the same mailbox), re-label (the correction is stored for accuracy stats).

### 4.7 Mock Mailbox & Reply Simulator (demo-critical)
- The mock transport stores emails in `MockEmail`.
- A **reply simulator** worker randomly replies to about 8% of mock-sent emails with realistic templates across all labels, 1–3 bounces per 100, and a few OOO.
- A `/mock-inbox` page shows "the recipient's view" and lets you type a custom reply manually to demo classification live.

### 4.8 Analytics
Per campaign and per variant: sent, delivered, opened, clicked, replied, positive reply rate, bounced, unsubscribed. Daily chart. Mailbox health table. Classification accuracy (based on manual corrections).

### 4.9 Ops
Bull Board at `/admin/queues`, `/metrics`, and an `/ops` page summarizing queue depth, send rate per minute, and failures with retry.

## 5. Data Model
```
User(id, email, passwordHash, role)
Mailbox(id, email, fromName, smtpEnc, imapEnc, provider[SMTP,MOCK], dailyLimit, rampStart, rampTarget, rampDays, minDelaySec, maxDelaySec, windowDays int[], windowStart, windowEnd, timezone, status[ACTIVE,PAUSED,ERROR], bounceRate, lastError, createdAt)
Contact(id, email unique, firstName, lastName, company, domain, title, vars jsonb, status[ACTIVE,BOUNCED,UNSUBSCRIBED,BLOCKED], createdAt)
ContactList(id, name) ; ContactListMember(listId, contactId)
Suppression(email PK, reason, createdAt)
Campaign(id, name, status, settings jsonb, scheduleTz, createdAt)
CampaignMailbox(campaignId, mailboxId)
Step(id, campaignId, order, type[EMAIL,WAIT], waitDays, sameThread bool)
Variant(id, stepId, subject, body, weight)
Enrollment(id, campaignId, contactId, mailboxId nullable, currentStepOrder, nextSendAt, status[ACTIVE,REPLIED,BOUNCED,UNSUBSCRIBED,COMPLETED,PAUSED], pausedUntil, threadMessageId)
  unique(campaignId, contactId), index(status, nextSendAt)
SendAttempt(id, enrollmentId, stepId, variantId, mailboxId, status[RESERVED,SENT,FAILED], messageId, error, attempt int, sentAt)
  unique(enrollmentId, stepId)
Event(id, sendAttemptId, type[OPEN,CLICK,BOUNCE,UNSUBSCRIBE], meta jsonb, createdAt)
Reply(id, mailboxId, enrollmentId nullable, fromEmail, subject, body, receivedAt, inReplyTo, isAuto bool, label, confidence, summary, suggestedReply, correctedLabel nullable)
MockEmail(id, mailboxId, to, subject, body, headers jsonb, createdAt)
DailyMailboxCounter(mailboxId, date, sent) PK(mailboxId,date)
```

## 6. API (`/api/v1`, OpenAPI at `/docs`)
- Auth; CRUD `/mailboxes` (+ `POST /mailboxes/:id/test`), `/contacts`, `/lists`, `POST /imports`, `/suppression`
- CRUD `/campaigns`, `/campaigns/:id/steps`, `/steps/:id/variants`; `POST /campaigns/:id/enroll` (listId), `POST /campaigns/:id/launch|pause|resume`, `GET /campaigns/:id/preview?contactId=`
- `GET /replies` (Unibox), `PATCH /replies/:id` (relabel), `POST /replies/:id/respond`
- `GET /analytics/campaigns/:id`, `GET /analytics/mailboxes`
- Tracking (public): `GET /t/o/:token.gif`, `GET /t/c/:token`, `GET|POST /u/:token` (unsubscribe)
- Mock: `GET /mock/emails`, `POST /mock/emails/:id/reply`

## 7. Pages
`/login`, `/campaigns`, `/campaigns/[id]` (sequence builder, A/B, settings, enroll, analytics tabs), `/contacts`, `/mailboxes`, `/unibox`, `/analytics`, `/ops`, `/mock-inbox`, `/settings`

**UI bar:** a clean SaaS look similar to modern outreach tools. Visual sequence timeline. Unibox modeled on email clients.

## 8. Non-Functional
- Sustains 10,000 sends/hour across 20 mock mailboxes without breaking per-mailbox limits.
- Zero duplicate sends under worker restarts (tested).
- Tracking endpoints under 20 ms. They just enqueue the event.
- Credentials encrypted. Tracking tokens are signed (HMAC), not guessable ids.

## 9. Seed / Demo Data
`pnpm seed`:
- `admin@reachqueue.dev` / `Demo1234!`.
- 10 mock mailboxes. 2,000 contacts across 3 lists. 3 campaigns:
  - One completed with rich stats.
  - One active (sending in real time when workers run, with the reply simulator on).
  - One draft with A/B variants.
- About 150 classified replies in the Unibox.

## 10. Testing Requirements
- **Idempotency:** kill the sender worker mid-batch (simulated crash after send, before commit); on restart there are no duplicate `SENT` rows and no duplicate MockEmails for the same enrollment+step.
- **Rate limit:** with 3 mailboxes capped at 50/day and 500 enrollments, never more than 50 per mailbox per day. The send window is respected (fake timers).
- Stop-on-reply: a reply to step 1 means steps 2–3 are never sent. Company-level stop works.
- Bounce (5xx) suppresses the contact across all campaigns.
- Thread matching via headers, plus fallback.
- Classifier: JSON repair and fallback. Label actions fire (CRM push, suppression, OOO resume).
- Spintax and variable rendering. Missing variables block launch.
- Tracking token signature tampering is rejected.
- Load test script: `pnpm loadtest` produces `docs/throughput-report.md`.
- Playwright: create campaign → enroll list → launch → reply in mock inbox → reply appears classified in Unibox and the sequence stops.

## 11. Repo Structure
```
apps/api  apps/workers (scheduler, sender, inbox-poller, classifier, webhooks, reply-simulator)  apps/web
packages/shared (zod, template renderer, spintax, thread matcher, token bucket lua)
docs/  load-test/  docker-compose.yml  .env.example  .github/workflows/ci.yml
```

## 12. Build Plan
1. Scaffold, compose, CI, Bull Board, metrics.
2. Prisma schema + migrations, seed skeleton, auth.
3. Mailboxes (encryption, ramp), contacts, import, suppression, validation.
4. Campaigns, steps, variants, rendering (vars + spintax), preview, plus tests.
5. Scheduler + sender with reservation pattern, token bucket, rotation, retries, plus idempotency/rate tests.
6. Mock mailbox + reply simulator. Inbox poller, thread matching, bounce/OOO detection.
7. Classifier + label actions + CRM provider, plus tests.
8. Tracking endpoints (open/click/unsubscribe) with signed tokens.
9. Web: campaigns builder, contacts, mailboxes, Unibox, analytics, ops, mock inbox.
10. Load test + report, Playwright, polish, README.

## 13. Acceptance Checklist
- [ ] Full system demo with zero API keys (mock mailboxes + reply simulator)
- [ ] Crash/idempotency test passes: 0 duplicate sends
- [ ] Per-mailbox daily caps and send windows never exceeded
- [ ] A reply stops the sequence, and the classified reply appears in the Unibox within 1 minute
- [ ] Throughput report generated
- [ ] Bull Board and `/ops` show live queues
- [ ] CI green. README complete.

## 14. Portfolio Deliverables
**README:** architecture diagram showing the worker topology, an "Exactly-once-ish sending" section explaining the reservation pattern, and throughput numbers.

**Upwork title:** `ReachQueue: Cold Email Sequence Engine | Node.js, BullMQ, Redis, PostgreSQL, AI Reply Classification`

**Case study:**
> **Problem:** Outbound tools must send thousands of emails across many mailboxes without breaking limits, sending duplicates, or missing replies. That's a hard distributed-systems problem behind a simple UI.
> **Approach:** Separate BullMQ workers for scheduling, sending, inbox polling and AI classification. Redis token buckets per mailbox, a reservation pattern for crash-safe sends, header-based thread matching, and LLM reply classification with automated actions.
> **Result:** __ sends/hour sustained in load tests with **0 duplicate sends** after forced worker crashes. Replies are detected and classified in under 60 s.

**Loom script (80 s):** campaign builder with A/B → launch → Bull Board queues moving → mock inbox reply "Sounds interesting, can we talk Tuesday?" → Unibox shows MEETING_REQUEST + suggested reply → sequence stopped → analytics → idempotency test passing in the terminal.
