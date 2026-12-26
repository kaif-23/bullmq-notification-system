# Debugging Guide

> Practical, symptom-first guide. When something goes wrong, find your symptom and follow the trace.

---

## Before You Debug

Make sure you have access to:
- **PostgreSQL** (`notification_test` or production DB)
- **Redis** (the BullMQ queue database)
- **Process logs** (stdout/stderr of all four processes — structured JSON)
- **Internal API** (`X-Internal-Api-Key` header required for `/internal/*`)

---

## Symptom 1: Notification Stuck in `pending`

The notification was created (API returned 201) but the email was never sent. Status is still `pending`.

### Trace

**Step 1**: Confirm the notification exists

```sql
SELECT id, status, attempts, created_at
FROM notifications
WHERE id = <notificationId>;
-- Expected: status='pending', attempts=0
```

**Step 2**: Check the outbox event

```sql
SELECT id, notification_id, status, claimed_at, published_at
FROM notification_outbox
WHERE notification_id = <notificationId>;
-- Expected: status='pending', claimed_at=NULL
-- Problem if: status='publishing' AND claimed_at is old (relay crashed)
-- Problem if: no row (outbox creation failed)
```

**Step 3**: Is the outbox relay running?
- If `status='pending'` and the relay is running, it should be picked up within 5 seconds.
- If it's been stuck for > 5 seconds, the relay process may be down.
- Check relay logs for `outbox_relay_started`.

**Step 4**: Is the outbox stuck in `publishing`?

```sql
SELECT id, status, claimed_at, NOW() - claimed_at AS stuck_for
FROM notification_outbox
WHERE notification_id = <notificationId>
  AND status = 'publishing';
```

If `stuck_for > 5 minutes`: `recoverStuckOutboxEvents()` should have reset it. Check if the relay is running.

**Step 5**: Check BullMQ queue

```
GET /internal/queue-stats
X-Internal-Api-Key: <key>

-- Look at: waiting, active, failed counts

GET /internal/queue-jobs
-- Look for job with notificationId matching
```

**Step 6**: Check logs

Look for:
- `outbox_events_claimed` — relay claimed the event
- `outbox_event_published` — relay published to BullMQ
- `email_job_started` — worker started processing
- `email_job_failed` — worker failed

---

## Symptom 2: Notification Stuck in `processing`

The notification was claimed by a worker but never reached `sent` or `failed`.

### Trace

**Step 1**: Confirm processing status

```sql
SELECT id, status, attempts, updated_at
FROM notifications
WHERE id = <notificationId>;
-- status='processing'
-- How long has it been in this state?
```

**Step 2**: Is BullMQ still working on it?

```
GET /internal/queue-jobs
-- Look for the job in 'active' state
```

**Step 3**: Check provider idempotency key

The Redis key `email:idempotency:notification-{id}` tells you the state:

```
# Via redis-cli (or ioredis)
GET email:idempotency:notification-<notificationId>
# null   = no lock (worker hasn't acquired it yet or Redis was flushed)
# <timestamp> = worker is currently processing (or crashed while processing)
# "sent"  = email was sent but markNotificationSent() failed
```

**Step 4**: Check BullMQ job state

```
GET /internal/queue-jobs
-- Look for the job
-- If 'failed': QueueEvents should have marked it 'failed'
--   Check if QueueEvents process is running
-- If 'delayed': retry is pending (normal)
-- If not found: job was cleaned from completed/failed
```

**Step 5**: Check logs for `email_job_failed` events

Look at what error code appears:
- `EMAIL_PROVIDER_TIMEOUT` — provider took too long
- `EMAIL_PROVIDER_TEMPORARY_FAILURE` — 429 or 5xx
- `EMAIL_PROVIDER_AUTHENTICATION` — bad API key
- `EMAIL_PROVIDER_INVALID_REQUEST` — malformed email data

---

## Symptom 3: Notification in `failed` Status — No DLQ Entry

The notification is `failed` but `GET /internal/dlq` shows no entry for it.

### Trace

**Step 1**: Check for the DLQ entry

```
GET /internal/dlq
X-Internal-Api-Key: <key>

-- Look for: originalJobId, notificationId
```

**Step 2**: Was the DLQ entry creation attempted?

Look in logs for `dlq_entry_create_failed` or `dlq_permanent_failure_detected`.

**Step 3**: Is the BullMQ job still in the failed list?

