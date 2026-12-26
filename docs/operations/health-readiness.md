# Health and Readiness Probes

> How orchestrators (like Kubernetes) determine if the application is healthy and ready to receive traffic.

---

## 1. The Probes

The API server exposes two unauthenticated endpoints for health checking:

```
GET /health
GET /readiness
```

---

## 2. Liveness (`/health`)

**Purpose**: Determine if the process is running and the event loop is responsive.

**Behavior**:
- Returns `200 OK` immediately.
- Does not check any external dependencies (PostgreSQL, Redis).

**Response**:
```json
{
  "status": "ok",
  "timestamp": "2024-01-15T10:30:00.000Z"
}
```

**Kubernetes Usage**:
Used for the `livenessProbe`. If this endpoint stops responding or times out, the container is completely frozen and should be restarted (killed and recreated).

---

## 3. Readiness (`/readiness`)

**Purpose**: Determine if the application is currently able to handle traffic.

**Behavior**:
- Checks connectivity to critical dependencies (PostgreSQL).
- Executes `SELECT 1` against the database pool.
- If the query succeeds, returns `200 OK`.
- If the query fails, returns `503 Service Unavailable`.

**Response (Success)**:
```json
{
  "status": "ready",
  "timestamp": "2024-01-15T10:30:00.000Z"
}
```

**Response (Failure)**:
```json
{
  "status": "not_ready",
  "timestamp": "2024-01-15T10:30:00.000Z"
}
```

**Kubernetes Usage**:
Used for the `readinessProbe`. If this endpoint returns 503, the container is removed from the service load balancer (stops receiving traffic) but is NOT restarted. Once the dependency (e.g., PostgreSQL) recovers, the endpoint will return 200 again and traffic will resume.

---

## 4. Known Gaps

1. **Redis Readiness**: The `/readiness` endpoint currently only checks PostgreSQL. It does not check Redis because the core API (`POST /api/v1/notifications/email`) does not require Redis to function (it writes to the outbox). However, if Redis is down, the `/internal` endpoints will fail.
2. **Worker/Relay Probes**: The `worker`, `relay`, and `events` processes do not run an HTTP server and therefore have no `/health` or `/readiness` probes. In a containerized environment, they would need a mechanism (like touching a file or running a lightweight HTTP server) to report their liveness.
