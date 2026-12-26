# Idempotency

> Why idempotency exists in this system, how it is implemented at each layer, and what breaks if it is removed.

---

## What Is Idempotency?

An operation is **idempotent** if performing it multiple times produces the same result as performing it once.

In this system, the "operation" is "send an email notification for event X to address Y". The goal is that no matter how many times this operation is requested or retried, duplicate side effects are minimized or prevented entirely.

The system is designed for **at-least-once delivery** — which means duplicates are possible at the infrastructure level. Idempotency is the mechanism that prevents those infrastructure-level duplicates from becoming user-visible duplicates (i.e., the user receiving two emails).

---

## Layer 1 — API Idempotency (Client → API Server)

**Mechanism**: `Idempotency-Key` HTTP header + `ON CONFLICT DO NOTHING` in PostgreSQL

**Purpose**: Allow clients to safely retry a failed HTTP request without creating duplicate notifications.

**How it works**:
1. Client supplies a unique key per logical request (e.g., `notification-order-123-verification`)
2. API stores the key as `notifications.idempotency_key` with a UNIQUE constraint
3. On second request with same key: `ON CONFLICT DO NOTHING` → 0 rows inserted → returns existing notification (200 OK, not 201)
4. No new outbox event is created; no second email is sent

**What if the payload changes?**
The request fingerprint (SHA-256 of `{ email, type, data }`) is stored as `request_fingerprint`. If the key is reused with a different payload, the fingerprint won't match and the API returns `409 IDEMPOTENCY_KEY_REUSED`.

**Files**:
- `src/controllers/notification.controller.ts` — Idempotency-Key validation
- `src/utils/notification-request.ts` — `fingerprintEmailNotification()`
- `src/services/notifications.service.ts` — `createNotificationWithOutbox()` with `ON CONFLICT`

---

## Layer 2 — Relay Idempotency (Relay → BullMQ)

**Mechanism**: Deterministic BullMQ job ID = `outbox-{outboxEventId}`

**Purpose**: Allow the relay to retry publishing the same outbox event without creating duplicate BullMQ jobs.

**Scenario without this**: Relay claims an outbox event, calls `emailQueue.add()`, then crashes before calling `markOutboxPublished()`. Next relay cycle: stale recovery resets the outbox event to `pending`. Relay claims it again and calls `emailQueue.add()`. Without a deterministic ID, a second job is created.

**How it works**:
- BullMQ's `add()` with a specific `jobId` is idempotent: if a job with that ID already exists (in any state), BullMQ does not create a duplicate.
- `outbox-{outboxEventId}` is unique because `outboxEventId` is a database sequence (auto-increment, monotonically increasing).

**File**: `src/workers/outbox.relay.ts`

---

## Layer 3 — Worker Idempotency (Two Workers Racing)

**Mechanism**: Conditional `UPDATE ... WHERE status = 'pending' RETURNING id` in PostgreSQL

**Purpose**: Prevent two concurrent workers from both processing the same notification.

**Scenario**: Two workers dequeue the same job (or two different jobs with the same `notificationId`) at the same time.

**How it works**:
```sql
UPDATE notifications
SET status = 'processing', updated_at = NOW()
WHERE id = $1 AND (status = 'pending' OR ($2 = true AND status = 'processing'))
RETURNING id
```

- Only one UPDATE can win the race. The second gets 0 rows.
- 0 rows → processor logs `email_job_skipped` and returns without calling the provider.

**File**: `src/services/notifications.service.ts → claimNotification()`

---

## Layer 4 — Provider Idempotency (Worker → Email Provider)

**Mechanism**: Redis `SET NX` (atomic "set if not exists") + CAS Lua script

**Purpose**: Prevent two concurrent calls to the provider (e.g., a retry that started before the previous attempt confirmed failure) from both sending an email.

**Scenario**: Worker crashes after calling `provider.send()` but before `markNotificationSent()`. BullMQ retries. On retry:
- Worker calls `acquireEmailIdempotency("notification-42")`
- Redis key exists with timestamp → `already_processing`
- If key is < 30s old → throw ALREADY_PROCESSING → BullMQ retries again
- If key is ≥ 30s old → CAS takeover → re-acquire → call provider again

**Key**: `email:idempotency:notification-{notificationId}`, TTL 3600s

**Values**: `"<timestamp_ms>"` while processing; `"sent"` after confirmed delivery.

**Provider-level protection (Resend)**: The `Idempotency-Key: notification-{notificationId}` header is sent to Resend's API. Resend maintains its own idempotency log and will reject duplicate sends with the same key, returning the original result.

**Files**:
- `src/providers/email-idempotency.ts` — `acquireEmailIdempotency()`, `markEmailIdempotencySent()`
- `src/providers/resend-email.provider.ts` — passes idempotency key to Resend HTTP header
- `src/providers/simulated-email.provider.ts` — uses same Redis mechanism

---

## Idempotency Summary Table

| Layer | What it prevents | Mechanism | Files |
|-------|-----------------|-----------|-------|
| API → DB | Duplicate notifications from client retries | `ON CONFLICT DO NOTHING` on `idempotency_key` | `notifications.service.ts` |
| API → DB | Key reuse with different payload | SHA-256 fingerprint check | `notification-request.ts` |
| Relay → BullMQ | Duplicate BullMQ jobs from relay retries | Deterministic `jobId = outbox-{id}` | `outbox.relay.ts` |
| Worker DB claim | Two workers processing same notification | Conditional UPDATE RETURNING | `notifications.service.ts` |
| Worker → Provider | Duplicate provider calls | Redis `SET NX` + CAS | `email-idempotency.ts` |
| Provider → Resend | Duplicate emails at Resend level | `Idempotency-Key` header | `resend-email.provider.ts` |

---

## What Happens If You Remove Idempotency?

| If you remove... | Consequence |
|-----------------|------------|
| `ON CONFLICT DO NOTHING` | Client retry creates two notifications; user gets two emails |
| Fingerprint check | Attacker can create new notifications by reusing a key with different payload |
| Deterministic job ID | Relay crash + retry creates duplicate BullMQ jobs; worker processes same notification twice |
| DB claim guard | Concurrent workers both process same notification; duplicate provider calls |
| Redis `SET NX` | Concurrent workers or crash + retry sends email twice |
| Resend `Idempotency-Key` header | No protection at Resend level; Resend may send duplicate emails |

---

## Can I Trace This?

1. What happens if a client sends the same request twice with the same Idempotency-Key and same body?
2. What happens if a client sends the same key twice with different bodies?
3. What happens if `ON CONFLICT DO NOTHING` returns 0 rows but the fingerprint matches?
4. What happens if two relay instances both claim different outbox events and try to add the same job ID?
5. What does the Redis key contain in the window between `acquireEmailIdempotency()` returning and `provider.send()` completing?
6. If the Redis key for notification 42 is `"sent"`, what happens when a retry job calls `acquireEmailIdempotency()`?
7. What happens if `acquireEmailIdempotency` fails because Redis is unreachable?
