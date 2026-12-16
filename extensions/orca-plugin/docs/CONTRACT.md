# `local.conductor` — Orca Native Plugin Contract

**Plugin root**: `extensions/orca-plugin/`  
**Install identity**: `local.conductor` (`manifestVersion: 2`, `execution: "trusted-worker"`, `engines.orca: ">=1.4.300"`, `pluginApi: 1`)  
**Target Conductor checkout**: auto-resolved from repo root (or `CONDUCTOR_REPO_ROOT` / setting `conductorRepoRoot`)

This document is the single source of truth shared by `worker/*` (`worker-backend`), `panel/*` (`panel-ui`), and `tests/*` / QA (`verifier`).

---

## 1. Security & Sandbox Invariants

1. **No `.env` or secret leaks**:
   - NEVER read `.env`, `~/.conductor/.env`, or any file containing credentials/cookies/tokens.
   - NEVER log, print, return, or include any bearer token in state payloads, errors, toasts, or `orca.log(...)`.
   - The optional Conductor API bearer token is stored ONLY in Orca's encrypted keychain (`secrets:own`, key `"conductorApiToken"`). The panel only ever receives `hasToken: boolean`.
2. **Strict panel sandbox**:
   - The HTML panel (`panel/index.html`, `panel/styles.css`, `panel/app.js`) runs in Orca's isolated frame (`orca-plugin-frame://local.conductor/`).
   - NEVER call `fetch('http://127.0.0.1:8000/...')` or load any external CDN fonts/scripts/CSS from `panel/*`.
   - ALL backend reads/writes go through Orca's `window.orca.plugin.request(name, input, options)` <-> worker `orca.panels.handle(name, handler)` bridge.
   - ALL live pushes go through worker `orca.panels.post(event, payload)` -> panel `window.orca.plugin.on(event, listener)`.
3. **MCP scope**:
   - `contributes.mcpServers` exposes ONLY `conductor-collab` (`src/collab_mcp`), invoked via `uv run python -m collab_mcp --app orca` with `CONDUCTOR_URL=http://127.0.0.1:8000`.
   - NEVER expose `native_memory_mcp_server.py` (user already runs global `memfw` MCP).
   - `conductor-collab` reads its own app token from macOS Keychain (`keychain:conductor-collab/orca`); ZERO secrets in `orca-plugin.json`.
4. **Fail-open & worktree safety**:
   - When Conductor (`127.0.0.1:8000`) is offline or degraded, the worker MUST NOT crash or throw unhandled rejections.
   - All hooks (`workspace.create.after`, `agent.launch.before`) declare `"onError": "pass"` and MUST resolve fast (<500ms) and return pass (`undefined` or `next(event)`) on any error/timeout/offline state.
   - Never mutate Orca git worktrees directly; all dispatch actions delegate to Conductor HTTP API or `scripts/cond`.

---

## 2. Orca Host Bridge API (Verified Against Orca 1.4.309)

### 2.1 Panel Side (`window.orca`)

In an `ui: "html"` panel, Orca injects a frozen `window.orca` before any script executes:

```js
// Request -> Worker handler (`orca.panels.handle(name, ...)`)
const result = await window.orca.plugin.request(name, input, { timeoutMs: 30000 })
// Note: equivalent lower-level host call is:
//   (await window.orca.host.call('plugin.request', { name, input, timeoutMs })).output
// Prefer `window.orca.plugin.request` (unwrap is built-in); fall back to `window.orca.host.call` if absent.

// Push listener <- Worker (`orca.panels.post(event, payload)`)
const sub = window.orca.plugin.on('state:update', (state) => { ... })
sub.dispose()

// Theme sync (Orca also toggles class `light` / `dark` on <html> and updates `--orca-*` CSS vars)
const themeSub = window.orca.on('theme', ({ colorScheme }) => { ... })

// Open external URL (MUST be called directly inside a click/keypress handler to keep transient user activation)
await window.orca.shell.openExternal(url)
```

