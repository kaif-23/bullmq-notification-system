# Phase 4 Independent Engineering Review

## 1. Repository Evidence

- Test framework: Vitest 5 with Supertest.
- Test files:
  - `tests/integration/infrastructure.smoke.test.ts`
  - `tests/integration/notifications.api.test.ts`
  - `tests/integration/outbox.relay.test.ts`
  - `tests/integration/email.worker.test.ts`
  - `tests/integration/dlq.reconciliation.test.ts`
- Actual test count: 62 tests.
- Test database: Explicit `TEST_DB_*` configuration; the database name must contain `test` or `ci`.
- Test Redis: Explicit `TEST_REDIS_*` configuration; the Redis logical database must be greater than `0`.
- Build status: Passed with `npm run build`.
- Integration test status: Passed with `npm run test:integration`.
- Full test status: 62 passed with `npm test`.

Vitest emits a non-failing ESM/CommonJS configuration warning.

## 2. Step 1 Assessment

**Status:** PASS WITH GAPS

**Evidence:**

- PostgreSQL and Redis require explicit `TEST_*` variables.
- The test database name is validated and must differ from `DB_NAME`.
- Redis database `0` is rejected.
- The infrastructure smoke test verifies the actual PostgreSQL database and Redis logical database.
- Existing migrations are reused through `runMigrations()`.
- PostgreSQL pools, Redis, queues, and test-created workers/QueueEvents are closed.
- Test files run serially with one worker.
- BullMQ queues are cleaned using the existing queue definitions.

**Gaps:**

- Redis cleanup explicitly scans only `email:idempotency:*`; unrelated non-queue keys in the test Redis database would remain.
- Queue cleanup uses `obliterate({ force: true })`, which is safe only because the Redis database is isolated.
- Global teardown does not independently discover and close leaked workers or QueueEvents.
- The test database must already contain the original base schema because repository migrations are additive.

## 3. Step 2 Assessment

**Status:** PASS

**Evidence:**

- Tests use Supertest against the real Express application.
- Creation flows reach controllers, services, PostgreSQL, and the transactional outbox.
- Validation, malformed JSON, body limits, idempotency, fingerprint conflicts, request IDs, public GET behavior, and internal authentication are covered.
- Direct PostgreSQL queries verify persisted notification and outbox state.
- No notification service or PostgreSQL mocking is used.

**Gaps:**

- Successful response request IDs are asserted only in headers because that is the current implementation.
- Malformed JSON and oversized-body request ID behavior is not deeply asserted.
- Internal authentication tests preserve the current `{ message }` response shape rather than the public structured error envelope.

## 4. Step 3 Assessment

**Status:** PASS WITH GAPS

**Evidence:**

- Durable pending outbox creation is verified through the public API.
- Relay publication uses real PostgreSQL, Redis, and BullMQ.
- Deterministic `outbox-${event.id}` job IDs are verified.
- Duplicate logical BullMQ job prevention is tested.
- Two independent `claimPendingOutboxEvents()` calls use separate PostgreSQL pool connections and real `FOR UPDATE SKIP LOCKED` behavior.
- Stale `publishing` recovery and recent-claim protection are tested.
- Publication failure leaves the event in `publishing`, followed by stale recovery and successful publication.

**Gaps:**

- Publication failure is simulated by mocking `emailQueue.add`; an actual Redis/BullMQ outage is not tested.
- The concurrency test resets claimed rows directly before publishing. This is valid test setup, but the claim and publication phases are separate.
- No PostgreSQL failure or transaction rollback test exists for the relay.

## 5. Step 4 Assessment

**Status:** PASS WITH GAPS

**Evidence:**

- Real BullMQ `Worker` instances process real queue jobs.
- Worker transitions pending notifications through processing to sent.
- Business attempt counting and claim short-circuit behavior are verified.
- Provider failures propagate to BullMQ.
- Actual BullMQ retry and backoff behavior is exercised.
- Retry reclaiming of processing notifications is verified.
- `already_processing` and `already_sent` Redis idempotency outcomes are tested.
- Two workers coordinate on the same notification.
- Worker shutdown is explicitly tested.
- The extracted processor is the same logic used by production workers.

**Gaps:**

- Deterministic provider failures use an injected `sendEmail` implementation. The real provider is used for successful and idempotency paths, but not for a real timeout failure.
- The retry test verifies a retryable delayed/waiting state but does not assert a precise backoff duration.
- There is no shutdown test while a job is actively processing.

