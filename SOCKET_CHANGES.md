# Socket.IO & HTTP Client Migration Notes (`security/audit-hardening`)

This document describes the Socket.IO and HTTP behavior implemented on this branch, derived directly from the server source code and compared against `main` via `git diff main`.

---

## 1. Handshake

Source: [`src/sockets/socketGateway.js`](src/sockets/socketGateway.js), [`src/config/security.js`](src/config/security.js), [`src/routes/authRoutes.js`](src/routes/authRoutes.js).

- **Cookie name:** The gateway parses `socket.handshake?.headers?.cookie` and reads:
  ```js
  const token = cookies.token || socket.handshake?.auth?.token || null;
  ```
  The exact cookie name is **`token`** (an `HttpOnly` JWT cookie set by `POST /api/auth/demo-login` and `GET /api/auth/google/callback` with `httpOnly: true`, `secure: isProd`, `sameSite: isProd ? 'none' : 'lax'`, `maxAge: 7 * 24 * 60 * 60 * 1000`).
- **Fallback:** `socket.handshake?.auth?.token` (used when the `token` cookie is absent).
- **`withCredentials`:** **Required** for browser clients relying on the `HttpOnly` `token` cookie. The server configures Socket.IO CORS with `credentials: true` and `methods: ['GET', 'POST']`. Origin validation uses `isAllowedOrigin(origin)`:
  - Empty origin is allowed.
  - Configured `config.clientUrl` (and matching host / `*.vercel.app` previews when `clientUrl` includes `vercel.app`, HTTPS-only in production) is allowed.
  - Loopback and private LAN origins (`localhost`, `127.0.0.1`, `[::1]`, `192.168.x.x`, `10.x.x.x`, `172.16-31.x.x`) are allowed **only when `NODE_ENV !== 'production'`**.
  - Disallowed origins fail with `Error("Origin <origin> not allowed by CORS")`.
- **JWT verification:** `jwt.verify(token, config.jwtSecret, { algorithms: [JWT_ALGORITHM] })`, where `JWT_ALGORITHM` is `'HS256'`. The server then loads `User.findById(decoded.id)` and attaches `socket.user = user`.
- **Unauthenticated / invalid connections:** Rejected in the `ioInstance.use(...)` middleware before the `connection` event fires (Socket.IO surfaces these to the client as `connect_error` events with `err.message`):
  - No token (neither `cookies.token` nor `handshake.auth.token`): `new Error('Authentication required.')`
  - Valid JWT signature but user not found in DB: `new Error('User session not found or expired.')`
  - Any JWT verification / lookup error: `new Error('Invalid or expired session token.')`

---

## 2. Rooms

Source: [`src/sockets/socketGateway.js`](src/sockets/socketGateway.js).

### Room name patterns

| Room Type | Exact Format in Code | Joined Automatically? |
| --- | --- | --- |
| User room | `` `user:${String(userId)}` `` (via `getUserRoom(userId)`, where `userId = socket.user._id.toString()`) | **Yes** — automatically joined on `connection` (line 94). |
| Conversation room | `conversationId.trim()` (raw trimmed string, no prefix) | **Optional auto-join on connect** if `socket.handshake?.auth?.conversationId` or `socket.handshake?.query?.conversationId` is a non-empty string (lines 118–121). Otherwise **requires client event `join_conversation`**. |

### Ownership check before joining a conversation room

`canUserJoinConversation(userId, conversationId)` (lines 38–54) runs before every conversation room join (both handshake auto-join and `join_conversation`):

1. If `!userId || !conversationId` → returns `false`.
2. If `mongoose.connection.readyState !== 1` (DB not connected) → returns `true`.
3. Queries `Conversation.findOne({ conversationId }).select('userId').lean()`. If found, returns `Boolean(existingConv.userId && String(existingConv.userId) === String(userId))`.
4. Otherwise queries `PendingConfirmation.findOne({ conversationId }).select('userId').lean()`. If found, returns `Boolean(existingPending.userId && String(existingPending.userId) === String(userId))`.
5. If neither document exists yet → returns `true`.

