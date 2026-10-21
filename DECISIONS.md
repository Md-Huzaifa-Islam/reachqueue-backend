# Decisions

One line per decision, with the reason. The spec is `requirements/PROJECT_REQUIREMENTS.md`.

## Layout and stack

- Frontend and backend are separate repositories that share no code (owner's layout). The spec's pnpm + Turborepo monorepo (`apps/api`, `apps/workers`, `apps/web`, `packages/shared`) is split: this repo holds the API, every worker, the Prisma schema and the seed; `reachqueue-frontend` holds the Next.js app. Types the UI needs are duplicated there.
- Inside this repo a single package replaces `apps/api` + `apps/workers` + `packages/shared`: `src/api`, `src/workers`, `src/engine` (the domain logic both use) and `src/shared` (pure modules: Zod schemas, template renderer, spintax, thread matcher, token-bucket Lua, detectors). With one deployable image there is nothing for Turborepo to orchestrate, so it is not used.
- One image, many roles: `node dist/api/main.js` or `node dist/workers/main.js <role[,role]>`. Compose runs one container per spec worker (`scheduler`, `sender`, `inbox-poller`, `classifier`, `webhooks`, `reply-simulator`); `all` runs every role in one process for `pnpm dev:workers`.
- The CSV importer is a seventh role (`importer`) that compose runs inside the `scheduler` container (`scheduler,importer`), keeping the spec's six worker containers.
- Pinned majors: Fastify 5, Prisma 6.19 (as in TenantKit/LeadFlow; Prisma 7 needs driver adapters and a new config file), BullMQ 5 (6 is three months old; Bull Board supports both), TypeScript 5.9, Vitest 3. Zod 4 because `fastify-type-provider-zod` 7 requires it.
- Request bodies, queries and params are validated with Zod through `fastify-type-provider-zod`, which also generates the OpenAPI document at `/docs`. Response schemas are not declared (they would duplicate every Prisma shape for no runtime benefit).
- Compose host ports default to Postgres 5445 / Redis 6395 / API 4050 (web 3050) so they don't clash with the other portfolio projects; network `reachqueue-net`.
- `prisma` is a runtime dependency because the API container applies migrations at startup (`prisma migrate deploy` in the entrypoint); workers start with `RUN_MIGRATIONS=false`.
- The test setup drops and recreates only the dedicated `reachqueue_test` database (it refuses any other name) and applies migrations with `prisma migrate deploy`; it never uses `prisma migrate reset`.

## Auth

- Single workspace, roles ADMIN and MEMBER. Members run campaigns, contacts and the Unibox; admins also manage mailboxes, settings, users, suppression removal and job retries.
- The web app's Auth.js credentials provider calls `POST /api/v1/auth/login`, which returns a 12-hour HS256 JWT kept inside the encrypted Auth.js cookie and forwarded as a Bearer token (same pattern as MissedCall AI). The API reloads the user on every request.
- Bull Board at `/admin/queues` uses HTTP Basic auth checked against an ADMIN account: it is a browser page loading its own assets, so a Bearer header can't be attached.

## Sending engine

- **Reservation pattern (exactly-once-ish).** One transaction takes a daily-cap slot and inserts `SendAttempt(RESERVED)` with a pre-generated `Message-ID` and a lease (`SEND_LEASE_SECONDS`, default 120 s, longer than every SMTP timeout); then the transport sends; then a second transaction marks it `SENT` and advances the enrollment. `unique(enrollmentId, stepId)` makes a second reservation impossible.
- **Crash recovery.** A `RESERVED` row whose lease has expired belongs to a crashed worker. The retry asks the transport whether that Message-ID was delivered: the mock answers definitively; SMTP checks the account's Sent folder over IMAP. Delivered → record it without sending; not delivered → send with the same reservation; **unknown → do not resend** (mark FAILED "outcome unknown", advance). Trade-off: we prefer a possibly lost email over a duplicate, because a duplicate cold email damages sender reputation and annoys the prospect, while one skipped follow-up is cheap. A RESERVED row inside its lease is someone else's in-flight send, so the job is delayed until the lease ends.
- A recovered reservation that is no longer sendable (contact replied meanwhile, mailbox paused) is cancelled and its cap slot returned.
- **Daily caps** are enforced in Postgres, not Redis: `INSERT … ON CONFLICT DO UPDATE SET sent = sent + 1 WHERE sent < limit RETURNING` takes a slot atomically, so concurrent senders can never exceed a cap. The slot is taken at reservation and returned when a send definitely did not happen (retries exhausted, missing variables, cancelled reservation). A 5xx rejection keeps its slot (the server saw the attempt).
- The counter key is the mailbox-local date, so "per day" means the mailbox's own timezone.
- **Throttling.** A Redis Lua script per mailbox combines a token bucket (one token per `minDelaySec`) with a randomised gap between `minDelaySec` and `maxDelaySec`, atomically. A throttled job is parked with `moveToDelayed` + `DelayedError`, which does not consume a retry attempt. BullMQ's `setGlobalConcurrency` (`SENDER_GLOBAL_CONCURRENCY`) is the global concurrency limit across sender processes.
- **Scheduler capacity.** The scheduler marks enrollments `queuedAt`/`queuedMailboxId` when it enqueues them, so capacity = limit − sent − already queued, computed from the database (no counter that can drift). Per tick a mailbox gets at most `tick / minDelay + 1` jobs, keeping the queue only slightly ahead of the throttle. Queued markers older than 15 minutes are cleared (lost job) and the dedupe id prevents a double enqueue. An enrollment is pushed to the next day only when the cap is really used up (`sent ≥ limit`); if capacity is merely reserved by in-flight sends it is re-checked on the next tick, because an in-flight job can still end without sending (found by the load test: one mailbox ended a day at 499/500).
- Only one scheduler tick runs at a time (Redis `SET NX` lock), even with several scheduler processes.
- **Job ids.** The spec's `jobId = ${enrollmentId}:${stepId}` becomes `${enrollmentId}-${stepId}`: BullMQ 5 rejects custom ids containing `:`. Completed send jobs are removed after 30 s, because BullMQ ignores an `add` whose id still exists and a step that was rescheduled (window closed, cap reached) must be enqueueable again under the same id later.
- **Rotation.** First emails go round-robin (pointer per campaign in Redis) over the campaign's ACTIVE mailboxes whose window is open and that have capacity. Follow-ups always use the mailbox that sent step 1 (stored on the enrollment at reservation), even if it was later removed from the campaign; if that mailbox is paused the follow-up waits.
- **Windows.** A send needs both the mailbox window (days + hours + timezone) and the campaign schedule (days + hours in the campaign timezone). An enrollment due outside them gets `nextSendAt` = the next instant both are open; a full cap moves it to the next local day. Window end is exclusive; `00:00–00:00` means all day.
- **Retries.** Transient errors (4xx, network) retry with exponential backoff, 5 attempts. Permanent recipient errors (5xx at RCPT or 5.1.x/5.2.x) mark the contact BOUNCED and suppress it across all campaigns. After the last attempt the enrollment is paused (`SEND_FAILED`) and can be re-queued from `/ops`.
- **Mailbox health.** Only mailbox-level failures (auth/policy 5xx, connection errors) count toward "3 consecutive SMTP failures → pause". A recipient server's 4xx (greylisting, full inbox) is retried without hurting our mailbox. Bounce rate = hard bounces ÷ sends (synchronous 5xx rejections count as sends); it is re-evaluated on every send outcome. The auto-pause rule uses the sends and bounces since the mailbox was last (re)activated and needs at least 50 of them (2 bounces in 20 sends is noise); the lifetime rate is what the UI shows. Resuming a mailbox clears the failure streak and starts a fresh health window, so old bounces can't re-pause it immediately.
- **Warmup-lite.** Effective limit = `rampStart + (rampTarget − rampStart) × min(day / rampDays, 1)`, never above `dailyLimit`; day 0 is the day the ramp was enabled.
- Steps are EMAIL or WAIT; `currentStepOrder` always points at the next EMAIL step and `nextSendAt` already includes the waits. Structural edits (add/remove/reorder steps) are allowed only in DRAFT and PAUSED campaigns; email content can be edited any time. A variant that already sent is disabled (weight 0) instead of deleted.

## Rendering

- Variables `{{firstName|there}}` resolve first and are protected from spintax; spintax `{a|b}` supports nesting and is seeded with enrollment + step, so retries, the preview and the real email pick the same words. The A/B variant is also chosen deterministically (weighted) per enrollment + step.
- Launch renders every variant for every enrolled contact; any variable that is empty for some contact and has no fallback blocks launch, listing the variable, the step and how many contacts.
- Every email gets an unsubscribe link (footer unless the body uses `{{unsubscribeUrl}}`), `List-Unsubscribe` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click` (RFC 8058). Click tracking rewrites links (never the unsubscribe link); the open pixel goes last.
- Tracking tokens are `base64url(JSON) + "." + HMAC-SHA256` (truncated to 128 bits). The click token carries the destination URL, so the redirect can't be pointed elsewhere (no open redirect). Invalid tokens get 404 (pixel) / 400 (click, unsubscribe). Endpoints only verify and enqueue; the `webhooks` worker writes the events.
- Fastify's `maxParamLength` is raised to 4096 because click tokens include the URL.

## Inbox, replies, classification

- Both inbox readers return raw RFC 822 source and share one parser (mailparser), so bounce, auto-reply and thread matching run on identical input for IMAP and the mock mailbox. Mock replies, bounces (RFC 3464 `multipart/report`) and auto-replies are real MIME messages.
- Polling: IMAP every 2 minutes (spec); mock mailboxes every 30 s plus an immediate nudge when mail arrives (like IMAP IDLE), which is how a reply reaches the Unibox well within the spec's 1 minute. The IMAP cursor is `uidValidity:lastUid`; a changed UIDVALIDITY restarts from the last 7 days. Replies are deduped by `(mailbox, Message-ID)`.
- Thread matching: `In-Reply-To`, then `References` (newest first), against stored Message-IDs; fallback: sender address + normalised subject (Re:/Fwd:/AW:/[EXT] stripped) among emails we sent to that address from that mailbox.
- A matched human reply stops the sequence (`REPLIED`) when stop-on-reply is on. Company stop completes the other enrollments in that campaign with the same domain, except free-mail domains (gmail.com etc.), where "same company" would be wrong.
- Auto-replies (RFC 3834 `Auto-Submitted`, vendor headers, out-of-office wording) pause the enrollment until the parsed return date (chrono-node, within 120 days) or 7 days; the scheduler resumes it. The classifier's `pause_ooo` action does the same if the model labels a reply OUT_OF_OFFICE.
- Classifier: model output → extract JSON → Zod (`{label, confidence, summary, suggestedReply}`, strict) → one repair request with the validation error → keyword fallback. Provider errors are retried by the queue (3 attempts) and fall back on the last one. The reply text is wrapped and marked as untrusted in the prompt.
- The mock LLM is the same keyword/regex classifier used as the fallback, so the demo runs offline and deterministic.
- Anthropic adapter: official SDK, `claude-opus-5-5` by default (configurable), `effort: low` for this short task, JSON-schema output format, server-side refusal fallbacks on. OpenAI adapter: Chat Completions JSON mode over HTTP.
- Label actions are configurable per label in Settings (`crm`, `notify`, `hot`, `suppress`, `pause_ooo`); defaults follow the spec. Re-labelling a reply runs the new label's actions. CRM pushes and notification webhooks are `Delivery` rows processed by the `webhooks` worker with retries; webhooks are signed `X-ReachQueue-Signature: sha256=HMAC(body)`.
- HubSpot: batch upsert by email (`idProperty=email`) and a note associated with the contact (association type 202).
- Accuracy = agreement with human review: PATCH `/replies/:id` with a label stores it as the correction (equal to the model's label = confirmed); accuracy is computed over reviewed replies only.

## Contacts

- MX validation is a provider: mock (everything valid except `*.invalid.test`) or real DNS (MX, falling back to A as the RFC 5321 implicit MX), cached per domain per import.
- Import dedupes by email within the file and against existing contacts; existing values win and new custom vars merge. Suppressed addresses are imported with their suppressed status so they are never enrolled. The raw CSV is stored in the job row (API and worker share no volume) and cleared after the import completes. Up to 1,000 error rows are kept.

## Reply simulator

- Deterministic per Message-ID: ~8% human replies across every label (mix in `simulator-templates.ts`), ~1% out-of-office, ~2% bounces on first emails only (a dead address dies on the first send). Replies arrive after 10–50 s via delayed jobs. The true label of a simulated reply is stored only in `MockEmail.headers` (`x-simulated-label`), never in the message the classifier sees.

## Seed and load test

- The seed replays 30 days through the real pipeline with a moved clock (importer, scheduler, sender, simulator, poller, classifier, webhooks), with the live workers' queues paused meanwhile. Only recipients' opens/clicks and the rep's review/manual replies are simulated directly. Replayed sends are spaced one per mailbox per 15-minute tick (the replay's stand-in for the throttle); a simulated operator resumes auto-paused mailboxes at 09:00.
- The active demo campaign's history stops at the start of today (London) so today's caps are free, and its mailboxes send around the clock at 45–120 s gaps, so the live demo moves whenever it is opened.
- The load test runs the built worker processes against an isolated database and Redis db 2. The paced phase uses 5–7 s gaps (ceiling ≈ 12,000/h): with 6–8 s the ceiling (≈ 10,300/h) is only 3% above the 10,000/h target and machine noise decides pass/fail.
- A chaos hook (`CHAOS_KILL_AFTER_SEND_RATE`, off by default) lets the crash test and the load test SIGKILL real sender processes between "sent" and "recorded".
