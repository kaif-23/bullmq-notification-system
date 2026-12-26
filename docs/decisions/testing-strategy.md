# Testing Strategy

> Why the testing strategy is integration-heavy and how test data is managed.

---

## 1. The Decision: Integration over Unit Tests

**Decision**: The project relies almost exclusively on integration tests (`tests/integration/`) rather than unit tests.

**Why**:
- This is a state-heavy, database-driven, queue-driven application.
- Unit testing `claimNotification` by mocking the PostgreSQL client would result in testing the mock, not the SQL query (which contains complex `RETURNING` and `FOR UPDATE SKIP LOCKED` logic).
- The value of this system is in the interactions between components (e.g., API → DB → Relay → Queue → Worker). Unit tests cannot verify these boundaries.

**Trade-off accepted**: Tests are slower to run and require a real PostgreSQL and Redis instance.

---

## 2. Test Isolation

When running integration tests, we must ensure tests don't step on each other's toes and don't pollute the production database.

### Database Isolation
- Tests run against a separate database (`TEST_DB_NAME` from `.env.test`).
- The test database name MUST contain "test" or "ci". The setup script (`tests/setup/environment.ts`) throws an error if it doesn't, preventing accidental dropping of the dev/prod database.
- Before **each** test suite (`beforeAll`), the database is migrated to the latest schema (`tests/setup/lifecycle.ts`).
- Before **each** individual test (`beforeEach`), all tables are `TRUNCATE`d to ensure a clean slate.

### Redis Isolation
- Tests run against a separate Redis logical database (`TEST_REDIS_DB`, typically 15).
- Before **each** individual test (`beforeEach`), all `bull:*` and `email:idempotency:*` keys are flushed (`tests/setup/redis.ts`).

---

## 3. Test Fakes (Simulated Provider)

We do not want to send real emails (e.g., via Resend) during automated tests.

**Decision**: The tests use a `FakeEmailProvider` (`tests/fakes/fake-email.provider.ts`).

**Capabilities**:
- It tracks every `send()` call so tests can assert on it (`provider.getCalls()`).
- It can be instructed to fail specific requests (`provider.failNext(new EmailProviderError(...))`).
- It allows testing the retry and DLQ logic without waiting for real network timeouts.

---

## 4. Bypassing Backoff for Tests

BullMQ's exponential backoff makes testing retries very slow (e.g., waiting 2 seconds for the first retry).

**Decision**: The tests bypass the relay and add jobs directly to the queue with a fixed, short backoff:
```typescript
await emailQueue.add("test", payload, {
    attempts: 3,
    backoff: { type: "fixed", delay: 20 } // 20ms instead of 2000ms
});
```

This allows the worker retry tests (`tests/integration/email.worker.test.ts`) to complete in milliseconds instead of seconds.

---

## 5. Serial Execution

**Decision**: Tests are run serially (one after another), not in parallel.

**Why**:
- Because tests share the same database and Redis instance, parallel execution would cause data pollution (e.g., Test A inserts a row, Test B truncates the table, Test A fails).
- The Vitest config (`vitest.config.ts`) enforces this by default or through configuration.

---

## 6. What Is Tested

The test suites cover the core system guarantees:
- **API**: Validation, 201 Created, 200 OK idempotent replay, 409 conflict, fingerprinting.
- **Worker**: Successful claim, already claimed logic (skipping), successful provider call, retryable error handling, permanent error handling.
- **Relay**: Claiming 10 events, `SKIP LOCKED` concurrency, publishing to BullMQ, stale claim recovery.
- **Reconciliation**: Catching jobs with exhausted retries, catching permanent failures, deterministic DLQ routing.
- **Idempotency**: Concurrent requests, provider lock acquisition.

---

## 7. Known Gaps

- **No End-to-End Test**: There is no single test that starts the API, Relay, Worker, and Events processes and fires an HTTP request to see it flow all the way through to the fake provider. (The tests currently test components in isolation against the DB/Redis).
- **No Load Testing**: Tests verify functional correctness, not performance under load.
- **No Infrastructure Outage Tests**: Tests do not simulate infrastructure failure like Redis going down mid-processing, database unavailability, or network splits.
