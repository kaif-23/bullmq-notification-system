# Failure Flow

> This document maps every failure that can occur in the system, what happens, how it is detected, how it is recovered, and what data is at risk.

---

## Failure Classification

- **RETRYABLE** — BullMQ will retry automatically
- **SELF-RECOVERING** — a background process recovers automatically
- **MANUALLY-RECOVERABLE** — operator must take action (DLQ replay)
- **CLIENT-RECOVERABLE** — client must retry the API call
- **DATA-LOSS-RISK** — data may be silently lost without operator action
- **NOT COVERED** — no recovery mechanism exists in current code

---

## Failure Matrix

| # | Failure | What Happens | Detection | Recovery | Data Risk |
|---|---------|-------------|-----------|----------|-----------|
| 1 | API validation failure | 400 returned, no DB write | Immediate | CLIENT-RECOVERABLE: client resends | None |
| 2 | Idempotency key missing/invalid | 400 returned | Immediate | CLIENT-RECOVERABLE | None |
| 3 | Duplicate key, same payload | 200 returned, existing notification | `ON CONFLICT` | None needed | None |
| 4 | Duplicate key, different payload | 409 returned, ROLLBACK | Fingerprint check | CLIENT-RECOVERABLE: use different key | None |
| 5 | DB INSERT fails (notifications) | ROLLBACK | Exception in service | CLIENT-RECOVERABLE | None |
| 6 | DB INSERT fails (outbox) | ROLLBACK | Exception in service | CLIENT-RECOVERABLE | None |
| 7 | API crash before BEGIN | Nothing written | Client timeout | CLIENT-RECOVERABLE | None |
| 8 | API crash after BEGIN, before COMMIT | Transaction rolled back by PostgreSQL | Client timeout | CLIENT-RECOVERABLE | None |
| 9 | API crash after COMMIT | Notification + outbox in DB | Outbox relay finds it | SELF-RECOVERING | None |
| 10 | Relay crashes before claiming | Outbox stays `pending` | Next relay poll | SELF-RECOVERING (next cycle) | None |
| 11 | Relay crashes after UPDATE `publishing`, before BullMQ add | Outbox stuck in `publishing` | `claimed_at < 5min` check | SELF-RECOVERING via `recoverStuckOutboxEvents()` | None |
| 12 | Relay crashes after BullMQ add, before `markOutboxPublished` | Outbox stuck in `publishing`; job exists in BullMQ | `claimed_at < 5min` check | SELF-RECOVERING; relay retry uses deterministic jobId (no duplicate job) | None |
| 13 | Redis/BullMQ unavailable when relay tries to publish | Exception logged, outbox stays in `publishing` | `outbox_event_publish_failed` log | SELF-RECOVERING when Redis comes back (after 5min stale recovery) | None |
| 14 | Worker crashes before `claimNotification` | Job returns to BullMQ for retry | BullMQ stall detection | RETRYABLE | None |
| 15 | Worker crashes after `claimNotification`, before provider call | Notification stuck in `processing` | BullMQ retries; `isRetry=true` allows re-claim | RETRYABLE | None |
| 16 | Worker crashes after provider call, before `markNotificationSent` | Notification stuck in `processing`; email may have been sent | BullMQ retry; Redis idempotency key = timestamp | RETRYABLE; provider idempotency prevents re-send IF key exists | **RISK if Redis loses key** |
| 17 | Provider timeout (retryable) | `EMAIL_PROVIDER_TIMEOUT`, retryable=true | Error in processor | RETRYABLE (up to 3 attempts, exponential backoff) | None |
| 18 | Provider 429 rate limit (retryable) | `EMAIL_PROVIDER_TEMPORARY_FAILURE`, retryable=true | Error in processor | RETRYABLE | None |
| 19 | Provider 5xx (retryable) | `EMAIL_PROVIDER_TEMPORARY_FAILURE`, retryable=true | Error in processor | RETRYABLE | None |
| 20 | Provider 401/403 auth failure (permanent) | `EMAIL_PROVIDER_AUTHENTICATION`, retryable=false | Error in processor | MANUALLY-RECOVERABLE via DLQ replay after fixing credentials | None (email not sent) |
| 21 | Provider 400/422 invalid request (permanent) | `EMAIL_PROVIDER_INVALID_REQUEST`, retryable=false | Error in processor | MANUALLY-RECOVERABLE via DLQ replay | None |
| 22 | Provider malformed JSON response | `EMAIL_PROVIDER_INVALID_RESPONSE`, retryable=true | Error in processor | RETRYABLE | None |
| 23 | Provider network error | `EMAIL_PROVIDER_NETWORK_ERROR`, retryable=true | Error in processor | RETRYABLE | None |
| 24 | All 3 BullMQ retries exhausted | Job goes to `failed` state | QueueEvents `failed` event | QueueEvents creates DLQ entry; MANUALLY-RECOVERABLE | None (no email sent) |
| 25 | Permanent error → UnrecoverableError | BullMQ skips remaining retries | `failed` event immediately | QueueEvents creates DLQ entry; MANUALLY-RECOVERABLE | None |
| 26 | QueueEvents crashes when job fails | DLQ entry not created | Reconciliation (30s) | SELF-RECOVERING via `reconcileExhaustedJobs()` | None |
| 27 | DLQ entry creation fails (Redis down) | `dlq_entry_create_failed` log | Log + incrementCounter | NOT COVERED (no retry for DLQ entry creation) | **RISK: notification stuck in `processing` or `failed` without DLQ entry** |
| 28 | DLQ entry created; Redis flushed | DLQ job lost | Manual inspection | NOT COVERED | **RISK: manual DB query required** |
| 29 | DLQ replay requested; Redis down | `deadLetterEmailQueue.getJob()` fails | Exception | MANUALLY-RECOVERABLE when Redis recovers | None (DB not touched yet) |
| 30 | DLQ replay; DB transaction fails | ROLLBACK; no state change | Exception | MANUALLY-RECOVERABLE: retry replay | None |
| 31 | DLQ replay; crash after COMMIT | Notification `pending`; outbox event created | Relay finds it | SELF-RECOVERING | None |
| 32 | DLQ replay; `dlqJob.remove()` fails | DLQ job remains; notification is now `pending` | `dlq_replay_source_remove_failed` log | Safe: second replay attempt → `NOTIFICATION_NOT_REPLAYABLE` (409) | None |
| 33 | Concurrent DLQ replays | First transaction wins; second gets `CONCURRENT_REPLAY` (409) | DB UPDATE rowcount=0 | None needed | None |
| 34 | Replay count exceeds MAX_REPLAYS (3) | `MAX_REPLAYS_EXCEEDED` (409) | replayCount check | NOT COVERED (notification stays `failed`) | **Notification permanently undeliverable** |
| 35 | PostgreSQL unavailable (API) | 503 from readiness check; new notifications fail | `/readiness` endpoint | CLIENT-RECOVERABLE when DB recovers | None |
| 36 | PostgreSQL unavailable (worker) | Cannot update `notifications`; worker crashes | Exception | RETRYABLE when DB recovers | None |
| 37 | Redis unavailable (worker) | Cannot acquire idempotency lock; worker may proceed without it | Exception in `acquireEmailIdempotency` | RETRYABLE | Possible duplicate sends if Redis was protecting |
| 38 | Process crashes without SIGTERM | No graceful shutdown | OS process death | BullMQ stall detection recovers jobs | Possible incomplete cleanup |

