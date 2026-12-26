# Architecture

> **Read [START-HERE.md](./START-HERE.md) first if you haven't already.**

This document describes the system from the highest level downward — from purpose to processes to components to communication to data to failures and recovery.

---

## Level 1 — System Purpose

This system accepts an email notification request, durably stores it in PostgreSQL, asynchronously delivers it to an email provider, and recovers from any failure at any point in that pipeline.

The pipeline is designed around one non-negotiable property: **a notification that enters the system is never silently lost**, even if any single process crashes at any point.

---

## Level 2 — High-Level Architecture

```
                    ┌─────────────────────────────┐
                    │         CLIENT               │
                    └──────────────┬───────────────┘
                                   │ HTTP POST
                                   │ Idempotency-Key header
                                   ▼
                    ┌─────────────────────────────┐
                    │       EXPRESS API            │
                    │   src/app.ts / server.ts     │
                    │                             │
                    │  ┌─ Validation              │
                    │  ├─ Fingerprinting           │
                    │  └─ Request ID              │
                    └──────────────┬───────────────┘
                                   │ createNotificationWithOutbox()
                                   │ (atomic DB transaction)
                                   ▼
          ┌─────────────────────────────────────────────────────────┐
          │                   POSTGRESQL                             │
          │                                                         │
          │   notifications             notification_outbox          │
          │   ─────────────            ──────────────────           │
          │   id                       id                           │
          │   idempotency_key (UNIQUE) notification_id (FK)         │
          │   email                    event_type                   │
          │   type                     payload (JSONB)              │
          │   request_fingerprint      status: pending|publishing   │
          │   status: pending|         claimed_at                   │
          │     processing|sent|failed published_at                 │
          │   attempts                                              │
          └────────────────────────────┬────────────────────────────┘
                                        │
                              (poll every 5s)
                                        │ SELECT FOR UPDATE SKIP LOCKED
                                        │
                    ┌───────────────────▼─────────────────────────┐
                    │            OUTBOX RELAY                      │
                    │   src/workers/outbox.relay.ts               │
                    │                                             │
                    │  Claim -> Publish -> Mark published         │
                    │  Recover stuck events (5 min timeout)       │
                    └───────────────────┬─────────────────────────┘
                                        │ emailQueue.add()
                                        │ jobId = outbox-{N}
                                        ▼
          ┌─────────────────────────────────────────────────────────┐
          │              REDIS / BULLMQ                              │
          │                                                         │
          │   "email" queue              "dead-letter-email" queue  │
          │   ─────────────              ──────────────────────    │
          │   waiting jobs               jobs that failed all      │
          │   active jobs                retries or had permanent   │
          │   completed jobs             provider errors            │
          │   failed jobs                                           │
          │   delayed jobs (retry)                                  │
          └────────────────┬─────────────────────────────────────────┘
                            │ job dequeued
                            │
          ┌─────────────────▼────────────────────────────────────────┐
          │               EMAIL WORKER                                │
          │   src/workers/email.worker.ts                            │
          │   src/workers/email.processor.ts                         │
          │                                                          │
          │   concurrency=2, limiter: 2 jobs/sec                     │
          │   claimNotification() — conditional DB UPDATE            │
          │   acquireEmailIdempotency() — Redis SET NX               │
          └──────────────────┬────────────────────────────────────────┘
                              │ provider.send()
                              │
          ┌───────────────────▼──────────────────────────────────────┐
          │             EMAIL PROVIDER                                │
          │   src/providers/resend-email.provider.ts   (production)  │
          │   src/providers/simulated-email.provider.ts (dev/test)   │
          │                                                          │
          │   Idempotency key passed to provider API                 │
          └──────────────────────────────────────────────────────────┘
```

---

## Level 3 — Runtime Processes and Their Responsibilities

The system runs as **four separate Node.js processes**. Each has its own entrypoint, lifecycle, and shutdown handler.

| Process | npm script | Entrypoint | Responsibility |
|---------|-----------|-----------|----------------|
| **API server** | `npm run dev` | `src/server.ts` | Accept HTTP requests; write notification + outbox atomically to PostgreSQL |
| **Email worker** | `npm run worker` | `src/workers/run-email-worker.ts` | Pull jobs from BullMQ; call email provider; update notification status |
| **Outbox relay** | `npm run relay` | `src/workers/run-outbox-relay.ts` | Poll PostgreSQL outbox; publish pending events to BullMQ; recover stuck events |
| **Queue events** | `npm run events` | `src/events/run-email-events.ts` | Listen to BullMQ job lifecycle events; route permanent failures to DLQ; run reconciliation every 30s |

