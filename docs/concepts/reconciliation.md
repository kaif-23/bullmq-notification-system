# Reconciliation

> The periodic safety net that catches failures the real-time QueueEvents listener may have missed.

---

## Why Reconciliation Exists

The `QueueEvents` listener detects job failures in real-time via Redis pub/sub. But what if:
- The `QueueEvents` process was down when a job finally failed?
- The Redis pub/sub event was lost during a Redis restart?
- The `ensureDlqEntry()` call within the listener itself threw an error?

In all these cases, a notification ends up in `failed` BullMQ state with no DLQ entry and no `status='failed'` in PostgreSQL. The notification is effectively invisible to operators and will never be retried.

Reconciliation is the **periodic safety net** that finds and fixes these cases, provided the job is still retained by BullMQ.

---

## Implementation

**Trigger**: Every 30 seconds via `setInterval` in `run-email-events.ts`

**Function**: `reconcileExhaustedJobs()` in `src/events/email.events.ts`

```typescript
export async function reconcileExhaustedJobs(): Promise<void> {
    // Get up to 100 failed jobs from BullMQ
    const failedJobs = await emailQueue.getJobs(["failed"], 0, 100);

    for (const job of failedJobs) {
        if (!job.id) continue;

        const maxAttempts = job.opts.attempts ?? 1;
        const isPermanent = job.data.permanentFailure === true;

        // Skip if retries are still remaining (not truly exhausted)
        if (!isPermanent && job.attemptsMade < maxAttempts) continue;

        // Run the same logic as the real-time failed event handler
        await processFailedJob(job.id, job.failedReason).catch((error) => {
            logError("dlq_reconciliation_job_failed", safeErrorContext(error));
        });
    }
}
```

**`processFailedJob()`** (called by both real-time listener and reconciliation):
1. Loads the job from the `email` queue
2. Checks if permanent failure or all retries exhausted
3. Calls `ensureDlqEntry()` → `markNotificationFailed()` + DLQ add
4. `ensureDlqEntry()` is idempotent: if the DLQ entry already exists, the add is silently skipped

---

## Reconciliation Interval

```typescript
const RECONCILIATION_INTERVAL_MS = 30_000;  // 30 seconds

const reconciliationTimer = setInterval(() => {
    void reconcileExhaustedJobs().catch((error) => {
        logError("dlq_reconciliation_failed", safeErrorContext(error));
    });
}, RECONCILIATION_INTERVAL_MS);
```

**File**: `src/events/run-email-events.ts`

---

## Why Reconciliation Is Safe to Run Multiple Times

`processFailedJob()` calls `ensureDlqEntry()`, which calls `deadLetterEmailQueue.add()` with a deterministic job ID (`dlq-{originalJobId}`). BullMQ ignores the second add if the job already exists.

`markNotificationFailed()` runs:
```sql
UPDATE notifications SET status='failed' WHERE id=$1 AND status='processing'
```
If the notification is already `failed`, this UPDATE affects 0 rows and no error is thrown.

Result: running reconciliation multiple times is idempotent.

---

## What Reconciliation Does NOT Cover

| Scenario | Coverage |
|---------|---------|
| Job failed and QueueEvents missed it | COVERED |
| DLQ entry creation failed (Redis down) | COVERED (on next reconciliation cycle, if BullMQ job still exists) |
| BullMQ job was cleaned from failed list before reconciliation | NOT COVERED |
| Notification stuck in `processing` with no BullMQ job | NOT COVERED (not a reconciliation responsibility) |

**Retention window**: The `email` queue retains failed jobs for `{ age: 86400, count: 5000 }` (24h or 5000 jobs). Reconciliation must run before a job ages out of retention.

---

## Outbox Recovery (Related but Different)

There is a second recovery mechanism: `recoverStuckOutboxEvents()`. This runs **every relay cycle** (every 5 seconds) and resets outbox rows stuck in `publishing` for > 5 minutes.

This is NOT reconciliation in the queue events sense. It operates at the outbox layer, not the BullMQ layer.

| Mechanism | Trigger | What it fixes | Threshold |
|-----------|---------|--------------|-----------|
| `reconcileExhaustedJobs()` | Every 30s (events process) | Missed DLQ routing | BullMQ job must still be in `failed` list |
| `recoverStuckOutboxEvents()` | Every relay cycle (relay process) | Stuck outbox publishing | claimed_at > 5 minutes |

---

## Can I Trace This?

1. What happens if the QueueEvents process is down for 2 hours and then restarts?
2. How does reconciliation know which jobs have truly exhausted all retries?
3. What happens if reconciliation tries to create a DLQ entry for a job that already has one?
4. What happens if reconciliation runs and the BullMQ job has already been cleaned from the `failed` list?
5. Why does reconciliation only look at 100 failed jobs?
6. If reconciliation fails (exception), what happens?
