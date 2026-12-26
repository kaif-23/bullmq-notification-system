# Phase 5 - Email Provider Abstraction

## Step 2: EmailProvider Interface

Phase 5 Step 2 replaces the function-shaped email dependency with a narrow `EmailProvider` interface. This is a controlled refactor only. No provider selection, provider registry, dependency injection framework, vendor integration, or application behavior change was introduced.

## Interface

The interface and result type were initially introduced at the service boundary and are now kept in the dedicated contract module `src/types/email-provider.types.ts`:

```ts
export type SendEmailResult =
    | { status: "sent" }
    | { status: "skipped"; reason: "already_sent" | "already_processing" };

export interface EmailProvider {
    send(request: EmailSendRequest): Promise<SendEmailResult>;
}

export interface EmailSendRequest {
    to: string;
    idempotencyKey: string;
    from?: string;
    subject?: string;
    text?: string;
    html?: string;
}
```

The concrete implementation was separated in Step 3 into `src/providers/simulated-email.provider.ts`.

## Dependency Flow

Before:

```text
email.worker.ts
    -> concrete sendEmail implementation
    -> email.processor.ts
    -> concrete function type: typeof sendEmail
```

After:

```text
email.worker.ts
    -> EmailProvider
    -> email.processor.ts
    -> provider.send(emailRequest)
```

Production still uses the existing concrete provider by default through the `emailProvider` instance.

## Implementation Changes

- `email.processor.ts` now accepts `EmailProvider` instead of `typeof sendEmail`.
- `email.worker.ts` now accepts an `EmailProvider` dependency.
- BullMQ queue name, concurrency, and limiter are unchanged.
- `run-email-worker.ts` did not require changes because the worker retains its default provider.
- Worker and DLQ integration test doubles now use provider objects with a `send` method.
- Direct concrete provider tests now instantiate and call `SimulatedEmailProvider`.

## Step 3: Concrete Provider Separation

The concrete Redis-backed implementation was moved out of `email.service.ts` into the `SimulatedEmailProvider` class. The old `email.service.ts` file was removed because it no longer had a separate service responsibility.

The contract is defined in `src/types/email-provider.types.ts`. The provider implementation and default production instance are defined in `src/providers/simulated-email.provider.ts`.

`SimulatedEmailProvider` preserves the existing:

- Redis idempotency key format and TTL behavior.
- Fresh processing lock detection.
- Stale-lock takeover using the same Lua CAS script.
- Simulated 100 ms delivery and 3-second default timeout behavior.
- Provider logs and result semantics.

No provider registry, factory, vendor integration, or configuration-based provider selection was added.

## Step 4: Provider Substitution

The test-only `FakeEmailProvider` lives in `tests/fakes/fake-email.provider.ts` and implements the same `EmailProvider` interface as `SimulatedEmailProvider`.

It remains intentionally small. Tests can configure one or more outcomes as successful results, provider errors, `already_processing`, or `already_sent`. It records call count for assertions and does not contain any Redis idempotency or lock logic.

The email worker integration tests use `FakeEmailProvider` for:

- Successful notification processing.
- Provider failure.
- Failure followed by successful BullMQ retry.
- Permanent failure used by DLQ scenarios.

The Redis-specific tests continue to use `SimulatedEmailProvider` or the default production provider for idempotency, stale-lock, timeout, and provider behavior coverage.

This demonstrates Liskov Substitution: the same worker and processor behavior accepts either provider implementation through `EmailProvider`, and `email.processor.ts` requires no provider-specific changes.

## Step 5B: Generic Provider Error Model

The generic application-level provider error is defined in `src/errors/email-provider.error.ts`:

```ts
new EmailProviderError({
    code,
    message,
    retryable,
    cause?
})
```

Its fields are provider-independent:

- `code`: stable application-level error identifier.
- `message`: human-readable failure description.
- `retryable`: records whether a future worker policy may retry the failure.
- `cause`: optional original error for diagnostics.

The simulated provider now uses the distinct generic code `EMAIL_PROVIDER_TIMEOUT` for its existing timeout behavior and marks it retryable. Redis idempotency, stale-lock CAS, and timeout duration remain unchanged.

The processor was intentionally not changed. It continues to log and rethrow provider errors, leaving BullMQ's existing retry and failure behavior unchanged. Permanent-error handling remains an unresolved future worker-policy decision because consuming `retryable: false` would change current retry behavior.

Focused tests verify the error fields and propagation through the existing BullMQ failure path. No vendor-specific error concepts, HTTP requests, API keys, or provider configuration were added.

