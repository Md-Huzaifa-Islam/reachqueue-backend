# Progress

Phases follow spec §12. Each entry: what was done, how it was verified, what's next.

## Phases 1–8 — Engine, inbox pipeline and API (2026-10-21)

- Done: Fastify API with Zod validation + OpenAPI at `/docs`, JWT auth (admin/member), Bull Board at `/admin/queues` (admin Basic auth), Prometheus `/metrics`, health/readiness; Prisma schema for every spec §5 table plus import jobs, deliveries, manual replies, notifications and settings; Docker image with API + 6 worker containers; CI (lint, typecheck, tests with Postgres + Redis, full-stack boot).
- Mailboxes with AES-256-GCM credentials, warmup ramp, windows, health auto-pause; contacts, lists, CSV import worker (mapping, custom vars, dedup, syntax + MX validation, error rows), global suppression.
- Campaigns with EMAIL/WAIT steps, A/B variants, `{{var|fallback}}` + nested spintax (seeded), preview, launch blocked by missing variables, Draft → Active ↔ Paused → Completed.
- Sending engine: scheduler (windows, caps incl. queued work, round-robin, sticky follow-ups), sender with the reservation pattern and crash recovery, Redis Lua token bucket + randomised gaps, global concurrency, 4xx retries with backoff, 5xx bounce → global suppression.
- Inbox: mock mailbox with real RFC 822/3464 messages, IMAP reader, poller with DSN parsing, auto-reply/OOO detection with return dates, header + fallback thread matching, stop-on-reply and company stop; classifier (mock/OpenAI/Anthropic) with Zod, repair and keyword fallback; label actions (CRM push, signed webhooks, hot lead, suppression, OOO pause); reply simulator.
- Tracking: HMAC-signed open/click/unsubscribe tokens, one-click unsubscribe (RFC 8058), events written by the webhooks worker.
- Verified: lint, typecheck, 62 tests (shared modules, sending engine, reply pipeline, API). Found and fixed while testing: bounce-rate pause never re-checked when early bounces came before the 20-send minimum; greylisting (recipient 4xx) wrongly counted toward pausing our mailbox; Fastify's default 100-char param limit returned 414 for click links; campaign schedule reschedule ignored the sticky mailbox's window.
- Next: seed (2,000 contacts, 3 campaigns, ~150 classified replies), Docker run, process-kill idempotency test, load test.

## Seed, crash test, mailbox health (2026-10-21)

- Done: `pnpm seed` replays 30 days through the real pipeline with a moved clock (CSV importer, scheduler, sender, simulator, poller, classifier, webhooks): 2,000 contacts in 3 lists, a completed / active / draft campaign, ~150 classified replies, human review for accuracy stats, manual replies; the active campaign continues live when the workers run. Process-kill test with real sender processes.
- Found & fixed: the replay's stale-queue guard re-enqueued jobs still waiting (deduped like BullMQ now); a mailbox auto-paused after 2 bounces in 20 sends and lifetime bounce rate re-paused it right after a resume → minimum 50 sends and a health window that restarts on resume; Postgres `now()` defaults ignored the replay clock → timestamps follow the app clock.
- Verified: 64 tests; crash test 6 SIGKILLed senders → 80/80 sent, 0 duplicates; seed in Docker, live sending and live reply classification observed.

## Phase 10 — Load test (2026-10-21)

- Done: `pnpm loadtest` → `docs/throughput-report.md` (real worker processes, isolated DB + Redis db 2).
- Found & fixed: the scheduler pushed contacts to tomorrow when capacity was only reserved by in-flight sends, so a mailbox could end a day at 499/500; now only a used-up cap defers to tomorrow. 6–8 s pacing left only 3% headroom over 10,000/h, so the paced phase uses 5–7 s.
- Verified: PASS — 11,556 sends/hour sustained (min gap 5.02 s), exactly 10,000 sends at 20×500 caps with 3 SIGKILLed senders and 0 duplicates, tracking p95 9.8 ms. Also fixed from browser review: curly apostrophes missed the keyword classifier (65 tests).

## Final verification (2026-10-21)

- Clean-room run from fresh GitHub clones of both repos (no `.env`, fresh volumes): stack healthy, seed → 2,000 contacts, completed/active/draft campaigns, 159 classified replies; readiness green; backend lint, typecheck and 66 tests pass; frontend Playwright 3/3.
- CI green on both repos (frontend e2e job skipped while the repos are private).
- Open: live OpenAI/Anthropic/HubSpot/SMTP need the owner's keys (`docs/portfolio.md`).
