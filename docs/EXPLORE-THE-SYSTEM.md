# Hands-On Exploration Guide

> **Goal**: Start the system, watch every stage process a notification end-to-end, poke each route, and understand exactly what each component does — by reading the actual logs and database state yourself.
>
> No prior knowledge assumed. Run every command in PowerShell from the project root.

---

## Before You Begin

```powershell
# All commands below run from here
cd "C:\Users\KAIF ALI\Desktop\bullmq-notification-system"
```

You need: **Docker Desktop running**.

---

## Stage 0 — Start the Full System

### 0-A. Build and launch infrastructure

```powershell
# Build the application Docker image from source
docker compose build

# Start PostgreSQL and Redis (infrastructure only — no app yet)
docker compose up -d postgres redis

# Wait ~10 seconds, then confirm both are healthy
docker compose ps
```

Both should show **healthy** in STATUS. If not, wait a few more seconds and run `docker compose ps` again.

### 0-B. Run database migrations

```powershell
docker compose --profile migration run --rm migrations
```

**What this does**: Runs `node dist/db/run-migrations.js` which:
1. Acquires a PostgreSQL advisory lock so only one runner can migrate at a time
2. Reads migration files from `dist/migrations/` in numeric order
3. Checks SHA-256 checksums of already-applied migrations (rejects edits)
4. Applies each new migration inside a transaction with its `schema_migrations` record
5. Exits when done

You should see log lines like `{"event":"migration_applied","name":"000_initial_schema.sql",...}`.

**Verify it worked** — peek inside PostgreSQL:

```powershell
docker compose exec postgres psql -U notification_app -d notification_production -c "\dt"
```

Expected tables: `notifications`, `notification_outbox`, `schema_migrations`.

```powershell
# See the applied migrations with their checksums
docker compose exec postgres psql -U notification_app -d notification_production -c "SELECT name, applied_at FROM schema_migrations ORDER BY applied_at;"
```

### 0-C. Start all application services

```powershell
docker compose up -d api worker relay events
```

```powershell
# Confirm all six containers are running
docker compose ps
```

You should see: `postgres`, `redis`, `api`, `worker`, `relay`, `events` — all **running** or **healthy**.

---

## Stage 1 — Health and Readiness Checks

These routes tell you the system is alive. No auth needed.

### 1-A. Liveness — is the process alive?

```powershell
Invoke-RestMethod http://localhost:3000/health
```

Expected: `{ "status": "ok" }`

**What code runs**: `src/controllers/health.controller.ts` — literally returns a static JSON object. The process being alive is the only check.

### 1-B. Readiness — can the API reach PostgreSQL?

```powershell
Invoke-RestMethod http://localhost:3000/ready
```

Expected: `{ "status": "ready" }`

**What code runs**: `src/controllers/health.controller.ts` executes `SELECT 1` on the DB pool. If PostgreSQL is unreachable, this returns `503 { "status": "not_ready" }`.

**Prove it yourself** — stop PostgreSQL and watch the readiness check fail:

```powershell
docker compose stop postgres
Start-Sleep 3
Invoke-RestMethod http://localhost:3000/ready   # Should return 503 not_ready
docker compose start postgres
Start-Sleep 10
Invoke-RestMethod http://localhost:3000/ready   # Should return 200 ready again
```

---

## Stage 2 — Create Your First Notification

### 2-A. POST a notification

```powershell
$headers = @{
    "Content-Type"    = "application/json"
    "Idempotency-Key" = "my-first-notification-001"
}
$body = '{"email":"you@example.com","type":"welcome","data":{"name":"Kaif"}}'

$response = Invoke-RestMethod -Method Post `
    -Uri http://localhost:3000/api/v1/notifications/email `
    -Headers $headers `
    -Body $body
$response
```

Expected response (`201 Created`):
```json
{ "notificationId": 1, "status": "pending" }
```

**Save the ID**:
```powershell
$notifId = $response.notificationId
```

**What happened inside the system** (in order):
1. Request ID middleware generated a UUID and set `X-Request-Id` header
2. Body was validated — email format, type length, data is a plain object
3. `fingerprintEmailNotification()` SHA-256'd the sorted JSON body
4. `createNotificationWithOutbox()` opened a DB transaction:
   - Inserted into `notifications` (status = `pending`)
   - Inserted into `notification_outbox` (status = `pending`)
   - Committed both atomically

**Verify the DB write** — run immediately after:

