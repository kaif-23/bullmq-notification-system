# Flow: Outbox Relay

> Deep dive into how pending outbox events are safely moved to the BullMQ queue.

---

## 1. The Relay Process

The relay runs as an independent process (`npm run relay`). It polls the database every 5 seconds, looking for outbox events that need to be published.

```typescript
// src/workers/run-outbox-relay.ts
let running = true;

async function startRelay() {
    logInfo("outbox_relay_started");
    
    while (running) {
        try {
            await runRelayOnce();
        } catch (error) {
            logError("outbox_relay_cycle_failed", safeErrorContext(error));
        }
        
        // Wait 5 seconds before next poll
        if (running) {
            await new Promise((resolve) => setTimeout(resolve, 5000));
        }
    }
}
```

---

## 2. Claiming Events (`FOR UPDATE SKIP LOCKED`)

The most dangerous part of a polling relay is when you scale it. If you run two relay processes, they might both query the outbox, find the same `pending` events, and both publish them.

To prevent this, the relay uses a PostgreSQL feature called `SKIP LOCKED`.

```typescript
// src/services/outbox.service.ts -> claimPendingOutboxEvents

const client = await db.connect();
await client.query("BEGIN");

// 1. Find and lock up to 10 pending events
const result = await client.query(`
    SELECT id, event_type, payload
    FROM notification_outbox
    WHERE status = 'pending'
    ORDER BY id ASC
    LIMIT 10
    FOR UPDATE SKIP LOCKED
`);

// 2. If we found any, mark them as 'publishing'
if (result.rows.length > 0) {
    const ids = result.rows.map((row) => row.id);
    await client.query(`
        UPDATE notification_outbox
        SET status = 'publishing', claimed_at = NOW()
        WHERE id = ANY($1)
    `, [ids]);
}

await client.query("COMMIT");
```

### How `SKIP LOCKED` Works
- `FOR UPDATE` locks the selected rows so no other transaction can modify them.
- `SKIP LOCKED` tells PostgreSQL: "If a row is already locked by another transaction, don't wait for the lock. Just skip it and give me the next available row."
- This allows multiple relay processes to run concurrently without stepping on each other's toes. Each relay gets a unique batch of 10 events.

---

## 3. Publishing to BullMQ (Deterministic IDs)

Once the events are claimed (status is now `publishing`), the relay adds them to BullMQ.

```typescript
// src/workers/outbox.relay.ts -> runRelayOnce

for (const event of events) {
    try {
        await emailQueue.add(event.event_type, event.payload, {
            // CRITICAL: deterministic job ID prevents duplicates
            jobId: `outbox-${event.id}`,
            attempts: 3,
            backoff: { type: "exponential", delay: 2000 },
            removeOnComplete: { age: 3600, count: 1000 },
            removeOnFail: { age: 86400, count: 5000 }
        });

        // Mark as published in DB
        await markOutboxPublished(event.id);
        
    } catch (error) {
        logError("outbox_event_publish_failed", { eventId: event.id, ... });
    }
}
```

### Why Deterministic IDs Matter

If the relay calls `emailQueue.add()`, and the job is successfully added to Redis, but then the relay process **crashes before calling `markOutboxPublished()`**:

1. The outbox row remains in `publishing` status.
2. After 5 minutes, stale recovery (see below) resets it to `pending`.
3. The relay claims it again.
4. The relay calls `emailQueue.add()` again, with the exact same `jobId: "outbox-123"`.
5. BullMQ sees the `jobId` already exists, ignores the new request, and returns the existing job.
6. The relay calls `markOutboxPublished()`.
7. **No duplicate job was created.**

---

## 4. Recovering Stale Claims

If a relay crashes mid-cycle, outbox events can get stuck in the `publishing` state forever. At the end of every 5-second cycle, the relay looks for these stuck events.

```typescript
// src/services/outbox.service.ts -> recoverStuckOutboxEvents

await db.query(`
    UPDATE notification_outbox
    SET status = 'pending', claimed_at = NULL
    WHERE status = 'publishing'
      AND claimed_at < NOW() - INTERVAL '5 minutes'
`);
```

If an event has been in `publishing` for more than 5 minutes, the relay that claimed it is presumed dead. The event is reset to `pending` so it can be claimed again.
