# Tradeoffs

> An honest assessment of what this system trades away for what it gains.

---

## Reliability vs Simplicity

**Gained**: The transactional outbox protects against application/relay crashes around recording and publishing work. Crash safety at multiple layers. Idempotency at multiple layers.

**Cost**:
- Four processes to manage instead of one
- Transactional outbox adds ~5s latency from API commit to BullMQ job
- Four independent failure modes instead of one
- Debugging a failure requires checking PostgreSQL, Redis, BullMQ queue, and all four process logs

**When this tradeoff is wrong**: If your use case can tolerate lost notifications (e.g., analytics events), the outbox + relay + events complexity is unnecessary. A direct BullMQ add from the API would be simpler.

---

## At-Least-Once vs Exactly-Once

**Gained**: Every committed notification is eventually delivered. No silent losses.

**Cost**: The email may be delivered twice if:
- The worker crashes after provider sends but before `markNotificationSent()`, AND
- Redis is flushed, losing the idempotency lock, AND
- The provider doesn't have its own idempotency key protection

**Mitigation**: Redis idempotency lock + Resend's `Idempotency-Key` header make duplicates very unlikely in practice.

**When this tradeoff is wrong**: If your provider charges per send or if duplicate emails cause a serious user experience problem (e.g., password reset with a one-time link). In that case, you need exactly-once delivery, which requires a different architecture (e.g., two-phase commit or saga with compensating transactions).

---

## PostgreSQL as Source of Truth vs Redis as Source of Truth

**Gained**: Business state (`notifications.status`) is in a durable, ACID database. Lost Redis state can be recovered from the outbox. No business logic depends on Redis for correctness (only for performance/idempotency).

**Cost**: Extra DB writes per notification. Worker must make 3 DB calls (claim + increment + mark sent). Relay must do 2 DB transactions per batch.

**When this tradeoff is wrong**: At very high throughput (100k+ notifications/sec), PostgreSQL becomes the bottleneck. You'd need to shard the notifications table, use a different DB, or reduce the number of DB writes per notification.

---

## Client-Supplied Idempotency Key vs Server-Generated

**Gained**: Clients can safely retry HTTP requests. The key carries semantic meaning (the client knows what it represents).

**Cost**: All clients must supply the key. Requests without it fail with 400. Existing clients need to be updated.

**When this tradeoff is wrong**: If you can't update all clients, or if you have many different clients sending notifications, coordinating idempotency key generation becomes difficult.

---

## In-Memory Metrics vs External Metrics Export

**Gained**: Simple to implement. Easy to understand what's being measured.

**Cost**:
- Metrics reset on every process restart (no historical data)
- Cannot alert from Prometheus/Datadog/Grafana
- Counters across multiple worker processes are siloed (each process has its own counters)
- No dashboards

**Status**: NOT IMPLEMENTED (export). The code tracks metrics but doesn't export them.

**When this tradeoff is wrong**: In production, you need externally accessible metrics to alert on high failure rates or queue depth. This gap must be closed before production use.

---

## Static Internal API Key vs JWT/OAuth

**Gained**: Simple to implement. No token expiry to manage in development.

**Cost**:
- Key rotation requires config update + restart
- No per-caller identity (all callers with the key are equivalent)
- No expiry or scope limitation

**When this tradeoff is wrong**: Multi-tenant environments where different operators have different access rights. In that case, JWT with claims-based authorization is more appropriate.

---

## Process-Based Parallelism vs Threads

**Gained**: Node.js process isolation. Each process can fail independently. OS-managed memory isolation.

**Cost**: Multiple processes × PostgreSQL connection pool = more DB connections. Each process has its own connection pool (default 10).

**At scale**: 4 processes × 10 connections = 40 connections minimum. Adding more workers multiplies this. PostgreSQL has connection limits (~100 by default for many managed services). A connection pooler (PgBouncer) would be needed at scale.

---

## Not Implemented: Gaps and Their Consequences

| Gap | Consequence |
|----|------------|
| No base schema migration file | Fresh DB setup requires manual SQL execution |
| Metrics not exported | No external alerting or dashboards |
| No health check for worker/relay | Cannot detect dead processes via HTTP |
| No Docker | Local setup requires manual PostgreSQL + Redis |
| No CI/CD | No automated test execution on push |
| No load testing | Unknown throughput ceiling |
| No circuit breaker | Provider outage causes retry storms |
| Redis not persistent | Redis restart loses all queue state |
| No Redis password/TLS | Redis not secured for production |
| `email.processor.ts` default = simulated provider | Easy to run "production" worker with test provider accidentally |
