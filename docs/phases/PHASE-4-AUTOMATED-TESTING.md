# Phase 4 - Automated Integration Testing

## Step 1: Test Infrastructure

Automated integration testing is being introduced so later phases can verify the existing API, transactional outbox, BullMQ processing, retries, DLQ, replay, and reconciliation against real PostgreSQL and Redis services. This step establishes only the reusable environment and lifecycle needed for those tests.

## Framework

The project uses **Vitest** because it has a fast TypeScript-friendly runner, simple setup hooks, watch mode, and no need for a second application runtime or test transpilation pipeline. The first test is intentionally a smoke test rather than a business test.

## Test Environment Architecture

Tests require explicit `TEST_*` variables and never fall back to the normal `.env` values. Copy `.env.test.example` to `.env.test` and fill in the test PostgreSQL password or provide the variables in the shell.

- `NODE_ENV=test`
- `TEST_DB_HOST`, `TEST_DB_PORT`, `TEST_DB_USER`, `TEST_DB_PASSWORD`
- `TEST_DB_NAME`, which must contain `test` or `ci`
- `TEST_REDIS_HOST`, `TEST_REDIS_PORT`, `TEST_REDIS_DB`

The setup maps those values to the application's existing `DB_*` and `REDIS_*` configuration before importing application modules. It rejects a test database that matches `DB_NAME` and rejects Redis database `0`. A dedicated PostgreSQL database and either a dedicated Redis instance or a non-default Redis logical database are required.

The repository's migration files are additive to the original base schema. Therefore, the test database must be provisioned with the existing `notifications` and `notification_outbox` base tables before this step's migrations are run. The test harness does not duplicate those schema definitions.

## Database Setup

The test setup:

1. Verifies `current_database()` is exactly `TEST_DB_NAME`.
2. Calls the exported version of the existing migration runner against the test pool.
3. Uses the same `migrations/` directory and checksum tracking as the application.
4. Truncates `notification_outbox` and `notifications` between tests with `CASCADE`.
5. Ends the PostgreSQL pool after the suite.

The production migration command retains its existing behavior and still closes its pool after completion.

## Redis and BullMQ Setup

Redis connectivity is verified with `PING`, and the selected logical database must equal `TEST_REDIS_DB`. Cleanup does not use `FLUSHDB` or `FLUSHALL`. It removes only application idempotency keys in the test Redis database.

The existing `email` and `dead-letter-email` queue definitions are reused. Their queues are obliterated with `force: true` between tests, which clears waiting, active, completed, failed, and delayed jobs in the isolated test Redis database. Queue and Redis connections are closed after the suite.

Workers and the outbox relay are not imported by the smoke test because their current modules start processing loops at import time. Later test steps can add explicit worker lifecycle handling when those components are tested.

## Lifecycle

- Suite setup loads `.env.test`, sets `NODE_ENV=test`, verifies PostgreSQL and Redis, and runs migrations.
- Before each test, database rows, BullMQ queues, and test idempotency keys are cleaned.
- Suite teardown cleans queues and keys, closes queues, quits Redis, and ends PostgreSQL.
- Vitest runs integration files serially to keep shared test resources deterministic.

## Commands

```powershell
Copy-Item .env.test.example .env.test
# Edit .env.test with credentials for the isolated test database.
npm test
npm run test:integration
npm run test:watch
npm run build
```

Required infrastructure:

- PostgreSQL with a separately provisioned test database containing the application's base tables.
- Redis reachable through the test host and port, using a dedicated instance or logical database greater than `0`.

## Automated Now

- Test environment isolation checks.
- PostgreSQL connectivity and selected database verification.
- Redis connectivity and selected logical database verification.
- Existing migration runner execution.
- Presence of `schema_migrations`, `notifications`, and `notification_outbox`.
- Queue cleanup and connection teardown as part of the smoke-test lifecycle.

## Not Yet Automated