## Preserved Behavior

The following behavior was intentionally unchanged:

- `already_processing` remains a retryable failure.
- `already_sent` remains a successful completion.
- Provider failures continue to propagate to BullMQ.
- Successful sends still mark notifications as sent.
- Redis idempotency keys remain `email:idempotency:notification-${notificationId}`.
- Stale-lock CAS behavior is unchanged.
- Notification attempt counting and state transitions are unchanged.
- Worker concurrency and limiter settings are unchanged.
- Retry count and backoff behavior are unchanged.
- Outbox, DLQ, reconciliation, and replay behavior are unchanged.

## Files Changed

- `src/types/email-provider.types.ts`
- `src/providers/simulated-email.provider.ts`
- `src/errors/email-provider.error.ts`
- `src/services/email.service.ts` (removed)
- `src/workers/email.processor.ts`
- `src/workers/email.worker.ts`
- `tests/fakes/fake-email.provider.ts`
- `tests/integration/email.worker.test.ts`
- `tests/integration/dlq.reconciliation.test.ts`

## Validation

- `npm run build`: passed.
- `npm run test:integration`: passed.
- Integration result: 62 tests passed across 5 test files.
- `git diff --check`: passed.

Step 4 validation completed with 62 integration tests passing across 5 test files.

Step 5B validation completed with 63 integration tests passing across 5 test files.

The existing Vitest configuration warning and Redis version warning remain unrelated to this refactor. No unexpected implementation changes were found.

## Scope Boundary

This phase stops after introducing the generic provider error model. Real providers, provider-specific error translation, configuration-based provider selection, provider factories, and further SOLID refactoring are intentionally deferred.

## Step 5C: Real Provider Integration

`ResendEmailProvider` is implemented in `src/providers/resend-email.provider.ts`. It is the only Resend-aware module and implements the provider-independent `EmailProvider` contract. Production construction occurs in `src/workers/run-email-worker.ts`; tests continue to inject `FakeEmailProvider` or `SimulatedEmailProvider`.

Configuration is loaded from `RESEND_API_KEY`, `EMAIL_FROM`, and `EMAIL_PROVIDER_TIMEOUT_MS` by `src/config/email-provider.ts`. `.env` and `.env.*` remain ignored, and `.env.example` contains placeholders only.

The provider uses built-in `fetch` with `AbortController`. It sends the recipient, sender, subject, text/HTML content, authorization, and the existing notification idempotency key. Resend's returned message ID is logged as safe metadata but is not persisted. Application Redis idempotency and Resend provider idempotency are both retained; exactly-once delivery is not claimed.

Provider-specific failures are translated into generic `EmailProviderError` values. No Resend types, statuses, or response objects cross the provider boundary.

## Step 5D: Generic Retry Policy

Retryable provider errors are rethrown and continue through BullMQ retry/backoff. Permanent provider errors are marked on the job with generic failure metadata and use BullMQ `UnrecoverableError` semantics so the active job becomes `failed` without consuming remaining attempts. QueueEvents remains the single path to `processFailedJob` and `ensureDlqEntry`, which mark the notification failed and create the deterministic DLQ job.

Permanent failure does not complete the job successfully. Application attempts and BullMQ attempts remain distinct: a permanent first-attempt failure records one application attempt and one BullMQ attempt, while configured remaining attempts are not consumed.

## Step 5E: Observability and Correlation

Structured JSON logging was added in `src/utils/logger.ts` without introducing a logging framework. Safe lifecycle events now carry relevant identifiers:

- `requestId`, `notificationId`, `jobId`, attempt, and latency in worker events.
- `outboxEventId`, `notificationId`, and derived `jobId` in relay events.
- Provider name, idempotency key, and provider message ID in provider events.
- Job, notification, replay count, and `outboxEventId` in DLQ/replay events.

The identifiers remain distinct. The Resend message ID is observed and logged only; persistence is deferred because the current schema has no provider-message column and adding a table or schema solely for observability is out of scope.

No API keys, authorization headers, email bodies, passwords, or database/Redis credentials are logged. Metrics are not implemented because the project has no metrics subsystem. The minimum future metrics are notification creation/success, provider failures, retryable/permanent failures, DLQ entries, replay attempts, queue depth, and processing latency.

## Step 5F: Provider Hardening

Resend tests remain HTTP-boundary tests using mocked `fetch`; they never require credentials or call the external API. Coverage includes request construction, success, timeout/abort, network failure, temporary failure, invalid request, authentication failure, malformed response body, missing message ID, and missing configuration.

