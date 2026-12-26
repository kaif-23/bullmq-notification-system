# BullMQ Notification System — Start Here

> **This is your entry point.** If you have forgotten everything about this project, start reading here. Every major topic links to a deeper document. Do not skip this file.

---

## 1. What Is This Project?

A **learning-focused, production-style email notification backend** built with Node.js, TypeScript, Express, PostgreSQL, Redis, and BullMQ.

It exposes a single public API endpoint to accept an email notification request. The notification is durably stored in PostgreSQL, forwarded to a Redis-backed BullMQ queue via a transactional outbox, delivered by an email provider, and if anything fails, the failure is routed to a Dead Letter Queue (DLQ) where it can be manually replayed.

**It is not a toy.** Every component implements the same reliability patterns found in real distributed systems: idempotency, at-least-once delivery, transactional outbox, retry with exponential backoff, DLQ, crash-safe replay, and reconciliation.

---

## 2. Why Was It Built?

The goal is **not** simply to send emails. The goal is to learn — from first principles — how a real backend service is:

- designed and structured
- made reliable and idempotent
- tested with a real database and queue
- secured at the API boundary
- observed through structured logging and metrics
- recovered from failures
- debugged when something goes wrong

Every architectural decision was made intentionally, and documented in [`docs/decisions/architecture-decisions.md`](./decisions/architecture-decisions.md).

---

## 3. The Mental Model (Read This First)

### Normal path

```
Client
  |  POST /api/v1/notifications/email
  v
Express API  <--- validates request, checks idempotency key
  |
  v
PostgreSQL  <--- BEGIN transaction
  |  INSERT notifications (status='pending')
  |  INSERT notification_outbox (status='pending')
  +--- COMMIT
  |
  v
Outbox Relay (polls every 5 seconds)
  |  SELECT FOR UPDATE SKIP LOCKED
  |  emailQueue.add(jobId='outbox-{N}')
  |  UPDATE outbox SET status='published'
  |
  v
BullMQ / Redis  "email" queue
  |
  v
Email Worker
  |  claimNotification() -> status='processing'
  |  provider.send() -> email delivered
  |  markNotificationSent() -> status='sent'
  |
  v
Email Provider (Resend or Simulated)
```

### Failure path

```
Email Worker fails
  |  throws error
  v
BullMQ retries (up to 3 attempts, exponential backoff starting 2s)
  |
  v (all retries exhausted OR permanent error)
QueueEvents listener
  |  markNotificationFailed() -> status='failed'
  |  deadLetterEmailQueue.add(jobId='dlq-outbox-{N}')
  |
  v
DLQ (dead-letter-email queue in Redis)
  |
  v (manual operator action)
POST /internal/dlq/{jobId}/retry
  |  BEGIN transaction
  |  UPDATE notifications SET status='pending'  (was 'failed')
  |  INSERT notification_outbox  (new outbox event)
  |  COMMIT
  |
  v
Outbox Relay picks up new outbox event -> BullMQ -> Worker -> Provider
```

---

## 4. Architecture Map

- **[ARCHITECTURE.md](./ARCHITECTURE.md)** — System-level design, component ownership, communication model, failure boundaries, and recovery mechanisms.
- **[architecture/components.md](./architecture/components.md)** — What each runtime component does, which files implement it, and what it owns.
- **[architecture/dependency-map.md](./architecture/dependency-map.md)** — How components depend on each other.

---

## 5. The Main Request Journey (Step by Step)

| Step | What Happens | Component | Key File |
|------|-------------|-----------|----------|
| 1 | HTTP request arrives | Express | `src/app.ts` |
| 2 | X-Request-Id generated or validated | Middleware | `src/middleware/request-id.middleware.ts` |
| 3 | Idempotency-Key + body validated | Controller | `src/controllers/notification.controller.ts` |
| 4 | Request fingerprinted (SHA-256) | Util | `src/utils/notification-request.ts` |
| 5 | BEGIN PostgreSQL transaction | Service | `src/services/notifications.service.ts` |
| 6 | INSERT notification (ON CONFLICT DO NOTHING) | DB | notifications table |
| 7 | INSERT outbox event | DB | notification_outbox table |
| 8 | COMMIT — both rows durable together | DB | |
| 9 | Return 201 (or 200 if idempotent replay) | API | |
| 10 | Relay polls, claims outbox row (FOR UPDATE SKIP LOCKED) | Relay | `src/workers/outbox.relay.ts` |
| 11 | BullMQ job added with stable jobId=outbox-{N} | Queue | `src/queues/email.queue.ts` |
| 12 | Worker claims notification (conditional UPDATE) | Worker | `src/workers/email.processor.ts` |
| 13 | Redis idempotency lock acquired (SET NX) | Provider | `src/providers/email-idempotency.ts` |
| 14 | Email provider called | Provider | `src/providers/resend-email.provider.ts` |
| 15 | notification status -> sent | DB | notifications.status |

