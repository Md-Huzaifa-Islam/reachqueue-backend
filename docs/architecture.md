# Architecture

## Processes

One Docker image, eight containers: Postgres, Redis, the API, and one container per worker role.

```mermaid
flowchart LR
  subgraph clients[Clients]
    web[Web app<br/>Next.js]
    rcpt[Recipients<br/>mail clients]
  end
  subgraph api[API · Fastify]
    rest[/REST /api/v1 + OpenAPI/]
    trk[/Tracking /t/o /t/c /u/]
    bb[/Bull Board /admin/queues/]
    met[/metrics/]
  end
  subgraph redis[Redis]
    q[(BullMQ queues)]
    tb[(token buckets<br/>Lua)]
  end
  pg[(PostgreSQL)]
  subgraph workers[Worker processes]
    sch[scheduler + importer]
    snd[sender ×N]
    pol[inbox-poller]
    cls[classifier]
    whk[webhooks]
    sim[reply-simulator]
  end
  mx[Mailboxes<br/>SMTP/IMAP or Mock]
  llm[LLM<br/>OpenAI / Anthropic / Mock]
  crm[CRM<br/>HubSpot / webhook / Mock]

  web --> rest
  rcpt --> trk
  rest --> pg
  rest --> q
  trk --> q
  sch -- every minute: due enrollments --> q
  q -- send jobs --> snd
  snd -- reserve / commit --> pg
  snd -- throttle --> tb
  snd --> mx
  mx -- replies, bounces --> pol
  pol --> pg
  pol -- classify jobs --> q
  q --> cls
  cls --> llm
  cls -- CRM / notify jobs --> q
  q --> whk
  whk --> crm
  q -- tracking events --> whk
  sim -. replies to mock emails .-> mx
```

| Role                                    | Queue(s)                      | Does                                                                                                                                                                                   |
| --------------------------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scheduler`                             | `schedule` (repeatable, 60 s) | Picks due enrollments, checks windows and caps, assigns mailboxes, enqueues `send` jobs with `jobId = enrollmentId-stepId`; resumes out-of-office pauses; completes finished campaigns |
| `importer` (in the scheduler container) | `imports`                     | CSV import: mapping, validation (syntax, MX), dedup, error rows                                                                                                                        |
| `sender`                                | `send`                        | Reservation → transport → commit; token bucket + randomised gap; retries; bounces; manual Unibox replies                                                                               |
| `inbox-poller`                          | `inbox` (dispatch every 10 s) | Reads IMAP (2 min) / mock (30 s + push nudges); DSN and auto-reply detection; thread matching; stop on reply                                                                           |
| `classifier`                            | `classify`                    | LLM classification with Zod validation, repair, keyword fallback; label actions                                                                                                        |
| `webhooks`                              | `webhooks`, `tracking`        | CRM pushes, signed notification webhooks, open/click events                                                                                                                            |
| `reply-simulator`                       | `simulator` (15 s)            | Mock only: replies (~8%), bounces (~2%), out-of-office (~1%) to mock-sent email                                                                                                        |

## Sending, step by step

```mermaid
sequenceDiagram
  participant S as Scheduler
  participant Q as BullMQ (send)
  participant W as Sender
  participant R as Redis (Lua)
  participant DB as Postgres
  participant M as Mailbox
  S->>DB: due enrollments, caps (sent + queued), windows
  S->>DB: mark queuedAt / queuedMailboxId
  S->>Q: add(jobId = enrollmentId-stepId)
  Q->>W: job
  W->>R: take token (bucket + random gap)
  alt must wait
    W->>Q: moveToDelayed(wait) — no retry used
  end
  W->>DB: tx: take daily slot (sent < cap) + SendAttempt RESERVED (Message-ID, lease)
  W->>M: send with that Message-ID
  Note over W,M: crash here → lease expires → retry asks M:<br/>delivered? record it · not? send · unknown? don't resend
  W->>DB: tx: SENT + advance enrollment (next step / completed)
```

## Data

Every table in spec §5, plus `ImportJob`, `Delivery` (CRM/webhook outbox with retries), `ManualReply`, `Notification` and `Setting`. Key constraints:

- `SendAttempt unique(enrollmentId, stepId)` and `messageId unique` — the backbone of idempotency.
- `Enrollment unique(campaignId, contactId)`, `index(status, nextSendAt)`.
- `Reply unique(mailboxId, providerMessageId)` — polling the same message twice is a no-op.
- `DailyMailboxCounter (mailboxId, date)` — the cap is taken with a conditional upsert (`sent < limit`).
- `Delivery unique(kind, replyId)` — one CRM push and one notification per reply.