**Theme integration (`panel/styles.css`)**:
- Detect initial theme via `document.documentElement.classList.contains('light') ? 'light' : 'dark'` (fallback `matchMedia`), and keep `document.documentElement.dataset.theme` synced on `window.orca.on('theme', ...)`.
- Honor Conductor's "Operations Terminal" palette (`DESIGN.md`) while harmonizing with Orca's frame CSS variables (`--orca-background`, `--orca-foreground`, `--orca-border`, `--orca-font-sans`, `--orca-font-mono`).

### 2.2 Worker Side (`activate(orca)` in `worker/main.mjs`)

Default export `export default async function activate(orca)` + `export async function deactivate()`:

- `orca.panels.handle(name, async (input, { panel, signal }) => output)` — handles `window.orca.plugin.request`.
- `orca.panels.post(event, payload, { panel? })` — pushes to all open panels (or one panel by `panel.id`).
- `orca.commands.register(commandId, async (args, { signal }) => result)` — handles `contributes.commands`.
- `orca.events.on(event, handler)` — listens to `workspace.changed`, `workspace.created`, `agent.status.changed`.
- `orca.hooks.on(event, handler)` — handles `workspace.create.after`, `agent.launch.before`.
- `orca.host.call(method, params, { signal })` — host methods:
  - `statusBar.update` (`{ id: 'cond-status', text, icon, tone, tooltip, visible }`)
  - `workspace.readContext` (`{}` -> `{ workspaceId?, branch, displayName, terminals } | null`)
  - `workspace.list` (`{ includeStatus?: boolean }` -> `{ workspaces: [{ id, kind, name, project, projectId, path, branch, hostId, status? }], truncated }`)
  - `workspace.open` (`{ workspaceId }` -> `{ opened: true }`)
  - `agents.list` (`{ workspaceId? }` -> `{ agents: [...] }`)
  - `notifications.show` (`{ title, body? }` -> `{ delivered: boolean }`)
- `orca.settings.get(key?)` / `orca.settings.set(key, value)` / `orca.settings.onDidChange(({ key }) => ...)`
- `orca.secrets.get(key)` / `orca.secrets.set(key, value)` / `orca.secrets.delete(key)`
- `orca.storage.get(key)` / `orca.storage.set(key, value)` / `orca.storage.delete(key)`
- `orca.log(message)` — writes to `orca plugin logs local.conductor`.

**Name validation rule**: Orca validates all `panels.handle` and `panels.post` names with `/^[A-Za-z0-9_.:-]{1,128}$/`. All action names (`dispatch.start`, etc.) and event names (`state:update`, `stream:event`, `toast`) satisfy this schema.

**Payload limits**:
- Request input <= 64 KiB; request response <= 1 MiB; default timeout 30s (max 120s — use `timeoutMs: 65000` for `daemon.up`, `35000` for `daemon.doctor`).
- Post payload <= 256 KiB, max 200 messages / 10s.

---

## 3. Panel <-> Worker Protocol

### 3.1 Shared `ControlPlaneState` Snapshot

Returned by `bootstrap` and `refresh`, and pushed via `state:update`:

```ts
interface ControlPlaneState {
  ts: number                                // Unix ms when snapshot was built
  connection: {
    status: 'online' | 'degraded' | 'offline'
    baseUrl: string                         // e.g. "http://127.0.0.1:8000"
    webConsoleUrl: string                   // e.g. "http://127.0.0.1:5170"
    latencyMs: number | null
    error: string | null                    // Concise human-readable reason when offline/degraded
    serverSha: string | null                // From GET /health -> sha
    serverVersion: string | null            // From GET /health -> version
    checks: Record<string, { ok: boolean; detail: string; [k: string]: unknown }> // From GET /ready
  }
  orcaContext: {
    focusedWorkspace: {
      workspaceId: string | null
      displayName: string
      branch: string
      path: string | null
      project: string | null
    } | null
    matchedConductorWorkspace: string | null // Matched Conductor dispatch-workspace name or id
    activeAgentCount: number
  }
  dispatches: DispatchItem[]                // Active dispatches (newest first) + cached recent terminal dispatches seen in session
  dispatchWorkspaces: Array<{
    workspace_id: string
    name: string
    path: string
    git_remote: string
    default_worker: string
  }>
  tickets: {
    available: boolean                      // false if Conductor returns 404 (super_agent disabled) or offline
    items: TicketItem[]
    outbox: OutboxItem[]                    // Pending approval replies from /api/v1/autonomy/outbox
    counts: Record<string, number>          // From /api/v1/autonomy/overview -> counts
  }
  watchdog: {
    status: 'ok' | 'degraded' | 'offline'
    detail: string
    drained: boolean
    drainReason: string
    daemons: Array<{
      daemon_id: string
      name: string
      provider: string
      max_concurrency: number
      last_seen_at: string | null
    }>
    missingDaemons: string[]
    staleDaemons: string[]
    unreadAlerts: number
  }
  roles: {
    available: boolean
    revision: number | null
    source: string | null
    items: Array<{
      role: 'router' | 'planner' | 'reviewer' | 'worker' | string
      defaultModel: string
      candidates: string[]
      constraints: Record<string, unknown>
    }>
    hardRules: string[]
  }
  mcp: {
    serverName: 'conductor-collab'
    collabMode: string | null               // From GET /api/v1/collab/health -> data.mode (e.g. "off" | "read" | "full")
    healthy: boolean
    detail: string
  }
  settings: {
    baseUrl: string
    webConsoleUrl: string
    conductorRepoRoot: string
    defaultDispatchMode: 'dev' | 'live'
    pollIntervalSec: number
    notifyOnApproval: boolean
    hasToken: boolean                       // NEVER the token string itself!
  }
  ops: {
    upRunning: boolean
    doctorRunning: boolean
    lastDoctor: DoctorResult | null
  }
}
```

#### `DispatchItem` (normalized from Conductor `DispatchSummary`)

```ts
interface DispatchItem {
  id: string
  goal: string
  state: 'SUBMITTED' | 'PLANNING' | 'ASSIGNED' | 'LAUNCHING' | 'MONITORING' | 'REVIEW' | 'APPROVAL' | 'MERGE' | 'COMPLETE' | 'ABORT' | 'ERROR' | string
  progressPct: number
  integrateBranch: string
  approvalToken: string | null
  message: string | null
  specRef: string
  lines: Array<{
    id: string
    name: string
    task: string
    assignedModel: string | null
    branch: string
    attempts: number
    status: 'PENDING' | 'ASSIGNED' | 'RUNNING' | 'REVIEWING' | 'PASSED' | 'BLOCKED' | 'FAILED' | string
    failureReason: string | null
    dependsOn: string[]
    g2Status: string | null                 // Extracted from gates.lines[id] when present
    g5Status: string | null                 // Extracted from gates.lines[id] / gates when present
    reviewerVerdict: string | null          // Extracted from outcomes[id] or gates.lines[id]
  }>
  gates: Record<string, unknown>
  outcomes: Record<string, unknown>
  liveness: Record<string, unknown>
  cost: Record<string, unknown> | null
}
```

#### `TicketItem` & `OutboxItem` (normalized from `autonomy.py`)