---

## Detailed Analysis of Critical Failures

### Failure 16 — Worker crash after provider call, before markEmailIdempotencySent

This is the most subtle failure. The email is delivered, but the worker crashes before:
1. Writing `status='sent'` to PostgreSQL
2. Writing `"sent"` to Redis

**What happens on BullMQ retry**:
- `claimNotification(isRetry=true)` re-claims the `processing` row
- `acquireEmailIdempotency()` checks the Redis key:
  - If key still has `timestamp` (< 30s): `already_processing` → retry throws error → another retry
  - If key has `timestamp` (> 30s): CAS takeover → re-enter provider (may or may not re-send depending on provider's own idempotency)
  - If Redis was flushed: key doesn't exist → `SET NX` succeeds → provider called again → **potential duplicate send**

**Mitigation**: The `Idempotency-Key` header is sent to the Resend API, which maintains its own idempotency log. The simulated provider has no such guarantee.

---

### Redis Data Loss

The current system has PostgreSQL durable business state and outbox, but BullMQ state, provider idempotency state, and DLQ state reside in Redis. Redis is currently NOT configured with a durable persistence / backup strategy.

If Redis data is lost, the following flow fails catastrophically:
`PostgreSQL outbox (status = published) -> BullMQ job exists in Redis -> Redis data is lost -> BullMQ job disappears`

The outbox protects publication around relay crashes, but it is **NOT** currently a complete reconstruction mechanism for arbitrary Redis loss after an outbox row has already become "published". Manual DB inspection and resets would be required to recover these lost jobs.

---

### Failure 27 — DLQ entry creation fails

If Redis is down when `ensureDlqEntry` tries to write to the DLQ:
- The exception is caught and logged as `dlq_entry_create_failed`
- The notification is left in `failed` status (from `markNotificationFailed`)
- **There is no retry for DLQ entry creation**

The notification is in `failed` status but has no DLQ entry. A future reconciliation call will find it in the BullMQ `failed` list and attempt to create the DLQ entry again.

**Risk**: If the BullMQ job was cleaned from the failed list before reconciliation runs, the notification is stuck in `failed` with no DLQ entry and no automated recovery path. Manual DB inspection + outbox insertion would be required.

---

### Failure 34 — MAX_REPLAYS exceeded

After 3 replays, no further automated recovery is available. The notification is permanently in `failed` status. A human must:
1. Determine why the provider keeps failing
2. Fix the underlying issue
3. Directly manipulate the DB (reset status, create outbox event) — a runbook procedure

See **[operations/recovery-runbook.md](./operations/recovery-runbook.md)**.

---

## Failure Detection Summary

| Detection Method | Covers |
|-----------------|--------|
| PostgreSQL transaction ROLLBACK | API-layer DB failures |
| BullMQ retry scheduling | Worker failures (retryable errors) |
| `UnrecoverableError` name check | Permanent provider errors |
| QueueEvents `failed` listener | All job final failures |
| `reconcileExhaustedJobs()` every 30s | Missed DLQ entries |
| `recoverStuckOutboxEvents()` every relay cycle | Stuck outbox publishing rows |
| `dlq_replay_source_remove_failed` log | Failed DLQ cleanup |
| `/readiness` endpoint | PostgreSQL connectivity |
| Structured logs | All events and errors |

---

## What Is NOT Covered

| Gap | Consequence |
|-----|------------|
| No retry for DLQ entry creation | Notification stuck in `failed` with no DLQ if Redis is down at that moment |
| No health check for worker/relay processes | Cannot detect if these processes are dead via HTTP |
| No Redis persistence configuration | Redis restart may lose provider idempotency keys and all BullMQ jobs |
| Metrics not exported | Cannot alert on failure rates from an external monitoring system |
| No circuit breaker on provider calls | No automatic backoff if provider is consistently down |
| `markNotificationFailed` failure swallowed | Notification stays in `processing` forever if this DB call fails |

---

## Can I Trace This?

1. What happens if the relay process restarts 3 minutes after claiming an outbox event?
2. What happens if the relay restarts 6 minutes after claiming an outbox event?
3. Which failure leaves the notification permanently in `processing` status?
4. Which failure requires a human to act?
5. What prevents `ensureDlqEntry()` from creating two DLQ entries for the same job?
6. What happens if `markNotificationFailed()` throws an exception?
7. After MAX_REPLAYS is reached, what is the status of the notification in the DB?
8. Which failure has risk of the email being sent twice?
9. What happens if reconciliation runs on a job that already has a DLQ entry?
10. What happens to in-flight BullMQ jobs if Redis is restarted?
