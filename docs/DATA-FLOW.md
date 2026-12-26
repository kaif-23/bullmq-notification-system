# Data Flow

> Maps what changes in PostgreSQL, Redis, and BullMQ at each step of the notification lifecycle.
> For the narrative explanation see [SYSTEM-FLOW.md](./SYSTEM-FLOW.md).

---

## Notation

```
[DB]    = PostgreSQL change
[REDIS] = Redis change
[QUEUE] = BullMQ job state change
[API]   = HTTP response
```

---

## Normal Path — State Transitions

### On API Request (new notification)

```
Before: nothing

Action: createNotificationWithOutbox()

[DB] INSERT notifications:
  id: 42
  idempotency_key: "abc-123"
  email: "user@example.com"
  type: "account-verification"
  request_fingerprint: "sha256-hex..."
  status: "pending"
  attempts: 0

[DB] INSERT notification_outbox:
  id: 7
  notification_id: 42
  event_type: "account-verification"
  payload: { notificationId:42, email:"user@example.com", type:"account-verification", data:{...}, requestId:"..." }
  status: "pending"
  claimed_at: NULL
  published_at: NULL

[API] 201 Created { notificationId: 42, status: "pending" }
```

---

### On Duplicate Request (same key, same payload)

```
Before:
  notifications: id=42, status=pending
  notification_outbox: id=7, status=pending

Action: ON CONFLICT DO NOTHING -> 0 rows inserted
  SELECT existing notification
  Fingerprint matches -> COMMIT

[DB] No changes

[API] 200 OK { notificationId: 42, status: "pending" }
```

---

### On Outbox Relay Cycle

```
Before:
  notification_outbox: id=7, status="pending", claimed_at=NULL

Action: claimPendingOutboxEvents()

[DB] UPDATE notification_outbox:
  id=7, status="publishing", claimed_at=NOW()

Action: emailQueue.add("account-verification", payload, { jobId: "outbox-7", attempts: 3 })

[QUEUE] BullMQ "email" queue:
  job "outbox-7" created, state: waiting

Action: markOutboxPublished(7)

[DB] UPDATE notification_outbox:
  id=7, status="published", published_at=NOW()

Final:
  notification_outbox: id=7, status="published"
  BullMQ: job "outbox-7" in waiting state
```

---

### On Worker — Claim

```
Before:
  notifications: id=42, status="pending"
  BullMQ: job "outbox-7" active

Action: claimNotification(42, isRetry=false)

[DB] UPDATE notifications:
  id=42, status="processing", updated_at=NOW()

Action: incrementNotificationAttempts(42)

[DB] UPDATE notifications:
  id=42, attempts=1
```

---

### On Worker — Provider Idempotency Acquire

```
Before:
  Redis: key "email:idempotency:notification-42" does NOT exist

Action: acquireEmailIdempotency("notification-42")
  SET email:idempotency:notification-42 "<timestamp>" EX 3600 NX

[REDIS] key "email:idempotency:notification-42" = "<timestamp_ms>" (TTL 3600s)

Result: acquired -> proceed to send
```

---

### On Worker — Provider Success

```
Before:
  notifications: id=42, status="processing"
  Redis: "email:idempotency:notification-42" = "<timestamp>"

Action: provider.send() succeeds

Action: markNotificationSent(42)

[DB] UPDATE notifications:
  id=42, status="sent", updated_at=NOW()

Action: markEmailIdempotencySent("email:idempotency:notification-42")

[REDIS] SET email:idempotency:notification-42 "sent" EX 3600

[QUEUE] BullMQ job "outbox-7" state: completed

Final state:
  notifications: status="sent", attempts=1
  notification_outbox: status="published"
  Redis: "email:idempotency:notification-42" = "sent"
  BullMQ: job "outbox-7" = completed
```

---

## Failure Path — State Transitions

### Retryable Provider Error (attempt 1 of 3)

```
Before:
  notifications: id=42, status="processing", attempts=1

Action: provider.send() throws EmailProviderError(retryable=true)

[DB] No change (markNotificationSent never called)
     notifications: status stays "processing"

[QUEUE] BullMQ retries after exponential backoff (2s)
  job "outbox-7" state: delayed

On retry (attempt 2):
  claimNotification(42, isRetry=true)  <-- allows reclaim of 'processing' row
  [DB] status stays "processing", updated_at=NOW()
  incrementNotificationAttempts(42)
  [DB] attempts=2
```