- API behavior.
- Transactions.
- API idempotency.
- Outbox publishing and relay concurrency.
- Worker processing and retries.
- DLQ behavior.
- DLQ replay.
- Reconciliation.
- End-to-end email delivery behavior.

## Step 2 - API Integration Tests

The API integration suite uses the real Express `app`, real PostgreSQL, and the existing Step 1 lifecycle. It does not mock controllers, services, PostgreSQL, Redis, or queue definitions.

### Endpoints and Scenarios

- `POST /api/v1/notifications/email`: successful creation, pending response, persisted notification, and exactly one pending outbox event.
- Create idempotency: first request returns `201`; an identical repeat returns `200` with the same notification ID and no duplicate rows.
- Idempotency conflicts: changing email, type, or data returns `409` with `IDEMPOTENCY_KEY_REUSED` and leaves the original rows unchanged.
- Validation: missing or invalid email/type/data, unexpected fields, missing/empty/whitespace-containing idempotency keys.
- Request parsing: malformed JSON returns `400`; the existing 32 KiB body limit returns `413`.
- Request IDs: supplied IDs are propagated in the response header; generated IDs are present on structured API errors.
- `GET /api/v1/notifications/:notificationId`: public fields only for an existing notification and `404` for an unknown ID.
- Internal authentication: missing, incorrect, configured, and unconfigured credentials are checked for queue stats, queue jobs, DLQ listing, DLQ lookup, and DLQ retry routes.

Database assertions use direct `SELECT` queries only after HTTP requests. Tests use returned IDs and unique idempotency keys, and the existing before-each cleanup keeps them independent.

### Automated in Step 2

- API to PostgreSQL notification and outbox persistence.
- API validation and structured public error responses.
- API idempotency and fingerprint conflict behavior.
- Request ID contract currently implemented by the application.
- Public notification retrieval and field filtering.
- Internal API authentication boundary.
- Test isolation and direct database persistence assertions.

### Not Yet Automated in Step 2

- Outbox relay publication.
- Concurrent outbox claiming.
- BullMQ processing.
- Worker retries.
- Provider idempotency.
- DLQ creation.
- Reconciliation.
- DLQ replay.
- End-to-end email processing.

The internal authentication tests intentionally verify only the boundary. They do not exercise queue or DLQ business behavior.

## Step 3 - Transactional Outbox and Concurrency

The outbox suite exercises the existing API, PostgreSQL, Redis, and BullMQ queue without starting the email worker. It verifies the bridge from durable database events to deterministic queue jobs.

### Automated in Step 3

- API creation leaves one pending notification and one pending outbox event with the expected payload and `claimed_at = NULL`.
- `runRelayOnce()` claims pending events, publishes them to the existing email queue, and marks them `published`.
- BullMQ jobs use the existing deterministic ID `outbox-${event.id}` and preserve notification ID, email, type, data, and request ID.
- Re-running the same pending event produces one logical BullMQ job for its deterministic ID.
- Two independent PostgreSQL claim operations use the real `FOR UPDATE SKIP LOCKED` behavior. Twenty events are divided without overlap, and the real relay subsequently publishes all of them.
- Publishing events older than the existing five-minute recovery threshold return to `pending` with `claimed_at = NULL`.
- Recent publishing events are not prematurely recovered.
- A simulated queue publication failure leaves the event in `publishing`; after it becomes stale, the existing recovery path returns it to `pending` and a later relay publishes it.

The continuous production relay still runs through the same cycle. Only its process startup and signal wiring moved to `src/workers/run-outbox-relay.ts`, allowing tests to call the shared `runRelayOnce()` operation without starting a timer.

### Not Yet Automated in Step 3

- Email worker processing.
- Email provider idempotency.
- BullMQ retry execution.
- DLQ creation.
- Reconciliation.
- DLQ replay.
- End-to-end email delivery.

Tests use the isolated PostgreSQL test database and Redis logical database from Step 1. Existing lifecycle cleanup removes database rows and queue jobs between tests; no worker is started.

## Step 4 - Worker and Retry Integration Tests

