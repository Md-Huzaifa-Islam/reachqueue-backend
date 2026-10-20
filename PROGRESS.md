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
