# Flow: API Idempotency & Conflict Resolution

> Deep dive into how the API layer prevents duplicate notifications and handles idempotency key conflicts.

---

## 1. The Core Guarantee

The API must guarantee that **for a given `Idempotency-Key`, a notification is created at most once**.

If a client sends the same request twice (e.g., due to a network timeout during the first response):
- The second request must NOT create a new notification
- The second request must NOT create a new outbox event (which would trigger a second email)
- The second request MUST return the exact same notification state as the first

---

## 2. Request Fingerprinting

Before hitting the database, the API creates a canonical fingerprint of the request payload. This is used to detect if a client reuses an idempotency key for a *different* request.

```typescript
// src/utils/notification-request.ts
export function fingerprintEmailNotification(request: CreateEmailNotificationRequest): string {
    const canonical = JSON.stringify(sortKeys(request));
    return createHash("sha256").update(canonical).digest("hex");
}

function sortKeys(obj: any): any {
    // recursively sort object keys alphabetically
    // ensures { a: 1, b: 2 } produces the same hash as { b: 2, a: 1 }
}
```

The fingerprint is generated from: `email`, `type`, and `data`.

---

## 3. Database Execution (`createNotificationWithOutbox`)

The idempotency logic is handled entirely inside a PostgreSQL transaction, making it safe against concurrent requests.

```sql
-- 1. Attempt to insert the notification
INSERT INTO notifications (idempotency_key, email, type, request_fingerprint)
VALUES ($1, $2, $3, $4)
ON CONFLICT (idempotency_key) DO NOTHING
RETURNING *
```

### Scenario A: New Request (No Conflict)

If the `Idempotency-Key` has never been seen:
1. The `INSERT` succeeds.
2. PostgreSQL returns the newly created row.
3. The API code sees `result.rowCount === 1`.
4. The API inserts the `notification_outbox` row.
5. `COMMIT`
6. Returns `{ created: true, notification }` (201 Created).

### Scenario B: Duplicate Request (Conflict)

If the `Idempotency-Key` already exists in the table:
1. The `UNIQUE` constraint triggers a conflict.
2. `DO NOTHING` means PostgreSQL suppresses the error and inserts nothing.
3. PostgreSQL returns 0 rows.
4. The API code sees `result.rowCount === 0`.

---

## 4. Conflict Resolution

When `rowCount === 0`, the API must figure out *why* there was a conflict. Was it a safe retry, or a key reuse violation?

```typescript
// src/services/notifications.service.ts
const existingResult = await client.query(
    "SELECT * FROM notifications WHERE idempotency_key = $1",
    [idempotencyKey]
);
const existingNotification = existingResult.rows[0];

// Handle legacy rows (before fingerprinting was added)
if (!existingNotification.request_fingerprint) {
    await client.query("COMMIT");
    return { created: false, notification: existingNotification };
}

// Check for payload mismatch
if (existingNotification.request_fingerprint !== fingerprint) {
    await client.query("ROLLBACK");
    return { conflict: true };
}

// Fingerprints match — it's a safe retry
await client.query("COMMIT");
return { created: false, notification: existingNotification };
```

### Scenario B1: Safe Retry (Fingerprints Match)

The client sent the exact same `email`, `type`, and `data`.
- The transaction commits.
- **Crucially: No outbox event is created.**
- Returns `{ created: false, notification }` (200 OK).

### Scenario B2: Key Reuse Violation (Fingerprints Mismatch)

The client reused the key but changed the payload (e.g., sent to a different email).
- The transaction rolls back.
- Returns `{ conflict: true }` (409 Conflict with `IDEMPOTENCY_KEY_REUSED`).

---

## 5. Concurrent Requests Race Condition

What happens if two requests with the same `Idempotency-Key` hit the API at the exact same millisecond?

1. Both APIs begin transactions.
2. Both attempt the `INSERT`.
3. PostgreSQL row-level locking handles the race:
   - Request 1 wins the lock, inserts the row.
   - Request 2 waits on the lock.
   - Request 1 commits.
   - Request 2's `INSERT` evaluates the conflict against the now-committed row from Request 1.
   - Request 2 executes `DO NOTHING` and returns 0 rows.
   - Request 2 falls into the conflict resolution flow.

**This is why DB-level idempotency is required.** Checking if the key exists *before* inserting (a `SELECT` then `INSERT`) would result in a race condition where both requests `SELECT`, see no row, and both try to `INSERT`, causing the second one to fail with a unique constraint violation error.

The `INSERT ... ON CONFLICT DO NOTHING` pattern is an atomic "check-and-set".

---

## 6. What If the API Crashes Before Returning?

If the client sends Request 1, the API commits the transaction, but the API process crashes before sending the 201 response:

1. The client times out and receives no response.
2. The notification + outbox event are safe in the DB.
3. The relay will pick up the outbox event and send the email.
4. The client retries the request (Request 2).
5. Request 2 hits the safe retry flow (B1).
6. Request 2 returns 200 OK with the notification.
7. The client now knows the notification was accepted. The combination of DB and Redis idempotency prevents duplicate emails in this retry scenario.
