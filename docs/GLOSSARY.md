# Glossary

> Definitions of every term as it is used **in this specific project**. Generic backend definitions are not the goal — these are grounded in the actual code.

---

## A

### Attempt
One execution of `processEmailJob()` for a given BullMQ job. Each attempt calls `incrementNotificationAttempts()`, incrementing `notifications.attempts`. An attempt can succeed (status → `sent`), fail retryably (BullMQ schedules retry), or fail permanently (UnrecoverableError → DLQ).

**See**: `src/workers/email.processor.ts`, `notifications.attempts` column

---

### At-least-once delivery
The system is designed for at-least-once processing under its normal infrastructure and recovery assumptions. The transactional outbox protects against application/relay crashes around recording and publishing work. "At least once" means duplicate processing is possible and must be guarded by idempotency.

**See**: `docs/concepts/at-least-once-delivery.md`

---

## B

### Backoff
The delay between BullMQ retry attempts. Configured as exponential backoff starting at 2000ms: attempt 2 waits ~2s, attempt 3 waits ~4s. Configured in the relay when adding jobs:
```typescript
backoff: { type: "exponential", delay: 2000 }
```

**See**: `src/workers/outbox.relay.ts`

---

### BullMQ
The Node.js queue library backed by Redis. Manages the `email` and `dead-letter-email` queues. Handles job scheduling, retries, delays, and job state persistence. In this project, BullMQ is the **asynchronous work layer** — it does not own business state.

**See**: `src/queues/email.queue.ts`, `src/workers/email.worker.ts`

---

## C

### Claim
The action of transitioning a notification from `pending` (or `processing` on retry) to `processing` in a conditional, atomic `UPDATE ... RETURNING id`. If another worker has already claimed it, the UPDATE returns 0 rows and the job is skipped. This is the primary mechanism preventing duplicate processing.

```sql
UPDATE notifications SET status='processing', updated_at=NOW()
WHERE id=$1 AND (status='pending' OR ($2=true AND status='processing'))
RETURNING id
```

**See**: `src/services/notifications.service.ts → claimNotification()`

---

### claimed_at
A timestamp on the `notification_outbox` table recording when the relay claimed an event for publishing. Events stuck in `publishing` with `claimed_at < NOW() - 5 minutes` are reset to `pending` by the recovery mechanism.

**See**: `src/services/outbox.service.ts → recoverStuckOutboxEvents()`

---

### Concurrent replay guard
When two requests to replay the same DLQ job arrive simultaneously, only one can succeed. The guard is the atomic `UPDATE notifications SET status='pending' WHERE status='failed'` in a transaction — only one transaction can update 1 row; the other gets 0 rows and returns `CONCURRENT_REPLAY`.

**See**: `src/services/dlq.service.ts → replayDlqJob()`

---

## D

### Dead Letter Queue (DLQ)
A BullMQ queue named `dead-letter-email` that holds jobs whose email delivery permanently failed (all retries exhausted or permanent error). Jobs in the DLQ can be inspected and manually replayed via the Internal API.

**See**: `src/queues/dead-letter-email.queue.ts`, `src/services/dlq.service.ts`

---

### Deterministic job ID
A BullMQ job ID that is computed from a fixed property (the outbox event ID) rather than randomly generated. Format: `outbox-{outboxEventId}`. This means if the relay tries to add the same job twice (e.g., after a crash and restart), BullMQ silently rejects the duplicate.

**See**: `src/workers/outbox.relay.ts`

---

### DLQ entry
A BullMQ job in the `dead-letter-email` queue. Its ID is `dlq-{originalJobId}`. Its data is the original `EmailJobData` plus `originalJobId`, `failedReason`, `attemptsMade`, and `replayCount`.

**See**: `src/events/email.events.ts → ensureDlqEntry()`

---

## E

### EmailJobData
The TypeScript interface for data stored in a BullMQ job. Contains `notificationId`, `email`, `type`, `data`, `requestId` (from the outbox payload) plus optional DLQ fields (`replayCount`, `permanentFailure`, `failureCode`, etc.).

