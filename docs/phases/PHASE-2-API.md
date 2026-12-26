# Phase 2 API

## Public notification API

### Create an email notification

`POST /api/v1/notifications/email`

Headers:

- `Idempotency-Key`: client-generated key for safe retries
- `X-Request-Id`: optional caller correlation ID; generated when omitted
- `Content-Type: application/json`

Body:

```json
{
  "email": "recipient@example.com",
  "type": "account-verification",
  "data": {
    "orderId": "order-123"
  }
}
```

The top-level body allows only `email`, `type`, and `data`. `data` must be a JSON object and may contain notification-specific fields. JSON request bodies are limited to 32 KiB.

The response is:

```json
{
  "notificationId": 123,
  "status": "pending"
}
```

A new notification returns `201`. Repeating the same key with the same request returns the existing notification with `200`. Reusing a key with a different email, type, or data returns `409` with error code `IDEMPOTENCY_KEY_REUSED`. The request fingerprint is persisted in PostgreSQL; the existing unique idempotency-key constraint remains authoritative for concurrency.

### Get notification status

`GET /api/v1/notifications/:notificationId`

This returns the current PostgreSQL status and attempt count. Since delivery is asynchronous, clients should use this endpoint after creation to observe `pending`, `processing`, `sent`, or `failed`.

The response contains only `notificationId`, `type`, `status`, `attempts`, `createdAt`, and `updatedAt`; it does not expose email addresses, Redis keys, or BullMQ details.

## Error contract

Application API errors use this shape:

```json
{
  "error": {
    "code": "INVALID_REQUEST",
    "message": "..."
  },
  "requestId": "..."
}
```

Malformed JSON returns `400`, oversized bodies return `413`, invalid requests return `400`, missing notifications return `404`, and idempotency conflicts return `409`. Unexpected server and database failures return a generic `500` response; details are logged server-side only.

## Internal operational API

Queue and DLQ operations are available only under the internal namespace:

- `GET /internal/queue-stats`
- `GET /internal/queue-jobs`
- `GET /internal/dlq`
- `GET /internal/dlq/:jobId`
- `POST /internal/dlq/:jobId/retry`

These endpoints require the `X-Internal-Api-Key` header matching the `INTERNAL_API_KEY` environment variable. If the key is not configured, the endpoints return `503` rather than exposing administrative operations.

## Request tracking

The request ID is returned in the `X-Request-Id` response header and response body. It is propagated through the transactional outbox payload, BullMQ job data, worker logs, and DLQ replay payloads.

The request ID is still propagated through the outbox payload and worker logs, but it is not part of the notification identity. The request fingerprint migration stores enough request information to detect unsafe idempotency-key reuse without exposing request data through the status API.

## Deliberate Phase 2 boundaries

This phase does not add templates, provider selection, authentication for public clients, metrics, or a new notification channel. The existing PostgreSQL, outbox, BullMQ, Redis idempotency, retry, and DLQ behavior remains authoritative. Apply `migrations/002_add_notification_request_fingerprint.sql` before deploying the updated API.
