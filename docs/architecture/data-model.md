# Data Model

> Complete PostgreSQL schema as implemented in migrations and inferred from application queries.
> Status: IMPLEMENTED (schema) and TESTED (integration tests).

---

## Table: `notifications`

The **source of truth for notification business state**. One row per unique client request (identified by `idempotency_key`).

```sql
CREATE TABLE notifications (
    id                  SERIAL PRIMARY KEY,
    idempotency_key     TEXT NOT NULL UNIQUE,
    email               TEXT NOT NULL,
    type                TEXT NOT NULL,
    request_fingerprint TEXT,              -- added in migration 002
    status              TEXT NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending', 'processing', 'sent', 'failed')),
                                           -- constraint added in migration 003
    attempts            INTEGER NOT NULL DEFAULT 0,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
```

### Column Notes

| Column | Notes |
|--------|-------|
| `id` | Auto-incrementing primary key. Used as foreign key in `notification_outbox`. |
| `idempotency_key` | Client-supplied. Unique constraint enforces one notification per key. Max 255 chars in application (not enforced by DB). |
| `email` | Destination email address. Stored but NOT returned in `getNotificationStatus` response (privacy). |
| `type` | Application-defined event type (e.g., `account-verification`, `password-reset`). Max 100 chars in application. |
| `request_fingerprint` | SHA-256 hex of `{ email, type, data }`. Nullable for legacy rows (before migration 002). |
| `status` | State machine: `pending → processing → sent\|failed`. CHECK constraint added in migration 003. |
| `attempts` | Number of times `incrementNotificationAttempts()` was called. Incremented before each provider attempt. |

### Status State Machine

```
                   claimNotification()
pending ────────────────────────────────> processing
  ^                                          |
  |                                          | markNotificationSent()
  | resetNotificationForReplay()             v
  |         (from dlq.service)             sent
  |
failed <───────────────────────────────── processing
         markNotificationFailed()
         (from email.events.ts)
```

### Indexes

- `notifications_idempotency_key_idx` — implicit from UNIQUE constraint

---

## Table: `notification_outbox`

Holds pending queue publications. Each row represents one "publish this notification to BullMQ" operation.

```sql
CREATE TABLE notification_outbox (
    id               SERIAL PRIMARY KEY,
    notification_id  INTEGER NOT NULL REFERENCES notifications(id),
    event_type       TEXT NOT NULL,
    payload          JSONB NOT NULL,
    status           TEXT NOT NULL DEFAULT 'pending',
                       -- 'pending' | 'publishing' | 'published'
    claimed_at       TIMESTAMPTZ,      -- added in migration 001
    published_at     TIMESTAMPTZ,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
```

### Column Notes

| Column | Notes |
|--------|-------|
| `notification_id` | FK to `notifications.id`. Multiple outbox rows can exist per notification (original + each replay). |
| `event_type` | Mirrors `notifications.type`. Used as BullMQ job name. |
| `payload` | JSONB. Contains `EmailJobData` shape: `{ notificationId, email, type, data, requestId, replayCount? }` |
| `status` | Three-state machine: `pending → publishing → published`. |
| `claimed_at` | Set to NOW() when relay transitions to `publishing`. Used to detect stuck events (> 5 min in `publishing`). |
| `published_at` | Set when `markOutboxPublished()` succeeds. |

### Status State Machine

```
pending
  |
  | relay claims: UPDATE SET status='publishing', claimed_at=NOW()
  v
publishing
  |
  | emailQueue.add() succeeds → UPDATE SET status='published', published_at=NOW()
  v
published

Recovery path:
publishing (claimed_at < 5 min ago) → no action (considered in-progress)
publishing (claimed_at >= 5 min ago) → recoverStuckOutboxEvents() → pending
```

### Indexes

```sql
-- Partial index on pending events (migration 003): speeds up relay polling
CREATE INDEX notification_outbox_pending_id_idx
    ON notification_outbox (id)
    WHERE status = 'pending';

-- Partial index on publishing events (migration 001): speeds up stale claim detection
CREATE INDEX notification_outbox_publishing_claimed_at_idx
    ON notification_outbox (claimed_at)
    WHERE status = 'publishing';
```

### Payload Shape (`JSONB`)

Written by `createNotificationWithOutbox()`:
```json
{
  "notificationId": 42,
  "email": "user@example.com",
  "type": "account-verification",
  "data": { "orderId": "order-1" },
  "requestId": "req-xyz"
}
```

Written by `createOutboxEvent()` during replay (adds `replayCount`):
```json
{
  "notificationId": 42,
  "email": "user@example.com",
  "type": "account-verification",
  "requestId": "req-xyz",
  "replayCount": 1
}
```

---

## Table: `schema_migrations`

Tracks applied migrations. Created automatically by `src/db/migrate.ts` on first migration run.

```sql
CREATE TABLE schema_migrations (
    name        TEXT PRIMARY KEY,
    checksum    TEXT NOT NULL,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
```

| Column | Notes |
|--------|-------|
| `name` | SQL filename (e.g., `001_add_outbox_claimed_at.sql`) |
| `checksum` | SHA-256 of the file contents. Prevents editing applied migrations. |

---

## Migration History

| File | What It Does |
|------|-------------|
| `000_initial_schema.sql` | Creates `schema_migrations`, `notifications`, and `notification_outbox` with the canonical base schema |
| `001_add_outbox_claimed_at.sql` | Adds `claimed_at` column to `notification_outbox`; adds index for stale claim detection |
| `002_add_notification_request_fingerprint.sql` | Adds `request_fingerprint` column to `notifications` |
| `003_database_constraints_and_indexes.sql` | Adds partial index on pending outbox events; adds CHECK constraint on `notifications.status` |

> **Note**: `000_initial_schema.sql` creates `schema_migrations`, `notifications`, and `notification_outbox` from an empty database. Migrations `001` through `003` apply the later schema additions in order, so the complete chain is reproducible without manual SQL setup.

---

## Relationship Diagram

```
notifications
  |
  | id (PK) ──────> notification_outbox.notification_id (FK)
  |
  One notification can have many outbox rows:
    - Row 1: original publish (created with notification)
    - Row 2+: replay publishes (created by replayDlqJob)
```

---

## Important Queries Used in Application

```sql
-- Create notification (idempotent)
INSERT INTO notifications (idempotency_key, email, type, request_fingerprint)
VALUES ($1, $2, $3, $4)
ON CONFLICT (idempotency_key) DO NOTHING
RETURNING *

-- Claim notification for processing
UPDATE notifications
SET status = 'processing', updated_at = NOW()
WHERE id = $1
  AND (status = 'pending' OR ($2 = true AND status = 'processing'))
RETURNING id

-- Mark sent
UPDATE notifications
SET status = 'sent', updated_at = NOW()
WHERE id = $1 AND status = 'processing'

-- Claim outbox events (relay)
SELECT * FROM notification_outbox
WHERE status = 'pending'
ORDER BY id LIMIT 10
FOR UPDATE SKIP LOCKED

-- Recover stuck events
UPDATE notification_outbox
SET status = 'pending', claimed_at = NULL
WHERE status = 'publishing'
  AND claimed_at < NOW() - INTERVAL '5 minutes'
RETURNING id
```
