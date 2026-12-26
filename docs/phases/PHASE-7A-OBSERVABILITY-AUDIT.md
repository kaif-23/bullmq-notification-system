# Phase 7A Observability Audit

Status: AUDITED; implementation deferred to staged checkpoints.

## Scope

This audit reviewed the existing Phase 5E structured logging and correlation work, API and worker lifecycle paths, providers, outbox relay, QueueEvents and DLQ handling, internal operational routes, dependency configuration, and integration-test coverage. No application code was changed.

## Finding 1: Structured logging is already established

### Current behavior

`src/utils/logger.ts` emits JSON entries with timestamps, levels, event names, and bounded primitive context values. Phase 5E fields are used across the worker, provider, outbox, and DLQ paths.

### Why it matters

This provides a usable base for operational diagnosis without introducing a second logging system.

### Existing coverage

Worker start/skip/failure/completion, provider outcomes, outbox publication failures, permanent failures, retries, DLQ creation/reconciliation, replay decisions, and HTTP error responses are logged in structured form.

### Recommended action

Reuse the existing logger and add only concrete lifecycle gaps.

### Phase 7 action or defer

IMPLEMENTED in Phase 5E. Review and targeted completion belong in 7B.

## Finding 2: API lifecycle coverage is incomplete

### Current behavior

The API returns request IDs and structured errors. Successful notification creation, idempotency reuse, idempotency conflict, and accepted-request outcomes are not logged as explicit lifecycle events. Validation failures are represented in responses, but are not consistently logged as events.

### Why it matters

An operator cannot reliably answer from logs whether a request was accepted, reused an existing notification, rejected for an idempotency conflict, or rejected during validation.

### Existing coverage

Request IDs are generated and returned by `request-id.middleware.ts`; unexpected failures are logged by the error middleware; notification creation persists the request ID into the outbox payload.

### Recommended action

Add bounded API lifecycle events using the existing request ID, notification ID, and idempotency key only where safe and useful. Do not log email bodies or request data.

### Phase 7 action or defer

DEFERRED to 7B.

## Finding 3: Outbox claim and stale-claim recovery are not observable

### Current behavior

The relay logs successful publication and publication failure. `claimPendingOutboxEvents()` and `recoverStuckOutboxEvents()` return useful state but do not log claim counts, recovered counts, or the associated event IDs.

### Why it matters

An operator cannot distinguish an empty relay cycle from a relay that is repeatedly recovering stale claims or failing to make progress.

### Existing coverage

Database state exposes `pending`, `publishing`, and `published` outbox statuses. Relay-cycle failures are logged.

### Recommended action

Add bounded count-based claim and recovery events, preserving outbox behavior. Include request correlation from event payloads only where the lifecycle event requires it.

### Phase 7 action or defer

DEFERRED to 7B and 7E.

## Finding 4: Worker and provider coverage exists but has correlation gaps

### Current behavior

Worker events include `jobId`, `notificationId`, `requestId`, attempt, retryability, and duration. Provider events include provider, idempotency key, and, for Resend, provider message ID. QueueEvents completion/failure logs currently include only `jobId`.

### Why it matters

A QueueEvents failure or completion cannot be connected directly to the notification, request, or provider without an additional lookup.

### Existing coverage

The deterministic BullMQ job ID and job data retain the notification and request identifiers. Processor events provide detailed attempt and failure context.

### Recommended action

Enrich QueueEvents and provider/relay events only where the data is already available. Do not add duplicate identifiers or high-cardinality metric labels.

### Phase 7 action or defer

DEFERRED to 7B.

## Finding 5: DLQ and replay lifecycle is mostly covered, with request correlation gaps

### Current behavior

Permanent failure detection, DLQ creation, duplicate DLQ entry handling, reconciliation, replay validation, replay queueing, source removal, and replay failure cases are logged. The controller's replay-request message is a raw `console.log` and lacks the request ID. DLQ service events generally lack the originating request ID even when it is present in job data.

### Why it matters

Replay operations cannot consistently be traced from the internal HTTP request through the DLQ job and new outbox event.

### Existing coverage

DLQ responses are restricted to operational metadata and expose replay count, original job ID, failure reason, and status. The replay service logs DLQ and notification identifiers and the new outbox event ID.

### Recommended action

Replace the raw controller log with the structured logger and carry request correlation where already available. Keep job IDs and user-controlled values bounded.

### Phase 7 action or defer

DEFERRED to 7B.

## Finding 6: Raw console logging remains outside the structured logger

### Current behavior

Raw `console.log` calls remain in the server, worker/event/relay process wrappers, migration progress, and the DLQ replay controller.

### Why it matters

These entries lack consistent timestamps, event names, and structured correlation fields, making aggregation and filtering less reliable.

### Existing coverage

Most business lifecycle paths already use `logInfo`, `logWarn`, `logError`, and `safeErrorContext`.

### Recommended action

Consolidate operational lifecycle messages into the existing logger where they are part of service observability. Migration output may remain a separate CLI concern if it is intentionally human-facing.

### Phase 7 action or defer

DEFERRED to 7B.

## Finding 7: Error messages are not consistently bounded

### Current behavior

Several logs include raw `errorMessage` values from provider, Redis, PostgreSQL, BullMQ, or other failures. `safeErrorContext()` exists but is not used consistently for these paths.

### Why it matters

Third-party or infrastructure error text can contain uncontrolled content and may expose more diagnostic detail than intended. It can also create noisy or high-volume logs.

### Existing coverage

Provider response bodies and credentials are not intentionally logged. The logger context type restricts values to primitive fields, but it does not sanitize string length or content.

### Recommended action

