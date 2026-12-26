# Phase 8A Deployment Readiness Audit

Status: AUDITED; Phase 8A.2 and Phase 8A.3 migration packaging/compiled-command work are complete. Docker and CI/CD implementation must wait for the remaining blockers below.

## Scope

This read-only audit reviewed the package manifest and lockfile, TypeScript configuration, source code, migrations, tests and test setup, environment configuration, repository ignore rules, README and operational documentation, API and background-process entrypoints, providers, health/readiness behavior, shutdown paths, logging, metrics, and runtime dependencies.

No application code, Docker files, CI/CD files, deployment configuration, or architecture were changed.

## Deployment Readiness Summary

The TypeScript source compiles successfully with `npm run build`. The application has useful foundations: transactional notification and outbox writes, migration checksums, row-locking for relay claims, deterministic BullMQ job IDs, retry classification, structured JSON logging, and graceful-close paths.

The repository is not ready for containerization or CI/CD. Before this stage, a clean PostgreSQL database could not be initialized from the committed migrations. Phase 8A.1 adds the canonical initial schema migration; the production start command still requires a development dependency, the worker always requires Resend configuration, and integration tests require manually provisioned infrastructure.

## Blockers

### Finding 1: The migration set could not initialize an empty database

Classification: RESOLVED in Phase 8A.1

Evidence:

- `migrations/001_add_outbox_claimed_at.sql` alters `notification_outbox`.
- `migrations/002_add_notification_request_fingerprint.sql` alters `notifications`.
- `migrations/000_initial_schema.sql` now creates the base tables.
- `docs/operations/local-development.md` requires manual base-schema SQL before `npm run migrate`.
- `docs/architecture/data-model.md` explicitly records that there is no base-schema migration.

Why it matters for Docker/CI/CD:

A new PostgreSQL service in Docker or CI can now receive the complete schema through the migration chain, subject to live validation against PostgreSQL.

Smallest recommended change:

The initial base-schema migration was added before the existing numbered migrations. It creates `schema_migrations`, `notifications`, and `notification_outbox` with the pre-001/002/003 columns, constraints, defaults, and relationship. Later migrations continue to add their historical changes.

Must be fixed before Docker: RESOLVED for this finding.
Can wait until later: Live PostgreSQL validation remains pending.

### Finding 2: The production start command uses a development dependency

Classification: BLOCKER

Evidence:

- `package.json` defines `start` as `tsx dist/server.js`.
- `tsx` is listed under `devDependencies`.
- `npm ls tsx --omit=dev` returns an empty production dependency tree.

Why it matters for Docker/CI/CD:

An image installed with `npm ci --omit=dev` cannot execute `npm start`.

Smallest recommended change:

Run compiled JavaScript directly with `node dist/server.js`. Add equivalent compiled commands for the worker, relay, events process, and migration runner.

Must be fixed before Docker: YES.
Can wait until later: NO.

### Finding 3: The worker always constructs the Resend provider

Classification: RESOLVED in Phase 8A.4

Evidence:

- `src/workers/run-email-worker.ts` now constructs its provider through the typed provider-selection factory.
- `EMAIL_PROVIDER=simulated` is the default and does not require Resend credentials.
- `EMAIL_PROVIDER=resend` requires `RESEND_API_KEY` and `EMAIL_FROM`.

Why it matters for Docker/CI/CD:

A local or CI worker should not require real Resend credentials when it is configured for simulated delivery.

Smallest recommended change:

Implemented in Phase 8A.4 through `src/providers/email-provider.factory.ts`. Unsupported provider values and missing Resend configuration fail safely during worker startup.

Must be fixed before Docker: RESOLVED.

### Finding 4: Integration tests are not self-provisioning

Classification: BLOCKER

Evidence:

- `tests/setup/environment.ts` requires explicit `TEST_*` settings.
- `tests/setup/lifecycle.ts` connects to PostgreSQL and Redis before tests.
- `tests/setup/database.ts` assumes the base tables already exist.
- Running `npm test` in the audit environment failed with PostgreSQL `ECONNREFUSED`; 87 tests were skipped during setup.

Why it matters for Docker/CI/CD:

CI cannot run reproducibly without provisioning PostgreSQL, Redis, a test database, and the complete schema first.

Smallest recommended change:

Provision PostgreSQL and Redis in CI, create a dedicated test database, run the complete migration chain, then run the integration suite.

