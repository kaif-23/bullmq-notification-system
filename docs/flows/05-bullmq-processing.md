# Flow: BullMQ Processing

> Deep dive into how a worker processes a BullMQ job safely.

---

## 1. The Worker Process

The email worker runs as an independent process (`npm run worker`). It listens to the `email` queue.

```typescript
// src/workers/email.worker.ts
export function createEmailWorker(provider: EmailProvider): Worker {
    return new Worker(
        "email",
        (job) => processEmailJob(job, provider),
        {
            connection: redisConnection,
            concurrency: 2,
            limiter: { max: 2, duration: 1000 },
        }
    );
}
```

---

## 2. Claiming the Notification in the DB

The very first thing the worker does when it receives a job is claim the notification in PostgreSQL. This is the **primary defense against duplicate processing**.

```typescript
// src/workers/email.processor.ts
const isRetry = job.attemptsMade > 0;
const notificationId = job.data.notificationId;

const claimed = await claimNotification(notificationId, isRetry);

if (!claimed) {
    logInfo("email_job_skipped", { reason: "already_claimed_or_processed" });
    return; // Stop processing. Return successfully to remove job from queue.
}
```

### The Claim Logic

```sql
-- src/services/notifications.service.ts
UPDATE notifications
SET status = 'processing', updated_at = NOW()
WHERE id = $1
  AND (status = 'pending' OR ($2 = true AND status = 'processing'))
RETURNING id;
```

**If `isRetry` is false (first attempt):**
- Only claims if status is `pending`.
- If another worker already claimed it, status is `processing`, so it returns 0 rows.

**If `isRetry` is true:**
- Claims if status is `pending` OR `processing`.
- Why `processing`? Because when a job fails, the status remains `processing`. The retry needs to pick it back up.

---

## 3. Provider Idempotency Lock

Before calling the external email API, the worker acquires a Redis lock. This is the **secondary defense against duplicate processing**, protecting against a specific race condition where a retry fires before the previous attempt has completely resolved.

```typescript
// src/workers/email.processor.ts
const idempotencyKey = `notification-${notificationId}`;
const lock = await acquireEmailIdempotency(idempotencyKey);

if (lock.status === "skipped") {
    logInfo("email_provider_skipped", { reason: lock.reason });
    return;
}
```

For a detailed breakdown of how this lock works, see [Provider Delivery Flow](./07-provider-delivery.md).

---

## 4. Execution and Success

If the lock is acquired, the worker calls the provider:

```typescript
// src/workers/email.processor.ts
await incrementNotificationAttempts(notificationId);

await provider.send({
    to: job.data.email,
    idempotencyKey: idempotencyKey,
});

await markNotificationSent(notificationId);
await markEmailIdempotencySent(idempotencyKey);
```

### State Changes on Success
1. `notifications.attempts` increments.
2. Email is sent via HTTP.
3. `notifications.status` transitions to `sent`.
4. Redis lock transitions from `<timestamp>` to `"sent"`.

---

## 5. Failure Handling

If `provider.send()` throws an error, the worker catches it and classifies it.

```typescript
} catch (error) {
    if (error instanceof EmailProviderError) {
        if (!error.retryable) {
            // Permanent failure (e.g., 401 Unauthorized)
            error.name = UnrecoverableError.name;
            await job.updateData({
                ...job.data,
                permanentFailure: true,
                failureCode: error.code,
            });
        }
        // Rethrow so BullMQ handles it
        throw error;
    }
    // Unknown errors are treated as retryable
    throw error;
}
```

### State Changes on Failure
1. `notifications.attempts` incremented (happened before the call).
2. Email was NOT sent (or we don't know if it was).
3. `notifications.status` remains `processing`.
4. Redis lock remains `<timestamp>` (will expire in 1 hour).
5. Error is thrown.
6. BullMQ catches the error.
   - If `UnrecoverableError`, job moves to `failed`.
   - If normal error, job moves to `delayed` for retry (backoff).