```
GET /internal/queue-jobs
-- If the original job is in 'failed' state, reconciliation can create the DLQ entry
```

**Step 4**: Run reconciliation manually (or wait 30s for the automatic interval)

The queue events process runs `reconcileExhaustedJobs()` every 30 seconds. If the events process is running, it will create the DLQ entry on the next cycle.

**Step 5**: If BullMQ job has been cleaned (no longer visible)

This is the uncovered case. You must manually:

```sql
-- Reset notification to pending for another attempt
UPDATE notifications SET status = 'pending', updated_at = NOW()
WHERE id = <notificationId> AND status = 'failed';

-- Insert a new outbox event
INSERT INTO notification_outbox (notification_id, event_type, payload)
VALUES (
  <notificationId>,
  '<type>',
  '{"notificationId":<id>,"email":"<email>","type":"<type>","data":{}}'
);
```

**EMERGENCY / MANUAL RECOVERY PROCEDURE**
This is a manual recovery operation. See [operations/recovery-runbook.md](./operations/recovery-runbook.md).

---

## Symptom 4: DLQ Replay Does Nothing

You called `POST /internal/dlq/{jobId}/retry` and got 202, but the email was never sent.

### Trace

**Step 1**: Check the response body

```json
{ "message": "...", "notificationId": 42, "outboxEventId": 8, "replayCount": 1 }
```

Note the `outboxEventId`.

**Step 2**: Check if the outbox event exists

```sql
SELECT id, status, claimed_at, published_at
FROM notification_outbox
WHERE id = <outboxEventId>;
-- status='pending' means relay hasn't picked it up yet
-- status='publishing' means relay is working on it
-- status='published' means job is in BullMQ
```

**Step 3**: Is the relay running?

The relay polls every 5 seconds. If the outbox event is `pending` for longer than 10 seconds, the relay is probably down.

**Step 4**: Check BullMQ for the replay job

After relay publishes, job ID = `outbox-{outboxEventId}`.

```
GET /internal/queue-jobs
-- Look for job with matching ID or notificationId
```

**Step 5**: Is the notification status correct?

```sql
SELECT status, attempts FROM notifications WHERE id = <notificationId>;
-- Should be 'pending' (after replay), 'processing' (being worked), 'sent' (success)
```

---

## Symptom 5: Email Sent Twice (Duplicate Concern)

A user received two emails for the same notification.

### Trace

**Step 1**: Check notification attempts

```sql
SELECT id, status, attempts FROM notifications WHERE id = <notificationId>;
-- attempts=2 or higher with status='sent' is normal (retry succeeded)
-- attempts=2 with two separate sent timestamps suggests duplicate
```

**Step 2**: Check provider idempotency key

```
GET email:idempotency:notification-<notificationId>
-- If "sent": the first send was recorded; subsequent calls should have been skipped
-- If <timestamp>: lock may have been overwritten by CAS takeover
```

**Step 3**: Check worker logs

Look for:
- `email_provider_skipped` with reason `already_sent` — idempotency worked correctly
- `email_provider_skipped` with reason `already_processing` — concurrent worker backed off
- Two `email_provider_call_started` events for the same notificationId without a `skipped` in between — potential duplicate

**Step 4**: Check if Redis was flushed

If Redis was restarted and the idempotency key was lost:
- Worker retry would see no lock
- Would re-acquire lock and re-call provider
- Provider's own idempotency (Resend's `Idempotency-Key` header) would protect against this for Resend

**Step 5**: Check outbox for multiple events

```sql
SELECT id, status, created_at FROM notification_outbox
WHERE notification_id = <notificationId>
ORDER BY id;
-- Multiple published rows with replayCount=0 could indicate relay bug
-- Multiple rows with increasing replayCount are normal replay history
```

---

## Symptom 6: Internal API Returns 401

```json
{ "message": "Invalid internal API credentials" }
```

### Trace

- Check that the `X-Internal-Api-Key` header matches the `INTERNAL_API_KEY` environment variable exactly
- Check if `INTERNAL_API_KEY` is set in the API server process environment
- If 503: `INTERNAL_API_KEY` is not configured at all (missing env var)

---

## Symptom 7: Outbox Events Accumulating (Not Being Published)

```
GET /internal/outbox-stats
{ "pending": 500, "publishing": 0, "published": 200 }
```

Large and growing `pending` count means the relay is not running or not keeping up.

### Trace

