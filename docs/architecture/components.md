# Component Map

> Maps each runtime component to its files, functions, database objects, and tests.

---

## Component: HTTP API

| Aspect | Detail |
|--------|--------|
| **Purpose** | Accept notification requests; write notification + outbox atomically |
| **Files** | `src/app.ts`, `src/server.ts` |
| **Routes** | `src/routes/notification.routes.ts`, `src/routes/queue.routes.ts`, `src/routes/health.routes.ts`, `src/routes/dlq.routes.ts` |
| **Controllers** | `src/controllers/notification.controller.ts`, `src/controllers/queue.controller.ts`, `src/controllers/health.controller.ts`, `src/controllers/dlq.controller.ts` |
| **Middleware** | `src/middleware/request-id.middleware.ts`, `src/middleware/internal-auth.middleware.ts`, `src/middleware/error.middleware.ts`, `src/middleware/not-found.middleware.ts` |
| **DB tables** | `notifications` (write), `notification_outbox` (write), reads from both for internal endpoints |
| **Redis** | Reads BullMQ queues for internal endpoints; no writes to email queue |
| **Tests** | `tests/integration/notifications.api.test.ts`, `tests/integration/health.test.ts` |

---

## Component: Notifications Service

| Aspect | Detail |
|--------|--------|
| **Purpose** | All notification state transitions and atomic creation with outbox |
| **File** | `src/services/notifications.service.ts` |
| **Key functions** | `createNotificationWithOutbox()`, `claimNotification()`, `markNotificationSent()`, `markNotificationFailed()`, `resetNotificationForReplay()`, `incrementNotificationAttempts()`, `getNotificationById()` |
| **DB tables** | `notifications` (all operations) |
| **Tests** | Tested indirectly via `notifications.api.test.ts`, `email.worker.test.ts`, `dlq.reconciliation.test.ts` |

---

## Component: Outbox Service

| Aspect | Detail |
|--------|--------|
| **Purpose** | Outbox table operations |
| **File** | `src/services/outbox.service.ts` |
| **Key functions** | `createOutboxEvent()`, `claimPendingOutboxEvents()`, `markOutboxPublished()`, `recoverStuckOutboxEvents()` |
| **DB tables** | `notification_outbox` (all operations) |
| **Tests** | `tests/integration/outbox.relay.test.ts` |

---

## Component: Outbox Relay

| Aspect | Detail |
|--------|--------|
| **Purpose** | Poll outbox, publish to BullMQ, recover stuck events |
| **Files** | `src/workers/outbox.relay.ts`, `src/workers/run-outbox-relay.ts` |
| **Key functions** | `runRelayOnce()`, `startRelay()`, `shutdown()` |
| **DB** | Reads/writes `notification_outbox` via outbox service |
| **Queue** | Writes to `email` BullMQ queue |
| **Tests** | `tests/integration/outbox.relay.test.ts` |

---

## Component: Email Worker

| Aspect | Detail |
|--------|--------|
| **Purpose** | Consume BullMQ jobs, call email provider, update notification status |
| **Files** | `src/workers/email.worker.ts`, `src/workers/email.processor.ts`, `src/workers/run-email-worker.ts` |
| **Key functions** | `createEmailWorker()`, `processEmailJob()` |
| **DB** | Reads/writes `notifications` |
| **Queue** | Consumes from `email` BullMQ queue |
| **Redis** | Reads/writes idempotency keys via `email-idempotency.ts` |
| **Tests** | `tests/integration/email.worker.test.ts` |

---

## Component: Email Providers

| Aspect | Detail |
|--------|--------|
| **Purpose** | Abstract email delivery; both implementations share provider idempotency |
| **Interface** | `src/types/email-provider.types.ts → EmailProvider` |
| **Simulated** | `src/providers/simulated-email.provider.ts` — dev/test; 100ms simulated send |
| **Resend** | `src/providers/resend-email.provider.ts` — production; calls Resend API |
| **Idempotency** | `src/providers/email-idempotency.ts` — Redis SET NX + CAS script |
| **Error type** | `src/errors/email-provider.error.ts → EmailProviderError` |
| **Config** | `src/config/email-provider.ts → loadEmailProviderConfig()` (RESEND_API_KEY, EMAIL_FROM) |
| **Tests** | `tests/integration/resend-email.provider.test.ts`, `tests/fakes/fake-email.provider.ts` |

---

## Component: QueueEvents / DLQ Listener

| Aspect | Detail |
|--------|--------|
| **Purpose** | Observe BullMQ job events; route permanent failures to DLQ; run reconciliation |
| **Files** | `src/events/email.events.ts`, `src/events/run-email-events.ts` |
| **Key functions** | `createEmailQueueEvents()`, `processFailedJob()`, `ensureDlqEntry()`, `reconcileExhaustedJobs()` |
| **Queue** | Listens to `email` queue events; writes to `dead-letter-email` queue |
| **DB** | Writes to `notifications` (markNotificationFailed) |
| **Tests** | `tests/integration/dlq.reconciliation.test.ts` |

---

## Component: DLQ Service

| Aspect | Detail |
|--------|--------|
| **Purpose** | Validate and execute DLQ job replay via transactional outbox |
| **File** | `src/services/dlq.service.ts` |
| **Key functions** | `replayDlqJob()` |
| **Queue** | Reads from `dead-letter-email`; removes DLQ jobs after successful replay |
| **DB** | Atomic transaction: resets notification status + creates outbox event |
| **Tests** | `tests/integration/dlq.reconciliation.test.ts` |

---

## Component: Observability

| Aspect | Detail |
|--------|--------|
| **Logging** | `src/utils/logger.ts` — `logInfo()`, `logWarn()`, `logError()`, `safeErrorContext()` |
| **Metrics** | `src/utils/metrics.ts` — `incrementCounter()`, `setGauge()`, `observeTiming()`, `getMetricsSnapshot()` |
| **Health** | `src/controllers/health.controller.ts` — `getHealth()`, `getReadiness()` |
| **Queue visibility** | `src/controllers/queue.controller.ts` — queue stats, outbox stats, metrics endpoint |
| **Status** | Logging: IMPLEMENTED. Metrics (in-memory): IMPLEMENTED. Metrics export: NOT IMPLEMENTED. |

---

## Component: Database Migrations

| Aspect | Detail |
|--------|--------|
| **Runner** | `src/db/migrate.ts → runMigrations()`, `src/db/run-migrations.ts` |
| **Files** | `migrations/001_...`, `migrations/002_...`, `migrations/003_...` |
| **npm script** | `npm run migrate` |
| **Key behavior** | SHA-256 checksum validation; applied-once semantics; never edit applied files |

---

## Component: Test Infrastructure

| Aspect | Detail |
|--------|--------|
| **Framework** | Vitest (v5) |
| **Config** | `vitest.config.ts` — integration tests only, sequential (no parallelism) |
| **Setup** | `tests/setup/lifecycle.ts` — beforeAll: migrate DB; beforeEach: clean DB + queues + Redis |
| **Environment** | `tests/setup/environment.ts` — loads `.env.test`, validates TEST_DB_NAME contains "test" or "ci" |
| **Fakes** | `tests/fakes/fake-email.provider.ts` — controllable provider for tests |
| **Test files** | `tests/integration/` — 8 test files covering all major components |
