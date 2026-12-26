# Phase 6 Security Report

## 1. Security Audit Findings

### Authentication and authorization

The public API is mounted under `/api/v1`. Queue and DLQ operational routes are mounted under `/internal` and are protected by `internalAuthMiddleware` before the routers are registered.

The audit found one concrete improvement: internal API keys were compared using ordinary string equality. Missing configuration already failed safely with `503`, and missing or incorrect credentials returned `401` without returning the credential.

**Status:** IMPLEMENTED and TESTED. Internal key comparison now uses fixed-length SHA-256 digests with `timingSafeEqual`.

### Input validation

The existing API already enforced the following controls:

- 32 KiB JSON body limit.
- Strict top-level notification fields: `email`, `type`, and `data`.
- Non-empty idempotency keys without whitespace, capped at 255 characters.
- Positive safe-integer notification IDs.
- Required string email and notification type values.
- Object-shaped `data` values.
- Safe malformed-JSON and oversized-body responses.

The audit identified two additional bounded-input gaps:

- `X-Request-Id` accepted arbitrary length and control characters.
- DLQ job IDs were passed to BullMQ without application-level format or length validation.

The audit also identified that DLQ replay trusted the runtime shape of stored BullMQ data beyond its TypeScript type. Invalid notification IDs or replay counters could otherwise reach replay logic.

**Status:** IMPLEMENTED and TESTED. Request IDs, DLQ job IDs, and DLQ replay data are now bounded and validated.

### Injection risks

No concrete SQL, Redis, BullMQ, provider, or shell injection vulnerability was found.

- PostgreSQL queries use parameters.
- Redis values are passed through Redis client APIs.
- BullMQ job IDs and data are not used as shell commands.
- Resend request headers are constructed by the provider implementation.
- User data is fingerprinted and serialized as JSON rather than interpolated into SQL.

**Status:** REVIEWED and DOCUMENTED. No code change was necessary.

### Secrets

No real credentials were found in the repository. `.env` and `.env.*` remain ignored, while `.env.example` contains placeholders only. Resend API keys are loaded from environment variables and are used only in the provider authorization header.

No API keys, database passwords, Redis credentials, authorization headers, or email bodies are emitted by structured application logging.

**Status:** REVIEWED and DOCUMENTED.

### Error information leakage

The API already returned generic messages for unexpected 5xx errors and normalized provider failures. The audit found that several process-level paths still logged raw error objects:

- Global HTTP error middleware.
- PostgreSQL startup failure.
- Migration startup failure.
- Queue reconciliation failure.
- DLQ replay internal failure.

Raw error objects can contain database, Redis, provider, stack, or environment details. These paths now log only bounded diagnostic metadata such as event, operation, request ID, status, error name, and error type.

**Status:** IMPLEMENTED and TESTED.

### Abuse and resource risks

Existing controls include body-size limits, bounded queue listings, database pool limits, worker concurrency and rate limits, idempotency, deterministic queue IDs, transactional outbox handling, and a maximum of three DLQ replays.

No distributed rate limiter, WAF, CAPTCHA, gateway, or authentication service was added because those are outside this phase.

**Status:** Existing controls REVIEWED. Additional DLQ runtime-data validation IMPLEMENTED and TESTED. Rate limiting is DEFERRED.

## 2. Implemented Changes

The following security changes were made:

1. Internal API-key comparison now hashes both values and compares equal-length digests with `timingSafeEqual`.
2. Invalid or oversized `X-Request-Id` values are rejected with a structured `400` response and a generated safe correlation ID.
3. DLQ job IDs are limited to 128 characters and the safe character set `A-Z`, `a-z`, `0-9`, `:`, `_`, and `-`.
4. DLQ replay validates positive safe-integer notification IDs and non-negative safe-integer replay counters at runtime.
5. Raw error-object logging was replaced with safe error metadata in HTTP, startup, migration, reconciliation, and DLQ replay paths.
6. Focused integration coverage was added for invalid request IDs, invalid DLQ job IDs, and malformed DLQ replay data.

The following architecture was preserved:

- Transactional outbox.
- BullMQ retry and backoff.
- PostgreSQL notification state transitions.
- Redis and provider idempotency.
- DLQ creation, reconciliation, and replay.
- Provider abstraction and Resend integration.
- Existing public and internal route structure.
- Graceful shutdown behavior.

