# Local Development

> How to set up and run the system locally.

---

## Prerequisites

- **Node.js** 20+
- **PostgreSQL** 14+ running locally
- **Redis** 7+ running locally
- `npm` (comes with Node.js)

---

## Step 1: Install Dependencies

```bash
cd bullmq-notification-system
npm install
```

---

## Step 2: Set Up PostgreSQL

### Create the database

```bash
psql -U postgres
CREATE DATABASE notification_dev;
\q
```

### Apply the schema

The migration chain now creates the complete schema from an empty database. The initial migration creates `schema_migrations`, `notifications`, and `notification_outbox`; migrations `001` through `003` then add the claimed timestamp, request fingerprint, indexes, and status constraint.

Run the complete migration chain:

```bash
npm run migrate
```

The migration runner uses a PostgreSQL advisory lock named
`bullmq-notification-system:migrations`. The lock covers migration discovery,
checksum validation, and application. If two migration processes start at the
same time, one waits for the other to finish and then re-checks
`schema_migrations`. Each migration remains transactional, and a failed
migration is rolled back rather than recorded as applied.

The migration entrypoint closes its PostgreSQL pool on both success and
failure. Migration checksums are enforced: unchanged applied files are skipped
and changed applied files are rejected. Do not edit an applied migration; add
a new numbered migration instead.

---

## Step 3: Configure Environment

Create a `.env` file in the project root:

```bash
# PostgreSQL connection
DB_HOST=localhost
DB_PORT=5432
DB_USER=postgres
DB_PASSWORD=your-password
DB_NAME=notification_dev

# Redis connection
REDIS_HOST=localhost
REDIS_PORT=6379
# REDIS_DB=0  (optional, default 0)

# Internal API
INTERNAL_API_KEY=dev-internal-key-change-me

# Email provider (simulated by default; does not send real emails)
EMAIL_PROVIDER=simulated
EMAIL_PROVIDER_TIMEOUT_MS=3000

# Application
PORT=3000
```

---

## Step 4: Start All Four Processes

Open four terminal windows:

```bash
# Terminal 1 — API server
npm run dev

# Terminal 2 — Email worker (uses ResendEmailProvider)
npm run worker

# Terminal 3 — Outbox relay
npm run relay

# Terminal 4 — Queue events + reconciliation
npm run events
```

---

## Step 5: Verify

```bash
# Health check
curl http://localhost:3000/health

# Readiness check (tests DB connection)
curl http://localhost:3000/readiness

# Send a test notification
curl -X POST http://localhost:3000/api/v1/notifications/email \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: test-001" \
  -d '{"email":"you@example.com","type":"test","data":{"key":"value"}}'

# Check queue status
curl http://localhost:3000/internal/queue-stats \
  -H "X-Internal-Api-Key: dev-internal-key-change-me"

# Check outbox status
curl http://localhost:3000/internal/outbox-stats \
  -H "X-Internal-Api-Key: dev-internal-key-change-me"
```

---

## Running Tests

Tests require a **separate** database and Redis logical database.

### Step 1: Create the test database

```bash
psql -U postgres
CREATE DATABASE notification_test;
\q
```

Run `npm run migrate` with the test database environment variables before running the tests. The `000_initial_schema.sql` migration creates the base tables, and migrations `001` through `003` complete the schema.

### Step 2: Create `.env.test`

Copy from the example:

```bash
cp .env.test.example .env.test
```

Edit `.env.test`:

```env
NODE_ENV=test

TEST_DB_HOST=localhost
TEST_DB_PORT=5432
TEST_DB_USER=postgres
TEST_DB_PASSWORD=your-password
TEST_DB_NAME=notification_test

TEST_REDIS_HOST=localhost
TEST_REDIS_PORT=6379
TEST_REDIS_DB=15
```

### Step 3: Run tests

```bash
npm test
```

Tests run sequentially (not in parallel). Each test cleans DB + queues before running.

> **Warning**: `TEST_DB_NAME` must contain "test" or "ci" to prevent accidental deletion of production data.

---

## npm Scripts Reference

| Script | Command | Purpose |
|--------|---------|---------|
| `npm run dev` | `ts-node src/server.ts` | Start API server (dev mode with ts-node) |
| `npm run worker` | `tsx watch src/workers/run-email-worker.ts` | Start email worker (Resend provider) |
| `npm run relay` | `tsx watch src/workers/run-outbox-relay.ts` | Start outbox relay |
| `npm run events` | `tsx watch src/events/run-email-events.ts` | Start queue events + reconciliation |
| `npm run migrate` | `tsx src/db/run-migrations.ts` | Run pending database migrations |
| `npm start` | `node dist/server.js` | Start the compiled API process |
| `npm run start:worker` | `node dist/workers/run-email-worker.js` | Start the compiled email worker |
| `npm run start:relay` | `node dist/workers/run-outbox-relay.js` | Start the compiled outbox relay |
| `npm run start:events` | `node dist/events/run-email-events.js` | Start the compiled queue events process |
| `npm run migrate:production` | `node dist/db/run-migrations.js` | Run migrations from the compiled package |
| `npm test` | `vitest run` | Run all integration tests |
| `npm run build` | `tsc` | Compile TypeScript to `dist/` |

---

## Stopping Processes

All processes handle `SIGTERM` and `SIGINT` (Ctrl+C) gracefully. They:
1. Stop accepting new work
2. Wait for in-flight work to complete
3. Close database and Redis connections
4. Exit with code 0

---

## Common Setup Issues

| Problem | Solution |
|---------|---------|
| `Missing TEST_DB_NAME` | Copy `.env.test.example` to `.env.test` and fill in values |
| `TEST_DB_NAME must contain 'test' or 'ci'` | Rename your test database to include "test" |
| `Connection refused` (PostgreSQL) | Check PostgreSQL is running and credentials are correct |
| `ECONNREFUSED 127.0.0.1:6379` (Redis) | Start Redis: `redis-server` |
| `Migration {name} has changed` | Never edit an applied migration file; add a new one |
| `email_worker_started` but emails not sent | Check `RESEND_API_KEY` env var |
| Worker sends with simulated provider | Set `EMAIL_PROVIDER=resend` and provide `RESEND_API_KEY` plus `EMAIL_FROM` for real delivery |