- **[SYSTEM-FLOW.md](./SYSTEM-FLOW.md)** — Full narrative of every step.
- **[DATA-FLOW.md](./DATA-FLOW.md)** — State changes across DB + Redis + Queue at each step.
- **[flows/01-api-request.md](./flows/01-api-request.md)** — Deep dive into the API layer.

---

## 6. What Happens When Things Fail?

**[FAILURE-FLOW.md](./FAILURE-FLOW.md)** — Failure matrix: every failure mode, what happens, how it is detected, how it is recovered, and what data is at risk.

Key failure scenarios documented:
- Database transaction rollback
- Relay crash before/after publishing
- Stuck outbox events and recovery
- Worker crash mid-processing
- Provider timeout, 429, 5xx, auth failure
- Retry exhaustion and DLQ routing
- DLQ replay failure
- Concurrent replay protection

---

## 7. Core Concepts to Understand (in this order)

**LEVEL 1 — Before reading anything else:**
1. Notification state machine — `pending -> processing -> sent | failed`
2. [Idempotency](./concepts/idempotency.md) — why every request needs an idempotency key
3. [Transactional outbox](./concepts/transactional-outbox.md) — why notifications and queue jobs are never written separately
4. [At-least-once delivery](./concepts/at-least-once-delivery.md) — what that means and why it requires idempotency

**LEVEL 2 — Queue mechanics:**
5. [Retry and backoff](./concepts/retries.md) — retryable vs permanent errors
6. [Dead-letter queue](./concepts/dead-letter-queue.md) — what the DLQ is and why it exists

**LEVEL 3 — Recovery:**
7. [Replay](./concepts/replay.md) — how failed notifications are retried manually
8. [Reconciliation](./concepts/reconciliation.md) — the periodic safety net

---

## 8. Project Phase Timeline

| Phase | Goal | Key Concepts Introduced | Status |
|-------|------|------------------------|--------|
| Phase 1 | Foundation: Express + PostgreSQL + BullMQ | HTTP API, queue, worker, notifications table | IMPLEMENTED |
| Phase 1 Cleanup | Code quality, error handling, graceful shutdown | Error middleware, shutdown signals | IMPLEMENTED |
| Phase 1.5 | Reliability hardening | Deterministic job IDs, FOR UPDATE SKIP LOCKED, claim guards | IMPLEMENTED |
| Phase 2 | Production API | Idempotency, request fingerprinting, validation, request IDs | IMPLEMENTED |
| Phase 3 | Database engineering | Migrations, schema constraints, indexes, outbox claimed_at | IMPLEMENTED |
| Phase 4 | Automated testing | Vitest integration tests, fakes, test isolation | IMPLEMENTED |
| Phase 5 | Email provider abstraction | EmailProvider interface, Resend, simulated, provider idempotency | IMPLEMENTED |
| Phase 6 | Security | Internal API auth, timing-safe key comparison, input sanitization | IMPLEMENTED |
| Phase 7 | Observability | Structured logging, in-memory metrics, health/readiness, queue/outbox visibility | IMPLEMENTED |
| Phase 8 | Docker deployment | DEFERRED |
| Phase 9 | CI/CD | DEFERRED |
| Phase 10 | Load testing / scaling | NEXT |
| Phase 11 | Incident simulation | NOT IMPLEMENTED |

- **[phases/](./phases/)** — Per-phase deep-dive documents.

---

## 9. If You Want to Modify Something

**[CHANGE-SAFETY-GUIDE.md](./CHANGE-SAFETY-GUIDE.md)** — What to check before changing: notification schema, queue config, provider, states, outbox behavior.

---

## 10. If Something Is Broken

**[DEBUGGING-GUIDE.md](./DEBUGGING-GUIDE.md)** — Symptom-by-symptom trace: stuck notifications, failed notifications, DLQ issues, duplicate sends, relay not working.

---

## 11. If You Forgot a Concept

- **[GLOSSARY.md](./GLOSSARY.md)** — All project-specific terms with exact meanings in this codebase.
- **[concepts/](./concepts/)** — Deep-dive concept documents.

---

## 12. Quick Navigation