Must be fixed before Docker: YES for CI readiness.
Can wait until later: NO.

### Finding 5: Migration failure cleanup is incomplete

Classification: RESOLVED in Phase 8A.2

Evidence:

- `src/db/run-migrations.ts` sets `process.exitCode = 1` on failure.
- The database pool is now closed in a `finally` block on both success and failure.

Why it matters for Docker/CI/CD:

A failed migration job may retain database resources or fail to terminate cleanly, obscuring the real deployment failure.

Implementation:

`src/db/run-migrations.ts` preserves the safe error log and nonzero exit code, then closes the pool in `finally`. Pool-close failures are logged and also produce a nonzero exit code.

Must be fixed before Docker: RESOLVED.

## Important Issues

### Finding 6: Migrations depend on the process working directory

Classification: RESOLVED in Phase 8A.3

The compiled migration runner now resolves its default migration directory relative to the compiled module. The build copies `migrations/` into `dist/migrations`, so the compiled runtime does not depend on `process.cwd()`. `MIGRATIONS_DIR` remains available as an explicit override.

A runtime image must copy `migrations/` and use a stable working directory, or the migration runner must resolve a packaged migration path.

Exact files: `src/db/migrate.ts`, `tsconfig.json`.

Must be fixed before Docker: RESOLVED.

### Finding 7: Migration execution has no concurrency lock

Classification: RESOLVED in Phase 8A.2

`src/db/migrate.ts` now acquires a PostgreSQL advisory lock before migration discovery, checksum validation, and application. The session-level lock is held across the existing per-migration transactions and released in `finally`.

When two deployment processes start together, one waits for the lock. After the first commits or rolls back, the second re-checks `schema_migrations` and skips already-applied migrations. No Redis lock or lock table is used.

Must be fixed before Docker: RESOLVED.

### Finding 8: Production database and Redis settings silently default to localhost

Classification: RESOLVED in Phase 8A.5

When `NODE_ENV=production`, `src/config/runtime-environment.ts` now requires explicit PostgreSQL and Redis connection settings and rejects local hosts, default PostgreSQL credentials, the default database name, and invalid ports before connection objects are created. Local and test environments retain their existing defaults.

This can cause late failures or unintended connections when container environment variables are missing. Production configuration should fail fast on missing `DB_*` and `REDIS_*` values.

Must be fixed before Docker: RESOLVED.

### Finding 9: `.env.example` is incomplete

Classification: RESOLVED in Phase 8A.5

`.env.example` now documents safe placeholders for `NODE_ENV`, `DB_*`, `REDIS_*`, `INTERNAL_API_KEY`, `PORT`, and email-provider settings.

Complete the example with safe placeholders and per-process requirements.

Must be fixed before Docker: RESOLVED.

### Finding 10: Readiness endpoint naming does not match documentation

Classification: IMPORTANT

`src/routes/health.routes.ts` exposes `/ready`. Documentation and curl examples use `/readiness`.

A deployment probe copied from the documentation will receive 404. Standardize the endpoint before writing Docker health checks or CI smoke tests.

Must be fixed before Docker: YES.
Can wait until later: No.

### Finding 11: Readiness checks PostgreSQL but not Redis

Classification: IMPORTANT

`src/controllers/health.controller.ts` checks only `SELECT 1`. Redis is required for queue operations, DLQ operations, replay, and internal queue visibility.

Define whether API readiness is intentionally PostgreSQL-only or add a Redis check for whole-system readiness.

Must be fixed before Docker: YES for whole-system readiness.
Can wait until later: Yes if separate API and worker readiness semantics are documented.

### Finding 12: Background processes have no health mechanism

Classification: IMPORTANT

The worker, relay, and QueueEvents/reconciliation processes are long-lived processes without health endpoints, heartbeats, or supervisor checks.

Container orchestration cannot distinguish a live process from a disconnected or stalled process. Add process-appropriate health checks before deploying them as independent containers.

Exact files: `src/workers/run-email-worker.ts`, `src/workers/run-outbox-relay.ts`, `src/events/run-email-events.ts`.

Must be fixed before Docker: YES for independently managed containers.
Can wait until later: No.

### Finding 13: Shutdown does not make API readiness false

Classification: IMPORTANT

`src/server.ts` closes the HTTP server on SIGTERM, but readiness remains successful because `getReadiness()` has no draining state.

