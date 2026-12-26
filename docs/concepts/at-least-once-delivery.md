# At-Least-Once Delivery

> What this guarantee means, why it is the correct model for this system, and what it implies for idempotency.

---

## What "At-Least-Once" Means

In a distributed system, message delivery is usually characterized as one of:
- **At-most-once**: The message may not arrive, but it will never be delivered more than once.
- **At-least-once**: The message will eventually be delivered, but it may be delivered more than once.
- **Exactly-once**: The message is delivered exactly once. Very hard to achieve in practice across distributed systems.

This system is designed for **at-least-once delivery** under its normal infrastructure and recovery assumptions. The transactional outbox protects against application/relay crashes around recording and publishing work. Under failure scenarios (worker crash, network error, etc.), the notification may be processed multiple times.

---

## Why At-Least-Once?

The alternative (at-most-once) would require deleting the notification from the queue the moment processing begins — before knowing whether delivery succeeded. If delivery then fails, the notification is gone.

For email, the tradeoff is:
- **At-most-once**: some notifications may be silently lost. Unacceptable.
- **At-least-once**: some notifications may be delivered twice. Acceptable if guarded by idempotency.

The system chooses at-least-once and uses idempotency to minimize (not eliminate) duplicate deliveries.

---

## How At-Least-Once Is Implemented

Three components provide the guarantee:

### 1. Transactional outbox
The notification and outbox event are committed together. If the process crashes after the commit, the outbox row persists. The relay will pick it up and publish to BullMQ. The outbox protects against application and relay crashes around recording and publishing work.

### 2. BullMQ retries
If the worker fails, BullMQ retries the job up to 3 times with exponential backoff. The notification is not discarded on first failure.

### 3. DLQ and manual replay
If all retries fail, the notification is moved to the DLQ. An operator can replay it. Even manual action counts as "eventual" delivery.

---

## What "At Least Once" Implies

Because the system may process a notification more than once, every component that has an effect must be **idempotent**:

| Action | Idempotency mechanism |
|--------|----------------------|
| Creating a notification in DB | `ON CONFLICT DO NOTHING` on idempotency_key |
| Adding a BullMQ job | Deterministic job ID |
| Claiming a notification | Conditional UPDATE (only from pending or processing on retry) |
| Calling the email provider | Redis `SET NX` lock + `"sent"` marker; provider's own idempotency key |
| Marking notification sent | `WHERE status='processing'` — won't double-update |

Without any of these, at-least-once delivery would produce duplicate emails.

---

## Known Gap: Exactly-Once is NOT Guaranteed

The system approaches but doesn't guarantee exactly-once delivery to the user's inbox. An external side effect can become ambiguous (e.g., a provider accepts an email and the worker crashes before recording success). The remaining risks are:

1. **Redis flushed after provider send, before Redis key = "sent"**: A retry could re-send if the idempotency key was lost.
2. **Resend API**: Resend's own idempotency key provides a practical defense, but it is a distinct layer from internal idempotency.

For most production use cases, this combination of at-least-once processing and multiple idempotency mechanisms is acceptable.

---

## Tradeoffs Accepted

| Tradeoff | Decision | Reason |
|---------|---------|--------|
| At-least-once over at-most-once | At-least-once | Silent loss of notifications is unacceptable |
| Potential duplicate emails (rare) | Accepted | Rare, and largely prevented by idempotency layers |
| Complexity of idempotency | Accepted | Required by the at-least-once model |
| DLQ requires operator action | Accepted | Some failures need human judgment |

**See also**: [decisions/tradeoffs.md](../decisions/tradeoffs.md)
