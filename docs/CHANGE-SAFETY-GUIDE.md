# Change Safety Guide

> Before modifying this system, read the section relevant to what you are changing.
> This guide maps changes to their downstream effects so you don't accidentally break reliability guarantees.

---

## Why This Guide Exists

This system has tight coupling between:
- the PostgreSQL schema and the application code
- the notification status state machine and multiple components
- the BullMQ job structure and the events/DLQ system
- the outbox payload and the worker job data shape
- the relay's idempotency assumptions and the BullMQ job ID format

A change that looks small in one layer can silently break another.

---

## Change 1 — Modifying the `notifications` Table Schema

**Risk level**: HIGH

**Files to check**:
- `src/types/notification.types.ts` — update `Notification` interface
- `src/services/notifications.service.ts` — all SQL queries reference column names
- `src/controllers/notification.controller.ts` — response shape (`getNotificationStatus`)
- `tests/integration/notifications.api.test.ts` — assertions against notification fields

**Migration required**: Yes. Add a new SQL file in `migrations/` with the next numeric prefix (e.g., `004_...sql`). The migration runner validates SHA-256 checksums of applied migrations — never edit an applied migration file.

**State machine impact**: Changing the `status` column (e.g., adding a new state) requires:
- Update `migrations/003_...sql`-style CHECK constraint
- Update `claimNotification()` WHERE clause
- Update `markNotificationSent()` WHERE clause
- Update `markNotificationFailed()` WHERE clause
- Update `resetNotificationForReplay()` WHERE clause (`status='failed'`)
- Update `getNotificationStatus` response mapping
- Update all integration tests that assert on status

**Tests to run after**: `npm test` (all integration tests)

---

## Change 2 — Modifying the `notification_outbox` Table Schema

**Risk level**: HIGH

**Files to check**:
- `src/types/notification.types.ts` — update `OutboxEvent` interface
- `src/services/outbox.service.ts` — all outbox queries
- `src/services/notifications.service.ts` — outbox insert in `createNotificationWithOutbox`
- `src/workers/outbox.relay.ts` — reads outbox fields directly
- `src/controllers/queue.controller.ts` — outbox stats queries

**Migration required**: Yes.

**Critical**: The `payload` JSONB column shape is consumed by the worker as `EmailJobData`. If you change what is stored in `payload`, the worker's `email.processor.ts` must also be updated, and existing outbox rows in the database may have the old shape. Plan for backward compatibility.

---

## Change 3 — Modifying Queue Configuration (attempts, backoff)

**Risk level**: MEDIUM

The queue configuration is set in the **relay** (`src/workers/outbox.relay.ts`), not in the worker itself:

```typescript
emailQueue.add(event.event_type, event.payload, {
  attempts: 3,
  backoff: { type: "exponential", delay: 2000 }
})
```

**Impact of changing `attempts`**:
- `reconcileExhaustedJobs()` checks `job.attemptsMade >= maxAttempts` to decide if a job should go to DLQ
- `processFailedJob()` makes the same check
- Changing `attempts` affects how many retries happen before DLQ routing

**Impact of changing `backoff`**:
- Fixed backoff vs exponential affects how quickly retries happen
- Tests use `backoff: { type: "fixed", delay: 20 }` to speed up retries — do not change test configurations

**Impact of changing `removeOnComplete`/`removeOnFail`**:
- `removeOnFail: { age: 86400, count: 5000 }` affects how long failed jobs remain visible for reconciliation
- Reducing this could cause reconciliation to miss jobs that haven't been DLQ-routed yet

**Tests to run after**: `tests/integration/email.worker.test.ts`, `tests/integration/dlq.reconciliation.test.ts`

---

## Change 4 — Modifying Worker Configuration (concurrency, rate limiter)

**Risk level**: MEDIUM-LOW

Worker config is in `src/workers/email.worker.ts`:

```typescript
{ connection: redisConnection, concurrency: 2, limiter: { max: 2, duration: 1000 } }
```

**Concurrency**: Increasing concurrency means more jobs processed simultaneously. The DB claim guard and Redis idempotency handle this safely. However, more concurrent workers means more DB connections consumed.

**Rate limiter**: The `limiter` is a **global, queue-level** rate limit enforced by Redis. This means it applies across all worker processes. If you run 3 worker processes with `limiter: { max: 2, duration: 1000 }`, the entire system is still limited to 2 sends/sec.

**Impact**: If you have multiple worker processes, the rate limit is shared and will be hit quickly. Plan accordingly.

---

## Change 5 — Changing the Email Provider

**Risk level**: MEDIUM

**Files to check**:
- `src/types/email-provider.types.ts` — the `EmailProvider` interface
- `src/providers/resend-email.provider.ts` — replace or add new provider
- `src/providers/email-idempotency.ts` — provider idempotency is shared; understand how it works
- `src/workers/run-email-worker.ts` — instantiates `new ResendEmailProvider()`
- `src/workers/email.processor.ts` — **KNOWN ISSUE**: hardcoded import of `simulated-email.provider.ts` as default

**Important**: The `email.processor.ts` has a hardcoded import:
```typescript
import { emailProvider } from "../providers/simulated-email.provider.js";
```
The processor accepts a `provider` parameter for injection, but its default value is always `SimulatedEmailProvider`. The actual production provider is injected in `run-email-worker.ts`. This is a design inconsistency to be aware of.

**Adding a new provider**:
1. Implement `EmailProvider` interface (`send(request): Promise<SendEmailResult>`)
2. Handle errors by throwing `EmailProviderError` with correct `code` and `retryable` flag
3. Use `acquireEmailIdempotency` and `markEmailIdempotencySent` for provider idempotency
4. Update `run-email-worker.ts` to use the new provider
5. Update `src/config/email-provider.ts` if new config is needed
6. Add test in `tests/integration/resend-email.provider.test.ts` style

