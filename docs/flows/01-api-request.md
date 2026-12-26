# Flow: API Request

> Deep dive into what happens from the moment an HTTP request arrives at the API server.

---

## Request Lifecycle

### 1. TCP Connection → Express

Express listens on `PORT` (default 3000). Each request is processed through the middleware chain:

```
express.json({ limit: "32kb" })
  └─ Parses JSON body
  └─ Rejects bodies > 32kb with 413

requestIdMiddleware
  └─ Reads X-Request-Id header (if supplied)
  └─ Validates: 1-128 visible ASCII chars, no spaces
  └─ If invalid: immediately returns 400 INVALID_REQUEST_ID
  └─ If absent: generates randomUUID()
  └─ Sets res.locals.requestId, X-Request-Id response header

Route: POST /api/v1/notifications/email
  └─ asyncHandler(createEmailNotification)
```

### 2. Idempotency-Key Validation

```typescript
// notification.controller.ts
const idempotencyKey = req.header("Idempotency-Key")?.trim();

if (!idempotencyKey || !/^\S+$/.test(idempotencyKey)) {
    throw new ApiError(400, "INVALID_IDEMPOTENCY_KEY", "...");
}
if (idempotencyKey.length > 255) {
    throw new ApiError(400, "INVALID_IDEMPOTENCY_KEY", "...");
}
```

### 3. Body Validation (strict allowlist)

```typescript
const body = req.body;

// Must be plain object (not array, not null, not string)
if (typeof body !== "object" || Array.isArray(body) || body === null) {
    throw new ApiError(400, "INVALID_REQUEST", "...");
}

// No unexpected keys
const allowed = new Set(["email", "type", "data"]);
const unexpected = Object.keys(body).filter((k) => !allowed.has(k));
if (unexpected.length > 0) {
    throw new ApiError(400, "INVALID_REQUEST", `Unexpected fields: ${unexpected}`);
}

// email: must match /\S+@\S+\.\S+/
// type: non-empty string, max 100 chars
// data: plain object (not array, not null)
```

### 4. Request Fingerprinting

```typescript
const fingerprint = fingerprintEmailNotification({ email, type, data });
// = SHA-256(JSON.stringify(sortKeys({ email, type, data })))
```

`sortKeys()` recursively sorts object keys alphabetically, ensuring `{ b: 1, a: 2 }` and `{ a: 2, b: 1 }` produce the same fingerprint.

### 5. Service Call

```typescript
const result = await createNotificationWithOutbox(
    idempotencyKey, email, type, data, fingerprint, requestId
);
```

Returns one of:
- `{ created: true, notification }` → 201 Created
- `{ created: false, notification }` → 200 OK (idempotent repeat)
- `{ conflict: true }` → 409 Conflict (IDEMPOTENCY_KEY_REUSED)

### 6. Response

**201 Created** (new notification):
```json
{
  "notificationId": 42,
  "status": "pending"
}
```

**200 OK** (idempotent repeat):
```json
{
  "notificationId": 42,
  "status": "pending"
}
```

**409 Conflict**:
```json
{
  "error": { "code": "IDEMPOTENCY_KEY_REUSED", "message": "..." },
  "requestId": "req-abc"
}
```

---

## GET Notification Status

```
GET /api/v1/notifications/{notificationId}
```

Response (200):
```json
{
  "notificationId": 42,
  "type": "account-verification",
  "status": "pending",
  "attempts": 0,
  "createdAt": "2024-01-15T10:00:00.000Z",
  "updatedAt": "2024-01-15T10:00:00.000Z"
}
```

Note: `email` and `idempotency_key` are intentionally NOT included in the response (privacy).

---

## Error Response Shape

All errors from the API follow:
```json
{
  "error": {
    "code": "ERROR_CODE",
    "message": "Human-readable description"
  },
  "requestId": "req-abc"
}
```

### Error codes

| Code | Status | Cause |
|------|--------|-------|
| `INVALID_REQUEST_ID` | 400 | X-Request-Id invalid |
| `INVALID_IDEMPOTENCY_KEY` | 400 | Missing, whitespace, or too long |
| `INVALID_REQUEST` | 400 | Body validation failure |
| `INVALID_JSON` | 400 | Malformed JSON body |
| `REQUEST_TOO_LARGE` | 413 | Body > 32kb |
| `IDEMPOTENCY_KEY_REUSED` | 409 | Same key, different payload |
| `NOTIFICATION_NOT_FOUND` | 404 | Unknown notificationId |
| `INTERNAL_ERROR` | 500 | Unhandled exception |

---

## Internal API Authentication

All `/internal/*` endpoints require:
```
X-Internal-Api-Key: <value>
```

The middleware (`internal-auth.middleware.ts`):
1. Reads `process.env.INTERNAL_API_KEY`
2. If not configured → 503 `Internal API is not configured`
3. If header missing or wrong → 401 `Invalid internal API credentials`
4. Validation uses `crypto.timingSafeEqual()` on SHA-256 digests (timing-safe comparison)