Use stable error codes/categories and bounded messages or error names. Preserve enough information to distinguish retryable, permanent, timeout, network, and infrastructure failures without logging full provider responses.

### Phase 7 action or defer

DEFERRED to 7B and 7F.

## Finding 8: No metrics subsystem exists

### Current behavior

There is no internal metrics module, exporter, Prometheus dependency, counter, gauge, or timing instrument. Queue stats and database state are available only through point-in-time queries.

### Why it matters

Logs and snapshots cannot show trends such as elevated failures, queue growth, processing latency, provider timeout rate, or DLQ growth.

### Existing coverage

`/internal/queue-stats` exposes BullMQ waiting, active, completed, failed, and delayed counts. Outbox statuses and DLQ jobs can be queried through the database and authenticated internal routes.

### Recommended action

Evaluate a small provider-independent in-process metrics abstraction in 7C. Use only bounded dimensions such as provider, operation, outcome, and error category. Do not add a large monitoring framework without justification.

### Phase 7 action or defer

DEFERRED to 7C.

## Finding 9: Health and readiness visibility is absent

### Current behavior

No health, liveness, or readiness endpoint exists. The API checks PostgreSQL before starting the HTTP listener, but worker, relay, and QueueEvents dependency readiness is not externally visible.

### Why it matters

An operator cannot distinguish a live process from a process that is unable to use PostgreSQL, Redis, or its required queue dependencies.

### Existing coverage

Startup connection checks and graceful shutdown handlers exist. Process roles and their dependencies are documented in the Phase 5G operations review.

### Recommended action

Design minimal process-appropriate liveness and readiness checks in 7D. Responses must remain safe and must not expose credentials, connection strings, or raw dependency errors.

### Phase 7 action or defer

DEFERRED to 7D.

## Finding 10: Queue, outbox, and DLQ operational routes are useful and restricted

### Current behavior

Authenticated internal routes expose queue counts, recent queue job metadata, DLQ listings, DLQ detail, and replay actions. Queue job and DLQ responses include notification IDs, job IDs, attempts, timestamps, and failure metadata, but not email bodies.

### Why it matters

These routes provide immediate operational inspection, while their failure metadata and identifiers are still sensitive internal information.

### Existing coverage

`internalAuthMiddleware` protects `/internal/queue-stats`, `/internal/queue-jobs`, and `/internal/dlq`. Integration tests cover the authentication boundary. Queue stats include waiting, active, completed, failed, and delayed jobs.

### Recommended action

Retain the existing endpoints and authentication. Add only genuinely missing visibility, such as explicit outbox pending/publishing/stale counts, if 7E confirms it is needed.

### Phase 7 action or defer

IMPLEMENTED and TESTED for current visibility. Potential additions DEFERRED to 7E.

## Finding 11: Sensitive-data review is generally clean, with boundedness work remaining

### Current behavior

No intentional logging of API keys, passwords, authorization headers, database credentials, Redis credentials, email bodies, or full provider response objects was found. Notification status responses omit email, idempotency key, fingerprint, and payload fields.

### Why it matters

Observability must not become a data-exfiltration path, especially because internal queue/DLQ views contain operational identifiers and failure metadata.

### Existing coverage

Provider requests keep credentials in request headers and do not log those headers. Resend logs only provider metadata and an idempotency key. Internal endpoints require an API key.

### Recommended action

Keep current restrictions, bound user-controlled log strings and error diagnostics, and maintain internal authentication. Treat failure metadata and email addresses in internal operational responses as restricted data.

### Phase 7 action or defer

IMPLEMENTED in existing code; bounded error/log review DEFERRED to 7B and 7F.

## Correlation Summary

The existing chain is mostly present:

`requestId -> notificationId -> outboxEventId -> BullMQ jobId -> worker attempt -> provider metadata -> DLQ/replay`

Concrete gaps are:

- API acceptance and idempotency outcomes are not consistently logged.
- QueueEvents logs do not include notification or request context.
- Relay logs omit request correlation even though it is in the event payload.
- DLQ replay controller logging is unstructured and omits request correlation.
- Provider logs do not carry request or notification context through the provider interface.

No duplicate identifier is required at this stage; existing identifiers should be propagated where the owning code already has access to them.

## Metrics Candidates

The existing application can derive or record the following in a small metrics layer:

- Notifications created and sent.
- Notification and provider failures.
- Retryable and permanent provider failures.
- DLQ entries and replay attempts.
- Notification processing and provider request duration.
- BullMQ waiting, active, completed, failed, and delayed counts.
- Outbox pending, publishing, and stale publishing counts.

High-cardinality values such as email addresses, notification IDs, request IDs, job IDs, idempotency keys, and provider message IDs must remain event fields or response data where appropriate, never metric labels.

## Stage Classification

- IMPLEMENTED: Phase 5E structured logging and correlation foundation; authenticated queue/DLQ snapshots; sensitive-data restrictions; baseline integration coverage.
- TESTED: `npm run build`; `npm run test:integration` with 76 tests across 6 files; `git diff --check`; clean source-change check during this audit.
- DOCUMENTED: Existing Phase 5E/5G observability limits and this 7A audit.
- DEFERRED: 7B logging/correlation completion, 7C metrics, 7D health/readiness, 7E additional queue/outbox visibility, and 7F observability failure/security review.

## Checkpoint 7A

Validation completed without source implementation changes:

- `npm run build`: passed.
- `npm run test:integration`: passed, 76 tests across 6 files.
- `git diff --check`: passed.
- `git status --short --untracked-files=all`: no unintended source changes; this report is the only intentional new artifact.

Phase 7A stops here. No Phase 7B implementation or Phase 8 work has started.
