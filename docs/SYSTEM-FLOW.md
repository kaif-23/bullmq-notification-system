# System Flow

> Full end-to-end narrative of what happens from HTTP request to email delivery and every alternative path.
> For state changes at each step see [DATA-FLOW.md](./DATA-FLOW.md).
> For failure scenarios see [FAILURE-FLOW.md](./FAILURE-FLOW.md).

---

## Flow 1 — New Notification (Happy Path)

### Step 1: HTTP Request Arrives

```
Client sends:
  POST /api/v1/notifications/email
  Idempotency-Key: abc-123
  X-Request-Id: req-xyz  (optional)
  Content-Type: application/json

  { "email": "user@example.com", "type": "account-verification", "data": { "orderId": "order-1" } }
```

The request enters Express, hits the `requestIdMiddleware` which either validates the supplied `X-Request-Id` or generates a UUID. The middleware writes `res.locals.requestId` and sets the `X-Request-Id` response header.

**File**: `src/middleware/request-id.middleware.ts`

If `X-Request-Id` is supplied but longer than 128 characters or contains non-visible characters, the middleware **immediately returns 400** with `INVALID_REQUEST_ID`. The rest of the request is not processed.

---

### Step 2: Validation

The request reaches `createEmailNotification` in the notification controller.

**Idempotency-Key validation** (`src/controllers/notification.controller.ts`):
- Must be present
- Must be ≤255 characters
- Must contain no whitespace (regex `^\S+$`)

**Body validation**:
- Body must be a plain object (not an array, not null, not a string)
- No unexpected fields allowed (strict allowlist: `email`, `type`, `data`)
- `email`: must match `\S+@\S+\.\S+`
- `type`: non-empty string, ≤100 characters
- `data`: must be a plain object

Any validation failure returns 400 with a structured error body.

---

### Step 3: Request Fingerprinting

```typescript
// src/utils/notification-request.ts
fingerprintEmailNotification({ email, type, data })
  → sortKeys(request)         // recursively sort JSON keys alphabetically
  → JSON.stringify()
  → SHA-256 hex digest
```

The fingerprint is a deterministic, canonical hash of `{ email, type, data }`. It is stored in `notifications.request_fingerprint` and used to detect idempotency key reuse with a different payload.

---

### Step 4: Atomic PostgreSQL Transaction

```typescript
// src/services/notifications.service.ts → createNotificationWithOutbox()
BEGIN

INSERT INTO notifications (idempotency_key, email, type, request_fingerprint)
  VALUES ($1, $2, $3, $4)
  ON CONFLICT (idempotency_key) DO NOTHING
  RETURNING *

IF rows = 0 (conflict → idempotent request):
  SELECT * FROM notifications WHERE idempotency_key = $1
  IF request_fingerprint MATCHES → COMMIT → return { created: false }
  IF request_fingerprint MISMATCHES → ROLLBACK → return { conflict: true }

IF rows = 1 (new notification):
  INSERT INTO notification_outbox (notification_id, event_type, payload)
  COMMIT → return { created: true, notification }
```

This is the **transactional outbox**. The notification row and the outbox event are committed together. If either INSERT fails, both are rolled back. There is no window where the notification exists without a corresponding outbox event.

See **[concepts/transactional-outbox.md](./concepts/transactional-outbox.md)**.

---

### Step 5: API Response

- New notification: `201 Created` with `{ notificationId, status: "pending" }`
- Idempotent repeat (same key, same payload): `200 OK` with the existing notification
- Idempotency conflict (same key, different payload): `409 Conflict` with `IDEMPOTENCY_KEY_REUSED`

---

### Step 6: Outbox Relay Polling

Every 5 seconds, the relay calls `runRelayOnce()`.

```typescript
// src/workers/outbox.relay.ts
claimPendingOutboxEvents()
  BEGIN
  SELECT * FROM notification_outbox WHERE status='pending'
    ORDER BY id LIMIT 10
    FOR UPDATE SKIP LOCKED
  UPDATE notification_outbox SET status='publishing', claimed_at=NOW()
  COMMIT
  return events
```

`FOR UPDATE SKIP LOCKED` means:
- If another relay instance is claiming the same row at the same time, it is skipped, not blocked.
- Each relay instance gets a non-overlapping set of events.