**Environment variables for Resend**:
- `RESEND_API_KEY`
- `EMAIL_FROM`
- `EMAIL_PROVIDER_TIMEOUT_MS` (default: 3000)

---

## Change 6 — Changing Notification Status Values

**Risk level**: VERY HIGH

The status machine has four values: `pending`, `processing`, `sent`, `failed`.

Every component knows this machine:
- API controller creates `pending`
- Worker `claimNotification` reads `pending` and `processing`
- Worker `markNotificationSent` writes `sent` from `processing`
- Worker `markNotificationFailed` writes `failed` from `processing`
- DLQ service `resetNotificationForReplay` reads `failed`
- DB CHECK constraint enforces the four values (`migrations/003_...sql`)
- `notification.types.ts` TypeScript type

**If you add a new status**:
1. Write a migration that updates the CHECK constraint
2. Update the `Notification` TypeScript interface
3. Update every service function that uses status in a WHERE clause
4. Update the reconciliation and replay logic
5. Update all integration test assertions

**If you remove a status**:
Even higher risk. Existing rows may have the old status. Plan for a data migration.

---

## Change 7 — Changing the Outbox Payload Shape

**Risk level**: HIGH

The outbox `payload` JSONB is written by `createNotificationWithOutbox()` and read by the **email worker** as `EmailJobData`.

Current shape written to outbox:
```json
{
  "notificationId": 42,
  "email": "user@example.com",
  "type": "account-verification",
  "data": { "orderId": "order-1" },
  "requestId": "..."
}
```

Shape consumed by worker:
```typescript
interface EmailJobData {
  notificationId: number;
  email: string;
  type?: string;
  data?: Record<string, unknown>;
  requestId?: string;
  replayCount?: number;      // added by DLQ replay
  permanentFailure?: boolean; // added by worker on permanent error
  failureCode?: string;       // added by worker on permanent error
  originalJobId?: string;     // added by DLQ entry creation
  failedReason?: string;      // added by DLQ entry creation
  attemptsMade?: number;      // added by DLQ entry creation
}
```

**If you add a field to the payload**: Update `EmailJobData`. Existing outbox rows don't have it — ensure the worker handles it as optional.

**If you remove a field**: Existing rows still have it. Ensure the worker doesn't crash on unexpected fields.

**Replay payload**: The DLQ replay service creates a new outbox event with `replayCount` incremented. Changing the replay payload shape requires updating `src/services/dlq.service.ts`.

---

## Change 8 — Changing BullMQ Job ID Format

**Risk level**: VERY HIGH

The current job ID format is `outbox-{outboxEventId}` for normal jobs and `dlq-{originalJobId}` for DLQ jobs.

This determinism is critical for:
- **Relay idempotency**: If the relay crashes and retries, BullMQ won't create a duplicate job
- **DLQ deduplication**: If `ensureDlqEntry` runs twice, BullMQ rejects the second add
- **DLQ lookup**: The API uses the deterministic ID to fetch DLQ jobs

**If you change the format**: Every component that generates or parses job IDs must be updated together:
- `src/workers/outbox.relay.ts` (generates `outbox-{N}`)
- `src/events/email.events.ts` (generates `dlq-{originalJobId}`)
- `src/services/dlq.service.ts` (uses DLQ job ID for lookup)
- All integration tests that construct or assert on job IDs

---

## Change 9 — Changing the Internal Authentication

**Risk level**: HIGH (security boundary)

Implementation: `src/middleware/internal-auth.middleware.ts`
- Uses `timingSafeEqual` on SHA-256 digests — do not change to simple string comparison
- Controlled by `INTERNAL_API_KEY` environment variable

**If you add a new internal endpoint**:
- Apply the route after `app.use("/internal", internalAuthMiddleware)` in `src/app.ts`
- Or add it to the existing `queueRoutes` or `dlqRoutes`
- Test that it rejects requests without the key

---

## Change 10 — Changing the Migrations System

**Risk level**: HIGH

The migration runner (`src/db/migrate.ts`) stores a SHA-256 checksum for each applied migration. If you edit an applied migration file, the runner throws:

```
Migration {name} has changed after being applied
```

**Rules**:
1. Never edit an applied migration file
2. Always add a new numbered migration file for schema changes
3. Migration files must match the pattern `\d+_.+\.sql`
4. They are applied in numeric order

---

## Dependency Impact Map

```
Change in:                    Impacts:
─────────────────────────────────────────────────────────────
notifications schema      ->  services, controllers, types, migrations, tests
outbox schema             ->  outbox service, relay, queue controller, types, tests
notification status       ->  DB constraint, 5 service functions, replay, reconciliation, tests
EmailJobData shape        ->  outbox payload, worker processor, DLQ events, relay add call
BullMQ job ID format      ->  relay, events, DLQ service, all tests using job IDs
queue attempts/backoff    ->  relay, reconciliation check, DLQ routing timing
worker concurrency        ->  DB connection pool sizing, rate limiter saturation
email provider            ->  provider file, run-email-worker, config, tests
internal auth             ->  all /internal routes, tests
migrations                ->  checksums, never edit applied files
```

---

## Before Any Change: Pre-Flight Checklist

- [ ] Have I read the relevant section of this guide?
- [ ] Have I identified all files that need to change?
- [ ] Have I written a migration if the schema changed?
- [ ] Have I updated the TypeScript types?
- [ ] Have I updated all service functions that reference changed columns/states?
- [ ] Have I updated all affected tests?
- [ ] Have I run `npm test` and all tests pass?
- [ ] Have I checked that the migration runner checksums are not broken?
- [ ] Have I considered backward compatibility with in-flight data?