```powershell
docker compose exec postgres psql -U notification_app -d notification_production `
    -c "SELECT id, status, email, type, attempts FROM notifications ORDER BY id DESC LIMIT 5;"
```

```powershell
docker compose exec postgres psql -U notification_app -d notification_production `
    -c "SELECT id, notification_id, status, created_at FROM notification_outbox ORDER BY id DESC LIMIT 5;"
```

You should see your notification row with `status = 'pending'` (or already `sent` if the relay was fast).

### 2-B. Watch the relay and worker process it

```powershell
# Follow the relay logs — see it claim the outbox event
docker compose logs -f relay
```

Look for these events (in order):
- `outbox_events_claimed` — relay claimed the outbox row and set it to `publishing`
- `outbox_event_published` — relay enqueued the BullMQ job with `jobId = outbox-1`

Then switch to the worker logs:

```powershell
# Ctrl+C to stop following relay logs, then:
docker compose logs -f worker
```

Look for:
- `email_job_started` — worker picked up the job
- `simulated_email_provider_send_started` — provider called
- `simulated_email_provider_sent` — simulated delivery succeeded
- `email_job_completed` — job finished

### 2-C. Check the final status

```powershell
Invoke-RestMethod "http://localhost:3000/api/v1/notifications/$notifId"
```

Expected (after worker completes):
```json
{
  "notificationId": 1,
  "type": "welcome",
  "status": "sent",
  "attempts": 1,
  "createdAt": "...",
  "updatedAt": "..."
}
```

**Verify directly in PostgreSQL**:
```powershell
docker compose exec postgres psql -U notification_app -d notification_production `
    -c "SELECT id, status, attempts, updated_at FROM notifications WHERE id = 1;"
```

---

## Stage 3 — Idempotency

The API deduplicates requests using `Idempotency-Key` + a SHA-256 fingerprint of the body.

### 3-A. Repeat the exact same request — should get 200, not 201

```powershell
$headers = @{
    "Content-Type"    = "application/json"
    "Idempotency-Key" = "my-first-notification-001"   # SAME KEY
}
$body = '{"email":"you@example.com","type":"welcome","data":{"name":"Kaif"}}'  # SAME BODY

Invoke-RestMethod -Method Post `
    -Uri http://localhost:3000/api/v1/notifications/email `
    -Headers $headers `
    -Body $body
```

Expected: **`200 OK`** with the same `notificationId`. No new DB row was created. The system recognised the duplicate via `ON CONFLICT (idempotency_key) DO NOTHING` + fingerprint match.

**Verify no new row**:
```powershell
docker compose exec postgres psql -U notification_app -d notification_production `
    -c "SELECT COUNT(*) FROM notifications;"
```

Count should still be 1.

### 3-B. Same key, different body — should get 409 Conflict

```powershell
$headers = @{
    "Content-Type"    = "application/json"
    "Idempotency-Key" = "my-first-notification-001"   # SAME KEY
}
$body = '{"email":"different@example.com","type":"welcome","data":{"name":"Kaif"}}'  # DIFFERENT email

