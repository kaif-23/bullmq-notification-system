# Environment Configuration

> All environment variables used by the system, what they control, and when they are required.

---

## Variable Reference

### Database (PostgreSQL)

| Variable | Required | Default | Description |
|----------|---------|---------|-------------|
| `DB_HOST` | Yes | `localhost` | PostgreSQL host |
| `DB_PORT` | Yes | `5432` | PostgreSQL port |
| `DB_USER` | Yes | `postgres` | PostgreSQL username |
| `DB_PASSWORD` | Yes | (none) | PostgreSQL password |
| `DB_NAME` | Yes | (none) | Database name (must exist before starting) |

In production (`NODE_ENV=production`), all five PostgreSQL settings are
required. `DB_HOST` must not be localhost, `DB_USER` must not be `postgres`,
`DB_PASSWORD` must not be `postgres`, and `DB_NAME` must not be the default
`notification_db`. Ports must be valid TCP ports. Development and test
environments retain the existing localhost/default-compatible behavior.

**File**: `src/config/database.ts`, `src/config/runtime-environment.ts`

### Redis

| Variable | Required | Default | Description |
|----------|---------|---------|-------------|
| `REDIS_HOST` | Yes | `localhost` | Redis host |
| `REDIS_PORT` | Yes | `6379` | Redis port |
| `REDIS_DB` | No | `0` (default) | Redis logical database number |

> **Note**: There is no Redis password or TLS configuration (**known gap**).

In production (`NODE_ENV=production`), `REDIS_HOST` and `REDIS_PORT` are
required, and `REDIS_HOST` must not be localhost. The Redis logical database
remains optional and defaults as before.

**File**: `src/config/redis.ts`, `src/config/redis-client.ts`, `src/config/runtime-environment.ts`

### Email Provider

| Variable | Required | Default | Description |
|----------|---------|---------|-------------|
| `EMAIL_PROVIDER` | No | `simulated` | Delivery mode: `simulated` or `resend` |
| `RESEND_API_KEY` | For Resend only | (none) | Resend API key (starts with `re_`) |
| `EMAIL_FROM` | For Resend only | (none) | Sender email address (must be verified in Resend) |
| `EMAIL_PROVIDER_TIMEOUT_MS` | No | `3000` | HTTP request timeout for Resend API calls |

**File**: `src/config/email-provider.ts → loadEmailProviderConfig()`

> **Note**: `simulated` is the default and does not send real emails or require Resend credentials. Set `EMAIL_PROVIDER=resend` for actual delivery; then `RESEND_API_KEY` and `EMAIL_FROM` are required. Unsupported values fail safely during worker startup.

### API Security

| Variable | Required | Default | Description |
|----------|---------|---------|-------------|
| `INTERNAL_API_KEY` | Yes | (none) | Pre-shared key for `/internal/*` endpoints |
| `PORT` | No | `3000` | HTTP server port |

> If `INTERNAL_API_KEY` is not set, all `/internal/*` endpoints return 503 with `{ "message": "Internal API is not configured" }`.

**File**: `src/middleware/internal-auth.middleware.ts`

---

## Test-Specific Variables

Used only when running `npm test`. Must be in `.env.test` (copied from `.env.test.example`).

| Variable | Required | Description |
|----------|---------|-------------|
| `TEST_DB_HOST` | Yes | PostgreSQL host for test database |
| `TEST_DB_PORT` | Yes | PostgreSQL port for test database |
| `TEST_DB_USER` | Yes | PostgreSQL username for test database |
| `TEST_DB_PASSWORD` | Yes | PostgreSQL password for test database |
| `TEST_DB_NAME` | Yes | Test database name (MUST contain "test" or "ci") |
| `TEST_REDIS_HOST` | Yes | Redis host for test Redis |
| `TEST_REDIS_PORT` | Yes | Redis port for test Redis |
| `TEST_REDIS_DB` | Yes | Redis logical DB number (MUST be > 0) |

**Validation rules**:
- `TEST_DB_NAME` must contain "test" or "ci" (prevents accidental data loss)
- `TEST_REDIS_DB` must be an integer greater than 0
- `TEST_DB_NAME` must NOT equal `DB_NAME`

**File**: `tests/setup/environment.ts`

---

## Which Variables Each Process Uses

| Variable | API Server | Worker | Relay | Queue Events |
|----------|-----------|--------|-------|-------------|
| `DB_*` | Yes | Yes | Yes | Yes |
| `REDIS_*` | Yes (internal endpoints) | Yes | Yes | Yes |
| `EMAIL_PROVIDER` | No | Yes | No | No |
| `RESEND_API_KEY` | No | Yes | No | No |
| `EMAIL_FROM` | No | Yes | No | No |
| `EMAIL_PROVIDER_TIMEOUT_MS` | No | Yes | No | No |
| `INTERNAL_API_KEY` | Yes | No | No | No |
| `PORT` | Yes | No | No | No |

---

## Environment File Loading

All processes load environment variables from a `.env` file (if it exists) using `dotenv`:

```typescript
// Implicitly loaded on first import of any config module
import { config } from "dotenv";
config();  // loads .env from process.cwd()
```

**File**: Each `src/config/*.ts` file calls `config()` at module load time.

In production, environment variables should be set directly in the process environment (not via `.env`). The `.env` file is for local development convenience only.

---

## `.env.example` Reference

```env
# Production email provider configuration
EMAIL_PROVIDER=resend
RESEND_API_KEY=re_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
EMAIL_FROM=notifications@example.com
EMAIL_PROVIDER_TIMEOUT_MS=3000
```

The `.env.example` includes safe placeholders for the production database,
Redis, API, and email-provider settings. Replace placeholders with deployment
secrets; do not use the example values in production.

---

## Security Notes

- Never commit `.env` to version control (it's in `.gitignore`)
- `INTERNAL_API_KEY` should be a long, random string (at least 32 characters)
- `RESEND_API_KEY` has send permissions — protect it as a secret
- Redis has no authentication configured — assume it's running in a trusted network