If `canUserJoinConversation` returns `false`, the server does **not** join the room and emits:
```js
socket.emit('join_error', {
  conversationId: room,
  error: 'Forbidden: You do not own this conversation.',
});
```

**First goal of a new session (when no `Conversation` or `PendingConfirmation` document exists yet):** **Works.** Because step 5 returns `true` for unpersisted conversation IDs, an authenticated client can join a brand-new conversation room before sending the first `POST /api/agent/task` request.

> Note: `leave_conversation` leaves `conversationId.trim()` directly without an ownership check.

---

## 3. Events Table

Comparison is against `main` via `git diff main -- src/sockets/socketGateway.js`.

| Event Name | Direction | Target | Payload Shape | Changed vs `main`? |
| --- | --- | --- | --- | --- |
| `join_conversation` | Client → Server | N/A (socket listener) | `conversationId` (`string`) | **Yes** — now async; runs `canUserJoinConversation` before joining and emits `join_error` if denied. |
| `leave_conversation` | Client → Server | N/A (socket listener) | `conversationId` (`string`) | No (logic unchanged). |
| `disconnect` | Client → Server | N/A (socket listener) | `reason` (`string`) | No. |
| `joined_room` | Server → Client | `socket` | `{ conversationId: string }` | **Yes** — only emitted if `canUserJoinConversation` allows the join. |
| `join_error` | Server → Client | `socket` | `{ conversationId: string, error: 'Forbidden: You do not own this conversation.' }` | **New in this branch.** |
| `agent:step` | Server → Client | Conversation room (`conversationId`) | `stepData` emitted by `orchestrator.run`, one of: `agent_started` (`{ type, conversationId, goal, maxSteps }`), `reasoning_start` (`{ type, step, conversationId, message }`), `tool_call` (`{ type, step, tool, args, reasoning, provider, llmMs }`), `confirmation_required` (`{ type, step, tool, args, description, toolMs }`), `tool_observation` (`{ type, step, tool, success, result|error, toolMs }`), `final_answer` (`{ type, step, content, provider, llmMs }`), `error` (`{ type, step, llmMs, error }`), `max_steps_exceeded` (`{ type, step, message }`). | No (still emitted via `ioInstance.to(conversationId).emit`). |
| `agent:global_step` | Server → Client | User room (`user:<userId>`) — **only when `userId` is passed** | `{ conversationId, ...stepData }` | **Yes** — changed from global `ioInstance.emit(...)` to `ioInstance.to(getUserRoom(userId)).emit(...)` (gated on `if (userId)`). |
| `agent:confirm_request` | Server → Client | Conversation room (`conversationId`) | `{ confirmationId, conversationId, tool, args, description, step }` (from `confirmationService.createPendingConfirmation`) | No (still emitted via `ioInstance.to(conversationId).emit`). |
| `agent:global_confirm_request` | Server → Client | User room (`user:<userId>`) — **only when `userId` is passed** | `{ conversationId, ...confirmationData }` | **Yes** — changed from global `ioInstance.emit(...)` to `ioInstance.to(getUserRoom(userId)).emit(...)` (gated on `if (userId)`). |
| `agent:complete` | Server → Client | Conversation room (`conversationId`) | `resumeResult` from `orchestrator.run`: `{ status, finalAnswer?, stepsTaken?, step?, error?, trace, messages, metrics: { steps, totalMs, llmMs, toolMs, hitCap } }` | No (still emitted via `ioInstance.to(conversationId).emit`). |
| `agent:error` | Server → Client | Conversation room (`conversationId`) | `errorData` (helper `emitAgentError` is exported in `socketGateway.js`; no production call sites were found in `src/`) | No. |
| `audit:new_log` | Server → Client | User room (`user:<userId>`) — **only when `logData.userId` is truthy** | `logData` (`{ conversationId, userId, tool, args, result, success, confirmedByUser, executionTimeMs, timestamp, ... }`, with `args` and `result` redacted via `redactSensitive`) | **Yes** — changed from global `ioInstance.emit(...)` to `ioInstance.to(getUserRoom(logData.userId)).emit(...)`. |
| `audit:conversation_log` | Server → Client | Conversation room (`logData.conversationId`) — **only when `logData.conversationId` is truthy** | Same `logData` object as `audit:new_log` | No (still emitted via `ioInstance.to(logData.conversationId).emit`). |

