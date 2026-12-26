# Transactional Outbox

> Why the transactional outbox pattern exists in this system, how it is implemented, and what it prevents.

---

## The Problem It Solves

When a notification is accepted by the API, two things need to happen:
1. Save the notification to PostgreSQL (for durability and idempotency)
2. Publish a job to BullMQ/Redis (to trigger async email delivery)

The naive implementation writes to PostgreSQL, then writes to Redis. **This creates a dangerous window**: if the process crashes between the two writes, the notification is saved but the job is never created. The email is silently never sent.

The transactional outbox pattern eliminates this window.

---

## The Pattern

Instead of writing to the queue directly, write a "publish intent" row to a database table (the outbox) **in the same transaction** as the business entity:

```
BEGIN
  INSERT INTO notifications (...)  ← business entity
  INSERT INTO notification_outbox (...)  ← publish intent
COMMIT
```

A separate background process (the **relay**) reads the outbox and publishes to the queue.

**Result**: Either both rows are committed (notification + outbox event) or neither is. There is no window where one exists without the other.

---

## This Project's Implementation

### Write side: `createNotificationWithOutbox()` in `notifications.service.ts`

```typescript
const client = await db.connect();
await client.query("BEGIN");

// Step 1: Insert notification (with ON CONFLICT for idempotency)
const notificationResult = await client.query(`
    INSERT INTO notifications (idempotency_key, email, type, request_fingerprint)
    VALUES ($1, $2, $3, $4)
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING *
`, [idempotencyKey, email, type, fingerprint]);

// If conflict, check fingerprint...

// Step 2: Insert outbox event
await client.query(`
    INSERT INTO notification_outbox (notification_id, event_type, payload)
    VALUES ($1, $2, $3)
`, [notification.id, type, JSON.stringify(jobData)]);

await client.query("COMMIT");
```

### Read side: `outbox.relay.ts`

```typescript
// Claim batch of pending events (FOR UPDATE SKIP LOCKED prevents duplicate claims)
const events = await claimPendingOutboxEvents();

for (const event of events) {
    // Publish to BullMQ (deterministic jobId prevents duplicates)
    await emailQueue.add(event.event_type, event.payload, {
        jobId: `outbox-${event.id}`
    });
    // Mark as published
    await markOutboxPublished(event.id);
}
```

---

## Crash Safety Analysis

| Crash Point | State | What Happens |
|------------|-------|-------------|
| Before `BEGIN` | Nothing | Request fails; client retries |
| Between BEGIN and COMMIT | Transaction in progress | PostgreSQL rolls back; nothing is committed |
| After COMMIT, before relay claims | Both rows in DB | Relay finds the outbox row on next poll |
| After relay claims (status='publishing'), before BullMQ add | Outbox stuck in 'publishing' | `recoverStuckOutboxEvents()` resets it after 5 minutes |
| After BullMQ add, before `markOutboxPublished` | BullMQ job exists; outbox still 'publishing' | Relay recovery resets to 'pending'; retry calls `add()` with same `jobId` — BullMQ deduplicates |
| After `markOutboxPublished` | Normal published state | Everything is fine |

---

## Why Not Write to BullMQ Directly From the API?

If the API wrote to BullMQ directly:
```
BEGIN
  INSERT notifications
COMMIT
[crash here]
PUBLISH to BullMQ   ← this never happens
```
The notification is in the DB but the email is never sent. The only way to detect this is to add a separate reconciliation scan against the DB — which is exactly what the outbox provides, but more cleanly.

Writing to BullMQ inside the transaction is not possible because Redis is not a participant in a PostgreSQL transaction (no two-phase commit).

---

## Why a Relay Process Instead of Polling in the API?

**Separation of concerns**: The API process is for receiving requests and returning responses quickly. It should not be blocked waiting for Redis connectivity.

**Scalability**: Multiple API instances don't need to each poll the outbox. A dedicated relay handles publishing.

**Failure isolation**: If BullMQ/Redis is temporarily unavailable, the API still accepts requests and stores them in the outbox. The relay will catch up when Redis recovers.

---

## The Outbox Table as an Audit Log

The `notification_outbox` table naturally becomes a record of every publish attempt:
- Original publish: row with `replayCount` absent from payload
- First replay: new row with `replayCount=1`
- Second replay: another new row with `replayCount=2`

This means you can query the number of outbox events for a notification to understand how many delivery attempts were made:

```sql
SELECT COUNT(*) FROM notification_outbox WHERE notification_id = $1;
```

---

## Can I Trace This?

1. What happens to the notification and outbox if the PostgreSQL transaction is rolled back?
2. What prevents the relay from publishing the same outbox event twice?
3. What happens if the relay crashes in the middle of processing a batch of 10 events?
4. What does the outbox row look like after a successful publish?
5. Why is the `claimed_at` column in the outbox table?
6. What does `status='publishing'` mean? When is it set?
7. What does `status='published'` mean? Is the email delivered at this point?
8. After a replay, how many rows will exist in `notification_outbox` for the same notification?
