# Flow: Transactional Outbox

> Deep dive into how a notification request is atomically stored alongside its queue event.

---

## 1. The Goal

When a notification is accepted, two things must happen:
1. Save the business state (`notifications` table)
2. Schedule the work (`bull:email` queue)

If we do this sequentially and the process crashes after step 1, the notification is recorded as `pending` but the work is never scheduled. The email is never sent.

The transactional outbox pattern solves this by writing the intent to schedule the work into the same database transaction as the business state.

---

## 2. The Database Tables

**`notifications`**: The business entity.
- `id`: The unique identifier for this notification.
- `status`: The business state (`pending`, `processing`, `sent`, `failed`).

**`notification_outbox`**: The scheduling intent.
- `notification_id`: FK to the business entity.
- `payload`: The JSON payload that will be sent to the queue.
- `status`: The outbox state (`pending`, `publishing`, `published`).

---

## 3. The Execution Flow

```typescript
// src/services/notifications.service.ts -> createNotificationWithOutbox

// 1. Get a dedicated client from the pool
const client = await db.connect();
try {
    // 2. Start the transaction
    await client.query("BEGIN");

    // 3. Insert the business entity (with idempotency handling)
    const notificationResult = await client.query(`
        INSERT INTO notifications (idempotency_key, email, type, request_fingerprint)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (idempotency_key) DO NOTHING
        RETURNING *
    `, [idempotencyKey, email, type, fingerprint]);

    // [idempotency conflict resolution omitted for brevity]

    const notification = notificationResult.rows[0];
    
    // 4. Prepare the payload for BullMQ
    const jobData: EmailJobData = {
        notificationId: notification.id,
        email,
        type,
        data,
        requestId,
    };

    // 5. Insert the scheduling intent
    await client.query(`
        INSERT INTO notification_outbox (notification_id, event_type, payload)
        VALUES ($1, $2, $3)
    `, [notification.id, type, JSON.stringify(jobData)]);

    // 6. Commit both inserts atomically
    await client.query("COMMIT");
    
    return { created: true, notification };
} catch (error) {
    // 7. If anything fails, rollback both
    await client.query("ROLLBACK");
    throw error;
} finally {
    // 8. Return client to the pool
    client.release();
}
```

---

## 4. Failure Scenarios

### Crash after `BEGIN`, before `INSERT notifications`
The transaction is never committed. The client connection drops, PostgreSQL detects the dropped connection, and automatically rolls back the transaction. The client receives a timeout or connection error.

### Crash after `INSERT notifications`, before `INSERT notification_outbox`
The notification row was inserted into the transaction's private view, but not committed. When the process crashes, the transaction rolls back. The notification disappears as if it never existed.

### Crash after `INSERT notification_outbox`, before `COMMIT`
Same as above. Both rows disappear. No partial state is ever visible to the rest of the system.

### Crash after `COMMIT`
Both rows are fully durable. The client receives a timeout (because the response wasn't sent), but the API successfully accepted the notification. The outbox relay (running in a separate process) will find the `pending` outbox event and publish it to BullMQ.

---

## 5. Separation of Concerns

The API process handles the transactional outbox flow. It does **not**:
- Connect to Redis (except for internal auth/read-only endpoints)
- Add jobs to BullMQ
- Care if BullMQ is currently online or offline

This provides massive resilience. If Redis goes down, the API can still accept notification requests. They will pile up in the `notification_outbox` table with `status='pending'`. When Redis comes back online, the relay will churn through the backlog.
