# DLQ Operations

> How to inspect the dead-letter queue, evaluate failed notifications, and replay them safely.

---

## Overview

The DLQ (`dead-letter-email` BullMQ queue) accumulates notifications that permanently failed delivery. All DLQ operations require the `X-Internal-Api-Key` header.

---

## List All DLQ Jobs

```
GET /internal/dlq
X-Internal-Api-Key: <key>

Response (200):
[
  {
    "id": "dlq-outbox-7",
    "originalJobId": "outbox-7",
    "notificationId": 42,
    "type": "account-verification",
    "failedReason": "Email provider authentication failed",
    "failureCode": "EMAIL_PROVIDER_AUTHENTICATION",
    "attemptsMade": 1,
    "replayCount": 0,
    "maxReplays": 3,
    "canReplay": true,
    "timestamp": "2024-01-15T10:00:00.000Z"
  }
]
```

**`canReplay`**: `true` if `replayCount < maxReplays` and notification is in `failed` status.

---

## Get a Single DLQ Job

```
GET /internal/dlq/{jobId}
X-Internal-Api-Key: <key>

# Success (200):
{ ... same shape as list ... }

# Not found (404):
{ "message": "DLQ job not found" }
```

> **Job ID validation**: The endpoint rejects job IDs with invalid characters (regex `^[\w-:]+$`, max 200 chars). A 400 `INVALID_DLQ_JOB_ID` is returned before any queue lookup.

---

## Replay a DLQ Job

```
POST /internal/dlq/{jobId}/retry
X-Internal-Api-Key: <key>

# Success (202):
{
  "message": "Notification queued for replay",
  "notificationId": 42,
  "outboxEventId": 8,
  "replayCount": 1
}

# Possible errors:
# 404: DLQ job not found
# 400: MISSING_NOTIFICATION_ID / INVALID_JOB_DATA
# 409 MAX_REPLAYS_EXCEEDED: { "error": "MAX_REPLAYS_EXCEEDED", "replayCount": 3, "max": 3 }
# 409 NOTIFICATION_ALREADY_SENT: { "error": "NOTIFICATION_ALREADY_SENT" }
# 409 NOTIFICATION_NOT_REPLAYABLE: { "error": "NOTIFICATION_NOT_REPLAYABLE", "status": "pending" }
# 409 CONCURRENT_REPLAY: { "error": "CONCURRENT_REPLAY" }
```

### After a successful replay

1. `notifications.status` changes from `failed` → `pending`
2. A new `notification_outbox` row is created with `replayCount: N`
3. The DLQ job is removed from the queue (best-effort)
4. Within ≤5 seconds: relay picks up the new outbox event and publishes to BullMQ
5. Worker processes the job → `status='sent'` (if provider succeeds)

---

## Deciding Whether to Replay

### Check the failure reason

```
failureCode: "EMAIL_PROVIDER_AUTHENTICATION"  → Fix API key before replaying
failureCode: "EMAIL_PROVIDER_INVALID_REQUEST" → Check the email/type/data for correctness
failureCode: "EMAIL_PROVIDER_TEMPORARY_FAILURE" → Provider was down; safe to replay now
failureCode: null, permanentFailure: false    → All retries exhausted (transient errors)
```

### Check the notification status in DB

```sql
SELECT status, attempts FROM notifications WHERE id = <notificationId>;
-- status must be 'failed' for replay to succeed
-- attempts shows how many times delivery was attempted
```

### Check if already replayed

Look at `replayCount` in the DLQ job. If it's 2 (and `maxReplays = 3`), this is the last replay available.

---

## After MAX_REPLAYS

If `replayCount >= maxReplays (3)`, standard replay is blocked. The notification is permanently stuck in `failed`.

### **EMERGENCY / MANUAL RECOVERY PROCEDURE**

> **Warning**: This requires direct database access. Only use if you understand the consequences.

1. **Verify the root cause is fixed** (provider credentials, email format, etc.)

2. **Manually reset the notification**:
```sql
UPDATE notifications
SET status = 'pending', updated_at = NOW()
WHERE id = <notificationId> AND status = 'failed';
```

3. **Manually create an outbox event**:
```sql
INSERT INTO notification_outbox (notification_id, event_type, payload)
VALUES (
    <notificationId>,
    '<type>',
    '{"notificationId":<id>,"email":"<email>","type":"<type>","data":{}}'
);
```

4. **Verify the relay picks it up** within 5 seconds:
```sql
SELECT status FROM notification_outbox WHERE notification_id = <id> ORDER BY id DESC LIMIT 1;
```

5. **Optionally remove the DLQ job** (it will be stale after the notification is reprocessed):
No API to do this currently; the DLQ job will remain but `canReplay` will return false once the notification leaves `failed` status.

---

## Monitoring DLQ Health

```
GET /internal/dlq
-- Count total DLQ jobs

GET /internal/metrics
-- dlq_entries_created_total counter

GET /internal/outbox-stats
-- pending, publishing, published counts
```

A growing DLQ (new entries faster than you replay them) indicates a systemic provider problem. Investigate the `failureCode` distribution before replaying.