---

### Permanent Provider Error

```
Action: provider.send() throws EmailProviderError(retryable=false)

In processor error handler:
  job.updateData({ ...job.data, permanentFailure: true, failureCode: "EMAIL_PROVIDER_AUTHENTICATION" })
  error.name = "UnrecoverableError"
  throw error

[QUEUE] BullMQ sees UnrecoverableError -> job goes to "failed" immediately
  No further retries scheduled

[DB] No change (notifications stays "processing")
```

---

### QueueEvents Receives "failed" Event

```
QueueEvents listener receives: { jobId: "outbox-7", failedReason: "..." }
  processFailedJob("outbox-7", failedReason)
    Job.fromId(emailQueue, "outbox-7")
    permanentFailure=true -> proceed to DLQ

  markNotificationFailed(42)

[DB] UPDATE notifications:
  id=42, status="failed", updated_at=NOW()

  deadLetterEmailQueue.add("account-verification", { ...jobData, replayCount:0 }, { jobId: "dlq-outbox-7" })

[QUEUE] BullMQ "dead-letter-email" queue:
  job "dlq-outbox-7" created, state: waiting

Final state:
  notifications: status="failed", attempts=1
  notification_outbox: status="published"
  BullMQ "dead-letter-email": job "dlq-outbox-7" exists
```

---

## DLQ Replay — State Transitions

```
Before:
  notifications: id=42, status="failed"
  BullMQ "dead-letter-email": job "dlq-outbox-7", replayCount=0

Action: replayDlqJob("dlq-outbox-7")
  Validate: replayCount(0) < MAX_REPLAYS(3)
  Load notification: status="failed" -> ok to replay

  BEGIN transaction

  resetNotificationForReplay(client, 42)
  [DB] UPDATE notifications:
    id=42, status="pending", updated_at=NOW()

  createOutboxEvent(client, 42, "account-verification", { notificationId:42, ..., replayCount:1 })
  [DB] INSERT notification_outbox:
    id=8  (new row)
    notification_id=42
    status="pending"
    payload: { ..., replayCount: 1 }

  COMMIT

  dlqJob.remove()
  [QUEUE] "dlq-outbox-7" removed from dead-letter-email queue

After:
  notifications: id=42, status="pending"
  notification_outbox: id=8, status="pending"  (new outbox row)
  notification_outbox: id=7, status="published"  (original, untouched)
  BullMQ "dead-letter-email": job "dlq-outbox-7" removed (if remove succeeded)

On next relay cycle:
  event id=8 claimed -> emailQueue.add(jobId="outbox-8") -> worker -> provider -> status="sent"
```

---

## Redis State Map

| Key pattern | Value | When set | When expires |
|------------|-------|----------|-------------|
| `email:idempotency:notification-{id}` | Unix timestamp (ms string) | Worker acquires idempotency lock | After 3600s OR overwritten |
| `email:idempotency:notification-{id}` | `"sent"` | After provider confirms delivery | After 3600s |
| BullMQ internal keys | (managed by BullMQ) | When jobs are added | When jobs are removed/completed |

### Provider idempotency key state machine

```
Key does NOT exist
  -> acquireEmailIdempotency() -> SET NX -> key = "<timestamp>"
  -> provider.send() succeeds -> markEmailIdempotencySent() -> key = "sent"

Key = "<timestamp>" (processing)
  -> another acquire within 30s -> "already_processing" (skip)
  -> another acquire after 30s -> CAS takeover -> key = "<new_timestamp>"

Key = "sent"
  -> any acquire -> "already_sent" (skip, no re-send)
```

---

## Can I Trace This?

1. After the API returns 201, what rows exist in PostgreSQL?
2. What is the `claimed_at` field used for?
3. What does the relay do if it crashes after setting `status='publishing'` but before adding the BullMQ job?
4. What happens to `notifications.status` when the worker increments attempts?
5. Why does `markNotificationSent` use `WHERE status='processing'`?
6. What does the Redis key contain between "acquired" and "sent"?
7. What happens to the Redis key if the worker crashes after the provider sends but before `markEmailIdempotencySent`?
8. After a replay, how many rows exist in `notification_outbox` for the same notification?
9. What is the difference between `notification_outbox.status='published'` and `notifications.status='sent'`?
10. If Redis is flushed, what Redis state is lost?