## 3. Tests Added/Updated

Added or updated tests cover:

- Existing missing, invalid, valid, and unconfigured internal credentials.
- Public API access without an internal credential.
- Oversized request IDs.
- Invalid DLQ job IDs.
- Malformed DLQ replay data.
- Existing notification validation, idempotency, outbox, worker, provider, retry, DLQ, reconciliation, and replay behavior.

Final integration result:

- **76 tests passed.**
- **6 test files passed.**
- No real Resend API calls were made by tests.
- No real credentials were added.

## 4. Existing Security Controls

- Internal routes require `X-Internal-Api-Key`.
- Missing internal API-key configuration fails closed with `503`.
- Invalid internal credentials return `401`.
- Public routes do not use internal authentication middleware.
- JSON bodies are limited to 32 KiB.
- Malformed JSON returns a safe `400` response.
- Idempotency keys are required, non-empty, whitespace-free, and capped at 255 characters.
- Notification IDs must be positive safe integers.
- Unexpected request fields are rejected.
- Email and notification type values are validated.
- SQL statements are parameterized.
- Redis idempotency values use client commands and a fixed Lua script.
- BullMQ job identifiers are deterministic where the application creates them.
- DLQ replay is transactionally guarded and capped at `MAX_REPLAYS = 3`.
- `.env` and `.env.*` are ignored by Git.
- `.env.example` contains placeholders only.
- Provider errors are translated into generic application error codes.
- API responses do not expose raw unexpected error details.
- Structured logs do not include credentials, authorization headers, or email bodies.

## 5. Remaining Security Gaps

The following gaps remain after Phase 6:

- There is no rate limiting for public notification creation or internal endpoints.
- Database and Redis configuration have localhost and development credential fallbacks. Production deployments must provide explicit secure configuration.
- Internal queue and DLQ endpoints expose operational metadata to authenticated callers and should remain restricted to trusted operators.
- No health/readiness or deployment-level security boundary was introduced.
- Passing the test suite does not establish production readiness.

## 6. Deferred Security Work

The following work is intentionally deferred:

- Distributed rate limiting or gateway-level abuse protection.
- WAF, CAPTCHA, API gateway, JWT, OAuth, sessions, RBAC, or a user authentication system.
- Production network, TLS, firewall, and cloud security configuration.
- Database and Redis fail-closed configuration policy for production deployment.
- Dependency upgrades not required by a demonstrated security issue.
- Load testing, CI/CD, Docker, Kubernetes, Kafka, microservices, and new notification channels.

These items are outside the focused security-boundary scope of this phase.

## 7. Security Assumptions

- `INTERNAL_API_KEY` is supplied securely by the deployment environment.
- PostgreSQL and Redis are not directly reachable by untrusted external callers.
- Internal endpoints are available only to trusted operators or trusted internal services.
- BullMQ and Redis job data may be malformed at runtime and therefore requires validation before security-sensitive replay operations.
- Environment files are managed outside source control.
- Provider credentials are never committed to the repository.
- External provider delivery remains at-least-once and cannot be described as exactly-once delivery.

## 8. Final Validation

**IMPLEMENTED**

- Internal authentication comparison hardening.
- Request and DLQ identifier validation.
- DLQ runtime data validation.
- Safe error logging.
- Focused security integration tests.

**TESTED**

- `npm run build`: passed.
- `npm run test:integration`: passed with 76 tests across 6 files.
- `git diff --check`: passed.
- `git check-ignore -v .env .env.test`: both files are ignored.
- Internal authentication, public route access, input validation, DLQ replay, and existing notification workflows passed.

**DOCUMENTED**

- Security audit findings.
- Implemented controls and changed behavior.
- Existing protections.
- Remaining gaps and assumptions.
- Deferred work and scope boundaries.

**DEFERRED**

- Rate limiting and deployment/platform security.
- Production connection hardening.
- Infrastructure and operational security outside the application boundary.

### Phase 6 summary

- Security issues found: **5 concrete issues**.
- Security issues fixed: **5**.
- Security issues intentionally deferred: **2 categories** (rate limiting and production configuration/platform hardening).
- New configuration requirements: **none**.
- Real credentials added: **no**.
- Real provider calls made by tests: **no**.
- Files changed for implementation/tests: **12**.
- Phase 7 started: **no**.
