# Flow: Queue Events & DLQ Routing

> Deep dive into how the system detects failed jobs and routes them to the Dead Letter Queue.

---

## 1. The QueueEvents Process

The `QueueEvents` listener runs as an independent process (`npm run events`). Unlike the worker, it does not process jobs. It subscribes to Redis pub/sub events emitted by BullMQ when jobs change state.

```typescript
// src/events/run-email-events.ts
const emailQueueEvents = createEmailQueueEvents();

emailQueueEvents.on("failed", ({ jobId, failedReason }) => {
    // Process the failure in the background
    processFailedJob(jobId, failedReason).catch((error) => {
        logError("email_job_failed_event_error", safeErrorContext(error));
    });
});
```

---

## 2. Processing a Failure (`processFailedJob`)

When a job fails, the listener must decide: is this a temporary failure (needs retry) or a permanent failure (needs DLQ)?

```typescript
// src/events/email.events.ts
export async function processFailedJob(jobId: string, failedReason: string) {
    const job = await Job.fromId(emailQueue, jobId);
    
    const maxAttempts = job.opts.attempts ?? 1;
    const attemptsMade = job.attemptsMade;
    
    // Check if the worker marked it as a permanent failure
    const isPermanent = job.data.permanentFailure === true;

    if (!isPermanent && attemptsMade < maxAttempts) {
        logInfo("email_job_retry_pending", { jobId, attemptsMade, maxAttempts });
        return; // BullMQ will handle the retry
    }

    // It's a permanent failure or all retries are exhausted
    await ensureDlqEntry(job, failedReason);
}
```

### The Worker's Role in Permanent Failures
If the worker encounters a non-retryable error (e.g., invalid API key), it sets `job.data.permanentFailure = true` and throws an `UnrecoverableError`. BullMQ immediately moves the job to the `failed` state and emits the `failed` event, even if `attemptsMade` (1) is less than `maxAttempts` (3).

The `QueueEvents` listener sees `isPermanent = true` and routes it directly to the DLQ.

---

## 3. Routing to the DLQ (`ensureDlqEntry`)

```typescript
// src/events/email.events.ts
async function ensureDlqEntry(job: Job<EmailJobData>, failedReason: string) {
    const notificationId = job.data.notificationId;

    // 1. Update the database state
    await markNotificationFailed(notificationId);

    // 2. Add to the Dead Letter Queue
    const dlqJobId = `dlq-${job.id}`;
    
    await deadLetterEmailQueue.add(
        job.name,
        {
            ...job.data,
            originalJobId: job.id,
            failedReason,
            attemptsMade: job.attemptsMade,
            replayCount: job.data.replayCount ?? 0,
        },
        { jobId: dlqJobId }
    );
}
```

### Deterministic DLQ Entry
The `jobId` for the DLQ entry is `dlq-{originalJobId}`. Because it is deterministic, `ensureDlqEntry()` is idempotent. If it is called twice for the same failed job, BullMQ ignores the second `add()` call.

---

## 4. The Safety Net (Reconciliation)

The pub/sub event mechanism is fast but not 100% reliable. If the `QueueEvents` process crashes right as a job fails, the `failed` event is lost. The job sits in the BullMQ `failed` list but never gets routed to the DLQ, and its database status stays `processing`.

To catch this, the events process runs a periodic reconciliation scan:

```typescript
// Runs every 30 seconds
export async function reconcileExhaustedJobs() {
    // Look at up to 100 failed jobs
    const failedJobs = await emailQueue.getJobs(["failed"], 0, 100);

    for (const job of failedJobs) {
        const isPermanent = job.data.permanentFailure === true;
        const maxAttempts = job.opts.attempts ?? 1;

        if (!isPermanent && job.attemptsMade < maxAttempts) {
            continue; // Not exhausted yet
        }

        // Run the exact same logic as the pub/sub listener
        await processFailedJob(job.id, job.failedReason);
    }
}
```

Because `processFailedJob` and `ensureDlqEntry` are idempotent, running this scan over already-processed failed jobs is perfectly safe. It will just ignore the DLQ `add()` call and the DB `UPDATE` will affect 0 rows.
