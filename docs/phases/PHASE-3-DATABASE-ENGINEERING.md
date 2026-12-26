# Phase 3 Database Engineering

## 1. Database architecture

PostgreSQL stores notifications and the transactional outbox. Notification creation inserts both rows in one transaction. The outbox relay claims pending rows with `FOR UPDATE SKIP LOCKED`, publishes deterministic BullMQ jobs, and records publication state. DLQ replay changes `failed` to `pending` and inserts a new outbox event in one transaction.

The repository does not contain the original bootstrap schema, so the migrations directory contains additive changes applied to the existing `notifications` and `notification_outbox` tables.

## 2. Migration strategy

Run migrations explicitly during deployment:

```text
npm run migrate
```

The runner in `src/db/migrate.ts`:

- reads files matching `NNN_description.sql` from `migrations/`
- sorts them by numeric filename order
- creates PostgreSQL table `schema_migrations`
- records each applied filename, SHA-256 checksum, and timestamp
- skips an already-recorded migration only when its checksum is unchanged
- runs each new migration in a transaction
- rolls back and stops on any migration error
- refuses to run when an applied migration file has been modified

Migrations are intentionally not run automatically when the API starts. Deployment should run `npm run migrate` successfully before starting the API, relay, worker, and event listener processes.

Implemented migrations:

- `001_add_outbox_claimed_at.sql`: adds `notification_outbox.claimed_at`, backfills existing publishing rows, and adds the publishing recovery index.
- `002_add_notification_request_fingerprint.sql`: adds the persisted request fingerprint used for safe idempotency-key reuse detection.
- `003_database_constraints_and_indexes.sql`: adds the pending outbox claim index and notification status check constraint.

## 3. Schema and constraints

Expected integrity constraints are:

- primary keys on `notifications.id`, `notification_outbox.id`, and `schema_migrations.name`
- the existing unique constraint on `notifications.idempotency_key`
- the existing foreign key from `notification_outbox.notification_id` to `notifications.id`
- required notification identity and lifecycle columns
- `notifications.status` constrained to `pending`, `processing`, `sent`, or `failed` by migration 003
- outbox status values remain `pending`, `publishing`, or `published` in the existing schema

The migration does not recreate the primary key, unique idempotency, or foreign-key definitions because the base schema is external to this repository and recreating them could create duplicate indexes or constraints. Deployment verification should confirm those existing definitions in `pg_catalog`.

## 4. Indexes and query support

Existing primary-key indexes support notification lookup by `id`, outbox lookup by `id`, and migration lookup by `name`. The existing unique idempotency-key definition supports the `ON CONFLICT (idempotency_key)` insert and lookup.

Added or retained targeted indexes:

- `notification_outbox_pending_id_idx` on `(id) WHERE status = 'pending'`: supports the relay's pending selection ordered by `id` without indexing published rows.
- `notification_outbox_publishing_claimed_at_idx` on `(claimed_at) WHERE status = 'publishing'`: supports recovery of stale publishing rows by claim age.

No standalone `notifications.status` index was added. Current notification state updates constrain by primary-key `id`, and the status check is evaluated after that lookup. No query currently scans notifications by status alone.

## 5. Connection pool configuration

`src/config/database.ts` now uses explicit environment-driven settings with local-development defaults:

- `DB_POOL_MAX`, default `10`
- `DB_IDLE_TIMEOUT_MS`, default `10000`
- `DB_CONNECTION_TIMEOUT_MS`, default `5000`
- `DB_STATEMENT_TIMEOUT_MS`, default `30000`

Host, port, user, password, and database continue to use `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, and `DB_NAME`. These defaults are conservative starting points, not universal production sizing guidance. Pool sizing must account for all API, relay, worker, and operational processes sharing the database.

## 6. Transaction boundaries

Implemented and reviewed:

- API creation: `notifications` insert and `notification_outbox` insert occur between `BEGIN` and `COMMIT`; failures roll back and the client is released in `finally`.
- DLQ replay: `failed -> pending` and outbox insertion use the same transaction client; concurrent reset failure rolls back, and the client is released in `finally`.
- Outbox claim: selection and transition to `publishing` use one transaction with `FOR UPDATE SKIP LOCKED`; rollback occurs on failure and the client is released.
- Migration runner: each migration and its `schema_migrations` record commit together; failure rolls back and stops processing.

Outbox publication is deliberately outside the claim transaction because Redis/BullMQ publication cannot participate in the PostgreSQL transaction. The deterministic job ID and `claimed_at` recovery cover the crash window.

## 7. Processing-state recovery decision

No separate database reaper was added for notification rows in `processing`. BullMQ owns the attempt lifecycle: a worker failure is rethrown, BullMQ retries the same job, and `claimNotification` permits that job's retry to reclaim `processing`. When all attempts are exhausted, the QueueEvents handler and periodic failed-job reconciliation mark the notification failed and create a deterministic DLQ entry.

This avoids guessing from `updated_at` and avoids marking an active notification failed. A database-only lease would require a worker heartbeat or explicit lease expiry, neither of which exists in the current architecture. If jobs can be lost without BullMQ retry/failure state in a future deployment, an explicit processing lease and heartbeat should be designed before adding recovery.

## 8. PostgreSQL failure behavior

- API database failure: the request is forwarded to the global error handler, returns a generic `500` error contract, and does not expose a stack trace. Transactional creation rolls back when a transaction has begun.
- Relay database failure: the cycle logs the failure and continues polling; an uncommitted claim rolls back and the event remains recoverable.
- Worker database failure: the worker handler throws, so BullMQ retry behavior remains active. The client-side pool query does not create a partial transaction for individual state updates.
- Replay database failure: the transaction catch attempts rollback, logs the notification context, returns an internal error result, and releases the client. The DLQ job is not removed before the transaction commits.

Pool acquisition has a timeout, idle clients are reclaimed, statement execution has a timeout, and all explicit transaction clients use `finally` release blocks.

## 9. Tests performed

Implemented checks:

- `npm run build` passes.
- TypeScript diagnostics pass.
- Migration files are deterministic numeric names and the runner has checksum and rollback handling.
- Source review confirms transaction clients are released in `finally` blocks and outbox claiming retains `FOR UPDATE SKIP LOCKED`.
- `npm run migrate` was attempted and failed fast with `ECONNREFUSED` because no PostgreSQL server was listening on the configured local `localhost:5432`; no migration was recorded.

Manual or environment-dependent checks not completed:

- Migration execution and second-run idempotency require a reachable PostgreSQL instance with the existing base schema.
- Duplicate idempotency behavior, foreign-key enforcement, rollback, concurrent claims, replay atomicity, and database outage behavior require PostgreSQL integration fixtures.
- No automated test harness currently exists in the repository, so none of these database scenarios are claimed as automated tests.

## 10. Remaining database limitations

- The base schema and deployment mechanism are external to this repository; the new runner manages additive migrations but does not bootstrap a fresh database.
- Pool defaults are not tuned for a specific production topology.
- Processing recovery relies on BullMQ retaining and retrying failed jobs; there is no database lease heartbeat.
- PostgreSQL integration and concurrency tests remain to be added.
- No production-readiness claim is made.