**Step 1**: Is the relay process running?
- Check for `outbox_relay_started` log
- Check `running` state

**Step 2**: Is Redis available?
- The relay needs Redis to add BullMQ jobs
- Check for `outbox_event_publish_failed` logs

**Step 3**: Is PostgreSQL available?
- The relay needs PostgreSQL to claim events
- Check for `outbox_relay_cycle_failed` logs

**Step 4**: Is there a stuck publishing lock?

```
GET /internal/outbox-stats
{ "stalePublishing": 5 }
-- Non-zero stalePublishing means events are stuck in 'publishing'
-- recoverStuckOutboxEvents() should clear these every relay cycle
```

---

## Log Events Reference

| Event | Level | Component | Meaning |
|-------|-------|-----------|---------|
| `email_job_started` | info | Worker | Job processing began |
| `email_job_completed` | info | Worker | Job processed successfully |
| `email_job_failed` | error | Worker | Job failed (includes errorCode) |
| `email_job_skipped` | info | Worker | Notification was already claimed |
| `email_job_retry_pending` | info | QueueEvents | Retry remaining, not moving to DLQ |
| `outbox_events_claimed` | info | Relay | Relay claimed N events |
| `outbox_event_published` | info | Relay | Event published to BullMQ |
| `outbox_event_publish_failed` | error | Relay | Failed to add to BullMQ |
| `outbox_stale_claims_recovered` | info | Relay | Recovered N stuck events |
| `notification_created` | info | API | New notification |
| `notification_idempotency_reused` | info | API | Idempotent repeat |
| `notification_idempotency_conflict` | warn | API | Key reused with different payload |
| `notification_marked_failed` | info | QueueEvents | Notification moved to failed |
| `dlq_permanent_failure_detected` | info | QueueEvents | Preparing DLQ entry |
| `dlq_entry_create_failed` | error | QueueEvents | Could not create DLQ entry |
| `dlq_replay_queued` | info | DLQ service | Replay transaction committed |
| `dlq_replay_concurrent` | warn | DLQ service | Race condition, replay rejected |
| `dlq_replay_limit_reached` | warn | DLQ service | MAX_REPLAYS exceeded |
| `readiness_check_failed` | warn | Health | PostgreSQL unreachable |

---

## SQL Queries for Debugging

```sql
-- Check a specific notification
SELECT id, idempotency_key, email, type, status, attempts, created_at, updated_at
FROM notifications WHERE id = <id>;

-- Check outbox for a notification
SELECT id, status, claimed_at, published_at, created_at
FROM notification_outbox WHERE notification_id = <id>;

-- Find all failed notifications
SELECT id, email, type, attempts, updated_at
FROM notifications WHERE status = 'failed'
ORDER BY updated_at DESC LIMIT 20;

-- Find stuck outbox events (should be 0 in healthy system)
SELECT id, notification_id, claimed_at, NOW() - claimed_at AS stuck_for
FROM notification_outbox
WHERE status = 'publishing'
  AND claimed_at < NOW() - INTERVAL '5 minutes';

-- Count outbox by status (quick health check)
SELECT status, COUNT(*) AS count
FROM notification_outbox
GROUP BY status;

-- Find notifications that have been processing too long
SELECT id, email, type, attempts, updated_at, NOW() - updated_at AS stuck_for
FROM notifications
WHERE status = 'processing'
  AND updated_at < NOW() - INTERVAL '10 minutes';
```

---

## Internal API Endpoints for Debugging

```
GET /health
-- Always 200, proves API process is alive

GET /readiness
-- 200 if PostgreSQL reachable, 503 if not

GET /internal/queue-stats          (X-Internal-Api-Key required)
-- { waiting, active, completed, failed, delayed }

GET /internal/queue-jobs           (X-Internal-Api-Key required)
-- First 10 jobs across all states

GET /internal/outbox-stats         (X-Internal-Api-Key required)
-- { pending, publishing, published, stalePublishing }

GET /internal/metrics              (X-Internal-Api-Key required)
-- In-memory counters, gauges, timings (reset on process restart)

GET /internal/dlq                  (X-Internal-Api-Key required)
-- First 20 DLQ jobs

GET /internal/dlq/{jobId}          (X-Internal-Api-Key required)
-- Single DLQ job with canReplay, replayCount, maxReplays

POST /internal/dlq/{jobId}/retry   (X-Internal-Api-Key required)
-- Trigger replay
```