```ts
interface TicketItem {
  ticketId: string
  workspaceId: string
  title: string
  scope: string
  status: string                            // queued | running | waiting | blocked | awaiting_clarification | completed | failed | cancelled | archived
  sourceId: string
  sourceLabel: string                       // Derived from source kind/repo or 'manual'
  originThreadKey: string
  workerProvider: string
  workerModel: string
  attempts: number
  summary: string
  error: string
  attentionQuestion: string | null
  worktreePath: string
  worktreeBranch: string
  updatedAt: string
  createdAt: string
  pendingOutboxIds: string[]                // Matching outbox_id(s) in pending_approval
}

interface OutboxItem {
  outboxId: string
  ticketId: string
  sourceId: string
  channel: string
  replyKind: string
  status: string                            // pending_approval | approved | rejected | ...
  body: string
  createdAt: string
}
```

#### `DoctorResult`

```ts
interface DoctorResult {
  ok: boolean
  exitCode: number
  ranAt: number
  command: string                           // e.g. "cond doctor --json"
  parsed: Record<string, unknown> | null    // Parsed JSON if valid
  stdout: string                            // Truncated to max 16 KiB
  stderr: string                            // Truncated to max 8 KiB
  durationMs: number
}
```

---

### 3.2 Panel -> Worker Request Actions (`window.orca.plugin.request`)

Every action MUST be registered in `worker/main.mjs` via `orca.panels.handle(name, ...)`.

