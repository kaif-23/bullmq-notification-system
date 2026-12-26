# Redis Model

> All Redis keys and data structures used by this project.

---

## Two Redis Connection Types

This project uses Redis in two distinct ways with two different connection objects:

### 1. BullMQ connection (`redisConnection` object)
```typescript
// src/config/redis.ts
export const redisConnection = {
    host: process.env.REDIS_HOST || "localhost",
    port: Number(process.env.REDIS_PORT) || 6379,
    ...(process.env.REDIS_DB ? { db: Number.parseInt(process.env.REDIS_DB, 10) } : {})
};
```
Used by: BullMQ `Queue`, `Worker`, `QueueEvents` instances. BullMQ manages its own key namespace.

### 2. Application IORedis client (`redisClient`)
```typescript
// src/config/redis-client.ts
export const redisClient = new IORedis({ ...redisConnection, maxRetriesPerRequest: null });
```
Used by: `email-idempotency.ts` for provider-level idempotency keys.

> **Note**: Both connection objects use the same Redis host/port/db from environment variables. In tests, `REDIS_DB` is set to 15 to isolate from production data.

> **Gap**: No Redis password or TLS configuration exists in either connection object.

---

## Application-Managed Redis Keys

### Provider Idempotency Keys

**Key pattern**: `email:idempotency:notification-{notificationId}`

**Type**: String

**TTL**: 3600 seconds (1 hour)

**Possible values**:

| Value | Meaning |
|-------|---------|
| `"<unix_timestamp_ms>"` | Worker has acquired the lock and is processing |
| `"sent"` | Email was successfully delivered |

**State machine**:
```
Key absent
  → acquireEmailIdempotency() → SET NX → key = "<timestamp>"
  → (provider sends successfully)
  → markEmailIdempotencySent() → key = "sent"

Key = "<timestamp>" (< 30 seconds old)
  → acquireEmailIdempotency() → return { status: "skipped", reason: "already_processing" }

Key = "<timestamp>" (>= 30 seconds old)
  → CAS script: if value matches, swap to new timestamp → acquired (stale lock takeover)
  → if value was changed by concurrent actor → return "already_processing"

Key = "sent"
  → acquireEmailIdempotency() → return { status: "skipped", reason: "already_sent" }
```

**Source**: `src/providers/email-idempotency.ts`

**Lua CAS script used for stale lock takeover**:
```lua
if redis.call('get', KEYS[1]) == ARGV[1] then
  redis.call('set', KEYS[1], ARGV[2], 'EX', ARGV[3])
  return 1
else
  return 0
end
```

---

## BullMQ-Managed Redis Keys

BullMQ uses a structured key namespace. The prefix is the queue name.

### `email` queue keys

| Key pattern | Contents |
|------------|---------|
| `bull:email:wait` | Sorted set of waiting job IDs |
| `bull:email:active` | Set of active (being processed) job IDs |
| `bull:email:completed` | Sorted set of completed job IDs (pruned by age/count) |
| `bull:email:failed` | Sorted set of failed job IDs (pruned by age/count) |
| `bull:email:delayed` | Sorted set of delayed (retry-scheduled) job IDs |
| `bull:email:{jobId}` | Hash with job data, options, attempts, failedReason, etc. |
| `bull:email:limiter` | Rate limiter state |

### `dead-letter-email` queue keys

| Key pattern | Contents |
|------------|---------|
| `bull:dead-letter-email:wait` | Waiting DLQ jobs |
| `bull:dead-letter-email:{jobId}` | Individual DLQ job data |

### Job retention configuration (set in relay)
```typescript
removeOnComplete: { age: 3600, count: 1000 }   // keep 1h or 1000 jobs
removeOnFail: { age: 86400, count: 5000 }        // keep 24h or 5000 failed jobs
```

---

## Redis Data Loss Impact

| If Redis loses... | Impact |
|------------------|--------|
| Provider idempotency keys | A retry will re-acquire the lock and may re-call the provider. For Resend, the provider's own idempotency key header provides a second layer. For simulated provider, no such guarantee. |
| BullMQ `email` queue jobs | Jobs that were waiting/active/delayed are lost. Notifications in `pending` or `processing` in the DB have no corresponding queue job. Must be recovered manually or via outbox (if the outbox event is still `pending`). |
| BullMQ `dead-letter-email` jobs | DLQ entries are lost. Notifications in `failed` status have no replay path until a new DLQ entry is created. |

> **WARNING**: The transactional outbox protects publication around relay crashes, but it is **NOT** currently a complete reconstruction mechanism for arbitrary Redis loss after an outbox row has already become "published". 
> 
> If Redis data is lost:
> `PostgreSQL outbox (status = published) -> BullMQ job exists in Redis -> Redis data is lost -> BullMQ job disappears`
> 
> Jobs in this state will remain `pending` or `processing` in PostgreSQL forever without manual intervention.

> **Gap**: Redis is not configured with AOF persistence or any backup strategy. All Redis data can be lost on restart.

---

## Test Isolation

In tests, `REDIS_DB=15` is required, pointing to a non-default Redis logical database. The test setup (`tests/setup/redis.ts`) cleans all keys with the `bull:*` and `email:idempotency:*` prefix before each test via `cleanTestRedisKeys()`.