### Global broadcast (`io.emit()`) check

A search across all `src/**/*.js` files found **zero** `io.emit()` / `ioInstance.emit()` calls in `src/sockets/socketGateway.js` or any other production source file. The only references to `io.emit` under `src/` are mock stubs in [`src/scripts/testSecurityHardening3B.js`](src/scripts/testSecurityHardening3B.js) (lines 222, 227, 242) asserting that global broadcasts do not happen.

### Known gap in `confirmationService.js` (approved branch)

In [`src/services/confirmationService.js`](src/services/confirmationService.js):
- On **rejection** (line 153), `emitReasoningStep(pending.conversationId, event, pending.userId)` passes `pending.userId`, so both `agent:step` and `agent:global_step` are emitted.
- On **approval** (line 228), `emitReasoningStep(pending.conversationId, event)` **omits** `userId`, so `agent:global_step` is **not** emitted when resuming after approval—only `agent:step` is emitted to the conversation room.

---

## 4. HTTP Behavior Changes the Client Can See

Sources: [`src/server.js`](src/server.js), [`src/routes/agentRoutes.js`](src/routes/agentRoutes.js), [`src/routes/auditRoutes.js`](src/routes/auditRoutes.js), [`src/routes/authRoutes.js`](src/routes/authRoutes.js), [`src/routes/healthRoutes.js`](src/routes/healthRoutes.js), [`src/routes/taskRoutes.js`](src/routes/taskRoutes.js), [`src/middleware/authMiddleware.js`](src/middleware/authMiddleware.js), [`src/middleware/securityMiddleware.js`](src/middleware/securityMiddleware.js), [`src/middleware/errorHandler.js`](src/middleware/errorHandler.js), [`src/config/security.js`](src/config/security.js), [`src/services/confirmationService.js`](src/services/confirmationService.js).

### Route Table

> Note: Global middleware on all routes can also return `400` (`rejectNoSqlInjection` for `$`-prefixed keys, dotted keys, `__proto__`/`constructor`/`prototype`, or object-typed query/route params), `413` (body > `16kb`), and `500` (unhandled errors via `errorHandler`). All `/api/*` routes are additionally subject to `globalApiLimiter` (`429`).

