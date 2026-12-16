# Pallattu Flags Data-Plane Protocol (v1)

Pallattu Flags separates server-side ruleset synchronization from browser-side flag evaluation so raw targeting rules, internal segments, and customer attributes are never shipped to untrusted client environments.

## 1. Server Ruleset Sync API (Spring Boot, Node.js, Backend Services)

Server SDKs fetch the environment's `FlagsDocument` v1 and evaluate flags locally in memory.

### `GET /api/v1/sync/flags`

- **Auth:** `Authorization: Bearer <server-api-key>`
- **Caching:** Supports `ETag` and `If-None-Match`.
  - Returns `200 OK` with `Content-Type: application/json`, `ETag: "<revision>"`, and body matching `spec/v1/flags-document.schema.json`.
  - Returns `304 Not Modified` when `If-None-Match` matches the current revision.

### `GET /api/v1/sync/stream`

- **Auth:** `Authorization: Bearer <server-api-key>`
- **Protocol:** Server-Sent Events (`Content-Type: text/event-stream`).
- **Events:**
  - `event: snapshot` with `id: <revision>` and `data: <FlagsDocument JSON>` emitted on initial connection and whenever any flag or segment in the environment changes.
  - `event: ping` (or SSE comment `: keepalive`) emitted periodically so proxies keep connections open.

## 2. Client / Remote Evaluation API (OFREP v1 for React, Angular, Browsers)

Browser and mobile SDKs evaluate flags remotely via the OpenFeature Remote Evaluation Protocol (OFREP v1). Only resolved values for the caller's context are returned.

### `POST /ofrep/v1/evaluate/flags/{key}`

- **Auth:** `Authorization: Bearer <client-api-key>` (or `X-API-Key`)
- **Request Body:**

```json
{
  "context": {
    "targetingKey": "user-123",
    "plan": "pro"
  }
}
```

- **Response (`200 OK`):**

```json
{
  "key": "new-checkout",
  "value": true,
  "variant": "on",
  "reason": "TARGETING_MATCH",
  "metadata": {
    "owner": "checkout-team"
  }
}
```

- **Error Responses:**
  - `404 Not Found` with `{ "key": "<key>", "errorCode": "FLAG_NOT_FOUND", "errorDetails": "..." }`
  - `400 Bad Request` with `errorCode: "INVALID_CONTEXT"` or `"PARSE_ERROR"`

### `POST /ofrep/v1/evaluate/flags`

- **Auth:** `Authorization: Bearer <client-api-key>`
- **Request Body:** `{ "context": { ... } }`
- **Response (`200 OK`):** Returns `{ "flags": [ ... ] }` containing evaluated flag entries for the target environment, supporting `ETag` / `If-None-Match` (`304 Not Modified`).

### `GET /ofrep/v1/stream` (Optional Invalidation Stream)

- **Auth:** `Authorization: Bearer <client-api-key>`
- **Protocol:** `text/event-stream` emitting lightweight `event: invalidate` notifications (without rule payloads) so browser clients know when to re-fetch `POST /ofrep/v1/evaluate/flags`.
