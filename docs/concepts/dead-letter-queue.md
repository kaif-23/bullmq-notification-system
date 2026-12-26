# Dead Letter Queue (DLQ)

> What the DLQ is, why it exists, and what operators can do with it.

---

## What the DLQ Is

The **dead letter queue** (`dead-letter-email` BullMQ queue) is a holding area for email delivery attempts that have permanently failed. A job ends up in the DLQ when:

1. **All BullMQ retries are exhausted** (3 attempts by default)
2. **OR the error is permanent** (`EmailProviderError.retryable = false`) — in which case BullMQ skips remaining retries and moves directly to `failed`

The DLQ is not automatically retried. It requires **manual operator action** to inspect and replay.

---

## Why the DLQ Exists

Without a DLQ, a permanently failed notification would:
- Stay with `status='failed'` in PostgreSQL
- Have no actionable information about why it failed
- Have no path to re-delivery without direct database manipulation

The DLQ provides:
- A structured record of failure (original job data + failure reason + failure code)
- An API for inspecting failures (`GET /internal/dlq`)
- A safe replay path that goes through the transactional outbox (no ad-hoc DB manipulation)
- A replay counter that prevents infinite retry loops (`MAX_REPLAYS = 3`)

---

## DLQ Job Structure

A DLQ job contains all original `EmailJobData` plus:

```typescript
{
    // Original fields:
    notificationId: number;
    email: string;
    type?: string;
    data?: Record<string, unknown>;
    requestId?: string;

    // Added when moved to DLQ:
    originalJobId: string;      // e.g., "outbox-7"
    failedReason: string;       // last error message
    attemptsMade: number;       // how many BullMQ attempts were made
    replayCount: number;        // starts at 0, incremented by each replay
    permanentFailure?: boolean; // true if retryable=false
    failureCode?: string;       // EmailProviderError.code if permanent
}
```

**Job ID**: `dlq-{originalJobId}` (e.g., `dlq-outbox-7`)

**File**: `src/events/email.events.ts → ensureDlqEntry()`

---

## DLQ Entry Creation (Deterministic)

The DLQ job ID `dlq-outbox-7` is deterministic. If `ensureDlqEntry()` is called twice for the same job, BullMQ silently ignores the second `add()` call. This means:
- The function is safe to call multiple times (idempotent)
- Reconciliation can call it without creating duplicate DLQ entries

---

## Inspecting the DLQ

```
GET /internal/dlq
X-Internal-Api-Key: <key>

Response:
[
  {
    "id": "dlq-outbox-7",
    "originalJobId": "outbox-7",
    "notificationId": 42,
    "email": "user@example.com",  // included in DLQ response (unlike notifications GET)
    "type": "account-verification",
    "failedReason": "Email provider authentication failed",
    "failureCode": "EMAIL_PROVIDER_AUTHENTICATION",
    "replayCount": 0,
    "maxReplays": 3,
    "canReplay": true
  }
]

GET /internal/dlq/{jobId}
-- Single job with same shape
```

**File**: `src/controllers/dlq.controller.ts`, `src/services/dlq.service.ts`

---

## Replaying a DLQ Job

```
POST /internal/dlq/{jobId}/retry
X-Internal-Api-Key: <key>

Success response (202):
{
  "message": "Notification queued for replay",
  "notificationId": 42,
  "outboxEventId": 8,
  "replayCount": 1
}
```

### What replay does internally (`replayDlqJob()`)

1. Find the DLQ job in Redis
2. Validate `notificationId` and `replayCount`
3. Check `replayCount < MAX_REPLAYS` (3)
4. Load notification from PostgreSQL — must be `status='failed'`
5. **BEGIN transaction**:
   - `resetNotificationForReplay()`: `UPDATE notifications SET status='pending' WHERE status='failed'`
   - If 0 rows: `CONCURRENT_REPLAY` (another replay is running)
   - `createOutboxEvent()`: `INSERT INTO notification_outbox (replayCount+1)`
6. **COMMIT**
7. `dlqJob.remove()` — best effort (failure is safe)
8. Return 202

The relay picks up the new outbox event on the next poll cycle.

**File**: `src/services/dlq.service.ts`

---

## Replay Limits

`MAX_REPLAYS = 3` (exported constant from `dlq.service.ts`).

After 3 replays, the API returns:
```json
{ "error": "MAX_REPLAYS_EXCEEDED", "replayCount": 3, "max": 3 }
```

At this point, the notification is permanently undeliverable through the standard API path.

**Recovery after MAX_REPLAYS**: Manual database intervention — see [operations/recovery-runbook.md](../operations/recovery-runbook.md).

---

## Replay Safety Guarantees

| Scenario | What happens |
|---------|-------------|
| Two concurrent replays | DB UPDATE contention: only one commits; second gets `CONCURRENT_REPLAY` (409) |
| DLQ remove fails after commit | Notification is `pending`; relay will re-process; second replay attempt returns `NOTIFICATION_NOT_REPLAYABLE` (409) |
| Notification not in `failed` status | `NOTIFICATION_NOT_REPLAYABLE` (409) |
| Notification already `sent` | `NOTIFICATION_ALREADY_SENT` (409) |
| Replay commit fails | ROLLBACK; no state change |

---

## DLQ vs BullMQ Failed Jobs

These are two different things:

| | BullMQ `failed` state | DLQ `dead-letter-email` |
|--|---------------------|----------------------|
| **Where** | In the `email` queue | In the `dead-letter-email` queue |
| **Created by** | BullMQ automatically when job throws | QueueEvents `ensureDlqEntry()` or reconciliation |
| **Retention** | 24h or 5000 jobs (`removeOnFail`) | No automatic removal |
| **Replayable** | Not through standard API | Yes, via POST /internal/dlq/{id}/retry |
| **Purpose** | BullMQ internal failure tracking | Operator-facing failure management |
