# Architecture Decisions

> Why the system is designed the way it is. This is a record of the key decisions made during development, the alternatives considered, and the trade-offs accepted.

---

## Decision 1 — Transactional Outbox Pattern

**Decision**: Write notification + outbox event in one PostgreSQL transaction. Use a separate relay process to publish to BullMQ.

**Alternatives considered**:
- Write to PostgreSQL, then write to BullMQ in the same API request
- Write to BullMQ only (no PostgreSQL for business state)

**Why rejected**:
- PostgreSQL-then-BullMQ: no atomicity. Crash between the two writes = lost notification. Requires a reconciliation scan or polling to detect missing jobs.
- BullMQ-only: no durable business record. Cannot answer "was this notification sent?" without querying Redis (ephemeral). No idempotency at API level.

**Trade-off accepted**: Added complexity (four processes instead of two), added latency (~5s from API commit to BullMQ job), outbox table grows over time.

---

## Decision 2 — Four Separate Processes

**Decision**: API server, email worker, outbox relay, and queue events listener are four independent Node.js processes.

**Alternatives considered**:
- Single monolithic process
- Two processes (API + worker-with-relay)

**Why four**:
- **Independent scaling**: Workers can be scaled without scaling the API.
- **Failure isolation**: Worker crash doesn't affect API availability.
- **Clean lifecycle**: Each process has a focused startup/shutdown sequence.
- **Separation of concerns**: The relay has one job (poll + publish). The worker has one job (process + deliver). The events listener has one job (observe + route failures).

**Trade-off accepted**: Operational complexity — four processes to start/monitor/scale instead of one.

---

## Decision 3 — Deterministic BullMQ Job ID

**Decision**: Use `outbox-{outboxEventId}` as the BullMQ job ID.

**Alternatives considered**:
- Let BullMQ generate a random UUID job ID

**Why deterministic**:
- The relay may crash after `emailQueue.add()` but before `markOutboxPublished()`. On recovery, it will try to add the same outbox event again. Without a deterministic ID, a duplicate job is created. With it, BullMQ silently ignores the duplicate.

**Trade-off accepted**: None significant. Deterministic IDs are strictly better here.

---

## Decision 4 — Idempotency Key at the HTTP API Layer

**Decision**: Require a client-supplied `Idempotency-Key` header for every notification request.

**Alternatives considered**:
- Server-generated idempotency (client sends request, server generates key)
- No idempotency at API level (only rely on downstream deduplication)

**Why client-supplied**:
- Client knows the semantic uniqueness of the request (e.g., "this is the verification email for order-123"). Server cannot infer this.
- Allows clients to retry HTTP requests safely — a common need when the HTTP connection drops after the server committed but before the response reached the client.

**Trade-off accepted**: All clients must be updated to supply an idempotency key. Requests without it return 400.

---

## Decision 5 — PostgreSQL Claim Guard (NOT Redis Locking)

**Decision**: Use a conditional PostgreSQL UPDATE to claim a notification atomically:
```sql
UPDATE notifications SET status='processing' WHERE id=$1 AND status='pending' RETURNING id
```

**Alternatives considered**:
- Redis distributed lock (e.g., Redlock)
- BullMQ's built-in job lock

**Why PostgreSQL**:
- PostgreSQL provides ACID guarantees. The UPDATE is atomic and consistent.
- No dependency on Redis for business state locking.
- If Redis is unavailable, workers stop (BullMQ breaks) but no business state is corrupted.
- Simpler: no TTL management, no lock renewal, no Redlock quorum issues.

**Trade-off accepted**: Slightly higher DB load (one extra UPDATE per job). Not significant at the current scale.

---

## Decision 6 — Redis-Based Provider Idempotency (Not DB-Based)

**Decision**: Use a Redis `SET NX` key to prevent duplicate provider calls within a processing session.

**Alternatives considered**:
- PostgreSQL column `provider_call_attempted: boolean`
- No provider-level idempotency (rely on Resend's own idempotency key)

**Why Redis**:
- Fast: doesn't require a DB round-trip within the provider call
- TTL-based: automatically expires (3600s), no cleanup needed
- CAS script allows graceful handling of stale locks (30s timeout)

**Trade-off accepted**: If Redis is flushed, the idempotency key is lost, and a retry could re-call the provider. Mitigated by Resend's own idempotency key header.

---

## Decision 7 — UnrecoverableError for Permanent Failures

**Decision**: Use BullMQ's `UnrecoverableError` mechanism to immediately fail permanent provider errors without consuming remaining retries.

**Alternatives considered**:
- Let BullMQ exhaust all retries, then move to failed
- Check `permanentFailure` flag in QueueEvents and discard remaining retries

**Why UnrecoverableError**:
- Clean, built-in BullMQ mechanism
- Avoids waiting for exponential backoff on errors that will never succeed (e.g., invalid API key — retrying 3 times at 2s, 4s, 8s delays serves no purpose)
- `attemptsMade = 1` in the DLQ entry accurately reflects that only one attempt was made

---

## Decision 8 — In-Memory Metrics (Not Exported)

**Decision**: Track metrics in process memory; expose via `/internal/metrics` HTTP endpoint.

**Alternatives considered**:
- Prometheus exposition format (pull-based)
- StatsD / Datadog (push-based)
- OpenTelemetry

**Why in-memory for now**:
- Phase 7 was explicitly about learning the observability concepts, not production tooling
- In-memory metrics are educational: you can see what to measure before deciding where to send it

**Known gap**: Metrics reset on process restart. Can't alert from an external system. Export to Prometheus/StatsD is deferred (NOT IMPLEMENTED).

---

## Decision 9 — Timing-Safe Internal API Authentication

**Decision**: The internal API uses a static pre-shared key (`X-Internal-Api-Key`) validated with `crypto.timingSafeEqual()` on SHA-256 digests.

**Alternatives considered**:
- Simple string comparison (`===`)
- JWT tokens
- mTLS

**Why timing-safe**:
- Simple string comparison leaks timing information that could allow an attacker to guess the key character by character (timing attack).
- `timingSafeEqual` compares in constant time regardless of where the first byte differs.

**Trade-off accepted**: Pre-shared key requires secure distribution and rotation. For internal service-to-service communication in a trusted network, this is acceptable. For internet-facing APIs, JWT or mTLS would be required.

---

## Decision 10 — No Base Schema Migration File

**Known gap**: The initial `notifications` and `notification_outbox` table schema is NOT in a migration file. The tables must already exist before the migration runner is applied.

**Why this happened**: The base schema was created before the migration system was introduced.

**Impact**: A fresh database setup requires running the base schema manually (or from the setup scripts) before running `npm run migrate`.

**Mitigation needed**: A `000_base_schema.sql` migration file should be added to enable fully automated setup.

---

## Decision 11 — No Docker / Container Setup (Deferred)

**Status**: NOT IMPLEMENTED (Phase 8)

The system runs as raw Node.js processes. No Dockerfile, no docker-compose, no Kubernetes manifests.

**Why deferred**: Docker was planned for Phase 8. Phases 1-7 were completed and Docker/CI were explicitly planned for future work.

**Impact**: Local development requires manually running PostgreSQL and Redis, and starting all four processes individually.