| Action | Input | Output | Behavior & Notes |
| --- | --- | --- | --- |
| `bootstrap` | `{}` (optional) | `ControlPlaneState` | Immediately returns latest cached state (or runs first refresh if cold), starts/ensures background poller and SSE subscription for active ticket/stream. |
| `refresh` | `{ force?: boolean }` | `ControlPlaneState` | Forces immediate refresh of `/health`, `/ready`, active dispatches, dispatch workspaces, tickets, outbox, roles, collab health, Orca workspace context; updates `cond-status` status bar and posts `state:update`. |
| `dispatch.start` | `{ goal: string, workspace?: string \| null, mode?: 'dev' \| 'live', workers?: string[], sourceRef?: string, force?: boolean }` | `{ ok: true, dispatch: DispatchItem, mode: 'dev' \| 'live' }` | Validates non-empty `goal`. Calls `POST /api/v1/dispatch` with `{ goal, workspace?, workers?, source_ref?, force? }`. Note: Conductor backend selects `dev`/`live` adapter via server mode (`CONDUCTOR_DISPATCH_MODE`); `mode` is preserved in UI/audit metadata and NOT sent as an unknown required body field. Refreshes state, pushes `state:update` and `toast`. |
| `dispatch.approve` | `{ dispatchId: string, note?: string }` | `{ ok: true, dispatch: DispatchItem }` | Calls `POST /api/v1/dispatch/{dispatchId}/approve` with `{ note: note ?? "" }`. Refreshes state, updates `cond-status`, pushes `state:update` and `toast`. |
| `dispatch.reject` | `{ dispatchId: string, note?: string, force?: boolean }` | `{ ok: true, dispatch: DispatchItem }` | Calls `POST /api/v1/dispatch/{dispatchId}/reject` with `{ note: note ?? "", force: Boolean(force) }`. Refreshes state, updates `cond-status`, pushes `state:update` and `toast`. |
| `dispatch.detail` | `{ dispatchId: string }` | `{ ok: true, dispatch: DispatchItem }` | Calls `GET /api/v1/dispatch/{dispatchId}` and returns normalized `DispatchItem` (including full `lines`, `gates`, `outcomes`, `liveness`, `cost`). |
| `ticket.list` | `{ filter?: 'all' \| 'pending_approval' \| 'active' \| 'done', q?: string, limit?: number }` | `{ available: boolean, items: TicketItem[], outbox: OutboxItem[], counts: Record<string, number> }` | Queries `GET /api/v1/autonomy/tickets` + `GET /api/v1/autonomy/outbox?status=pending_approval` + `GET /api/v1/autonomy/overview`. Filters client-side/query-side: `pending_approval` returns tickets with pending outbox replies OR `status === 'awaiting_clarification'` OR `attention != null`; `active` returns `queued \| running \| waiting \| blocked \| awaiting_clarification`; `done` returns `completed \| failed \| cancelled \| archived`. Returns `available: false` cleanly on 404/offline. |
| `ticket.approve` | `{ outboxId?: string, ticketId?: string, action?: 'approve' \| 'reject' \| 'confirm_clarification' \| 'retry', text?: string }` | `{ ok: true, kind: 'outbox' \| 'clarification' \| 'retry', result: Record<string, unknown> }` | Default behavior: if `outboxId` is given and `action !== 'reject'`, calls `POST /api/v1/autonomy/outbox/{outboxId}/approve` (or `/reject` when `action === 'reject'`); else if `ticketId` is given and `action === 'confirm_clarification'`, calls `POST /api/v1/autonomy/tickets/{ticketId}/clarification/confirm` with `{ text: text ?? null }`; else if `ticketId` is given, resolves matching pending outbox reply or calls `POST /api/v1/autonomy/tickets/{ticketId}/retry`. Refreshes state + pushes `state:update` & `toast`. |
| `daemon.up` | `{}` (optional) | `{ ok: boolean, exitCode: number, stdout: string, stderr: string, durationMs: number, alreadyRunning?: boolean }` | Single-flight guarded execution of `<conductorRepoRoot>/scripts/cond up` (timeout 60s). Truncates stdout/stderr. Immediately runs `refresh` afterwards so panel transitions from OFFLINE -> ONLINE automatically. |
| `daemon.doctor` | `{}` (optional) | `DoctorResult` | Single-flight guarded execution of `<conductorRepoRoot>/scripts/cond doctor --json` (timeout 30s). Parses JSON when valid, stores in `ops.lastDoctor`, pushes `state:update`. |
| `settings.save` | `{ baseUrl?: string, webConsoleUrl?: string, conductorRepoRoot?: string, defaultDispatchMode?: 'dev' \| 'live', pollIntervalSec?: number, notifyOnApproval?: boolean }` | `{ ok: true, settings: ControlPlaneState['settings'] }` | Validates URLs (`http://` or `https://`; rejects invalid URLs with `invalid_params`), persists each provided key via `orca.settings.set(key, value)`, triggers `refresh`, pushes `state:update` & `toast`. |
| `secret.saveToken` | `{ token: string }` | `{ ok: true, hasToken: boolean, cleared: boolean }` | Trims `token`. If empty, deletes `"conductorApiToken"` via `orca.secrets.delete`; otherwise stores via `orca.secrets.set('conductorApiToken', token)`. NEVER echoes or logs `token`. Refreshes connection state and pushes `state:update` & `toast`. |
| `orca.openWorktree` | `{ workspaceId?: string, path?: string }` | `{ ok: boolean, workspaceId: string \| null, reason?: string }` | Opens an Orca workspace via `orca.host.call('workspace.open', { workspaceId })`. If only `path` is supplied, resolves matching `workspaceId` via `workspace.list`. Returns `{ ok: false, reason }` without throwing if no matching Orca workspace exists. |
| `orca.openWeb` | `{ path?: string }` | `{ ok: true, url: string }` | Resolves safe target URL (`webConsoleUrl` + optional sanitized relative `path`). **Panel rule**: on button click, the panel MUST call `window.orca.shell.openExternal(url)` directly from the click event handler (using `state.settings.webConsoleUrl`) so Electron preserves transient user activation! `orca.openWeb` remains available as a URL-resolver / test hook. |

---

### 3.3 Worker -> Panel Push Events (`orca.panels.post` -> `window.orca.plugin.on`)