The worker suite uses the real BullMQ queue, real Redis idempotency keys, and real PostgreSQL state transitions. The worker processor was extracted into `src/workers/email.processor.ts`; `createEmailWorker()` preserves the production concurrency and limiter settings, while `src/workers/run-email-worker.ts` owns process startup and graceful shutdown. Tests create and close workers explicitly, so importing the processor does not leave a long-lived worker running.

### Automated in Step 4

- Pending notifications are claimed, business attempts increment, provider success is processed, and notifications become `sent`.
- A job that cannot claim an already-sent notification completes without incrementing attempts again.
- Provider failures are rethrown to BullMQ and leave the notification in `processing` before permanent-failure handling.
- Real BullMQ retry/backoff runs a fail-once provider seam, reclaims `processing` on the retry, and completes the notification.
- Redis `already_processing` causes worker failure rather than premature success; a real retry succeeds after the lock is released.
- Redis `already_sent` is treated as successful and marks the notification sent.
- Two workers processing distinct jobs for one notification coordinate through PostgreSQL claiming and Redis idempotency, producing one successful logical send and one business attempt.
- A worker created by the test can be closed cleanly without leaving a process connection running.

BullMQ attempt assertions use freshly fetched jobs. In this installed BullMQ version, a job executed twice reports `attemptsMade = 2`; the PostgreSQL business attempt counter also reflects two worker executions.

### Not Yet Automated in Step 4

- Permanent worker failure leading to DLQ creation.
- Reconciliation.
- DLQ replay and replay limits.
- Full end-to-end delivery through an external email provider.

All worker tests use the isolated PostgreSQL database, Redis logical database, and existing queue cleanup lifecycle. No production worker process is started by Vitest.

## Step 5 - DLQ, Reconciliation, and Replay

The Step 5 suite exercises the permanent-failure recovery path with real PostgreSQL, Redis, BullMQ workers, QueueEvents, the DLQ queue, and the existing outbox relay.

### Automated in Step 5

- Permanent worker failure reaches a failed notification state after attempts are exhausted.
- QueueEvents creates exactly one deterministic DLQ job, `dlq-${originalJobId}`, preserving the original job ID, notification ID, failure reason, attempts, and replay count.
- Repeated permanent-failure handling does not create a duplicate DLQ entry.
- Reconciliation independently discovers retained exhausted BullMQ failed jobs and creates the missing DLQ entry.
- Reconciliation is safe to run repeatedly.
- Internal DLQ lookup returns operational fields and unknown IDs return `404`.
- Replay commits `failed -> pending` and creates a pending outbox event with the incremented replay count.
- Replay does not directly enqueue BullMQ work; `runRelayOnce()` publishes the replay event using `outbox-${event.id}`.
- The replay-created BullMQ job is processed by the real worker and reaches `sent`.
- If DLQ removal fails after the replay transaction commits, the notification remains recoverable and a second replay does not create another event.
- Pending, processing, and sent notifications are rejected according to their existing replay contracts.
- `MAX_REPLAYS` is enforced without creating another outbox event.
- Concurrent replay attempts produce one replay event and one rejected transaction.

### Retention Limitation

Reconciliation can inspect only failed BullMQ jobs that remain in Redis under the configured failed-job retention policy. Once BullMQ has removed a failed job, reconciliation cannot discover or recover it. The tests cover retained failed jobs and do not claim recovery after retention expiry.

### Not Yet Automated in Step 5

- Real external email-provider delivery.
- Production Redis failure.
- PostgreSQL failure during a live deployment.
- Cross-region recovery.
- Infrastructure-level disaster recovery.

All Step 5 tests use the isolated PostgreSQL database, Redis logical database, and existing queue cleanup. Workers and QueueEvents created by tests are explicitly closed.

## Status

Phase 4 Steps 1 through 5 are implemented. The suite proves the application-level failure recovery lifecycle from worker permanent failure through DLQ, reconciliation, replay, outbox publication, and successful worker recovery. It does not establish production readiness or complete infrastructure disaster-recovery coverage.