| Route | Method | Auth Required | Status Codes Explicitly Returned / Triggered |
| --- | --- | --- | --- |
| `/` | `GET` | No | `200` |
| `/health` | `GET`, `HEAD` (`app.all`) | No | `200`, `405` (methods other than `GET`/`HEAD`) |
| `/api/health` | `GET`, `HEAD` (`router.all`) | No | `200`, `405`, `429` |
| `/api/tools` | `GET` | No | `200`, `429` |
| `/api/auth/google` | `GET` | No | `302` (redirect to Google), `200` (if `?json=true`), `429`, `500` (if Google OAuth client ID/secret not configured) |
| `/api/auth/google/callback` | `GET` | No (uses `oauth_state` cookie nonce) | `302` (redirect to frontend with `?auth=success` or `?auth_error=...`), `400` (missing `code`), `429` |
| `/api/auth/me` | `GET` | No (`optionalAuth`) | `200` (`{ authenticated: false, user: null }` when unauthenticated), `429` |
| `/api/auth/demo-login` | `POST` | No | `200`, `403` (if `req.body.email` is not `recruiter@taskpilot.demo` or target user is not a demo user), `400`/`413` (global middleware), `429` |
| `/api/auth/logout` | `POST` | No | `200`, `429` |
| `/api/agent/task` | `POST` | **Yes** (`requireAuth`) | `200`, `400` (missing/empty/non-string `goal`, or `goal.trim().length > 500`, or NoSQL injection), `401`, `413`, `429` |
| `/api/agent/confirm` | `POST` | **Yes** (`requireAuth`) | `200`, `400` (missing/invalid `confirmationId` or non-boolean `approved`, or NoSQL injection), `401`, `403` (non-owner), `404` (confirmation not found), `409` (already processed), `413`, `429` |
| `/api/agent/confirmations/pending` | `GET` | **Yes** (`requireAuth`) | `200`, `400` (NoSQL injection), `401`, `429` |
| `/api/tasks` | `GET` | **Yes** (`requireAuth`) | `200`, `400` (NoSQL injection), `401`, `429` |
| `/api/tasks` | `POST` | **Yes** (`requireAuth`) | `201`, `400` (missing/non-string `title`, or NoSQL injection), `401`, `413`, `429` |
| `/api/tasks/:id/complete` | `PATCH` | **Yes** (`requireAuth`) | `200`, `400` (NoSQL injection), `401`, `413`, `429` |
| `/api/tasks/:id` | `DELETE` | **Yes** (`requireAuth`) | `200`, `400` (NoSQL injection), `401`, `404` (not found or not owned by caller), `429` |
| `/api/audit-logs` | `GET` | **Yes** (`requireAuth`) | `200`, `400` (NoSQL injection), `401`, `429` |
| `/api/audit-logs/stats` | `GET` | **Yes** (`requireAuth`) | `200`, `400` (NoSQL injection), `401`, `429` |
| `/api/audit-logs/:id` | `GET` | **Yes** (`requireAuth`) | `200`, `400` (NoSQL injection), `401`, `404` (not found or not owned by caller), `429` |
| `/api/stats` | `GET` (mounts `auditRoutes` with `req.url = '/stats'`) | **Yes** (`requireAuth`) | `200`, `400` (NoSQL injection), `401`, `429` |
| `/stats` | `GET` (mounts `auditRoutes` with `req.url = '/stats'`) | **Yes** (`requireAuth`) | `200`, `400` (NoSQL injection), `401` (not under `/api`, so not covered by `globalApiLimiter`) |

### Routes that remain public

- `GET /`
- `GET` / `HEAD /health`
- `GET` / `HEAD /api/health`
- `GET /api/tools`
- `GET /api/auth/google`
- `GET /api/auth/google/callback`
- `GET /api/auth/me` (uses `optionalAuth`; returns `{ authenticated: false, user: null }` instead of `401`)
- `POST /api/auth/demo-login` (restricted to `recruiter@taskpilot.demo`)
- `POST /api/auth/logout`

### Request limits

| Limit | Exact Value | Where Defined |
| --- | --- | --- |
| JSON body size | `16kb` | `src/server.js:47` (`express.json({ limit: '16kb' })`) |
| URL-encoded body size | `16kb` | `src/server.js:48` (`express.urlencoded({ extended: true, limit: '16kb' })`) |
| Agent `goal` length | `500` characters (`goal.trim().length > MAX_GOAL_LENGTH`) | `src/routes/agentRoutes.js:9` (`export const MAX_GOAL_LENGTH = 500`) |

### Rate limits

All limiters use the in-memory sliding-window `createRateLimiter` in [`src/config/security.js`](src/config/security.js). When exceeded, they set the `Retry-After` header (seconds) and return `429` with `{ success: false, error: <message> }`.

| Limiter | Scope | Window | Max Requests | Key |
| --- | --- | --- | --- | --- |
| `globalApiLimiter` | All `/api/*` routes (`src/server.js:59`) | `15 * 60 * 1000` ms (15 min) | `120` | `req.ip \|\| req.socket?.remoteAddress \|\| 'unknown'` |
| `authLimiter` | `/api/auth/*` (`src/server.js:60`, stacked with `globalApiLimiter`) | `15 * 60 * 1000` ms (15 min) | `30` | `req.ip \|\| req.socket?.remoteAddress \|\| 'unknown'` |
| `demoLoginLimiter` | `POST /api/auth/demo-login` (`src/routes/authRoutes.js:21`, stacked with both above) | `15 * 60 * 1000` ms (15 min) | `10` | `req.ip \|\| req.socket?.remoteAddress \|\| 'unknown'` |
| `agentTaskLimiter` | `POST /api/agent/task` (`src/routes/agentRoutes.js:11`, stacked with `globalApiLimiter`) | `15 * 60 * 1000` ms (15 min) | `20` | `String(req.user?._id \|\| req.ip \|\| 'unknown')` |

