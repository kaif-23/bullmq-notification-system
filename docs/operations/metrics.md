# Metrics and Observability

> What is measured, how to access it, and what gaps exist.

---

## Current Observability Stack

| Layer | Implementation | Status |
|-------|---------------|--------|
| Structured logging | JSON logs to stdout/stderr | IMPLEMENTED |
| In-memory metrics | `src/utils/metrics.ts` | IMPLEMENTED |
| Metrics HTTP endpoint | `GET /internal/metrics` | IMPLEMENTED |
| External metrics export | Prometheus, StatsD, Datadog | NOT IMPLEMENTED |
| Worker/relay health endpoint | HTTP endpoint per process | NOT IMPLEMENTED |
| Distributed tracing | OpenTelemetry | NOT IMPLEMENTED |
| Log aggregation | ELK, Loki, CloudWatch | NOT IMPLEMENTED |

---

## Structured Logging

All four processes write JSON log lines to stdout (info/warn) and stderr (error).

### Log format

```json
{
  "timestamp": "2024-01-15T10:30:00.000Z",
  "level": "info",
  "event": "email_job_completed",
  "notificationId": 42,
  "requestId": "req-abc"
}
```

### Logger functions

```typescript
// src/utils/logger.ts
logInfo(event: string, context?: LogContext): void
logWarn(event: string, context?: LogContext): void
logError(event: string, context?: LogContext): void
safeErrorContext(error: unknown): LogContext  // safe serialization of Error objects
```

### Key log events

| Event | Level | When |
|-------|-------|------|
| `email_job_started` | info | Worker begins processing a job |
| `email_job_completed` | info | Worker successfully processes a job |
| `email_job_failed` | error | Worker fails a job (includes `errorCode`) |
| `email_job_skipped` | info | Claim returned 0 rows (already claimed) |
| `email_job_retry_pending` | info | Job failed but retries remain |
| `email_provider_call_started` | info | Provider.send() called |
| `email_provider_skipped` | info | Provider skipped (already_sent or already_processing) |
| `outbox_events_claimed` | info | Relay claimed N events |
| `outbox_event_published` | info | Single event published to BullMQ |
| `outbox_event_publish_failed` | error | Failed to add job to BullMQ |
| `outbox_stale_claims_recovered` | info | N stuck events reset to pending |
| `notification_created` | info | New notification saved (API) |
| `notification_idempotency_reused` | info | Idempotent repeat request (200 OK) |
| `notification_idempotency_conflict` | warn | Key reuse with different payload (409) |
| `notification_marked_failed` | info | Status set to failed (QueueEvents) |
| `dlq_permanent_failure_detected` | info | Preparing to add DLQ entry |
| `dlq_entry_create_failed` | error | DLQ entry creation failed |
| `dlq_replay_queued` | info | Replay transaction committed |
| `dlq_replay_concurrent` | warn | Concurrent replay rejected |
| `dlq_replay_limit_reached` | warn | MAX_REPLAYS exceeded |
| `dlq_replay_source_remove_failed` | warn | DLQ job remove failed (non-fatal) |
| `readiness_check_failed` | warn | PostgreSQL SELECT 1 failed |
| `dlq_reconciliation_failed` | error | Reconciliation scan threw an exception |

---

## In-Memory Metrics

**File**: `src/utils/metrics.ts`

Three metric types:
- **Counter**: monotonically increasing count (e.g., emails sent)
- **Gauge**: point-in-time value (e.g., queue depth)
- **Timing**: latency observation (stored as values array)

```typescript
incrementCounter("notifications_sent_total")
incrementCounter("notifications_failed_total")
incrementCounter("dlq_entries_created_total")
setGauge("queue_waiting", counts.waiting)
setGauge("outbox_pending", outboxPending)
observeTiming("email_send_duration_ms", durationMs)
```

### Accessing metrics

```
GET /internal/metrics
X-Internal-Api-Key: <key>

Response:
{
  "generatedAt": "2024-01-15T10:30:00.000Z",
  "counters": {
    "notifications_sent_total": 1500,
    "notifications_failed_total": 23,
    "dlq_entries_created_total": 8
  },
  "gauges": {
    "queue_waiting": 5,
    "queue_active": 2,
    "queue_failed": 3,
    "outbox_pending": 12,
    "outbox_publishing": 0,
    "outbox_stale_publishing": 0
  },
  "timings": {
    "email_send_duration_ms": [145, 203, 98, ...]
  }
}
```

> **Critical gap**: Metrics are reset every time the process restarts. If you restart the worker, the counters start from 0. You cannot compute rate-of-change over time unless you poll frequently and compute deltas externally.

---

## Queue and Outbox Visibility

```
GET /internal/queue-stats
X-Internal-Api-Key: <key>

{ "waiting": 5, "active": 2, "completed": 1200, "failed": 8, "delayed": 1 }


GET /internal/queue-jobs
X-Internal-Api-Key: <key>

[
  {
    "id": "outbox-42",
    "name": "account-verification",
    "notificationId": 42,
    "type": "account-verification",
    "status": "active",
    "attemptsMade": 1,
    "failedReason": null,
    "timestamp": 1705312200000,
    "processedOn": 1705312200100,
    "finishedOn": null
  }
]


GET /internal/outbox-stats
X-Internal-Api-Key: <key>

{ "pending": 3, "publishing": 0, "published": 450, "stalePublishing": 0 }
```

---

## Health and Readiness

```
GET /health
→ 200 { "status": "ok" }
   Always. Proves the API process is alive.

GET /readiness
→ 200 { "status": "ready" }    (PostgreSQL reachable)
→ 503 { "status": "not_ready" } (PostgreSQL unreachable)
```

> **Gap**: The worker, relay, and events processes do NOT have health endpoints. There is no way to check if they are alive via HTTP.

---

## What to Monitor (Future)

When you implement metrics export, these are the critical signals:

| Metric | Type | Alert threshold |
|--------|------|----------------|
| `notifications_failed_total` | Counter (rate) | Any sustained increase |
| `dlq_entries_created_total` | Counter (rate) | Any sustained increase |
| `queue_waiting` | Gauge | > 100 sustained (relay may be down) |
| `outbox_pending` | Gauge | > 100 sustained (relay may be down) |
| `outbox_stale_publishing` | Gauge | > 0 (relay crash recovery) |
| `email_send_duration_ms` | Timing (p99) | > 5000ms (provider slow) |
| `queue_failed` | Gauge | > 50 (high failure rate) |