## 6. Step 5 Assessment

**Status:** PASS WITH GAPS

**Evidence:**

- Permanent worker failure reaches `failed`.
- QueueEvents creates deterministic `dlq-${originalJobId}` jobs.
- DLQ payload preservation and duplicate prevention are tested.
- Reconciliation is tested independently without QueueEvents.
- Repeated reconciliation is tested.
- DLQ lookup and unknown-job behavior are tested.
- Replay verifies `failed -> pending`, replay count, and new outbox event creation.
- Replay proceeds through `runRelayOnce()` into BullMQ.
- The replayed job is processed by the real worker and reaches `sent`.
- Post-commit DLQ removal failure is tested.
- Pending, processing, and sent replay protection is tested.
- `MAX_REPLAYS` protection is tested.
- Concurrent replay uses real PostgreSQL transactions and verifies one resulting outbox event.
- Documentation correctly states that reconciliation depends on retained failed BullMQ jobs.

**Gaps:**

- DLQ removal failure is simulated by mocking `remove()`, not by an actual Redis failure.
- The crash-after-commit scenario is modeled as a post-commit removal failure, not an actual process crash.
- Replay-limit testing covers replay count `0` success and maximum rejection, but not every intermediate replay count.
- Concurrent replay mocks DLQ job retrieval/removal while using real PostgreSQL transaction contention.
- No PostgreSQL transaction-failure test exists for replay.
- No actual QueueEvents connection failure is tested; the missed-event path is covered through reconciliation.

## 7. Failure Scenario Matrix

| Scenario | Status | Evidence | Limitation |
|---|---|---|---|
| PostgreSQL transaction failure | NOT TESTED | No forced database failure or rollback integration test | Rollback behavior remains source-level evidence |
| Outbox publication failure | PARTIALLY TESTED | `emailQueue.add` failure leaves `publishing`, then stale recovery republishes | Redis/BullMQ outage is mocked |
| Worker provider failure | FULLY TESTED | Real Worker receives injected provider failure and BullMQ records failure | Real provider timeout failure is not used |
| BullMQ retry | FULLY TESTED | Real delayed retry runs and completes after first failure | Exact timing is intentionally not asserted |
| Permanent worker failure | FULLY TESTED | Exhausted job becomes failed and notification becomes failed | Uses deterministic injected failure |
| QueueEvents failure/missed event | PARTIALLY TESTED | Reconciliation runs against a retained failed job without QueueEvents | Actual QueueEvents connection failure is not tested |
| Reconciliation | FULLY TESTED | Retained failed jobs are detected and converted to DLQ entries | Jobs removed by retention cannot be recovered |
| Replay failure | PARTIALLY TESTED | Post-commit DLQ removal failure is simulated | Database transaction failure is not tested |
| Crash after replay commit | PARTIALLY TESTED | Removal failure after commit preserves recoverability | No actual process termination/crash |
| Concurrent replay | PARTIALLY TESTED | Real concurrent PostgreSQL replay transactions produce one event | DLQ lookup/removal is mocked |
| DLQ duplicate prevention | FULLY TESTED | Deterministic DLQ ID rejects repeated insertion | Relies on BullMQ duplicate-ID behavior |
| Replay maximum | PARTIALLY TESTED | Maximum count is rejected and no event is added | Intermediate counts are not individually exercised |

## 8. Test Quality Findings

- **Isolation:** Strong. Explicit test database and non-default Redis database are validated.
- **Determinism:** Generally strong. Tests use returned IDs, unique idempotency keys, bounded polling, and event-driven retry checks.
- **Concurrency:** Strong for PostgreSQL claiming and adequate for replay. Claim tests use real independent pool transactions.
- **Timing:** Good. No large arbitrary sleeps are used. Polling has bounded timeouts.
- **Mocking:** Limited and targeted. Mocks are used for provider failure, queue publication failure, DLQ removal failure, and some replay queue access.
- **Cleanup:** Good during successful test execution. Queue cleanup is isolated but destructive within the test Redis database.
- **Lifecycle:** Explicit worker and QueueEvents cleanup exists in the relevant test files. Global teardown cannot recover resources that tests create without registering.

The test suite demonstrates at-least-once behavior with idempotency protections. It does not prove exactly-once external email delivery.

## 9. Production Code Review