| Event | Payload | Purpose |
| --- | --- | --- |
| `state:update` | `ControlPlaneState` | Full snapshot whenever poll detects a change, workspace focus changes, or a mutation finishes. |
| `stream:event` | `{ source: 'ticket' \| 'workspace' \| 'dispatch', targetId: string, event: string, cursor?: string, data: Record<string, unknown>, ts: number }` | Real-time SSE frame forwarded from Conductor (`activity`, `output`, `status`, `end`, `timeout`, `error`) or live stage transition detected on a dispatch. |
| `toast` | `{ id: string, level: 'info' \| 'success' \| 'warning' \| 'error', title: string, detail?: string, ts: number }` | Transient operator feedback rendered by the panel (auto-dismiss ~4s). |

---

## 4. Conductor HTTP & SSE API Reference

### 4.1 Base URL & Authentication

- Default Base URL: `http://127.0.0.1:8000` (configurable via setting `baseUrl`).
- Default Web Console URL: `http://127.0.0.1:5170` (configurable via setting `webConsoleUrl`).
- Local OSS mode (`HOST_MODE=oss`): `CurrentUserId` resolves to `local-dev-user` with **no auth header required**.
- Optional Bearer token: when `"conductorApiToken"` is stored in `secrets:own`, include header `Authorization: Bearer <token>` on authenticated `/api/v1/*` requests. Never send on non-loopback unless user explicitly configured `baseUrl`. Never log the header.

### 4.2 Endpoints & Offline/Fallback Shapes

| Purpose | Method & Path | Auth | Expected JSON Shape | Fallback on Error / Offline / 404 |
| --- | --- | --- | --- | --- |
| Liveness | `GET /health` | None | `200`/`503`: `{ status: "healthy"\|"degraded"\|"unhealthy", timestamp, version, service, sha, checkpointer?, mcp? }` | Connection refused / timeout -> `connection.status = "offline"` |
| Readiness | `GET /ready` | None | `200`/`503`: `{ status: "ready"\|"not_ready", checks: { database, redis, mcp_registry, dispatch_config, daemon_heartbeats } }` | If `/health` OK but `/ready` 503 -> `connection.status = "degraded"` |
| System Readiness | `GET /api/v1/system/readiness` | User | `{ status: "ready"\|"degraded"\|"needs_action", checked_at, checks: [...] }` | Optional supplement; ignore errors |
| Alert Badge | `GET /api/v1/system/notifications/badge` | User | `{ unread: number }` | Fallback `{ unread: 0 }` |
| Ops / Drain State | `GET /api/v1/dispatch/status/ops` | None (loopback) | `{ conductor_home, drain: { drained, path, set_at, reason }, busy: {...} }` | Fallback `{ drain: { drained: false, reason: "" }, busy: {} }` |
| Active Dispatches | `GET /api/v1/dispatch/status/active` | User | `{ dispatches: DispatchSummary[] }` | Fallback `{ dispatches: [] }` |
| Dispatch Detail | `GET /api/v1/dispatch/{dispatch_id}` | User | `DispatchSummary` (`id, goal, state, progress_pct, integrate_branch, approval_token, message, lines, outcomes, gates, spec_ref, liveness, cost, assignment`) | Return error to caller on explicit `dispatch.detail` |
| Start Dispatch | `POST /api/v1/dispatch` | User | Body `{ goal, workspace?, workers?, source_ref?, force? }` -> `201` `DispatchSummary` | Surface 400/404/409 `detail` cleanly |
| Approve Dispatch | `POST /api/v1/dispatch/{dispatch_id}/approve` | User | Body `{ note: "" }` -> `200` `DispatchSummary` | Surface 409 `detail` cleanly |
| Reject Dispatch | `POST /api/v1/dispatch/{dispatch_id}/reject` | User | Body `{ note: "", force: false }` -> `200` `DispatchSummary` | Surface 409 `detail` cleanly |
| Dispatch Workspaces | `GET /api/v1/dispatch-workspaces` | User | `{ workspaces: [{ workspace_id, user_id, name, path, git_remote, sandbox_policy, default_worker }] }` | Fallback `{ workspaces: [] }` |
| Autonomy Overview | `GET /api/v1/autonomy/overview` | User (`super_agent`) | `{ counts: {...}, sources, enabled_sources, router_model }` | On 404 (`Feature not enabled`) -> `tickets.available = false` |
| Tickets List | `GET /api/v1/autonomy/tickets` | User (`super_agent`) | Query `status?, failed?, attention?, q?, sort?, limit?, offset?` -> `{ tickets: TicketView[] }` | On 404/offline -> `tickets: []` |
| Outbox Queue | `GET /api/v1/autonomy/outbox?status=pending_approval&limit=50` | User (`super_agent`) | `{ replies: OutboxView[] }` | On 404/offline -> `replies: []` |
| Approve Outbox Reply | `POST /api/v1/autonomy/outbox/{outbox_id}/approve` | User (`super_agent`) | `200` `OutboxView` | Surface 404/409 `detail` |
| Reject Outbox Reply | `POST /api/v1/autonomy/outbox/{outbox_id}/reject` | User (`super_agent`) | `200` `OutboxView` | Surface 404/409 `detail` |
| Confirm Clarification | `POST /api/v1/autonomy/tickets/{ticket_id}/clarification/confirm` | User (`super_agent`) | Body `{ text?: string \| null }` -> `200` `TicketView` | Surface 404/409 `detail` |
| Retry / Approve Speculative Ticket | `POST /api/v1/autonomy/tickets/{ticket_id}/retry` | User (`super_agent`) | `200` `TicketView` | Surface 404/409 `detail` |
| Daemons List | `GET /api/v1/autonomy/daemons` | User (`super_agent`) | `{ daemons: DaemonView[] }` | On 404/offline -> `daemons: []` |
| Role Registry | `GET /api/v1/roles` | User | `{ revision, source, updated_at, roles: { router, planner, reviewer, worker }, hard_rules: [...] }` | Fallback `{ available: false, items: [], hardRules: [] }` |
| Collab Health | `GET /api/v1/collab/health` | None (loopback) | `{ ok: true, code: "ok", data: { mode, ... } }` | Fallback `{ healthy: false, collabMode: null }` |