After claiming, for each event:

```typescript
emailQueue.add(
  event.event_type,
  event.payload,
  {
    jobId: `outbox-${event.id}`,   // deterministic — relay retries cannot create duplicates
    attempts: 3,
    backoff: { type: "exponential", delay: 2000 }
  }
)
markOutboxPublished(event.id)
  → UPDATE notification_outbox SET status='published' WHERE status='publishing'
```

**File**: `src/workers/outbox.relay.ts`

---

### Step 7: BullMQ Job Processing

The `email` worker (concurrency: 2, rate limiter: 2/sec) dequeues the job and calls `processEmailJob`.

```typescript
// src/workers/email.processor.ts
claimNotification(notificationId, isRetry=false)
  UPDATE notifications
  SET status='processing', updated_at=NOW()
  WHERE id=$1 AND (status='pending' OR ($2=true AND status='processing'))
  RETURNING id
  → if rowCount=0: log email_job_skipped, return early (already claimed or processed)

incrementNotificationAttempts(notificationId)
  UPDATE notifications SET attempts=attempts+1

provider.send({ to: email, idempotencyKey: `notification-${notificationId}` })
```

**File**: `src/workers/email.processor.ts`

---

### Step 8: Email Provider Delivery

**Simulated** (dev/test): Simulates a 100ms send operation. Uses the same Redis idempotency mechanism.

**Resend** (production): Calls `https://api.resend.com/emails` with:
- `Authorization: Bearer ${apiKey}`
- `Idempotency-Key: notification-{id}` header (Resend supports idempotent requests)

Both providers call `acquireEmailIdempotency()` first, which uses Redis `SET NX` to prevent concurrent duplicate sends.

**File**: `src/providers/resend-email.provider.ts`, `src/providers/simulated-email.provider.ts`

---

### Step 9: Status Update

On success:
```typescript
markNotificationSent(notificationId)
  UPDATE notifications SET status='sent' WHERE id=$1 AND status='processing'

markEmailIdempotencySent(key)
  SET email:idempotency:notification-{id} "sent" EX 3600
```

Final state: `notifications.status = 'sent'`

---

## Flow 2 — Duplicate Request (Idempotent Replay)

Same `Idempotency-Key`, same payload → second request hits `ON CONFLICT DO NOTHING` → fingerprint matches → `COMMIT` → return existing notification row → `200 OK`.

**No new outbox event is created.** No duplicate email will be sent.

See **[flows/02-idempotency.md](./flows/02-idempotency.md)**.

---

## Flow 3 — Idempotency Key Reuse with Different Payload

Same `Idempotency-Key`, different email/type/data → `ON CONFLICT DO NOTHING` → fingerprint **mismatches** → `ROLLBACK` → `409 Conflict` with `IDEMPOTENCY_KEY_REUSED`.

---

## Flow 4 — Worker Retry (Retryable Provider Error)

Provider throws `EmailProviderError` with `retryable: true` (e.g., timeout, 5xx, network error).

```
Worker throws error
  → BullMQ catches it
  → NOT UnrecoverableError, so retry is scheduled
  → exponential backoff: 2s, 4s, 8s (attempts=3 from relay)
  → notification status remains 'processing' (no DB change)
  → on retry: claimNotification(isRetry=true) allows re-claim of 'processing' row
```

**File**: `src/workers/email.processor.ts` (error handling block)

---

## Flow 5 — Permanent Provider Failure

Provider throws `EmailProviderError` with `retryable: false` (e.g., 401 auth, 400 invalid request).

```typescript
// In processEmailJob error handling:
error.name = UnrecoverableError.name  // tells BullMQ: do not retry
await job.updateData({ ...job.data, permanentFailure: true, failureCode: error.code })
throw error  // job goes immediately to 'failed' state
```

BullMQ sees `UnrecoverableError` and does not schedule a retry, even if `attempts` remain.

---

## Flow 6 — DLQ Entry Creation

`QueueEvents` listener receives `failed` event from BullMQ pub/sub:

```typescript
// src/events/email.events.ts → processFailedJob()
if (attemptsMade < maxAttempts && !permanentFailure) {
  // log retry_pending, return — more retries remaining
}
// otherwise: permanent failure
ensureDlqEntry(job, failedReason)
  → markNotificationFailed() → status='failed'
  → deadLetterEmailQueue.add(jobId='dlq-{originalJobId}')
```

The DLQ job ID is `dlq-outbox-{N}`. Using a deterministic prefix prevents duplicate DLQ entries if `ensureDlqEntry` is called twice (BullMQ rejects the second add with "already exists").

**File**: `src/events/email.events.ts`

---

## Flow 7 — DLQ Replay

Operator calls `POST /internal/dlq/{dlqJobId}/retry`:

```typescript
// src/services/dlq.service.ts → replayDlqJob()
1. Find DLQ job in Redis
2. Validate notificationId, replayCount < MAX_REPLAYS (3)
3. Load notification from DB → must be status='failed'

4. BEGIN transaction:
   a. UPDATE notifications SET status='pending' WHERE status='failed'
      → if 0 rows: ROLLBACK → return CONCURRENT_REPLAY
   b. INSERT notification_outbox (status='pending', replayCount+1)
   COMMIT

5. dlqJob.remove()  (best-effort — failure is safe)
6. Return 202 Accepted
```

The relay will pick up the new outbox event on its next poll cycle. The notification flows through the entire pipeline again.

Replay cap: 3 replays per notification. After that, `MAX_REPLAYS_EXCEEDED` (409).

**File**: `src/services/dlq.service.ts`

---

## Flow 8 — Reconciliation

Every 30 seconds, the queue events process runs `reconcileExhaustedJobs()`:

```typescript
// src/events/email.events.ts
emailQueue.getJobs(["failed"], 0, 100)
for each job where attemptsMade >= maxAttempts OR permanentFailure:
  processFailedJob(job.id, job.failedReason)
```

This catches any permanent failures that the `QueueEvents` listener missed (e.g., due to the events process being down when the job failed).

**File**: `src/events/run-email-events.ts` (sets up the interval), `src/events/email.events.ts` (implements the function)

---

## Flow 9 — Outbox Recovery (Stuck Publishing)

After each relay cycle, `recoverStuckOutboxEvents()` runs:

```sql
UPDATE notification_outbox
SET status='pending', claimed_at=NULL
WHERE status='publishing'
  AND claimed_at < NOW() - INTERVAL '5 minutes'
```

This resets events that got stuck in `publishing` (relay crashed between claim and publish, or between publish and `markOutboxPublished`).

On the next relay cycle, these events are re-claimed and re-published. Because `jobId = outbox-{N}` is deterministic, BullMQ's `add()` returns without creating a duplicate if the job already exists.

---

## Flow 10 — Graceful Shutdown

Each process handles `SIGTERM` and `SIGINT`:

**API server**: stops accepting connections → closes HTTP server → closes PostgreSQL pool.

**Email worker**: `worker.close()` → waits for active jobs to complete → closes Redis client → closes PostgreSQL pool.

**Outbox relay**: sets `running=false` → clears timer → waits for current cycle to complete → closes BullMQ queue → closes PostgreSQL pool.

**Queue events**: `clearInterval(reconciliationTimer)` → `emailQueueEvents.close()` → closes BullMQ queues → closes PostgreSQL pool.

---

## Can I Trace This?

1. What happens if the API server crashes between the `BEGIN` and `COMMIT` of a notification transaction?
2. At what point is the notification "safe from loss"?
3. What happens if the outbox relay crashes after `UPDATE SET status='publishing'` but before `emailQueue.add()`?
4. What happens if the outbox relay crashes after `emailQueue.add()` but before `markOutboxPublished()`?
5. Why is the BullMQ job ID deterministic?
6. What happens if `claimNotification()` returns 0 rows on the first attempt?
7. What happens if `claimNotification()` returns 0 rows on a retry?
8. When does `isRetry=true` get passed to `claimNotification()`?
9. What does `UnrecoverableError` tell BullMQ to do?
10. What prevents two replay requests from creating two outbox events?
11. How does the QueueEvents process know when all retries are exhausted?
12. What happens if the QueueEvents process was down when a job finally failed?