### `runRelayOnce()`

- Change: Extracted one relay cycle from the continuous polling loop.
- Reason: Deterministic integration testing.
- Behavioral impact: The same claim, publish, mark-published, and recovery logic is used by production polling.
- Risk: The module-level `running` flag is not resettable, but the production runner is single-use and this does not affect normal operation.

### Relay startup separation

- Change: Continuous startup and signal handling moved to `run-outbox-relay.ts`.
- Reason: Importing relay logic no longer starts a timer in tests.
- Behavioral impact: `npm run relay` still starts the same polling loop and shutdown sequence.
- Risk: Direct imports of the old module no longer start the relay. This is intentional.

### `email.processor.ts`

- Change: Worker job-processing logic was extracted into a reusable processor.
- Reason: Tests can use the exact production processor through real BullMQ Workers.
- Behavioral impact: Business logic is materially unchanged.
- Risk: The optional injected provider function is a test seam. Production uses the default `sendEmail`.

### `createEmailWorker()`

- Change: Worker construction moved into a factory preserving concurrency and limiter settings.
- Reason: Tests can create and close workers explicitly.
- Behavioral impact: Production configuration remains concurrency `2` with the existing limiter.
- Risk: The factory return type is broad `Worker` rather than `Worker<EmailJobData>`, reducing compile-time typing precision without changing runtime behavior.

### Worker startup separation

- Change: Startup, signal handling, Redis shutdown, and PostgreSQL shutdown moved to `run-email-worker.ts`.
- Reason: Prevent import-time long-lived workers in tests.
- Behavioral impact: `npm run worker` retains the existing lifecycle.
- Risk: Direct imports no longer start a worker. This is intentional.

### Event/reconciliation startup separation

- Change: Handler functions were exported from `email.events.ts`; listener, timer, and shutdown wiring moved to `run-email-events.ts`.
- Reason: Tests can invoke QueueEvents and reconciliation deterministically.
- Behavioral impact: `npm run events` retains the QueueEvents listener and 30-second reconciliation timer.
- Risk: Direct imports no longer create listeners or timers. This is intentional.

No unintended production business-behavior change was identified.

## 10. Documentation Accuracy

The Phase 4 documentation is substantially accurate. It correctly documents:

- The five test areas.
- Real PostgreSQL, Redis, and BullMQ usage.
- Worker and event-runner testability extraction.
- At-least-once behavior.
- Remaining worker, DLQ, and replay boundaries.
- Failed-job retention limitations.
- The absence of external-provider and disaster-recovery coverage.

Minor precision issues:

- Some sections describe the tests as using entirely real infrastructure, while selected failure boundaries use mocks for queue publication, DLQ removal, and provider failure.
- The documentation does not prominently distinguish actual process-crash testing from simulated post-commit removal failure.
- The replay maximum section could state that only the maximum rejection and initial replay increment are directly tested, not every intermediate count.

These are documentation precision issues, not fundamental misrepresentations.

## 11. Phase 4 Final Classification

**COMPLETE WITH DOCUMENTED GAPS**

Phase 4 achieved its stated learning objective. The repository now has repeatable automated evidence across:

HTTP API -> PostgreSQL -> transactional outbox -> relay -> Redis/BullMQ -> worker -> retry -> permanent failure -> DLQ -> reconciliation -> replay -> outbox -> BullMQ -> worker -> sent.

The suite uses real infrastructure at the important application boundaries and currently passes 62 tests. It does not cover database outage injection, actual Redis outages, process crashes, external email delivery, or infrastructure disaster recovery.

## 12. Blocking Issues

None identified that prevent Phase 4 from fulfilling its stated learning and testing objective.

## 13. Non-Blocking Improvements

- Add PostgreSQL rollback/failure-injection tests.
- Add real Redis outage or connection-failure tests where practical.
- Test every intermediate replay count explicitly.
- Add a true process-crash or subprocess recovery test.
- Improve global resource tracking for leaked workers and QueueEvents.
- Use a dedicated Redis namespace or test instance in addition to the logical database.
- Remove the Vitest ESM/CommonJS configuration warning.
- Preserve stronger generic typing on `createEmailWorker()`.

## 14. Recommendation for Next Phase

The repository can move to Phase 5.

Phase 4 should be treated as complete with documented gaps, not as production-readiness evidence. The remaining gaps are appropriate candidates for future hardening rather than blockers to proceeding.
