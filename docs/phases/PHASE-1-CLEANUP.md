# Phase 1 Cleanup

## What was removed

- Removed the production registration for the test route collection.
- Deleted `src/routes/test.routes.ts` and `src/controllers/test.controller.ts`.
- Deleted the unused in-memory `src/services/idempotency.service.ts` implementation.
- Removed the unused `getPendingOutboxEvents` service function.
- Removed the unused duplicate `publishOutboxEvents` relay function.

## What was moved

No test code was moved into `tests/` because the repository did not contain a test harness or existing test suite. The test-only HTTP surface was deleted from the production application. The reusable production failure, retry, outbox, and DLQ mechanisms remain in their existing services and workers.

## What was retained

The active notification flow and core infrastructure remain intact:

- PostgreSQL notification persistence and status lifecycle
- PostgreSQL idempotency uniqueness flow
- Transactional outbox creation
- `FOR UPDATE SKIP LOCKED` outbox claiming
- Outbox relay and deterministic `outbox-{id}` BullMQ job IDs
- BullMQ email queue, retries, backoff, concurrency, and rate limiting
- Redis provider idempotency and timeout propagation
- QueueEvents failure handling
- Dead-letter queue insertion and replay limits
- DLQ replay through the transactional outbox
- Graceful worker shutdown

## Hardcoded business data removed

The notification controller no longer uses hardcoded recipient or notification type values. The existing notification endpoint now requires `email` and `type` query parameters along with the `Idempotency-Key` header. The test controller's hardcoded addresses, names, notification types, IDs, and payloads were deleted.

The public route shape was not redesigned in Phase 1. A proper request-body notification API is deferred to Phase 2.

## Test routes removed

The following test routes are no longer registered:

- `/`
- `/test-bulk`
- `/test-delayed`
- `/test-failure-event`
- `/test-priority`
- `/test-duplicate`
- `/test-idempotency`
- `/test-db`
- `/test-db-failure`
- `/test-rate-limit`
- `/test-concurrent-claim`
- `/test-transaction-rollback`
- `/test-outbox`
- `/test-outbox-claim`
- `/test-outbox-recovery`

The only application route currently mounted is the existing `/send-notification` route.

## Worker test behavior removed

- Removed `shouldFail` and `simulateTransientFailure` from `EmailJobData`.
- Removed artificial failure branches from the email worker.
- Removed the worker path that accepted jobs without a notification ID and skipped database tracking.
- Removed test-only worker comments and simulation logging.

The worker still handles real provider errors, retries, notification claiming, attempt tracking, successful status updates, failure propagation, and graceful shutdown.

## Legacy and duplicate code

The unused in-memory idempotency service was not part of the active path. Active idempotency is implemented by the PostgreSQL uniqueness flow and Redis provider key. The duplicate outbox publishing helper was removed; the relay now has one active publishing path based on claimed events.

Queue and DLQ route/controller files were intentionally retained as operational implementation code, but their Express registrations were removed. They previously exposed queue inspection and DLQ replay without authentication. A future phase can mount them behind an authenticated internal/admin boundary.

## Intentionally deferred configuration work

The following values remain hardcoded configuration rather than business data and were left unchanged to avoid changing behavior in Phase 1:

- PostgreSQL and Redis localhost defaults
- Worker concurrency and rate limit
- Queue retry counts and backoff delays
- Provider timeout and Redis idempotency TTL
- DLQ maximum replay count
- Outbox recovery interval and age threshold

These should be reviewed for environment-based configuration in a later phase.

## Phase 2 follow-up

- Replace the legacy GET notification endpoint with a versioned POST API and request-body validation.
- Add authenticated internal queue and DLQ endpoints if operational access is required.
- Add automated unit/integration/failure/concurrency tests outside the production route layer.
- Add request correlation and notification status querying when the public API is designed.
