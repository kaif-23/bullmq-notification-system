# Phase 10 — Load Testing Notification Creation

This phase implements end-to-end load testing and throughput benchmarking for the primary write path of the BullMQ notification system using [Autocannon](https://github.com/mcollina/autocannon).

---

## 1. Objective & Benchmark Scope

Unlike simple read or ping benchmarks (such as `GET /ready`), this benchmark exercises the **actual, full transactional write path**:

```mermaid
flowchart TD
    Client[Autocannon Client] -->|POST /api/v1/notifications/email\n(Unique Idempotency-Key)| API[Express API Server]
    API -->|1. Validate schema & email format| V[Request Validation]
    V -->|2. Compute SHA-256 fingerprint| FP[Fingerprint Generator]
    FP -->|3. Acquire DB Client from pg.Pool| Pool[(Connection Pool)]
    Pool -->|4. BEGIN Transaction| PG[(PostgreSQL)]
    PG -->|5. INSERT INTO notifications\nstatus: pending| N[notifications]
    N -->|6. INSERT INTO notification_outbox\nstatus: pending| O[notification_outbox]
    O -->|7. COMMIT Transaction| PG
    PG -->|8. Release Client to Pool| Pool
    API -->|9. HTTP 201 Created\n{ notificationId, status }| Client
```

### Key Principles

1. **Production Contract Integrity**: Uses the exact existing schema (`email`, `type`, `data`). No fields are modified or invented.
2. **Globally Unique Idempotency Keys**: Generates `crypto.randomUUID()` with a run-specific prefix (`loadtest-<runId>-<UUID>`) for **every** request. This guarantees that all benchmark requests execute full database writes rather than hitting in-memory deduplication.
3. **Strict Validation & Failure Reporting**: The benchmark fails with exit code `1` if any socket drops, any request times out, or any unexpected HTTP status code (non-`201`) is returned.

---

## 2. Benchmark Script Configuration

The benchmark script lives at [`scripts/load-test-notifications.ts`](file:///c:/Users/KAIF%20ALI/Desktop/bullmq-notification-system/scripts/load-test-notifications.ts).

### Execution Options

| Flag | Positional | Environment Variable | Default | Description |
|---|---|---|---|---|
| `-c, --connections` | Arg 1 | `CONNECTIONS` or `LOAD_TEST_CONNECTIONS` | `10` | Number of concurrent HTTP connections |
| `-d, --duration` | Arg 2 | `DURATION` or `LOAD_TEST_DURATION` | `10` | Test duration in seconds |
| `-u, --url` | Arg 3 | `API_URL` or `TARGET_URL` | `http://localhost:3000` | Base target URL |
| `-h, --help` | — | — | — | Print usage information |

---

## 3. Running the Benchmark (PowerShell)

### Quick Help
```powershell
npm run load:test:notifications -- --help
```

### Recommended Starting Run (10 connections, 10 seconds)
```powershell
npm run load:test:notifications
```

### Scaling Concurrency (25, 50, 100 connections)

> **PowerShell / npm tip**: In npm on Windows, short flags like `-c` and `-d` can be intercepted by npm's own CLI parser. Use **positional numbers** or **full-word flags** (`--connections` / `--duration`) when running through `npm run`:

```powershell
# Method 1 (Positional - Recommended for PowerShell): <connections> <duration>
npm run load:test:notifications -- 25 10
npm run load:test:notifications -- 50 10
npm run load:test:notifications -- 100 15

# Method 2 (Full-word flags):
npm run load:test:notifications -- --connections=25 --duration=10
npm run load:test:notifications -- --connections=50 --duration=10

# Method 3 (Direct tsx execution with short flags):
npx tsx scripts/load-test-notifications.ts -c 25 -d 10
npx tsx scripts/load-test-notifications.ts -c 50 -d 10
```

### Specifying Target URL
```powershell
npm run load:test:notifications -- --connections=10 --duration=10 --url=http://localhost:3000
# Or positional:
npm run load:test:notifications -- 10 10 http://localhost:3000
```

---

## 4. Interpreting Results

The benchmark outputs structured performance tables:

### 1. Throughput (Requests / Second)
- **What it measures**: The sustained write ingestion throughput of the API.
- **Under the hood**: Each request acquires a PostgreSQL connection from the pool, opens a transaction, performs two `INSERT` queries (one into `notifications`, one into `notification_outbox`), commits, and releases the connection back to the pool.
- **RPS vs. In-memory Routing**: Because this benchmark does synchronous disk-persisted writes, RPS reflects database transaction latency and connection pool availability.

### 2. Latency Distribution
- **`p50` (Median)**: The time it takes for 50% of requests to complete their roundtrip and database commit.
- **`p95` & `p99` (Tail Latency)**: Latency experienced by the slowest 5% and 1% of requests. Elevated tail latency indicates:
  - PostgreSQL connection pool saturation (`max: 10` by default in `src/config/database.ts`).
  - Thread scheduling delays in the Node.js event loop or Docker virtualization overhead.

### 3. HTTP Status Codes
- **`201 Created`**: Required for 100% of newly submitted notifications.
- **`200 OK`**: Only returned if an `Idempotency-Key` was reused with identical payload. In this benchmark, `200` should be `0` because every key is globally unique.
- **`4xx Client Errors`**: Indicates schema or header validation issues (e.g., whitespace in idempotency key, invalid email format, disallowed keys).
- **`5xx Server Errors`**: Indicates unhandled database errors, deadlocks, connection drops, or pool exhaustions. Any occurrence fails the benchmark.

### 4. Connection Health
- **Errors**: Network socket errors or ECONNRESET.
- **Timeouts**: Requests that did not receive a response within 10 seconds.

---

## 5. Safe Cleanup of Test Data

Every benchmark run attaches a distinct prefix to its generated notifications:
- Prefix format: `loadtest-<runId>-<UUID>`
- Example: `loadtest-89c42318-3ebd831e-12b4-463f-953f-b1b28d026d0f`

Because of the foreign key constraint (`notification_outbox.notification_id REFERENCES notifications(id)`), outbox records must be deleted before notification records.

### Cleanup all test data from a single specific run
*(The run ID is displayed in the benchmark console output)*

```powershell
docker compose exec postgres psql -U notification_app -d notification_production -c "
DELETE FROM notification_outbox WHERE notification_id IN (
    SELECT id FROM notifications WHERE idempotency_key LIKE 'loadtest-<RUN_ID>-%'
);
DELETE FROM notifications WHERE idempotency_key LIKE 'loadtest-<RUN_ID>-%';
"
```

### Cleanup all test data across all test runs
```powershell
docker compose exec postgres psql -U notification_app -d notification_production -c "
DELETE FROM notification_outbox WHERE notification_id IN (
    SELECT id FROM notifications WHERE idempotency_key LIKE 'loadtest-%'
);
DELETE FROM notifications WHERE idempotency_key LIKE 'loadtest-%';
"
```

### Verify database state after cleanup
```powershell
docker compose exec postgres psql -U notification_app -d notification_production -c "
SELECT count(*) AS remaining_loadtest_rows FROM notifications WHERE idempotency_key LIKE 'loadtest-%';
"
```

---

## 6. System Behavior Under Load & Limitations

1. **Ingestion Throughput vs. Queue Drain Rate**:
   - The API server writes to `notifications` and `notification_outbox` immediately.
   - The **relay** service polls `notification_outbox` periodically (every 5s) and pushes jobs to BullMQ.
   - The **worker** service consumes jobs from BullMQ and delivers them to the email provider.
   - Under heavy load, the outbox table acts as a shock absorber. Ingestion throughput is independent of provider delivery latency.
2. **PostgreSQL Connection Pool Limit**:
   - The application database pool configuration is set to `max: 10` connections.
   - When running with concurrency >= 25, requests queue up waiting for an available database client in the pool. This is expected and intentionally bounds database load.
3. **Localhost & Windows Virtualization**:
   - Running Autocannon on the host OS against Docker containers introduces WSL2 / Hyper-V bridge network latency.
   - Production cloud deployments with dedicated database instances and connection poolers (e.g., PgBouncer) will exhibit significantly lower tail latencies.