### 4.3 SSE Streams

1. **Ticket Activity Stream**: `GET /api/v1/autonomy/tickets/{ticket_id}/activity/stream`
   - Optional resume header: `Last-Event-ID: <cursor>` (or query `?last_event_id=<cursor>`).
   - Frames:
     - `id: <cursor>`
     - `event: activity | output | status | end | timeout | error`
     - `data: <json>`
     - Keepalive comment: `: ping`
   - Worker parses SSE incrementally via `fetch` + `response.body.getReader()`, tracks `lastEventId`, reconnects with bounded exponential backoff (1s -> 2s -> 4s -> 8s -> max 30s) only while Conductor is online and a non-terminal ticket is active, and cleanly aborts on `deactivate()` or offline transition.
2. **Workspace Status Stream**: `GET /api/v1/workspaces/{workspace_id}/events`
   - Frames: `event: status`, `data: {"workspace_id", "computer_id", "status", "sandbox_state"?, "error"?, "stage"?}`, terminal on `running|error|deleted`, keepalive `: ping`, timeout `event: timeout`.

### 4.4 Local CLI Operations (`scripts/cond`)

Executable path: `<conductorRepoRoot>/scripts/cond` (auto-resolved from repo root).

- `cond up` — brings up backend (`127.0.0.1:8000`), web console (`5170`), and configured daemons. Run via `execFile(condPath, ['up'], { timeout: 60_000, maxBuffer: 2 * 1024 * 1024 })` with single-flight lock.
- `cond doctor --json` — checks port 5170, daemons, sandbox policy files, orphaned workers, schema drift. Run via `execFile(condPath, ['doctor', '--json'], { timeout: 30_000, maxBuffer: 2 * 1024 * 1024 })` with single-flight lock.
- `cond status --json` — optional CLI status probe (`timeout: 15_000`).

---