---

## 5. Client Checklist

- [ ] **Send credentials on Socket.IO handshake (Section 1):** Configure the Socket.IO client with `withCredentials: true` so the `HttpOnly` `token` cookie is sent during the handshake. If connecting without cookies (e.g., non-browser or demo token flow), pass `auth: { token }`.
- [ ] **Handle handshake `connect_error` messages (Section 1):** Listen for `connect_error` and handle `'Authentication required.'`, `'User session not found or expired.'`, `'Invalid or expired session token.'`, and CORS rejection errors. Redirect or prompt login on auth failures.
- [ ] **Wait to connect sockets until after authentication (Section 1):** Unauthenticated socket connections are now rejected during the handshake instead of succeeding anonymously.
- [ ] **Join the conversation room and listen for `join_error` (Section 2 & 3):** Emit `join_conversation` with the `conversationId` string (or pass it in `auth.conversationId` / `query.conversationId`), wait for `joined_room`, and handle `join_error` (`{ conversationId, error }`).
- [ ] **Do not rely on `agent:global_step` after confirmation approval (Section 3):** Because `confirmationService.js:228` omits `userId` when calling `emitReasoningStep` in the approval branch, join the conversation room and listen to `agent:step` to receive post-approval steps reliably.
- [ ] **Handle user-scoped global events (Section 3):** `agent:global_step`, `agent:global_confirm_request`, and `audit:new_log` are now strictly scoped to `user:<userId>`. Clients no longer need to filter out other users' events, and will only receive them when authenticated as the owning user.
- [ ] **Include cookies / bearer token on all protected HTTP calls (Section 4):** Ensure `credentials: 'include'` (or `Authorization: Bearer <token>`) is sent to `/api/agent/*`, `/api/tasks/*`, `/api/audit-logs/*`, `/api/stats`, and `/stats`, and handle `401` responses.
- [ ] **Stop sending `userId` in `POST /api/agent/task` (Section 4):** The server ignores any body `userId` and always binds execution to `req.user._id`.
- [ ] **Handle new HTTP error status codes (Section 4):**
  - `400`: Empty or > `500`-char `goal`, invalid `confirmationId`/`approved`, or rejected `$`/`.`/`__proto__` keys or object-typed query/param values.
  - `403`: Resolving another user's confirmation, or calling `POST /api/auth/demo-login` with a non-demo email.
  - `404`: Missing task, action log, or confirmation (or owned by another user).
  - `409`: Re-submitting an already processed confirmation.
  - `413`: Request body exceeding `16kb`.
  - `429`: Rate limit exceeded — read the `Retry-After` header (seconds) before retrying.
- [ ] **Keep `goal` input ≤ 500 characters (Section 4):** Validate or cap trimmed `goal` length client-side to avoid `400` responses from `MAX_GOAL_LENGTH = 500`.

---

## 6. Unverified

- **Exact `emitAgentError` (`agent:error`) payload shape:** `emitAgentError(conversationId, errorData)` is defined and exported in [`src/sockets/socketGateway.js`](src/sockets/socketGateway.js), but no production call sites were found in `src/`.
- **Exact `res.status` returned by `taskService.completeTask` on missing task:** When a task is not found in [`src/services/taskService.js`](src/services/taskService.js) line 100, it throws a plain `new Error(...)` without `statusCode`, which falls through to `errorHandler` and returns `500` rather than `404` (in production, masked as `'Internal Server Error'`). This was verified directly in code, though it may be unintended.
- **Live Socket.IO client / browser CORS behavior in production:** Not runtime-tested here; conclusions above are based solely on static inspection of [`src/config/security.js`](src/config/security.js) and [`src/sockets/socketGateway.js`](src/sockets/socketGateway.js).
- **Earlier chat summaries:** No earlier chat summaries are present in this conversation context, so no claim-by-claim comparison against prior summaries could be performed.
