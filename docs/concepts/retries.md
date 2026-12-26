# Retries and Error Classification

> How BullMQ retries work in this project and how the worker classifies errors to control retry behavior.

---

## BullMQ Retry Mechanics

When a worker throws an error, BullMQ does one of two things:
1. **Schedule a retry**: place the job in `delayed` state, wait for the backoff, then move to `waiting` for re-processing
2. **Move to `failed`**: no more retries

Which happens depends on:
- Whether `attempts` remain (configured per job by the relay)
- Whether the error is an `UnrecoverableError`

### Configuration (set by relay)

```typescript
emailQueue.add(event.event_type, event.payload, {
    attempts: 3,                              // total attempts including first
    backoff: { type: "exponential", delay: 2000 }  // 2s, 4s, 8s
})
```

**Total attempts**: 3 (1 initial + 2 retries)

**Backoff delays**:
- After attempt 1 fails: ~2s
- After attempt 2 fails: ~4s
- After attempt 3 fails: job goes to `failed` state

---

## Error Classification in the Worker

The worker (`email.processor.ts`) catches all provider errors and classifies them:

```typescript
if (error instanceof EmailProviderError) {
    if (!error.retryable) {
        // Permanent error — tell BullMQ not to retry
        error.name = UnrecoverableError.name;
        await job.updateData({
            ...job.data,
            permanentFailure: true,
            failureCode: error.code
        });
    }
    // Always throw — BullMQ handles retry/fail decision
    throw error;
}
// Non-EmailProviderError: rethrow as-is (BullMQ will retry)
throw unknownError;
```

**Key insight**: Setting `error.name = UnrecoverableError.name` is how you tell BullMQ "don't retry this job regardless of remaining attempts".

---

## Retryable vs Non-Retryable Errors

| Error Code | retryable | Cause |
|-----------|-----------|-------|
| `EMAIL_PROVIDER_TIMEOUT` | true | Provider took too long |
| `EMAIL_PROVIDER_TEMPORARY_FAILURE` | true | 429 rate limit, 5xx server error |
| `EMAIL_PROVIDER_NETWORK_ERROR` | true | Connection error |
| `EMAIL_PROVIDER_INVALID_RESPONSE` | true | Malformed response from provider |
| `EMAIL_PROVIDER_AUTHENTICATION` | false | 401/403 invalid API key |
| `EMAIL_PROVIDER_INVALID_REQUEST` | false | 400/422 bad request data |
| `EMAIL_PROVIDER_ALREADY_PROCESSING` | true | Redis idempotency lock held by another worker |
| `ALREADY_PROCESSING_TIMEOUT` | true | Stale lock CAS retry |

**File**: `src/providers/resend-email.provider.ts` (where codes are defined), `src/errors/email-provider.error.ts` (error class)

---

## Retry with Re-Claim

On a retry attempt, the worker calls `claimNotification(notificationId, isRetry=true)`.

This is important because after a first failure, the notification is still in `processing` status (it was claimed in attempt 1 and never updated to `failed` or `sent`). Without `isRetry=true`, the WHERE clause would be:

```sql
WHERE id=$1 AND status='pending'  -- fails! notification is 'processing'
```

With `isRetry=true`:

```sql
WHERE id=$1 AND (status='pending' OR status='processing')  -- succeeds
```

How does the worker know if it's a retry? `job.attemptsMade > 0`.

---

## What Happens After All Retries Are Exhausted

```
Attempt 3 fails
  |
  v
BullMQ moves job to "failed" state
  |
  v
QueueEvents.on("failed") fires
  |
  v
processFailedJob()
  |
  | job.attemptsMade >= job.opts.attempts → all retries exhausted
  v
ensureDlqEntry()
  |
  |-> markNotificationFailed() → status = 'failed'
  |-> deadLetterEmailQueue.add(jobId='dlq-{originalJobId}')
```

---

## What Happens With a Permanent Error (UnrecoverableError)

```
Attempt 1: provider throws EmailProviderError(retryable=false)
  |
  v
Processor sets error.name = "UnrecoverableError"
  |
  v
BullMQ sees UnrecoverableError → moves to "failed" immediately
  (even if attempts=3, only attemptsMade=1)
  |
  v
QueueEvents.on("failed") fires
  |
  v
processFailedJob()
  |
  | job.permanentFailure === true → proceed to DLQ regardless of attemptsMade
  v
ensureDlqEntry()
```

**Note**: For permanent errors, `attemptsMade` will be 1 (even if the job was configured with `attempts=3`). The DLQ job will contain `attemptsMade: 1`.

---

## Rate Limiter

The BullMQ `limiter` in the worker creates a **global rate limit** stored in Redis:

```typescript
limiter: { max: 2, duration: 1000 }
```

This means the entire `email` queue (across all worker processes) is limited to 2 jobs per second. When the limit is hit, BullMQ automatically delays subsequent jobs.

This is important for:
- Provider rate limits (e.g., Resend has its own limits per account)
- Controlling load on PostgreSQL during high-volume periods

---

## Test Configuration

Integration tests override backoff to avoid 2s delays:

```typescript
const job = await emailQueue.add("account-verification", data, {
    jobId: `worker-retry-${notificationId}`,
    attempts: 2,
    backoff: { type: "fixed", delay: 20 }  // 20ms, not 2000ms
});
```

**File**: `tests/integration/email.worker.test.ts`
