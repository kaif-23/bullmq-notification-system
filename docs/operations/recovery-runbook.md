# Recovery Runbook

> Step-by-step procedures for recovering from specific failure scenarios.

---

## Runbook 1 — Relay Process Was Down

**Symptom**: Relay was stopped for N minutes. Large number of `pending` outbox events.

**Impact**: Notifications are accepted by API and stored, but not queued for delivery. No emails are sent while relay is down.

**Recovery**:
1. Restart the relay process: `npm run relay`
2. The relay immediately starts polling and will process up to 10 events per cycle (every 5 seconds)
3. No manual intervention required — the outbox is the queue

**Check stale publishing**:
```sql
SELECT COUNT(*) FROM notification_outbox
WHERE status = 'publishing'
  AND claimed_at < NOW() - INTERVAL '5 minutes';
```
If > 0, these will be automatically recovered by `recoverStuckOutboxEvents()` on the first relay cycle.

---

## Runbook 2 — Worker Process Was Down

**Symptom**: Worker stopped. BullMQ jobs are in `waiting` or `delayed` state. `queue_waiting` gauge is growing.

**Impact**: No emails are being sent. BullMQ retains jobs (they don't expire). API and relay continue to work normally.

**Recovery**:
1. Restart the worker: `npm run worker`
2. BullMQ will immediately start delivering waiting jobs
3. No manual intervention required

**Check for stalled jobs** (BullMQ's stalled detection):
BullMQ has a built-in stalled jobs check. Jobs that were active when the worker crashed will be returned to `waiting` state automatically.

---

## Runbook 3 — QueueEvents Process Was Down

**Symptom**: Events process stopped. Jobs that failed permanently have no DLQ entries.

**Impact**: Failed jobs don't get DLQ entries. Notifications stuck in `processing` or `failed` state without DLQ routing.

**Recovery**:
1. Restart the events process: `npm run events`
2. On startup, `reconcileExhaustedJobs()` does NOT run immediately (only every 30s)
3. Within 30 seconds, reconciliation will scan failed BullMQ jobs and create missing DLQ entries

**Manual reconciliation** (if you can't wait 30s):
The reconciliation logic is exported from `email.events.ts`. You can call it directly in a one-off script, or check the DLQ manually:

```sql
-- Find notifications that should be in DLQ
SELECT id, status, attempts, updated_at
FROM notifications
WHERE status IN ('failed', 'processing')
  AND updated_at < NOW() - INTERVAL '10 minutes';
```

---

## Runbook 4 — Notification Stuck in `processing` (No BullMQ Job)

**Symptom**: `notifications.status = 'processing'` but no corresponding BullMQ job exists.

**Cause**: Worker crash + BullMQ stall detection reset the job to `waiting`, but something failed in BullMQ's internal state. Or the Redis key holding the job was lost.

**Recovery procedure**:

1. Confirm no BullMQ job exists:
```
GET /internal/queue-jobs
-- Look for job with this notificationId
-- If missing, the job is not in BullMQ
```

2. Check the outbox for a pending event:
```sql
SELECT id, status FROM notification_outbox
WHERE notification_id = <id>
ORDER BY id DESC;
```
If `status='pending'`: the relay will process it → BullMQ job will be created.
If `status='published'`: the BullMQ job was created but is now lost.

3. If outbox is `published` and no BullMQ job exists — **create a new outbox event manually**:
```sql
-- First, allow reclaiming by resetting status
UPDATE notifications SET status = 'pending', updated_at = NOW()
WHERE id = <notificationId> AND status = 'processing';

-- Then create new outbox event
INSERT INTO notification_outbox (notification_id, event_type, payload)
SELECT n.id, n.type,
  json_build_object(
    'notificationId', n.id,
    'email', n.email,
    'type', n.type
  )::jsonb
FROM notifications n
WHERE n.id = <notificationId>;
```

---

## Runbook 5 — Notification in `failed` With No DLQ Entry

See [debugging-guide.md](../DEBUGGING-GUIDE.md#symptom-3-notification-in-failed-status--no-dlq-entry).

**Quick fix** (if BullMQ job still exists in failed list):
Wait for reconciliation to run (max 30s if events process is running).

**If BullMQ job was cleaned from failed list**:
```sql
-- Reset to pending to allow reprocessing
UPDATE notifications SET status = 'pending', updated_at = NOW()
WHERE id = <notificationId> AND status = 'failed';

-- Create new outbox event
INSERT INTO notification_outbox (notification_id, event_type, payload)
SELECT n.id, n.type,
  json_build_object(
    'notificationId', n.id,
    'email', n.email,
    'type', n.type
  )::jsonb
FROM notifications n
WHERE n.id = <notificationId>;
```

---

## Runbook 6 — MAX_REPLAYS Exceeded

**Symptom**: Trying to replay a DLQ job returns `MAX_REPLAYS_EXCEEDED`.

**Procedure**:
1. Diagnose the root cause (check `failureCode` in DLQ job, check provider status)
2. Fix the root cause (rotate API key, fix email content, check provider account)
3. **Manually reset** the notification (see Runbook 5 above — the SQL is the same)
4. The relay will pick up the new outbox event and process it

**Note**: After manual reset, the `replayCount` in the outbox payload will not be incremented (since you're creating a raw outbox event, not going through `replayDlqJob`). The notification will process as if it's a fresh attempt.

---

## Runbook 7 — Redis Flushed / Restarted

**Symptom**: All Redis data is gone. BullMQ jobs are lost. Provider idempotency keys are lost.

**Impact**:
- All `waiting`, `active`, `delayed` BullMQ jobs are gone
- Provider idempotency keys are gone (retry risk of re-sending)
- DLQ jobs are gone

**Assessment**:
```sql
-- Find notifications that were waiting to be processed
SELECT id, status, attempts FROM notifications
WHERE status IN ('pending', 'processing')
ORDER BY updated_at DESC;
```

**Recovery**:

For each `pending` notification with a `published` outbox event but no BullMQ job:
- The relay will NOT re-publish because the outbox status is `published`
- You must reset the outbox event to allow re-publishing

```sql
-- Reset outbox events for pending notifications whose outbox is published
-- WARNING: This may cause re-sends if the email was already sent
UPDATE notification_outbox o
SET status = 'pending', claimed_at = NULL, published_at = NULL
WHERE o.status = 'published'
  AND EXISTS (
    SELECT 1 FROM notifications n
    WHERE n.id = o.notification_id
      AND n.status = 'pending'
  );
```

For `processing` notifications: Check if the email was actually sent. The Redis idempotency key is gone, so you cannot know from Redis alone. Check provider logs if available.

**Risk**: If you reset outbox events and the email was already sent, the user may receive a duplicate. Weigh this against the risk of not delivering at all.

---

## Emergency Contact Points (Production)

| Symptom | First Check | Second Check |
|---------|------------|-------------|
| High DLQ rate | Provider status page | RESEND_API_KEY validity |
| Queue growing (relay down) | Relay process status | Redis connectivity |
| Emails not delivered (worker down) | Worker process status | Redis + DB connectivity |
| API 503 | PostgreSQL connectivity | `/readiness` endpoint |
