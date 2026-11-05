# ReachQueue — portfolio material

Everything here is real and measured, except the items marked **TODO (owner)**, which need accounts, keys or recordings.

## Upwork title

ReachQueue: Cold Email Sequence Engine | Node.js, BullMQ, Redis, PostgreSQL, AI Reply Classification

## Live demo

**https://reachqueue.huzaifaswe.com** (password `Demo1234!` for every account): `admin@reachqueue.dev`, `member@reachqueue.dev`.

Runs on the owner's VPS with seeded demo data and mock providers (no real SMS, email, payments or LLM calls), and the demo data resets nightly.

## Case study

**Problem.** Outbound tools must send thousands of emails across many mailboxes without breaking limits, sending duplicates, or missing replies. That's a hard distributed-systems problem behind a simple UI.

**Approach.** Separate BullMQ workers for scheduling, sending, inbox polling and AI classification. Redis token buckets per mailbox, a reservation pattern for crash-safe sends, header-based thread matching, and LLM reply classification with automated actions.

**Result.** **11,556 sends/hour** sustained across 20 mailboxes in load tests (target 10,000), with **0 duplicate sends** after forced worker crashes: senders SIGKILLed between "sent" and "recorded" still ended at exactly 10,000 emails, every mailbox exactly at its 500/day cap. Replies are detected, matched to their email, and classified in **well under 60 s** (p95 0.06 s after arrival on the mock mailboxes; IMAP adds its 2-minute poll interval). Tracking endpoints answer in 9.8 ms at p95.

Measured on a 12-vCPU laptop with Docker Postgres and Redis; full report in `docs/throughput-report.md`.

> With a real LLM key, the classifier's accuracy against human review can be measured the same way (Analytics → Classification accuracy). The offline keyword classifier currently agrees with human review on 89% of 111 reviewed replies. TODO (owner).

## Loom script (80 s)

1. `/campaigns/…` "Agency Partner Program — UK": the sequence timeline, variants A/B with weights and live per-variant stats.
2. Draft "E-commerce Ops — Holiday Peak": the launch blocker for `{{city}}` and the highlighted preview.
3. `/ops`: queues moving and sends per minute; open Bull Board.
4. `/mock-inbox`: pick an email, reply "Sounds interesting, can we talk Tuesday?".
5. `/unibox`: the reply is there within seconds, **Meeting request** + suggested reply; the sequence shows **Replied**.
6. `/analytics`: funnel, daily chart, mailbox health, classification accuracy.
7. Terminal: `pnpm exec vitest run tests/crash.test.ts` → "6 sender processes SIGKILLed mid-batch, 80/80 sent, 0 duplicates".

## Screenshots (real, from the seeded demo)

Frontend repo `docs/screenshots/` (light, and `*-dark.png`): `campaigns`, `campaign-sequence`, `campaign-analytics`, `campaign-contacts`, `campaign-preview-blocked`, `unibox`, `mock-inbox`, `analytics`, `ops`, `mailboxes`, `contacts`, `settings`, `login` (regenerate with `node scripts/screenshots.mjs`).

## TODO (owner)

| Item                                                                                                         | Where it goes                                                                                             | Status       |
| ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- | ------------ |
| Live demo URL | here | Done (2026-11-06): https://reachqueue.huzaifaswe.com |
| Loom video URL (script above)                                                                                | here + Upwork                                                                                             | TODO (owner) |
| Hero GIF: mock-inbox reply turning into a classified Unibox entry                                            | `reachqueue-frontend/docs/hero.gif`, top of both READMEs                                                  | TODO (owner) |
| OpenAI and/or Anthropic API key                                                                              | backend `.env`: `LLM_PROVIDER` + key (mock until then); then review a few replies to measure LLM accuracy | TODO (owner) |
| HubSpot private app token (or a CRM webhook URL)                                                             | backend `.env`: `CRM_PROVIDER=hubspot`, `HUBSPOT_TOKEN`                                                   | TODO (owner) |
| A real sending mailbox (SMTP/IMAP or app password) + public `PUBLIC_API_URL`                                 | Mailboxes page; backend `.env`                                                                            | TODO (owner) |
| Frontend CI e2e on private repos                                                                             | frontend repo: secret `BACKEND_REPO_TOKEN` + variable `E2E_WITH_TOKEN=true`                               | TODO (owner) |
| Repo visibility (public for the portfolio; the backend README's screenshot is loaded from the frontend repo) | GitHub settings, both repos                                                                               | TODO (owner) |