> **Each process can be scaled independently.** Multiple relays can run safely because of `FOR UPDATE SKIP LOCKED`. Multiple workers can run safely because of the DB claim guard and Redis idempotency.

See **[architecture/runtime-processes.md](./architecture/runtime-processes.md)** for details on each process, its startup, shutdown, and failure behavior.

---

## Level 4 — Component Communication

```
API Server  ──[PostgreSQL]──>  Outbox Relay
              (shared DB)

Outbox Relay ──[Redis/BullMQ]──> Email Worker
              (shared queue)

Email Worker ──[PostgreSQL]──>  (status updates)
              (shared DB)

QueueEvents ──[Redis pub/sub]──> (receives job events from BullMQ)
             ──[Redis/BullMQ]──> (writes to DLQ queue)
             ──[PostgreSQL]──>   (marks notifications failed)

Internal API ──[Redis/BullMQ]──> (reads DLQ, triggers replay)
             ──[PostgreSQL]──>   (reads notifications, creates outbox)
```

### Communication rules
- The API server **never writes to Redis or BullMQ directly**. It only writes to PostgreSQL. The relay bridges the two.
- The relay **never writes to PostgreSQL business state** (notifications table). It only reads/writes the outbox.
- The email worker **only reads from BullMQ and writes to PostgreSQL** (notification status).
- QueueEvents is **read-only on BullMQ events** and writes to both PostgreSQL (notification status) and BullMQ (DLQ entries).

---

## Level 5 — Persistent State

### PostgreSQL (durable business state)

The source of truth for notification lifecycle. Three tables:

```
notifications         — one row per unique idempotency_key
notification_outbox   — one row per queue publish event (including replays)
schema_migrations     — migration tracking with SHA-256 checksums
```

See **[architecture/data-model.md](./architecture/data-model.md)** for full schema.

### Redis (ephemeral work state + idempotency locks)

Two categories of Redis data:
1. **BullMQ queue data** — jobs in the `email` and `dead-letter-email` queues
2. **Provider idempotency locks** — `email:idempotency:notification-{id}` keys (TTL 3600s)

Redis state can be lost and rebuilt (from the PostgreSQL outbox) **except for provider idempotency locks**. If Redis loses its data, a retry could re-send an email.

See **[architecture/redis-model.md](./architecture/redis-model.md)** for full key inventory.

---

## Level 6 — Failure Boundaries

| Boundary | What fails | What is safe |
|----------|-----------|--------------|
| API server crash before commit | Nothing written | Request lost; client must retry |
| API server crash after commit | Notification + outbox in DB | Relay will pick up and publish |
| Relay crash before publishing | Outbox row stuck in `publishing` | Recovered after 5 min by `recoverStuckOutboxEvents()` |
| Relay crash after publishing | Job already in BullMQ | Relay may try to publish again; stable jobId prevents duplicate |
| Worker crash during processing | Notification stuck in `processing` | BullMQ retries; `claimNotification` allows retry to re-claim |
| Worker permanent failure | All retries exhausted | QueueEvents creates DLQ entry; manual replay required |
| QueueEvents crash | May miss DLQ routing | Reconciliation (every 30s) catches exhausted jobs that weren't routed |
| DLQ replay crash after commit | Notification is `pending`; outbox event created | Relay will publish next cycle; safe |
| Redis failure | BullMQ unavailable | Relay cannot publish; API continues to accept (outbox accumulates); worker blocked |

---

## Level 7 — Recovery Mechanisms

| Mechanism | Trigger | Implementation |
|-----------|---------|----------------|
| BullMQ automatic retry | Worker throws retryable error | `attempts: 3`, `backoff: exponential 2s` in relay |
| Outbox stuck recovery | `claimed_at < NOW() - 5min AND status='publishing'` | `recoverStuckOutboxEvents()` called each relay cycle |
| Deterministic job ID | relay crash + retry | `jobId = outbox-{outboxId}` prevents duplicate BullMQ jobs |
| DB claim guard | Worker crash + BullMQ retry | `claimNotification()` conditional UPDATE allows retry re-claim |
| Redis idempotency CAS | Two workers race | Lua CAS script in `acquireEmailIdempotency()` |
| QueueEvents DLQ routing | All retries exhausted | `processFailedJob()` marks failed + creates DLQ entry |
| Reconciliation | 30s interval timer | `reconcileExhaustedJobs()` catches missed DLQ routing |
| DLQ replay | Manual operator call | `replayDlqJob()` uses transactional outbox; max 3 replays |

---

## Level 8 — Observability

### Structured logging
All processes write JSON log lines to stdout/stderr. Every event has a named key and a context object.