try {
    Invoke-RestMethod -Method Post `
        -Uri http://localhost:3000/api/v1/notifications/email `
        -Headers $headers `
        -Body $body
} catch {
    $_.Exception.Response.StatusCode  # Should be 409
    $_.ErrorDetails.Message           # Should explain the conflict
}
```

Expected: **`409 Conflict`** — the fingerprint does not match the stored one.

### 3-C. New key — creates a new notification

```powershell
$headers = @{
    "Content-Type"    = "application/json"
    "Idempotency-Key" = "my-second-notification-002"  # DIFFERENT KEY
}
$body = '{"email":"another@example.com","type":"reset","data":{"token":"abc"}}'

Invoke-RestMethod -Method Post `
    -Uri http://localhost:3000/api/v1/notifications/email `
    -Headers $headers `
    -Body $body
```

Expected: **`201 Created`** with `notificationId: 2`.

### 3-D. Invalid Idempotency-Key — should get 400

```powershell
$headers = @{
    "Content-Type"    = "application/json"
    "Idempotency-Key" = "key with spaces"   # Spaces are invalid
}
$body = '{"email":"x@x.com","type":"test","data":{}}'

try {
    Invoke-RestMethod -Method Post `
        -Uri http://localhost:3000/api/v1/notifications/email `
        -Headers $headers `
        -Body $body
} catch {
    $_.Exception.Response.StatusCode  # Should be 400
    $_.ErrorDetails.Message
}
```

---

## Stage 4 — Input Validation

The controller rejects malformed input before touching the database.

```powershell
# Missing email field
try {
    Invoke-RestMethod -Method Post `
        -Uri http://localhost:3000/api/v1/notifications/email `
        -Headers @{ "Content-Type" = "application/json"; "Idempotency-Key" = "val-test-1" } `
        -Body '{"type":"welcome","data":{}}'
} catch { $_.ErrorDetails.Message }

# Invalid email format
try {
    Invoke-RestMethod -Method Post `
        -Uri http://localhost:3000/api/v1/notifications/email `
        -Headers @{ "Content-Type" = "application/json"; "Idempotency-Key" = "val-test-2" } `
        -Body '{"email":"not-an-email","type":"welcome","data":{}}'
} catch { $_.ErrorDetails.Message }

# data is an array (not a plain object)
try {
    Invoke-RestMethod -Method Post `
        -Uri http://localhost:3000/api/v1/notifications/email `
        -Headers @{ "Content-Type" = "application/json"; "Idempotency-Key" = "val-test-3" } `
        -Body '{"email":"x@x.com","type":"welcome","data":[]}'
} catch { $_.ErrorDetails.Message }

# Unknown extra field (strict parsing)
try {
    Invoke-RestMethod -Method Post `
        -Uri http://localhost:3000/api/v1/notifications/email `
        -Headers @{ "Content-Type" = "application/json"; "Idempotency-Key" = "val-test-4" } `
        -Body '{"email":"x@x.com","type":"welcome","data":{},"unexpected":"field"}'
} catch { $_.ErrorDetails.Message }
```

All should return **`400 Bad Request`** with an `error.code` and `error.message` field. Notice the response always includes a `requestId` — this is the `X-Request-Id` value you can use to search logs.

---

## Stage 5 — Look Inside Redis (BullMQ Queue State)

### 5-A. Check queue stats via internal API

```powershell
$internalKey = "local-only-compose-internal-key"  # Default Compose key

Invoke-RestMethod -Method Get `
    -Uri http://localhost:3000/internal/queue-stats `
    -Headers @{ "X-Internal-Api-Key" = $internalKey }
```

Shows job counts by state: `waiting`, `active`, `completed`, `failed`, `delayed`.

```powershell
# List the recent jobs with detail
Invoke-RestMethod -Method Get `
    -Uri http://localhost:3000/internal/queue-jobs `
    -Headers @{ "X-Internal-Api-Key" = $internalKey }
```

### 5-B. Inspect Redis directly

```powershell
# Open a Redis CLI shell inside the container
docker compose exec redis redis-cli

# Once inside:
KEYS *                          # See all BullMQ key namespaces
KEYS bull:email:*               # All keys for the email queue
TYPE "bull:email:completed"     # Should be zset (sorted set)
ZCARD "bull:email:completed"    # Number of completed jobs
```

BullMQ job structure in Redis:
- `bull:email:{jobId}` — the job payload (hash)
- `bull:email:completed` — sorted set of completed job IDs
- `bull:email:failed` — sorted set of failed job IDs
- `bull:email:waiting` — list of waiting job IDs

```powershell
# Read the raw payload of job 1 (outbox-1)
HGETALL "bull:email:outbox-1"

# Check the Redis idempotency key written by the provider
KEYS email:idempotency:*
GET "email:idempotency:notification-1"   # Should be "sent" after successful delivery
```

Type `exit` to leave the Redis CLI.

---

## Stage 6 — Outbox State Over Time

The relay polls PostgreSQL every **5 seconds**. Outbox rows go through: `pending` → `publishing` → `published`.

### 6-A. Watch the transition in real time

Open two terminal windows side by side.

**Terminal 1 — poll the outbox table every 2 seconds:**
```powershell
while ($true) {
    docker compose exec postgres psql -U notification_app -d notification_production `
        -c "SELECT id, notification_id, status, claimed_at, published_at FROM notification_outbox ORDER BY id DESC LIMIT 5;"
    Start-Sleep 2
}
```

**Terminal 2 — create a new notification:**
```powershell
$headers = @{ "Content-Type" = "application/json"; "Idempotency-Key" = "watch-outbox-001" }
Invoke-RestMethod -Method Post -Uri http://localhost:3000/api/v1/notifications/email `
    -Headers $headers -Body '{"email":"watch@example.com","type":"watch","data":{}}'
```

In Terminal 1, watch the `status` column change from `pending` → `publishing` → `published` within ~10 seconds.

**Ctrl+C** in Terminal 1 when done.

### 6-B. Outbox stats via internal API

```powershell
Invoke-RestMethod -Method Get `
    -Uri http://localhost:3000/internal/outbox-stats `
    -Headers @{ "X-Internal-Api-Key" = "local-only-compose-internal-key" }
```

Shows counts per status and a count of rows stuck in `publishing` for more than 5 minutes.

---

## Stage 7 — Metrics Snapshot

```powershell
Invoke-RestMethod -Method Get `
    -Uri http://localhost:3000/internal/metrics `
    -Headers @{ "X-Internal-Api-Key" = "local-only-compose-internal-key" }
```

The response contains:
- **`counters`** — `notifications_created_total`, `notifications_sent_total`, `replay_attempts_total`, etc.
- **`gauges`** — current queue depths
- **`timings`** — provider call durations with `count`, `totalMs`, `maxMs`

> These counters are **in-memory only** — they reset when the process restarts. After `docker compose restart api` all counters go back to zero.

---

## Stage 8 — Force a Retry (Understand Backoff)

The worker retries jobs up to **3 times** with **exponential backoff starting at 2 seconds**.

The easiest way to see this is to watch what happens when a notification is processed and the simulated provider would fail — but because the simulated provider always succeeds, you watch the happy path. To see retry behaviour:

### 8-A. Read the relay source to understand job options

Open [`src/workers/outbox.relay.ts`](file:///c:/Users/KAIF%20ALI/Desktop/bullmq-notification-system/src/workers/outbox.relay.ts) and find this block:

```typescript
await emailQueue.add(event.event_type, event.payload, {
    jobId: `outbox-${event.id}`,
    attempts: 3,
    backoff: { type: "exponential", delay: 2000 },
    removeOnComplete: { age: 3600, count: 1000 },
    removeOnFail:     { age: 86400, count: 5000 }
});
```

This means:
- `attempts: 3` — up to 3 total attempts
- `backoff: exponential, 2000ms` — wait 2s after attempt 1, 4s after attempt 2
- The job ID is always `outbox-{outboxEventId}` — deterministic. If the relay crashes and retries the same outbox event, BullMQ rejects the duplicate job ID and the relay falls through to `markOutboxPublished` safely.

### 8-B. Read the claim guard — why retries are safe

Open [`src/services/notifications.service.ts`](file:///c:/Users/KAIF%20ALI/Desktop/bullmq-notification-system/src/services/notifications.service.ts) and find `claimNotification()`:

```sql
UPDATE notifications
SET status = 'processing', updated_at = NOW()
WHERE id = $1
  AND (
      status = 'pending'
      OR ($2 = true AND status = 'processing')
  )
RETURNING id
```

- On attempt 1: requires `status = 'pending'` — only one worker can claim it
- On retry (`attemptsMade > 0`): also allows `status = 'processing'` — the previous attempt crashed, so the worker re-claims
- Returns `rowCount = 0` if another worker already claimed it — skips processing silently

---

## Stage 9 — Simulate a Permanent Failure and Use the DLQ

### 9-A. Understand permanent vs retryable errors

Open [`src/providers/resend-email.provider.ts`](file:///c:/Users/KAIF%20ALI/Desktop/bullmq-notification-system/src/providers/resend-email.provider.ts) and find `createResponseError()`:

| Provider HTTP status | Error code | `retryable` |
|---|---|---|
| 401 / 403 | `EMAIL_PROVIDER_AUTHENTICATION` | `false` — skips retries immediately |
| 400 / 422 | `EMAIL_PROVIDER_INVALID_REQUEST` | `false` — skips retries immediately |
| 429 / 5xx | `EMAIL_PROVIDER_TEMPORARY_FAILURE` | `true` — retries with backoff |
| Timeout | `EMAIL_PROVIDER_TIMEOUT` | `true` — retries with backoff |

When `retryable = false`, the processor throws `UnrecoverableError` which tells BullMQ to skip remaining retries and move the job to the `failed` state immediately.

### 9-B. DLQ flow (observing it from logs)

After a permanent failure:
1. `QueueEvents` listener (`email.events.ts`) receives the `failed` event
2. `processFailedJob()` calls `markNotificationFailed()` — sets `status = 'failed'` in PostgreSQL
3. `ensureDlqEntry()` adds the job to the `dead-letter-email` BullMQ queue with `jobId = dlq-{originalJobId}`

You can observe all DLQ jobs:
```powershell
Invoke-RestMethod -Method Get `
    -Uri http://localhost:3000/internal/dlq `
    -Headers @{ "X-Internal-Api-Key" = "local-only-compose-internal-key" }
```

If the DLQ is empty (all jobs succeeded with the simulated provider), inspect a specific job by ID if you know one from the queue-jobs endpoint.

---

## Stage 10 — Internal API Authentication

Test what happens with wrong or missing credentials.

```powershell
# Missing header — should get 503 (key not configured... wait, it IS configured)
# The 503 only fires if INTERNAL_API_KEY env var is absent. With Compose it's set.
# So missing header returns 401:
try {
    Invoke-RestMethod http://localhost:3000/internal/queue-stats
} catch {
    $_.Exception.Response.StatusCode  # 401
}

# Wrong key
try {
    Invoke-RestMethod http://localhost:3000/internal/queue-stats `
        -Headers @{ "X-Internal-Api-Key" = "wrong-key" }
} catch {
    $_.Exception.Response.StatusCode  # 401
}

# Correct key
Invoke-RestMethod http://localhost:3000/internal/queue-stats `
    -Headers @{ "X-Internal-Api-Key" = "local-only-compose-internal-key" }
```

**Why timing-safe?** — open [`src/middleware/internal-auth.middleware.ts`](file:///c:/Users/KAIF%20ALI/Desktop/bullmq-notification-system/src/middleware/internal-auth.middleware.ts). Notice both keys are SHA-256 digested before `timingSafeEqual()`. This means the comparison always takes the same amount of time regardless of how many characters match — an attacker cannot measure timing differences to guess the key character by character.

---

## Stage 11 — Trace a Full Request Through Logs

```powershell
# Create a notification and capture the X-Request-Id header
$resp = Invoke-WebRequest -Method Post `
    -Uri http://localhost:3000/api/v1/notifications/email `
    -Headers @{ "Content-Type" = "application/json"; "Idempotency-Key" = "trace-001" } `
    -Body '{"email":"trace@example.com","type":"trace","data":{"step":"1"}}'

$requestId = $resp.Headers["X-Request-Id"]
Write-Host "Request ID: $requestId"
```

Now search every process log for that request ID:

```powershell
docker compose logs api    | Select-String $requestId
docker compose logs worker | Select-String $requestId
docker compose logs relay  | Select-String $requestId
docker compose logs events | Select-String $requestId
```

You should see the `requestId` appearing in the worker log's `email_job_started` event — because the relay embeds it in the BullMQ job payload, and the worker logs it when it starts. This is the request correlation chain: API request → outbox event → BullMQ job → worker log.

---

## Stage 12 — Verify the Database Schema Integrity Checks

### 12-A. Status CHECK constraint — try to insert an invalid status

```powershell
docker compose exec postgres psql -U notification_app -d notification_production -c `
    "UPDATE notifications SET status = 'invented_status' WHERE id = 1;"
```

Expected error:
```
ERROR: new row for relation "notifications" violates check constraint "notifications_status_check"
```

This means the database enforces valid statuses at the engine level — even if application code had a bug.

### 12-B. Foreign key constraint — outbox cannot exist without notification

```powershell
docker compose exec postgres psql -U notification_app -d notification_production -c `
    "INSERT INTO notification_outbox (notification_id, event_type, payload) VALUES (99999, 'test', '{}'::jsonb);"
```

Expected error:
```
ERROR: insert or update on table "notification_outbox" violates foreign key constraint
```

This means a phantom outbox event pointing to a non-existent notification is impossible at the DB level.

### 12-C. Migration checksum protection

Look at the applied checksums:
```powershell
docker compose exec postgres psql -U notification_app -d notification_production `
    -c "SELECT name, checksum FROM schema_migrations ORDER BY name;"
```

If you edit a migration file and re-run migrations, the runner will detect the checksum mismatch and abort:
```
Error: Checksum mismatch for applied migration 000_initial_schema.sql
```

---

## Stage 13 — Graceful Shutdown

```powershell
# Tail the relay log
docker compose logs -f relay &

# Stop the relay — Docker sends SIGTERM
docker compose stop relay

# Watch for these log lines:
# {"event":"outbox_relay_shutdown_started","signal":"SIGTERM",...}
# {"event":"outbox_relay_shutdown_completed",...}
```

The relay finishes its current cycle before exiting. It does not drop in-flight outbox events mid-cycle. The same pattern exists in `worker`, `events`, and `api` (`server.ts`).

Restart it:
```powershell
docker compose start relay
```

---

## Stage 14 — Error Response Format

All errors from this system have a consistent shape:

```json
{
  "error": {
    "code": "MACHINE_READABLE_CODE",
    "message": "Human-readable description"
  },
  "requestId": "uuid-linking-to-logs"
}
```

Notice: **5xx errors never expose the real error message**. The response says `"Internal Server Error"` even if the actual error was something very specific. The full error is in the server logs under the `requestId`.

```powershell
# Trigger a 404
try {
    Invoke-RestMethod http://localhost:3000/api/v1/notifications/99999
} catch {
    $_.ErrorDetails.Message  # code: NOTIFICATION_NOT_FOUND
}

# Trigger a 400 with invalid notificationId
try {
    Invoke-RestMethod http://localhost:3000/api/v1/notifications/not-a-number
} catch {
    $_.ErrorDetails.Message  # code: INVALID_NOTIFICATION_ID
}

# Trigger a 404 on an unknown route
try {
    Invoke-RestMethod http://localhost:3000/does/not/exist
} catch {
    $_.ErrorDetails.Message  # code: NOT_FOUND
}
```

---

## Stage 15 — Tear Down

```powershell
# Stop all running services
docker compose down

# Stop AND remove all volumes (wipes DB and Redis data)
docker compose down -v
```

Use `down` to keep your data for next time. Use `down -v` for a completely clean slate.

---

## What You Verified

| # | What you verified | How |
|---|---|---|
| 1 | DB migrations apply correctly and checksums work | `psql \dt`, `schema_migrations` query |
| 2 | Liveness and readiness endpoints behave correctly | Stopped postgres, watched `/ready` return 503 |
| 3 | Transactional outbox — both rows written atomically | Watched `notification_outbox` status change in real time |
| 4 | Idempotency — same key + same body → 200, different body → 409 | Sent repeat and conflicting requests |
| 5 | Input validation — malformed fields → 400 | Sent bad emails, arrays, unknown fields |
| 6 | BullMQ job flow — relay claims, enqueues, worker processes | Followed relay and worker logs |
| 7 | Redis state — BullMQ keys, idempotency keys | `redis-cli KEYS`, `HGETALL`, `GET` |
| 8 | Retry and claim guard — safe for concurrent workers | Read `claimNotification()` SQL with `isRetry` flag |
| 9 | Internal API auth — timing-safe, 401 on wrong key | Sent wrong key, read middleware source |
| 10 | Request correlation — requestId threads through all logs | Grepped all service logs for a single requestId |
| 11 | DB-level constraints — status CHECK, FK integrity | Ran invalid UPDATE and INSERT directly in psql |
| 12 | Graceful shutdown — relay finishes cycle before exit | Stopped relay, watched SIGTERM handler log |
| 13 | Error shape consistency — code + message + requestId | Triggered 404, 400, and unknown route |










What's in the guide — 15 stages, in order
Stage	What you do	What you learn
0	Build image, start Compose, run migrations	How migrations apply, what tables are created
1	Hit /health and /ready, then stop PostgreSQL to watch readiness fail	Liveness vs readiness — and what code actually runs
2	POST a notification, watch relay + worker logs, check status	The full happy path end-to-end, each process's role
3	Repeat with same key, same key + different body, new key	All 4 idempotency outcomes — 200, 201, 409
4	Send bad fields, arrays, unknown keys	Where and how validation happens
5	Hit /internal/queue-stats, then redis-cli directly	BullMQ key structure and provider idempotency keys in Redis
6	Watch the outbox table update live in a loop	pending → publishing → published transition
7	Hit /internal/metrics	What counters and timings exist, and that they reset on restart
8	Read outbox.relay.ts and claimNotification() SQL	Why deterministic jobId and the claim guard make retries safe
9	Read the provider error classifier	Permanent vs retryable errors and how the DLQ gets populated
10	Send wrong/missing X-Internal-Api-Key, read the middleware	Timing-safe auth and why it's done with SHA-256 + timingSafeEqual
11	Grep all 4 service logs for a single X-Request-Id	Full request correlation chain API → relay payload → worker log
12	Run invalid SQL directly in psql	Status CHECK constraint and FK integrity enforced at DB level
13	docker compose stop relay, watch SIGTERM handler	Graceful shutdown — relay finishes its cycle before exiting
14	Trigger 404, 400, unknown route	Consistent { error: { code, message }, requestId } shape