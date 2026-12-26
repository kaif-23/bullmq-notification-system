# Runtime Processes

> Detailed description of each of the four independent processes that make up the system.

---

## Process 1 — API Server

**npm script**: `npm run dev` (development) / `npm start` (compiled)
**Entrypoint**: `src/server.ts` → `src/app.ts`
**Connects to**: PostgreSQL only

### Startup
1. Loads `dotenv`
2. Verifies PostgreSQL connectivity with `SELECT NOW()`
3. Starts Express on `PORT` (default 3000)

### Routes
```
GET  /health                          → always 200
GET  /readiness                       → PostgreSQL SELECT 1
POST /api/v1/notifications/email      → createEmailNotification
GET  /api/v1/notifications/:id        → getNotificationStatus
GET  /internal/queue-stats            → [auth] getQueueStats
GET  /internal/queue-jobs             → [auth] getQueueJobs
GET  /internal/outbox-stats           → [auth] getOutboxStats
GET  /internal/metrics                → [auth] getMetrics
GET  /internal/dlq                    → [auth] listDlqJobs
GET  /internal/dlq/:jobId             → [auth] getDlqJob
POST /internal/dlq/:jobId/retry       → [auth] retryDlqJob
```

### Middleware chain
```
express.json({ limit: "32kb" })
requestIdMiddleware          → assigns/validates X-Request-Id
[routes that need internal auth]: internalAuthMiddleware
notFoundMiddleware           → 404 catch-all
errorMiddleware              → global error handler
```

### Shutdown
```
SIGTERM/SIGINT
  → httpServer.close()      (stop accepting connections)
  → db.end()                (drain PostgreSQL pool)
  → process.exit(0)
```

### Does NOT connect to
- Redis (never writes to BullMQ directly)
- BullMQ email queue directly for publishing

> **Exception**: The internal `/internal/queue-*` and `/internal/dlq/*` endpoints DO read from BullMQ/Redis queues (read-only inspection + DLQ replay). The API does not publish jobs to the `email` queue.

---

## Process 2 — Email Worker

**npm script**: `npm run worker`
**Entrypoint**: `src/workers/run-email-worker.ts`
**Connects to**: Redis/BullMQ (for job consumption), PostgreSQL (for notification state), Redis client (for idempotency)

### Startup
1. Creates `ResendEmailProvider` with loaded config
2. Creates BullMQ `Worker` on `email` queue
3. Calls `createEmailWorker(new ResendEmailProvider())`
4. Logs `email_worker_started`

### Configuration
```typescript
{
  connection: redisConnection,   // host, port, optional db
  concurrency: 2,                // 2 jobs processed simultaneously
  limiter: { max: 2, duration: 1000 }  // 2 jobs/sec global rate limit
}
```

### Per-job processing (`email.processor.ts`)
1. Log `email_job_started`
2. `claimNotification(notificationId, isRetry)` — conditional DB UPDATE
3. `incrementNotificationAttempts(notificationId)`
4. `provider.send({ to, idempotencyKey })` — call email provider
5. On success: `markNotificationSent()` + `incrementCounter("notifications_sent_total")`
6. On failure: classify error, conditionally set `UnrecoverableError`, throw

### Shutdown
```
SIGTERM/SIGINT
  → worker.close()           (waits for active jobs to complete)
  → redisClient.quit()
  → db.end()
  → process.exit(0)
```

---

## Process 3 — Outbox Relay

**npm script**: `npm run relay`
**Entrypoint**: `src/workers/run-outbox-relay.ts`
**Connects to**: PostgreSQL (outbox table), Redis/BullMQ (`email` queue)

### Startup
1. Registers SIGTERM/SIGINT handlers
2. Calls `startRelay()`

### Main loop (`outbox.relay.ts`)
```
while (running):
  runRelayOnce()
    claimPendingOutboxEvents()  ← BEGIN; SELECT FOR UPDATE SKIP LOCKED LIMIT 10; COMMIT
    for each event:
      emailQueue.add(event, { jobId: `outbox-${event.id}`, attempts: 3 })
      markOutboxPublished(event.id)
    recoverStuckOutboxEvents()  ← reset publishing rows stuck > 5 min
  wait 5000ms
  repeat
```

### Shutdown
```
SIGTERM/SIGINT
  running = false
  clearTimeout(timer)
  await currentCycle           (wait for in-progress cycle to finish)
  emailQueue.close()
  db.end()
  process.exit(0)
```

### Key guarantees
- `FOR UPDATE SKIP LOCKED` prevents parallel relay instances from claiming the same events
- Deterministic `jobId = outbox-{id}` prevents duplicate BullMQ jobs if relay retries
- `recoverStuckOutboxEvents()` resets events where the relay crashed mid-cycle

---

## Process 4 — Queue Events Listener

**npm script**: `npm run events`
**Entrypoint**: `src/events/run-email-events.ts`
**Connects to**: Redis/BullMQ (events + queues), PostgreSQL (notification status updates)

### Startup
1. Creates `QueueEvents` listener on `email` queue
2. Sets up reconciliation timer: `setInterval(reconcileExhaustedJobs, 30_000)`
3. Registers `completed` and `failed` event handlers
4. Logs `email_queue_events_started`

### Event handlers (`email.events.ts`)
```
on("completed", { jobId }):
  Job.fromId(emailQueue, jobId)
  logInfo("email_job_event_completed")

on("failed", { jobId, failedReason }):
  processFailedJob(jobId, failedReason)
    Job.fromId(emailQueue, jobId)
    if more retries remain: log retry_pending, return
    else: ensureDlqEntry(job, failedReason)
      markNotificationFailed(notificationId)
      deadLetterEmailQueue.add(jobId="dlq-{originalJobId}")
```

### Reconciliation
Every 30 seconds:
```
reconcileExhaustedJobs()
  emailQueue.getJobs(["failed"], 0, 100)
  for each job where attemptsMade >= maxAttempts OR permanentFailure:
    processFailedJob(job.id, failedReason)
```

### Shutdown
```
SIGTERM/SIGINT
  clearInterval(reconciliationTimer)
  emailQueueEvents.close()
  emailQueue.close()
  deadLetterEmailQueue.close()
  db.end()
  process.exit(0)
```

---

## Process Isolation

| Resource | API | Worker | Relay | QueueEvents |
|----------|-----|--------|-------|-------------|
| PostgreSQL pool | Yes | Yes | Yes | Yes |
| BullMQ `email` queue | Read-only* | Consumer | Producer | Listener + Read |
| BullMQ `dead-letter-email` | Read + Write | No | No | Producer |
| Redis client (ioredis) | No | Yes (idempotency) | No | No |
| Redis connection (BullMQ) | Yes* | Yes | Yes | Yes |

\* The API reads BullMQ queues for `/internal` endpoints only.

---

## Starting All Processes (Development)

```bash
# Terminal 1
npm run dev       # API server on port 3000

# Terminal 2
npm run worker    # Email worker (uses ResendEmailProvider)

# Terminal 3
npm run relay     # Outbox relay (polls every 5s)

# Terminal 4
npm run events    # Queue events listener + reconciliation
```

> All four processes must be running for the full system to work. The API alone can accept requests and store them in the outbox, but they won't be processed until the relay and worker are running.