Key log events:
- `email_job_started`, `email_job_completed`, `email_job_failed`, `email_job_skipped`
- `outbox_events_claimed`, `outbox_event_published`, `outbox_stale_claims_recovered`
- `notification_created`, `notification_marked_failed`, `dlq_permanent_failure_detected`
- `dlq_replay_queued`, `dlq_replay_concurrent`, `dlq_replay_limit_reached`

### In-memory metrics (NOT EXPORTED)
Counters and timings tracked in process memory. Exposed via `GET /internal/metrics`.

> **Gap**: Metrics reset on every process restart. There is no Prometheus or StatsD exporter. This is a known gap documented in [decisions/tradeoffs.md](./decisions/tradeoffs.md).

### Health and readiness
- `GET /health` — always returns 200 (liveness)
- `GET /readiness` — queries `SELECT 1` on PostgreSQL; returns 503 if down

> **Gap**: Worker and relay processes have no health/readiness endpoints.

See **[operations/metrics.md](./operations/metrics.md)** and **[operations/health-readiness.md](./operations/health-readiness.md)**.

---

## Level 9 — Scaling

### Current configuration
- Worker: `concurrency: 2`, rate limiter `max: 2 per 1000ms`
- Relay: single loop with 5s poll interval, processes up to 10 events per cycle
- API: single Express process

### Horizontal scaling
- **Multiple relays**: safe via `FOR UPDATE SKIP LOCKED` and deterministic job IDs
- **Multiple workers**: safe via DB claim guard and Redis idempotency
- **Multiple API servers**: safe via `ON CONFLICT DO NOTHING` on idempotency_key

> **Gap**: Load testing, scaling limits, and tuning are NOT IMPLEMENTED (Phase 10 deferred).

---

## Architecture ASCII Diagram (Full System)

```
  [CLIENT]
     |
     | POST /api/v1/notifications/email
     | Idempotency-Key, X-Request-Id
     v
  [API SERVER]  src/server.ts, src/app.ts
     |   Validate -> Fingerprint -> Transaction
     |
     v
  [POSTGRESQL]
     |   notifications  (pending)
     |   notification_outbox  (pending)
     |   (committed atomically)
     |
     | (poll 5s, FOR UPDATE SKIP LOCKED)
     v
  [OUTBOX RELAY]  src/workers/outbox.relay.ts
     |   claim -> publish -> mark published
     |   recover stuck events (5 min threshold)
     |
     v
  [BULLMQ "email" queue]  Redis
     |   jobId = outbox-{outboxId}
     |   attempts=3, backoff=exponential 2s
     |
     | (worker pulls job)
     v
  [EMAIL WORKER]  src/workers/email.processor.ts
     |   claimNotification() -> status=processing
     |   acquireEmailIdempotency() -> Redis SET NX
     |
     v
  [EMAIL PROVIDER]
     |   SimulatedEmailProvider (dev/test)
     |   ResendEmailProvider (production)
     |
     | (success path)
     v
  [POSTGRESQL]
     |   markNotificationSent() -> status=sent
     |   markEmailIdempotencySent() -> Redis key="sent"

  --- FAILURE PATH ---

  [EMAIL WORKER] throws error
     |
     | (retryable) -> BullMQ delays, retries
     | (permanent) -> UnrecoverableError -> no more retries
     v
  [QUEUEEVENTS]  src/events/email.events.ts
     |   markNotificationFailed() -> status=failed
     |   deadLetterEmailQueue.add()
     |   reconcileExhaustedJobs() every 30s
     v
  [BULLMQ "dead-letter-email" queue]
     |
     | (operator calls)
     v
  [INTERNAL API]  POST /internal/dlq/{jobId}/retry
     |   Validate -> Atomic transaction:
     |     status failed -> pending
     |     INSERT notification_outbox (new event)
     |   COMMIT
     |   Remove DLQ job (best-effort)
     v
  [OUTBOX RELAY picks up new event -> BullMQ -> Worker -> Provider]
```

---

## Can I Trace This?

1. Why do we need four separate processes instead of one?
2. What happens to notifications if the relay process goes down for 10 minutes?
3. Why does the API never write to Redis directly?
4. Which component is responsible for marking a notification as `failed`?
5. What guarantees that two relay instances don't publish the same outbox event?
6. What guarantees that two workers don't send the same email?
7. Which component owns permanent business state (the notifications table)?
8. Which component owns transient work state (queue jobs)?
9. What is the recovery path when Redis is unavailable?
10. Why does the relay use a deterministic `jobId` instead of letting BullMQ generate one?
