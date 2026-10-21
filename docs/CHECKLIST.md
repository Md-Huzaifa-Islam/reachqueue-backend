# ReachQueue Backend — Checklist

Spec: `requirements/PROJECT_REQUIREMENTS.md`. This repo holds the API, the worker processes,
the Prisma schema and the seed. Companion repo: `reachqueue-frontend`.
Legend: `[ ]` pending · `[~]` in progress · `[x]` done & verified · `[!]` blocked.

### Phase 1 — Scaffold, compose, CI, Bull Board, metrics

- [x] Fastify API, Zod validation, OpenAPI `/docs`, error format, health + readiness
- [x] BullMQ queues; worker binary with roles (scheduler, sender, inbox-poller, classifier, webhooks, reply-simulator, importer); heartbeat healthcheck
- [x] Bull Board at `/admin/queues` (admin Basic auth), Prometheus `/metrics`
- [x] Dockerfile (one image, many roles), compose (postgres, redis, api, 6 workers) on `reachqueue-net`
- [x] ESLint, Prettier, Vitest (test DB + Redis db 1), CI (tests + Docker boot)

### Phase 2 — Schema, migrations, seed, auth

- [x] Prisma schema for every spec §5 table (+ ImportJob, Delivery, ManualReply, Notification, Setting)
- [x] JWT auth, ADMIN/MEMBER, users API
- [x] Seed: admin + member, 10 mock mailboxes, 2,000 contacts / 3 lists, 3 campaigns, ~150 classified replies (replayed through the real pipeline)

### Phase 3 — Mailboxes, contacts, import, suppression, validation

- [x] Mailbox CRUD, AES-256-GCM credentials (never returned), test connection
- [x] Warmup ramp, windows (days/hours/tz), signature, health auto-pause (bounce > 5%, 3 SMTP failures)
- [x] Contacts + lists CRUD, CSV import worker (mapping, vars jsonb, dedup, syntax + MX, error rows)
- [x] Global suppression (unsubscribed, bounced, blocked)

### Phase 4 — Campaigns, steps, variants, rendering, preview

- [x] Steps EMAIL/WAIT, same-thread follow-ups, A/B variants with weights
- [x] `{{var|fallback}}` + nested spintax, seeded; preview for a contact; missing variables block launch
- [x] States Draft → Active ↔ Paused → Completed; settings (stop on reply/company, tracking toggles, schedule)

### Phase 5 — Scheduler + sender

- [x] Scheduler tick: due enrollments, windows, caps (incl. queued), jobId dedupe
- [x] Reservation pattern + crash recovery (lease, delivery check, at-most-once when unknown)
- [x] Redis Lua token bucket + randomised gaps; global concurrency
- [x] Rotation (round-robin, sticky follow-ups); retries (4xx backoff ×5, 5xx bounce + suppression)
- [x] Tests: crash idempotency, 3×50/day caps with 500 enrollments, windows, rotation, retries, bounces
- [x] Process-kill test (real worker processes SIGKILLed mid-batch: 0 duplicates)

### Phase 6 — Mock mailbox, simulator, inbox poller

- [x] Mock transport + inbound mock mailbox with real MIME; reply simulator (~8% replies, ~2% bounces, OOO)
- [x] Poller: IMAP + mock readers, DSN parsing, auto-reply/OOO detection, thread matching (headers + fallback)
- [x] Stop on reply, company-level stop (not for free-mail domains)

### Phase 7 — Classifier, label actions, CRM

- [x] Mock/OpenAI/Anthropic providers; strict JSON + Zod, repair retry, keyword fallback
- [x] Actions: CRM push (mock/HubSpot/webhook), notify (in-app + signed webhook), hot lead, suppression, OOO pause/resume
- [x] Unibox API: list/filter, thread, re-label (accuracy), manual reply through the same mailbox
- [!] Live OpenAI/Anthropic/HubSpot calls — need the owner's keys (see `docs/portfolio.md`)

### Phase 8 — Tracking

- [x] HMAC-signed open/click/unsubscribe tokens; tampering rejected; enqueue-only endpoints
- [x] `List-Unsubscribe` + one-click POST

### Phase 10 — Load test, docs

- [x] `pnpm loadtest` → `docs/throughput-report.md` (PASS: 11,556/h sustained, caps exact under crashes, tracking p95 9.8 ms)
- [x] README (architecture diagram, exactly-once-ish section, throughput numbers), `docs/portfolio.md`