**See**: `src/types/email.types.ts`

---

### EmailProvider
The TypeScript interface (`{ send(request: EmailSendRequest): Promise<SendEmailResult> }`) that all email providers must implement. This abstraction allows swapping providers without changing the worker.

**See**: `src/types/email-provider.types.ts`

---

### EmailProviderError
A custom Error subclass with `code: string` and `retryable: boolean`. `retryable: false` causes the processor to set `error.name = UnrecoverableError.name`, preventing BullMQ from scheduling further retries.

**See**: `src/errors/email-provider.error.ts`

---

### Event (outbox event)
A row in the `notification_outbox` table. One event corresponds to one BullMQ job. A notification has one event initially; replay adds a second event (same notification, different outbox row).

---

## F

### Fingerprint (request fingerprint)
A SHA-256 hex hash of the canonically serialized `{ email, type, data }` request body. Stored as `notifications.request_fingerprint`. Used to detect idempotency key reuse with a different payload (returns 409 `IDEMPOTENCY_KEY_REUSED`).

**See**: `src/utils/notification-request.ts → fingerprintEmailNotification()`

---

### FOR UPDATE SKIP LOCKED
A PostgreSQL SELECT modifier used in `claimPendingOutboxEvents()`. When multiple relay instances run concurrently, each will only see rows that are not locked by another transaction. This prevents two relay instances from claiming the same outbox event.

**See**: `src/services/outbox.service.ts → claimPendingOutboxEvents()`

---

## I

### Idempotency
The property that repeating the same operation produces the same result with no additional side effects. In this project, idempotency is enforced at five independent layers: API, Relay, Worker DB claim, Provider Redis lock, and Provider HTTP header.

**See**: `docs/concepts/idempotency.md`

---

### Idempotency key
A client-supplied string (via the `Idempotency-Key` HTTP header) that uniquely identifies a request. The same key can be sent multiple times; only the first creates a new notification. Max 255 characters, no whitespace, stored as `notifications.idempotency_key` (UNIQUE constraint).

**See**: `src/middleware/request-id.middleware.ts`, `src/controllers/notification.controller.ts`

---

## L

### Liveness
The HTTP health check at `GET /health`. Returns 200 always if the process is running. Does not check dependencies.

**See**: `src/controllers/health.controller.ts → getHealth()`

---

## M

### MAX_REPLAYS
The maximum number of times a notification can be manually replayed from the DLQ. Currently `3`. After this, replaying returns `MAX_REPLAYS_EXCEEDED` (409). Prevents infinite DLQ → replay → fail → DLQ loops.

**See**: `src/services/dlq.service.ts`

---

### Metrics
In-memory counters, gauges, and timings tracked per process. Exposed at `GET /internal/metrics`. Reset on process restart. Not exported to an external monitoring system (NOT IMPLEMENTED).

**See**: `src/utils/metrics.ts`, `src/controllers/queue.controller.ts`

---

## N

### Notification
A row in the `notifications` table. Represents one intent to send one email to one address of one type. Has a status state machine: `pending → processing → sent` or `pending → processing → failed`.

**See**: `src/types/notification.types.ts`

---

## O

### Outbox
Short for "transactional outbox". The `notification_outbox` table holds records of pending queue publications. The relay polls this table and publishes to BullMQ. This pattern decouples the API from the queue while preserving crash safety.

**See**: `docs/concepts/transactional-outbox.md`

---

### Outbox relay
The process that polls `notification_outbox` for pending events, claims them, publishes them to BullMQ, and marks them as published. Also runs `recoverStuckOutboxEvents()` each cycle.

**See**: `src/workers/outbox.relay.ts`

---

## P

### Permanent failure
A provider error where `retryable: false`. The processor sets `error.name = UnrecoverableError.name` so BullMQ does not schedule further retries. The job moves to `failed` immediately regardless of remaining attempts.