Malformed JSON and missing provider IDs are reported as `EMAIL_PROVIDER_INVALID_RESPONSE`. Timeout and network failures are retryable. HTTP 429 and 5xx responses are temporary retryable failures. Invalid requests, authentication failures, and missing configuration are permanent. Unknown non-success responses remain conservatively retryable because the provider outcome is not known.

## Step 5G: Production Operations Review

### Process Model

- API process: accepts public notification requests, writes PostgreSQL notification plus outbox atomically, and closes HTTP/PostgreSQL resources on shutdown.
- Worker process: consumes email jobs and closes the worker, Redis, and PostgreSQL resources on shutdown.
- QueueEvents process: observes failed/completed jobs, runs DLQ reconciliation, and closes QueueEvents, queues, and PostgreSQL resources.
- Relay process: claims and publishes outbox events, recovers stale publishing claims, and closes its queue/PostgreSQL resources.

Each process is started by its own script. A process death does not automatically restart it; an external supervisor is required operationally.

### Failure Review

- API crash after database commit: the durable outbox remains pending and the relay can publish it.
- Relay crash after claim: stale `publishing` recovery returns the event to pending after five minutes.
- Relay crash after publish before marking published: deterministic job ID prevents a duplicate logical BullMQ job; the outbox can be republished.
- Worker crash during processing: BullMQ recovery/retry and Redis idempotency limit duplicate effects, but an external send may be ambiguous.
- Provider timeout or 5xx: generic retryable error reaches BullMQ retry/backoff; provider idempotency reduces duplicate requests.
- Permanent provider error: BullMQ fails the job immediately, QueueEvents creates the DLQ entry, and reconciliation can recover missed events.
- Redis outage: queue/provider/idempotency operations fail; retries or operational recovery are required.
- PostgreSQL outage: API, state transitions, relay, and replay operations fail; database recovery is required.
- QueueEvents crash: failed jobs remain retained and reconciliation can recreate missing DLQ entries when the process returns.
- Replay crash after commit: the pending outbox event remains durable; the original DLQ job may remain but the notification is no longer replayable.
- Restart with pending jobs: BullMQ, PostgreSQL, and the relay continue from durable queue/outbox state.

At-least-once behavior remains. External provider acceptance followed by a lost response can still produce duplicate delivery outside the system's control.

### Health, Queue Visibility, and Capacity

No health/readiness endpoints are currently implemented. A future minimal design would expose liveness separately from readiness, with readiness checking the dependencies required by the specific process, without revealing internal errors or credentials.

Queue and DLQ endpoints are under `/internal` and protected by `X-Internal-Api-Key`. They expose operational job metadata but should be treated as sensitive internal tooling because email addresses and failure metadata may be present.

Current capacity controls are intentionally unchanged: worker concurrency is 2, the worker limiter is 2 per second, the PostgreSQL pool defaults to 10, the relay claims 10 events per cycle, and stale outbox claims recover after five minutes. Workers and relay instances can scale horizontally through BullMQ and PostgreSQL claiming/locking; QueueEvents and reconciliation should be coordinated to avoid unnecessary duplicate event handling, which deterministic IDs make idempotent.

Useful future alerts include sustained queue growth, retry spikes, permanent-failure rate, DLQ growth, provider timeout rate, Redis/PostgreSQL availability, and stale publishing claims. Each alert needs a threshold and an operational action; no alerting system was added.

### Production Checklist

Implemented: provider abstraction, Resend integration, generic errors, retry/permanent failure signaling, Redis and provider idempotency, outbox, DLQ, replay, structured lifecycle logs, graceful shutdown handlers, and internal queue/DLQ authentication.

Tested: 73 offline integration tests, mocked Resend HTTP behavior, retryable and permanent failures, DLQ/reconciliation/replay, idempotency, and concurrency paths.

Documented: provider configuration, error mapping, correlation identifiers, operational failure scenarios, capacity limits, and alert recommendations.

Still missing: health/readiness endpoints, external process supervision, durable provider-message persistence, metrics/alerts, backup and disaster-recovery verification, real provider credential validation in deployment, and a formal deployment/migration pipeline. Passing tests do not establish production readiness.

## Final Phase 5 Status

- 5A: complete
- 5B: complete
- 5C: complete
- 5D: complete
- 5E: complete
- 5F: complete
- 5G: complete as an operational review

Final validation: `npm run build` passed, `npm run test:integration` passed with 73 tests across 6 files, and `git diff --check` passed. No real provider calls were made by tests, no secrets were added, no provider factory or registry was introduced, and no BullMQ/Redis/PostgreSQL architecture was replaced.