A terminating container may remain eligible for traffic during shutdown. Mark the process draining before closing the listener.

Must be fixed before Docker: YES for rolling deployments.
Can wait until later: No.

### Finding 14: Redis security and persistence are undefined

Classification: IMPORTANT

`src/config/redis.ts` supports only host, port, and logical database. There is no password, TLS, persistence, or backup configuration.

Redis loss can remove BullMQ jobs, DLQ entries, and provider idempotency keys. Add secure deployment defaults and document persistence expectations.

Must be fixed before Docker: Security is required before production; persistence is required before production reliability claims.
Can wait until later: Yes for isolated local development only.

### Finding 15: Redis version is below the BullMQ recommendation

Classification: IMPORTANT

The audit test run reported Redis `5.0.14.1`, while BullMQ recommends Redis 6.2 or newer.

Pin a supported Redis version in Docker and CI before validating queue behavior.

Must be fixed before Docker: YES.
Can wait until later: No.

### Finding 16: Worker, relay, and events scripts use watch mode

Classification: RESOLVED in Phase 8A.3

`package.json` defines `worker`, `relay`, and `events` with `tsx watch`.

Watch mode remains available for development, while compiled production commands now run the emitted JavaScript with Node:

- `npm start` → `node dist/server.js`
- `npm run start:worker` → `node dist/workers/run-email-worker.js`
- `npm run start:relay` → `node dist/workers/run-outbox-relay.js`
- `npm run start:events` → `node dist/events/run-email-events.js`
- `npm run migrate:production` → `node dist/db/run-migrations.js`

Must be fixed before Docker: RESOLVED.

### Finding 17: Metrics are process-local and not exportable

Classification: IMPORTANT

`src/utils/metrics.ts` stores counters, gauges, and timings in memory. Values reset on restart and are fragmented across processes.

External metrics export can be deferred, but production alerting and long-term operational visibility are incomplete.

Must be fixed before Docker: NO for a local container phase.
Can wait until later: YES, before production operations.

## Minor Issues

### Finding 18: Documentation is stale

Classification: MINOR

`docs/operations/local-development.md` documents `ts-node`, while `package.json` uses `tsx`. Documentation also disagrees with the code on `/ready` versus `/readiness` and response timestamps.

Update the documentation after the runtime decisions are finalized.

### Finding 19: Documentation is ignored and not tracked

Classification: MINOR

`.gitignore` contains `docs/*`, and `git ls-files docs` returned no tracked documentation files.

This does not break runtime, but operational documentation will not reach a clean repository checkout.

### Finding 20: `.env.test.example` is both ignored and tracked

Classification: MINOR

`.gitignore` ignores `.env.test.example`, while the file is currently tracked. Clarify whether the template is intentionally version-controlled.

### Finding 21: Supported Node version is not enforced

Classification: MINOR

Documentation states Node 20+, but `package.json` has no `engines` field. Add an engines declaration later so local, CI, and container runtimes agree.

### Finding 22: Vitest emits a configuration warning

Classification: MINOR

The test run reports a future Vite native-loader warning for `vitest.config.ts`. It does not currently prevent compilation or test discovery.

## Things Already Correct

Classification: NO ACTION

- `npm run build` completes successfully.
- `package-lock.json` is present and aligns with the package manifest.
- Notification creation and outbox insertion use one database transaction.
- Outbox claiming uses `FOR UPDATE SKIP LOCKED`.
- Relay jobs use deterministic BullMQ job IDs.
- Stale outbox claims are recoverable.
- Provider errors distinguish retryable and permanent failures.
- Resend requests use provider idempotency keys.
- Liveness returns a minimal dependency-independent response.
- Structured logs are emitted as JSON to stdout/stderr.
- Secrets and email bodies are not intentionally logged.
- API, worker, relay, events, and migration entrypoints have shutdown handling.

## Recommended Order of Fixes

1. Standardize `/ready` versus `/readiness`.
2. Define API and background-process health semantics.
3. Make shutdown readiness-aware.
4. Pin supported PostgreSQL and Redis versions.
5. Provision PostgreSQL and Redis in CI, then run migrations and integration tests.
6. Resolve documentation and ignore-rule inconsistencies.
7. Create Docker and CI/CD configuration only after these checks pass.

## Phase 8A.2 Migration Runner Hardening

Implemented:

- Migration entrypoint pool cleanup on both success and failure.
- Nonzero process exit status after migration failure remains preserved.
- PostgreSQL advisory locking across migration discovery, checksum validation, and application.
- Existing numeric ordering, applied-migration skipping, checksum rejection, and per-migration transactions preserved.
- Concurrent PostgreSQL runner test using two pools against the same database.
- Controlled rollback test confirming failed migrations leave no schema or `schema_migrations` record and that the lock is released for a retry.
- Checksum regression test confirming unchanged files are skipped and changed applied files are rejected.

Validation:

- `npm run build`: PASS.
- `npm test`: PASS; 9 test files and 90 tests passed with PostgreSQL and Redis available.
- No Docker, Compose, CI/CD, provider, health/readiness, Redis, worker, relay, or deployment changes were made in this phase.

## Phase 8A.3 Migration Packaging and Compiled Production Commands

The first two Phase 8A.3 steps are complete:

- `src/db/migrate.ts` resolves packaged migrations relative to the compiled module rather than the process working directory.
- `postbuild` copies all migration SQL files to `dist/migrations`.
- Development watch-mode scripts remain unchanged.
- API, worker, relay, events, and migration production commands execute compiled JavaScript with `node dist/...`.

Validation:

- `npm run build`: PASS; `dist/migrations` contains migrations 000 through 003.
- `npm test`: PASS; 9 test files and 90 tests passed.

The remaining deferred area is `/ready` standardization.

## Phase 8A.5 Production Environment Validation

Implemented:

- Added production-only startup validation for PostgreSQL and Redis settings.
- Rejected localhost/default PostgreSQL connection values and invalid ports in production.
- Kept local development and test configuration compatible.
- Completed `.env.example` with safe non-production placeholders.

Validation:

- Focused runtime-environment tests cover valid production settings, missing variables, local hosts, default credentials, invalid ports, and non-production compatibility.
- Provider selection, health endpoints, Docker, and CI/CD were not changed.

## Phase 8A.4 Provider Selection

Implemented:

- Added typed `simulated`/`resend` selection through `EMAIL_PROVIDER`.
- Defaulted unset or blank provider configuration to simulated delivery.
- Kept Resend credentials lazy: `RESEND_API_KEY` and `EMAIL_FROM` are required only for Resend.
- Rejected unsupported provider values with a safe non-retryable configuration error.
- Preserved direct provider injection used by worker reliability tests.

Validation:

- Focused provider-selection tests: 5 passed.
- Full suite: 10 test files and 95 tests passed.
- No real Resend requests were made.

The remaining deferred work is `/ready` standardization.

## Phase 8A.1 Validation Results

- PostgreSQL and Redis containers were running and ports 5432 and 6379 were reachable.
- On the configured database, the first migration pass applied `000_initial_schema.sql` and confirmed 001-003 were already applied.
- The second configured-database migration pass reported all four migrations as already applied.
- A completely empty isolated database applied 000, 001, 002, and 003 successfully.
- A second run against that fresh database reported all four migrations as already applied.
- Fresh catalog inspection confirmed `schema_migrations`, `notifications`, and `notification_outbox`, including the primary keys, unique idempotency constraint, outbox foreign key, status check, and both post-migration partial indexes.
- `npm run build`: PASSED.
- `npm test` against the fresh migrated test database: PASSED; 8 test files and 87 tests passed.

## Audit Commands and Results

- `npm ls tsx --omit=dev`: confirmed `tsx` is absent from the production dependency tree.
- Git inspection: `docs/` is ignored and not tracked; `.env.test.example` is tracked despite the ignore rule.

## Uncertainty

The pre-existing configured database uses legacy `varchar` and `timestamp without time zone` column types, while the fresh canonical migration creates the documented `text` and `timestamptz` types. The new `CREATE TABLE IF NOT EXISTS` migration intentionally does not alter existing tables; no application failure was observed. No Dockerfile, Compose file, CI workflow, deployment manifest, or cloud infrastructure definition currently exists to inspect.

## Files Inspected

`package.json`, `package-lock.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore`, `.env.example`, `.env.test.example`, `README.md`; all files under `src/`, `migrations/`, and `tests/`; generated `dist/`; and documentation covering architecture, data model, runtime processes, local development, migration behavior, provider configuration, health/readiness, metrics, failure handling, and recovery.