**See**: `src/workers/email.processor.ts`

---

### Processing
A transient notification status meaning "a worker has claimed this notification and is actively attempting delivery". On a retry, `claimNotification(isRetry=true)` allows re-claiming a `processing` row.

---

### Provider idempotency
A Redis-based lock preventing the same notification from being sent twice by two concurrent workers (or by a worker retry before the previous attempt's result was persisted). Key: `email:idempotency:notification-{id}`, TTL 3600s.

**See**: `src/providers/email-idempotency.ts`

---

## Q

### QueueEvents
A BullMQ class that listens to job lifecycle events (`completed`, `failed`) via Redis pub/sub. Used in this project to detect failed jobs and route them to the DLQ. Runs as a separate process.

**See**: `src/events/email.events.ts`, `src/events/run-email-events.ts`

---

## R

### Readiness
The HTTP check at `GET /readiness`. Queries PostgreSQL with `SELECT 1`. Returns 200 if the DB is reachable, 503 if not. Used by orchestrators (e.g., Kubernetes) to determine if the process should receive traffic.

**See**: `src/controllers/health.controller.ts → getReadiness()`

---

### Reconciliation
A periodic (every 30s) scan of the BullMQ `failed` job list to detect exhausted jobs that the QueueEvents listener missed. For each missed job, runs the same DLQ routing logic as `processFailedJob`.

**See**: `src/events/email.events.ts → reconcileExhaustedJobs()`, `src/events/run-email-events.ts`

---

### Relay
See **Outbox relay**.

---

### Replay
The process of retrying a failed notification by: (1) atomically resetting status from `failed` → `pending` and creating a new outbox event, then (2) the relay picks it up and re-publishes to BullMQ. Limited to `MAX_REPLAYS = 3`.

**See**: `src/services/dlq.service.ts → replayDlqJob()`

---

### replayCount
A counter stored in the DLQ job's `EmailJobData` tracking how many times this notification has been manually replayed. Starts at 0. Incremented by each successful replay. Used to enforce `MAX_REPLAYS`.

---

### Request ID
A UUID (or client-supplied value) that uniquely identifies a single HTTP request. Attached to all log lines for that request. Returned in the `X-Request-Id` response header.

**See**: `src/middleware/request-id.middleware.ts`

---

### Retryable error
A provider error where `retryable: true`. BullMQ schedules a retry with exponential backoff. The notification status stays in `processing`.

**See**: `src/errors/email-provider.error.ts`, `src/providers/resend-email.provider.ts`

---

## S

### Stale claim
An outbox row with `status='publishing'` and `claimed_at < NOW() - 5 minutes`. This indicates the relay crashed between claiming and publishing (or between publishing and marking as published). Reset to `pending` by `recoverStuckOutboxEvents()`.

**See**: `src/services/outbox.service.ts → recoverStuckOutboxEvents()`

---

## T

### Transactional outbox
A reliability pattern where a message to be published to a queue is written to a database table (the outbox) inside the same transaction as the business entity it accompanies. A background relay then reads the outbox and publishes to the queue. This guarantees that if the transaction commits, the message will eventually be published, even if the process crashes immediately after the commit.

**See**: `docs/concepts/transactional-outbox.md`

---

## U

### UnrecoverableError
A BullMQ error class name. When a job throws an error with `error.name = "UnrecoverableError"`, BullMQ moves the job directly to `failed` without scheduling retries, regardless of the configured `attempts`. Used in this project to handle permanent provider errors.

**See**: `src/workers/email.processor.ts`

---

## W

### Worker
The process (`npm run worker`) that dequeues BullMQ jobs from the `email` queue and processes them. Implemented as a BullMQ `Worker` with `concurrency: 2` and a rate limiter of 2 jobs/second. The actual processing logic is in `email.processor.ts`.

**See**: `src/workers/email.worker.ts`, `src/workers/email.processor.ts`
