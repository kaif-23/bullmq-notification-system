# Queue Model

> BullMQ queue structures, job data shapes, and job lifecycle in this project.

---

## Queues

### `email` queue
**File**: `src/queues/email.queue.ts`

The primary processing queue. Jobs are added by the outbox relay. Jobs are consumed by the email worker.

**Job name**: `event_type` from the outbox event (e.g., `account-verification`, `password-reset`)

**Job ID format**: `outbox-{notification_outbox.id}`

**Job options** (set by relay):
```typescript
{
    jobId: `outbox-${event.id}`,         // deterministic
    attempts: 3,                          // 3 total attempts
    backoff: { type: "exponential", delay: 2000 },  // 2s, 4s base
    removeOnComplete: { age: 3600, count: 1000 },   // 1h or 1000 jobs
    removeOnFail: { age: 86400, count: 5000 }       // 24h or 5000 jobs
}
```

**Job data shape** (`EmailJobData`):
```typescript
{
    notificationId: number;    // FK to notifications.id
    email: string;             // destination address
    type?: string;             // notification type
    data?: Record<string, unknown>;  // request data payload
    requestId?: string;        // X-Request-Id from original HTTP request
}
```

**Job states**:
```
waiting → active → completed
waiting → active → delayed (retry) → active → ...
waiting → active → failed (permanent error or all retries exhausted)
```

---

### `dead-letter-email` queue
**File**: `src/queues/dead-letter-email.queue.ts`

Holds jobs that permanently failed in the `email` queue. Jobs are added by QueueEvents. Jobs are read and replayed via the Internal API.

**Job name**: Same as original job name

**Job ID format**: `dlq-{originalJobId}` (e.g., `dlq-outbox-7`)

**Job data shape** (extends `EmailJobData`):
```typescript
{
    // All original EmailJobData fields, plus:
    originalJobId: string;     // "outbox-7" (the email queue job that failed)
    failedReason: string;      // Error message from last attempt
    attemptsMade: number;      // How many BullMQ attempts were made
    replayCount: number;       // How many times this notification has been replayed (starts at 0)
    permanentFailure?: boolean; // true if EmailProviderError.retryable was false
    failureCode?: string;      // EmailProviderError.code if retryable=false
}
```

---

## Worker Configuration

**File**: `src/workers/email.worker.ts`

```typescript
new Worker("email", processEmailJob, {
    connection: redisConnection,
    concurrency: 2,              // 2 jobs simultaneously per worker process
    limiter: {
        max: 2,                  // global rate limit: 2 jobs per...
        duration: 1000           // ...1000ms (1 second)
    }
})
```

**Important**: The `limiter` is enforced at the queue level in Redis, shared across all worker processes. Running 3 worker processes does NOT give you 6 jobs/sec — the limit is still 2/sec globally.

---

## QueueEvents

**File**: `src/events/email.events.ts`

`QueueEvents` subscribes to Redis pub/sub events from the `email` queue. It does NOT process jobs; it only observes their lifecycle.

```typescript
new QueueEvents("email", { connection: redisConnection })
```

Events handled:
- `completed` — log only
- `failed` — route to DLQ if all retries exhausted

---

## Job Lifecycle Diagram

```
Relay calls emailQueue.add()
  |
  v
[waiting]
  |
  | Worker picks up job
  v
[active]
  |
  |--success--> [completed]  (removed after age/count threshold)
  |
  |--retryable error--> [delayed]  (exponential backoff)
  |                        |
  |                        | after delay
  |                        v
  |                     [active]  (retry attempt)
  |
  |--permanent error (UnrecoverableError)
  |  or all retries exhausted
  v
[failed]  (retained for age/count threshold)
  |
  | QueueEvents.on("failed") or reconcileExhaustedJobs()
  v
dead-letter-email queue: [waiting]
```

---

## Job Data Flow Through System

```
1. notification_outbox.payload (JSONB)
        |
        | relay reads and passes as job data
        v
2. emailQueue job data (EmailJobData)
        |
        | worker reads
        v
3. processEmailJob() → provider.send()
        |
        | on permanent failure: job.updateData() adds permanentFailure, failureCode
        v
4. failed job data (EmailJobData + failure fields)
        |
        | QueueEvents reads on "failed" event
        v
5. DLQ job data (adds originalJobId, failedReason, attemptsMade, replayCount)
        |
        | replayDlqJob() reads, creates new outbox event with replayCount+1
        v
6. New notification_outbox row (with replayCount in payload)
```

---

## Idempotency Guarantee for Job Addition

When the relay calls `emailQueue.add(...)` with `jobId: "outbox-7"`:
- If job `outbox-7` does NOT exist → job is created
- If job `outbox-7` ALREADY exists (any state) → BullMQ returns existing job without error

This means if the relay crashes after `add()` but before `markOutboxPublished()`, the next relay cycle will claim the same outbox event (after stale recovery), call `add()` again with the same `jobId`, and BullMQ will silently return the existing job. No duplicate.
