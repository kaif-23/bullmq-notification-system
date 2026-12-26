# Phase 1 Hardening

## Problems found

- Queue routes had internal authentication, but the separately mounted DLQ routes did not.
- Outbox recovery used `created_at`, which measures event creation rather than relay claim age.
- A QueueEvents outage could leave an exhausted BullMQ job without a notification failure or DLQ record.
- Notification terminal-state updates were unconditional, allowing invalid transitions such as `sent -> failed`.
- The HTTP server, relay, and QueueEvents process did not have complete graceful shutdown handling.
- Internal queue and DLQ responses exposed email addresses and complete job payloads. Error responses could expose stack traces outside production.

## Changes made

- Mounted all `/internal` routes behind `internalAuthMiddleware`, including `/internal/dlq`.
- Added migration `migrations/001_add_outbox_claimed_at.sql` with `claimed_at` and a partial recovery index.
- Set `claimed_at = NOW()` when an outbox row is claimed, clear it when recovery returns the row to `pending`, and recover using `claimed_at`.
- Preserved the deterministic relay job ID `outbox-${event.id}`. BullMQ duplicate-ID behavior continues to protect a successfully published event whose database update was interrupted.
- Added a 30-second scan of retained failed email jobs. Exhausted jobs use the same permanent-failure handler as QueueEvents and the deterministic DLQ ID `dlq-${jobId}`.
- Kept normal retry behavior unchanged; jobs with attempts remaining are ignored by reconciliation.
- Restricted `processing -> sent` and `processing -> failed` updates with atomic SQL conditions. Replay remains `failed -> pending` with its existing transactional guard.
- Added graceful shutdown for the HTTP server, worker, relay, QueueEvents process, BullMQ queues, PostgreSQL pool, and provider Redis client where each process owns them.
- Operational job responses now return IDs, type, state, attempts, timestamps, and failure reason without email addresses or complete payloads. Notification status omits the email address as well.
- Error responses now use a generic message for server errors and never return stack traces.

## Failure scenario addressed

If the relay adds `outbox-${event.id}` and crashes before marking the row published, recovery can return the row to `pending`. Reprocessing attempts the same BullMQ job ID, so BullMQ does not create a second job. The existing job then completes the delivery path and the outbox can be marked published.

If QueueEvents is unavailable after a job is exhausted, the reconciliation scan finds the retained failed job, conditionally marks a processing notification failed, and attempts the deterministic DLQ entry. Re-running the scan cannot create a second DLQ job.

## Tests performed

- `npm run build` passes after the hardening changes.
- A local auth-boundary smoke test returned `401` for unauthenticated `GET /internal/dlq`; a valid-key request crossed the middleware and reached routing (`404` on an intentionally nonexistent internal path).
- Code-level checks confirm the auth middleware now covers queue and DLQ routes, state SQL conditions are atomic, and deterministic outbox/DLQ IDs remain in place.

This repository does not currently contain an automated test harness or database/Redis test fixtures. The requested HTTP authentication, outbox timing, BullMQ duplicate-ID, reconciliation, state-transition, shutdown, and end-to-end behavior tests therefore remain manual or integration-test gaps rather than claimed automated results.

## Remaining limitations

- The migration is SQL-only because the project has no migration runner; apply it through the existing database deployment process before starting the updated relay.
- Reconciliation can only inspect failed BullMQ jobs retained by the queue's `removeOnFail` policy and scans the first 100 failed jobs per interval.
- Redis/provider idempotency still depends on Redis persistence and the provider's idempotency guarantees.
- Shutdown is process-local: the API, worker, relay, and event listener should continue to run as separate managed processes.
- No production readiness claim is made; observability, deployment automation, and automated integration coverage remain incomplete.

## Phase 2 follow-up

- Add a real migration runner and versioned database deployment workflow.
- Add automated integration tests with PostgreSQL and Redis for authentication, outbox recovery, reconciliation, replay, transitions, and shutdown.
- Add operational metrics and alerting for relay lag, reconciliation activity, and DLQ growth.
- Continue reviewing provider-specific delivery guarantees and durable notification history.
