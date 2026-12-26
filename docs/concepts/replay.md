# Replay

> How a failed notification can be retried after being inspected in the DLQ.

---

## Overview

When a notification fails permanently (all retries exhausted or permanent provider error), it moves to:
1. `notifications.status = 'failed'` in PostgreSQL
2. A job in the `dead-letter-email` BullMQ queue

An operator can replay the notification via:

```
POST /internal/dlq/{dlqJobId}/retry
X-Internal-Api-Key: <key>
```

Replay goes through the **transactional outbox** — the same path as the original notification. This ensures crash safety during replay.

---

## Replay Flow

```
1. Operator calls POST /internal/dlq/{jobId}/retry

2. replayDlqJob(jobId):
   a. Find DLQ job in Redis → validate notificationId, replayCount
   b. Check replayCount < MAX_REPLAYS (3)
   c. Load notification from DB → must be status='failed'
   d. BEGIN transaction
      i.  UPDATE notifications SET status='pending' WHERE status='failed'
           └── if 0 rows → CONCURRENT_REPLAY → rollback → 409
      ii. INSERT notification_outbox (replayCount+1 in payload)
   e. COMMIT
   f. dlqJob.remove() (best-effort)
   g. Return 202 with { outboxEventId, replayCount }

3. Relay picks up new outbox event (next poll cycle, ≤5s)

4. Relay publishes to BullMQ: emailQueue.add(jobId='outbox-{newEventId}')

5. Worker processes job:
   claimNotification() → provider.send() → markNotificationSent()
   → notifications.status = 'sent'
```

---

## Replay vs Original Send

| Aspect | Original | Replay |
|--------|---------|--------|
| Trigger | Client HTTP POST | Operator POST /internal/dlq/{id}/retry |
| Outbox payload | No `replayCount` field | `replayCount: N` (N ≥ 1) |
| Notification status before | none → `pending` | `failed` → `pending` |
| DLQ interaction | None | DLQ job removed after commit |
| BullMQ job ID | `outbox-{N}` (new outbox event) | `outbox-{M}` (different outbox event) |

---

## Replay Safety

### Concurrent replays
If two `POST /internal/dlq/{id}/retry` requests arrive simultaneously:
- Both enter `replayDlqJob()` and begin DB transactions
- Only one `UPDATE ... WHERE status='failed'` can return 1 row
- The other gets 0 rows → `CONCURRENT_REPLAY` (409)
- Only one outbox event is created

### DLQ remove fails after commit
If `dlqJob.remove()` fails after the DB transaction commits:
- Notification is now `pending` (correct)
- Outbox event exists (relay will process it)
- DLQ job still exists in Redis (not removed)
- A second replay attempt will find notification in `pending` status → `NOTIFICATION_NOT_REPLAYABLE` (409)
- No duplicate processing

### Crash after commit, before DLQ remove
Same as above — safe.

---

## Replay Limits

`MAX_REPLAYS = 3` (defined in `src/services/dlq.service.ts`).

Replay limit errors:
- `MAX_REPLAYS_EXCEEDED` (409): `replayCount >= MAX_REPLAYS`
- `NOTIFICATION_NOT_REPLAYABLE` (409): notification is `pending`, `processing`, or `sent`
- `NOTIFICATION_ALREADY_SENT` (409): notification is `sent`
- `CONCURRENT_REPLAY` (409): race condition

After MAX_REPLAYS, the notification is permanently stuck in `failed`. Recovery requires manual DB intervention — see [operations/recovery-runbook.md](../operations/recovery-runbook.md).

---

## Viewing Replay History

After each replay, a new `notification_outbox` row is created with `replayCount` in the payload:

```sql
SELECT id, status, payload->>'replayCount' AS replay_count, created_at
FROM notification_outbox
WHERE notification_id = <id>
ORDER BY id;

-- Results:
-- id=7, status='published', replay_count=null, created_at=<original>
-- id=8, status='published', replay_count='1', created_at=<first replay>
-- id=9, status='pending',   replay_count='2', created_at=<second replay>
```

The `replayCount` in the DLQ job tells you how many replays have been attempted but not succeeded. If a replay succeeds, the DLQ job is removed and the count resets (next failure starts from 0).