## 5. Status Bar & Notification Contract

Right-aligned status bar item `id: "cond-status"` (must NOT collide with `local.codexbar-status`'s left-aligned items):

| Condition | `text` | `icon` | `tone` | `tooltip` |
| --- | --- | --- | --- | --- |
| Offline | `Cond 离线` | `activity` | `neutral` | `Conductor 离线 (127.0.0.1:8000 不可达) — 点击刷新` |
| Degraded | `Cond 异常` | `warning` | `warning` | `Conductor 降级: <failed checks> — 点击刷新` |
| Online, approvals > 0 | `Cond ${running}跑·${approvals}待批` | `bell` | `warning` | `Conductor 在线: ${running} 运行中, ${approvals} 待审批 — 点击刷新` |
| Online, running > 0, approvals = 0 | `Cond ${running}跑` | `activity` | `accent` | `Conductor 在线: ${running} 运行中 — 点击刷新` |
| Online, idle | `Cond 在线` | `activity` | `success` | `Conductor 在线 (空闲) — 点击刷新` |

**Approval counts** = dispatches in `state === 'APPROVAL'` + pending outbox approvals (`outbox.length`).  
**Running counts** = active dispatches not in `APPROVAL | COMPLETE | ABORT | ERROR`.  
**Desktop notification**: When `notifyOnApproval` is true and a dispatch ID newly enters `APPROVAL` (deduped in memory/storage so each dispatch ID notifies once per approval transition), call:
`orca.host.call('notifications.show', { title: 'Conductor 待审批', body: `${dispatch.id.slice(0, 8)} · ${dispatch.goal.slice(0, 80)}` })`.

---

## 6. Hooks Contract (Strict Fail-Open)

Declared in `orca-plugin.json` with `"onError": "pass"`:

1. `workspace.create.after`:
   - Observe-only hook. Updates worker's cached Orca workspace context asynchronously (fire-and-forget, never awaits slow network I/O) and pushes `state:update` if a panel is open. Returns `undefined` immediately.
2. `agent.launch.before`:
   - Wrapped in `try { ... } catch { return next(event) }`.
   - Never blocks or denies agent launches. Optionally adds non-secret `CONDUCTOR_URL` to `event.env` ONLY for local workspaces when `baseUrl` is configured and non-empty (leaving SSH/WSL/remote launches untouched per Orca plugin authoring rules), or simply passes `next(event)` unchanged. Always completes synchronously (<5ms).

---

## 7. `orca-plugin.json` Summary

- `manifestVersion`: `2`
- `execution`: `"trusted-worker"`
- `id`: `"conductor"` (installs as `local.conductor`)
- `engines.orca`: `">=1.4.300"`
- `pluginApi`: `1`
- `main`: `"worker/main.mjs"`
- `contributes.mcpServers`: `["conductor-collab"]` (stdio via `uv run python -m collab_mcp --app orca`)
- `contributes.panels`: `["conductor-ops"]` (`ui: "html"`, `entry: "panel/index.html"`, `icon: "layers"`, `whenHidden: "keep"`)
- `contributes.statusBarItems`: `["cond-status"]` (`alignment: "right"`, `command: "conductor.refresh"`)
- `contributes.commands`: `conductor.refresh`, `conductor.daemon.up`, `conductor.daemon.doctor`, `conductor.dispatch.quick`
- `contributes.events`: `workspace.changed`, `workspace.created`, `agent.status.changed`
- `contributes.hooks`: `workspace.create.after` (`onError: "pass"`), `agent.launch.before` (`onError: "pass"`)
- `contributes.settings`: `baseUrl`, `webConsoleUrl`, `conductorRepoRoot`, `defaultDispatchMode`, `pollIntervalSec`, `notifyOnApproval`
- `capabilities`: `workspace:read`, `workspace:write`, `agent:read`, `notifications:show`, `storage:own`, `settings:own`, `secrets:own`