| What you need | Where to go |
|---|---|
| What the system does | [ARCHITECTURE.md](./ARCHITECTURE.md) |
| Full request flow | [SYSTEM-FLOW.md](./SYSTEM-FLOW.md) |
| State changes at each step | [DATA-FLOW.md](./DATA-FLOW.md) |
| All failure scenarios | [FAILURE-FLOW.md](./FAILURE-FLOW.md) |
| Debugging a problem | [DEBUGGING-GUIDE.md](./DEBUGGING-GUIDE.md) |
| Making a change safely | [CHANGE-SAFETY-GUIDE.md](./CHANGE-SAFETY-GUIDE.md) |
| All concept explanations | [concepts/](./concepts/) |
| Runtime processes | [architecture/runtime-processes.md](./architecture/runtime-processes.md) |
| Database schema | [architecture/data-model.md](./architecture/data-model.md) |
| Redis keys | [architecture/redis-model.md](./architecture/redis-model.md) |
| BullMQ queues | [architecture/queue-model.md](./architecture/queue-model.md) |
| Why decisions were made | [decisions/architecture-decisions.md](./decisions/architecture-decisions.md) |
| All terms defined | [GLOSSARY.md](./GLOSSARY.md) |
| Local dev setup | [operations/local-development.md](./operations/local-development.md) |
| Environment variables | [operations/environment-configuration.md](./operations/environment-configuration.md) |

---

## 13. Learning Path (Recommended Reading Order)

### LEVEL 1 — Understand the system
1. This file (START-HERE.md)
2. [ARCHITECTURE.md](./ARCHITECTURE.md)
3. [SYSTEM-FLOW.md](./SYSTEM-FLOW.md)

### LEVEL 2 — Understand the data
4. [DATA-FLOW.md](./DATA-FLOW.md)
5. [architecture/data-model.md](./architecture/data-model.md)
6. [architecture/redis-model.md](./architecture/redis-model.md)
7. [architecture/queue-model.md](./architecture/queue-model.md)

### LEVEL 3 — Understand reliability
8. [concepts/idempotency.md](./concepts/idempotency.md)
9. [concepts/transactional-outbox.md](./concepts/transactional-outbox.md)
10. [concepts/at-least-once-delivery.md](./concepts/at-least-once-delivery.md)
11. [concepts/retries.md](./concepts/retries.md)
12. [concepts/dead-letter-queue.md](./concepts/dead-letter-queue.md)
13. [concepts/replay.md](./concepts/replay.md)
14. [concepts/reconciliation.md](./concepts/reconciliation.md)

### LEVEL 4 — Understand implementation
15. [flows/01-api-request.md](./flows/01-api-request.md)
16. [flows/02-idempotency.md](./flows/02-idempotency.md)
17. [flows/03-transactional-outbox.md](./flows/03-transactional-outbox.md)
18. [flows/04-outbox-relay.md](./flows/04-outbox-relay.md)
19. [flows/05-bullmq-processing.md](./flows/05-bullmq-processing.md)
20. [flows/07-provider-delivery.md](./flows/07-provider-delivery.md)

### LEVEL 5 — Understand operations
21. [operations/metrics.md](./operations/metrics.md)
22. [operations/health-readiness.md](./operations/health-readiness.md)
23. [DEBUGGING-GUIDE.md](./DEBUGGING-GUIDE.md)
24. [operations/dlq-operations.md](./operations/dlq-operations.md)
25. [operations/recovery-runbook.md](./operations/recovery-runbook.md)

### LEVEL 6 — Understand evolution
26. [phases/](./phases/) — all phase documents
27. [decisions/architecture-decisions.md](./decisions/architecture-decisions.md)
28. [CHANGE-SAFETY-GUIDE.md](./CHANGE-SAFETY-GUIDE.md)

---

## 14. 5-Minute Refresher

If you only have 5 minutes and need to remember this project:

**What it does**: Accepts `POST /api/v1/notifications/email`, stores it in PostgreSQL with an outbox event in the same transaction, relays to BullMQ every 5 seconds, worker calls the email provider, status transitions: `pending -> processing -> sent`.

**Why it's safe**: The notification and outbox event are written together atomically. If the relay crashes before publishing, the outbox row is still there. If the worker crashes, BullMQ retries. If all retries fail, QueueEvents moves it to the DLQ. The DLQ can be manually replayed, and replay also goes through the outbox.

**Four processes**:
- `npm run dev` — API server
- `npm run worker` — email worker (uses ResendEmailProvider)
- `npm run relay` — outbox relay (polls every 5s)
- `npm run events` — queue events + DLQ + reconciliation

**Key idempotency layers**:
1. DB `ON CONFLICT DO NOTHING` on `idempotency_key`
2. BullMQ stable `jobId = outbox-{outboxId}` (prevents duplicate jobs from relay retries)
3. DB `claimNotification()` conditional UPDATE (prevents two workers processing same notification)
4. Redis `SET NX` per `notification-{id}` (prevents duplicate provider calls)

**Current gaps**: Metrics are in-memory only (not exported to Prometheus/StatsD), no Docker, no CI/CD, no load testing completed.

**Tests**: All integration tests in `tests/integration/`. Require real PostgreSQL and Redis. Run with `npm test`.
