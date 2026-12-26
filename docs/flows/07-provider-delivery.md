# Flow: Provider Delivery

> Deep dive into how the worker interacts with the external email provider safely.

---

## 1. The Email Provider Abstraction

The system uses an interface to abstract the actual delivery mechanism, allowing the worker to remain ignorant of whether it's using Resend, SendGrid, or a mock provider.

```typescript
// src/types/email-provider.types.ts
export interface EmailSendRequest {
    to: string;
    idempotencyKey: string;
}

export interface EmailProvider {
    send(request: EmailSendRequest): Promise<void>;
}
```

All errors thrown by a provider must be instances of `EmailProviderError`, which includes a `retryable` boolean flag.

---

## 2. Provider Idempotency (The Redis Lock)

Before calling `provider.send()`, the worker acquires a lock in Redis.

```typescript
// src/providers/email-idempotency.ts
export async function acquireEmailIdempotency(key: string): Promise<AcquireIdempotencyResult> {
    const timestamp = Date.now().toString();
    const redisKey = `email:idempotency:${key}`;

    // 1. Try to set the key if it doesn't exist (NX) with a 1-hour expiration
    const acquired = await redisClient.set(redisKey, timestamp, "EX", 3600, "NX");

    if (acquired === "OK") {
        return { status: "acquired" };
    }

    // 2. If it exists, read the value
    const existingValue = await redisClient.get(redisKey);

    if (existingValue === "sent") {
        return { status: "skipped", reason: "already_sent" };
    }

    // 3. Stale lock recovery
    if (existingValue) {
        const age = Date.now() - parseInt(existingValue, 10);
        if (age > 30000) { // 30 seconds
            // Stale lock: CAS takeover
            const swapped = await redisClient.eval(casScript, 1, redisKey, existingValue, timestamp, 3600);
            if (swapped === 1) {
                return { status: "acquired" };
            }
        }
    }

    return { status: "skipped", reason: "already_processing" };
}
```

### Why Do We Need This?

If the worker's DB claim logic (`UPDATE notifications SET status='processing'`) prevents two workers from grabbing the same job, why do we need this Redis lock?

**The Retry Race Condition:**
1. Worker A claims the job, starts processing.
2. Worker A calls the provider. The provider is slow.
3. BullMQ's lock on the job expires, or Worker A's process stalls.
4. BullMQ considers the job failed/stalled and gives it to Worker B (a retry).
5. Worker B claims the job in the DB (`isRetry=true` allows it to claim a `processing` job).
6. Worker B calls the provider.
7. Worker A finishes and calls the provider.

The Redis lock prevents step 6/7 from executing concurrently. If Worker A holds the lock (value is `<timestamp>`), Worker B will see `already_processing` and back off, throwing an error to trigger another retry later.

---

## 3. Resend Implementation

```typescript
// src/providers/resend-email.provider.ts
async send(request: EmailSendRequest): Promise<void> {
    try {
        const response = await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: {
                "Authorization": `Bearer ${this.apiKey}`,
                "Content-Type": "application/json",
                // Pass idempotency key to Resend
                "Idempotency-Key": request.idempotencyKey,
            },
            body: JSON.stringify({ ... })
        });
        
        // Error classification logic...
    }
}
```

### Resend's Native Idempotency

We pass the `Idempotency-Key` header to Resend. Resend maintains its own idempotency log. If we accidentally send the exact same payload with the exact same key to Resend within 24 hours, Resend will recognize the duplicate, skip sending the email, and return a 200 OK with the original ID.

This is the ultimate defense against duplicate emails. The Redis lock protects us internally, but if Redis is flushed and we lose our lock state, Resend's idempotency saves us. **Note: The `SimulatedEmailProvider` (used by default) does NOT provide this external guarantee.**
