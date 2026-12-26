# Phase 7C Application Metrics Report

Status: COMPLETE

## 1. Audit Decision

A small internal metrics subsystem is justified for this learning phase. The service already has stable lifecycle hooks and authenticated internal operational routes, while a full Prometheus or external monitoring dependency would add infrastructure beyond the current scope.

The implementation is process-local and provider-independent. It records counters, gauges, and timing aggregates and returns a point-in-time snapshot through an authenticated internal endpoint.

## 2. Implemented Metrics

Counters:

- `notifications_created_total`
- `notifications_sent_total`
- `notifications_failed_total`
- `provider_failures_total`
- `provider_retryable_failures_total`
- `provider_permanent_failures_total`
- `dlq_entries_total`
- `replay_attempts_total`

Gauges refreshed by `/internal/metrics`:

- `queue_waiting`
- `queue_active`
- `queue_failed`
- `outbox_pending`
- `outbox_publishing`
- `outbox_stale_publishing`

Timing aggregates:

- `notification_processing_duration`
- `provider_request_duration`

Timing values include observation count, total duration, and maximum duration. The implementation does not claim to be a complete histogram or monitoring backend.

## 3. Bounded Labels and Privacy

Only these label keys are accepted:

- `provider`
- `outcome`
- `errorCategory`
- `operation`

Values are allowlisted. Unknown values become `other`. Email addresses, notification IDs, request IDs, BullMQ job IDs, idempotency keys, provider message IDs, arbitrary request data, and credentials cannot become metric labels.

Focused tests verify that arbitrary sensitive-looking values are normalized and absent from the serialized snapshot.

## 4. Operational Endpoint

`GET /internal/metrics` returns:

- snapshot generation time;
- counters;
- gauges;
- timing aggregates.

The endpoint is protected by the existing `X-Internal-Api-Key` middleware. Queue gauges are read from BullMQ, and outbox gauges are read from PostgreSQL. No credentials, connection strings, raw dependency errors, email bodies, or provider responses are returned.

## 5. Instrumentation

Metrics are updated at these existing lifecycle points:

- notification creation;
- successful notification delivery;
- retryable and permanent provider failures;
- permanent notification failure;
- DLQ creation;
- replay attempts;
- provider request completion/failure timing;
- total notification processing timing.

Existing API, retry, idempotency, outbox, worker, provider, DLQ, and replay behavior was preserved.

## 6. Tests

IMPLEMENTED:

- Small in-process metrics abstraction.
- Bounded label normalization.
- Lifecycle instrumentation.
- Authenticated metrics snapshot endpoint.

TESTED:

- Counter aggregation.
- Retryable/permanent failure label handling.
- Timing count, total, and maximum aggregation.
- Sensitive/high-cardinality label rejection.
- Authenticated metrics endpoint.
- `npm run build`: passed.
- `npm run test:integration`: passed, 79 tests across 7 files.
- `git diff --check`: passed.

## 7. Classification

- IMPLEMENTED: application metrics and authenticated point-in-time snapshot.
- TESTED: focused metrics tests and full integration suite.
- DOCUMENTED: this report and the earlier Phase 7A/7B reports.
- DEFERRED: external metrics export, persistent time-series storage, alerting, dashboards, health/readiness in 7D, additional queue/outbox visibility in 7E, and failure/security review in 7F.

## 8. Checkpoint

Stage 7C is complete. Phase 7D has not started, and no Phase 8 work has started.
