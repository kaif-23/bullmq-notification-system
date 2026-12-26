# Project Mental Model

> A core primer on how to think about this system's architecture before diving into the detailed documentation.

---

## 1. At-Least-Once Delivery by Default

This system does not magically guarantee exactly-once email delivery. Distributed systems naturally lean toward either losing messages (at-most-once) or duplicating them (at-least-once). 

This architecture chooses **at-least-once**. The system guarantees that every committed API request will eventually trigger an email send attempt. Under failure conditions (crashes, network blips, Redis restarts), the system defaults to retrying rather than dropping the message.

Because retries are the default, the system relies on **Idempotency** to prevent duplicates from reaching the user.

## 2. Defense in Depth: The 5 Layers of Idempotency

Instead of a single "deduplication" flag, the system uses five distinct, independent mechanisms to squash duplicates at every boundary:

1. **API Layer**: `ON CONFLICT DO NOTHING` in PostgreSQL prevents a client retrying the exact same request from creating two notifications.
2. **Relay Layer**: Deterministic BullMQ job IDs (`outbox-{id}`) prevent a crashing relay from enqueuing the same outbox event twice.
3. **Worker Layer**: `UPDATE ... RETURNING id` ensures two workers racing for the same job only allow one winner.
4. **Provider Lock**: Redis `SET NX` prevents a worker processing a retry from executing concurrently with a stalled first attempt.
5. **Provider API**: Sending the `Idempotency-Key` header to Resend pushes the final deduplication responsibility to the external API itself.

## 3. The Dichotomy of State: Durable vs. Ephemeral

You must understand where truth lives in this system:

### PostgreSQL is Durable Truth
The `notifications` and `notification_outbox` tables are the ultimate source of truth. If a notification is `status = 'pending'`, the system owes the user an email, regardless of what any other component says.

### Redis is Ephemeral State
BullMQ queues, dead-letter entries, and provider locks live in Redis. **Redis data can be lost.**
- If Redis drops a provider lock, the worker will just acquire a new one.
- If Redis drops a BullMQ job before it is processed, the system will stall until manual intervention resets the outbox.
- If Redis drops a DLQ entry, the failure is lost until manual DB querying finds the `failed` row.

The transactional outbox protects against application crashes, but it is **not** a complete recovery mechanism for arbitrary Redis data loss once the outbox row is marked `published`.

## 4. Uncoupled Processes

The system runs as four independent Node.js processes. They do not talk to each other via HTTP or memory. They only communicate by leaving state behind in PostgreSQL and Redis.

- **API**: Writes to PostgreSQL.
- **Relay**: Reads PostgreSQL, writes to BullMQ.
- **Worker**: Reads BullMQ, reads/writes PostgreSQL, talks to Provider.
- **Events**: Reads BullMQ, writes PostgreSQL, writes DLQ.

If one process crashes, the others continue working on the state they have available. Recovery mechanisms (reconciliation, stale claim recovery) are built to bridge the gaps left by crashed processes.
