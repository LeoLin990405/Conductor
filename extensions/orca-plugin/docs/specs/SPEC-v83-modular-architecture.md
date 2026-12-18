# SPEC-v83-modular-architecture — `supervisor-chat.mjs` Modular Decomposition

- **Status**: Normative (Conductor v8.3)
- **Branch**: `feat/v83-sdd-tdd-edd-modular`
- **Owner Scope**:
  - `extensions/orca-plugin/worker/chat-ipc-transport.mjs` (NEW)
  - `extensions/orca-plugin/worker/chat-thread-store.mjs` (NEW)
  - `extensions/orca-plugin/worker/chat-routing-helpers.mjs` (NEW)
  - `extensions/orca-plugin/worker/supervisor-chat.mjs` (REFACTOR — orchestrator + 100% backwards-compatible re-exports)
  - `extensions/orca-plugin/tests/v83-modular-decomposition.test.mjs` (NEW TDD contract suite)
- **Out of Scope (DO NOT MODIFY)**: `main.mjs`, `decision-harness.mjs`, `decision-model.mjs`, `headless-runner.mjs`, `freehand-runtime.mjs`, `event-store.mjs`, `model-identity.test.mjs`.

---

## 1. Problem Statement & Architectural Goal

`extensions/orca-plugin/worker/supervisor-chat.mjs` has grown to **5,669 lines**, mixing four distinct concerns in a single file:

1. **Orca IPC Wire-Transport Serialization** (snapshot slimming under Orca's 256 KiB push / 1 MiB RPC limits).
2. **Thread Persistence & Workspace Grounding** (atomic `0600` disk I/O, crash-restart recovery, disk compaction, wakeup/title formatting, workspace briefs, git changed-file deltas).
3. **Pure Routing, Batch & Approval Helpers** (6-tier single unified worker dispatch authority, parallel batch worktree/scratch collision analysis, dispatch override application, attention lookup, thread summary projection).
4. **Stateful Runtime Orchestration** (`createSupervisorChatManager` — Freehand loop, async job queue, SSE streaming, abort controllers, `memfw` bridge, 4-gate Decision Harness calls).

Decomposing concerns (1)–(3) into three pure, dependency-acyclic modules isolates testable contracts, eliminates hidden closure coupling, and reduces `supervisor-chat.mjs` meaningfully (**hard TDD regression gate: >= 900 lines removed, i.e., `<= 4,769` lines; architectural target: `< 4,200` lines**).

---

## 2. Module Dependency Graph & Acyclicity Invariant

```text
supervisor-chat.mjs  (stateful manager + backwards-compatible re-exports)
  ├── imports ./chat-ipc-transport.mjs     (pure JSON/UTF-8 byte-budgeting; zero fs/child_process)
  ├── imports ./chat-thread-store.mjs      (fs/os/path/crypto + fleet-hosts + model-identity + headless-runner + project-briefs)
  └── imports ./chat-routing-helpers.mjs   (path + freehand-runtime + headless-runner + decision-model + super-agent)
```

### Hard Boundary Invariants
- **INV-MOD-1 (Strict Acyclicity)**: None of `chat-ipc-transport.mjs`, `chat-thread-store.mjs`, or `chat-routing-helpers.mjs` may import `supervisor-chat.mjs` (directly or transitively).
- **INV-MOD-2 (Zero Closure State)**: Extracted helpers MUST be pure functions (or explicit-path sync I/O in `chat-thread-store.mjs`) with zero module-level mutable thread/job state.
- **INV-MOD-3 (100% Backwards-Compatible Re-Exports)**: Every symbol exported by `supervisor-chat.mjs` prior to v8.3 MUST remain exported with identical signature and runtime behavior.

### Required Preserved Exports from `supervisor-chat.mjs` (All 17 Baseline Symbols)

| Symbol | New Owning Module | Re-exported by `supervisor-chat.mjs` |
|---|---|---|
| `MAX_TRANSPORT_SNAPSHOT_BYTES` | `chat-ipc-transport.mjs` | YES |
| `slimSnapshotForTransport` | `chat-ipc-transport.mjs` | YES |
| `DEFAULT_THREADS_PATH` | `chat-thread-store.mjs` | YES |
| `compactThreadsForDisk` | `chat-thread-store.mjs` | YES |
| `buildInstantWorkspaceBrief` | `chat-thread-store.mjs` | YES |
| `isConcreteWorktreeSelector` | `chat-thread-store.mjs` | YES |
| `inferLegacyAnchorWorktree` | `chat-thread-store.mjs` | YES |
| `formatCleanWakeupWorkerLabel` | `chat-thread-store.mjs` | YES |
| `buildWakeupJobExcerpt` | `chat-thread-store.mjs` | YES |
| `isWorkbenchArtifactPath` | `chat-thread-store.mjs` | YES |
| `diffChangedFiles` | `chat-thread-store.mjs` | YES |
| `mergeChangedFileLists` | `chat-thread-store.mjs` | YES |
| `analyzeParallelBatchPlan` | `chat-routing-helpers.mjs` | YES |
| `matchUserExplicitAgent` | `chat-routing-helpers.mjs` | YES |
| `resolveUnifiedWorkerDispatch` | `chat-routing-helpers.mjs` | YES |
| `SUPERVISOR_BRAINS` | `supervisor-chat.mjs` | YES (stays in orchestrator) |
| `createSupervisorChatManager` | `supervisor-chat.mjs` | YES (stays in orchestrator) |

---

## 3. Module Contracts & Schemas

### 3.1 `worker/chat-ipc-transport.mjs`

**Purpose**: Pure, deterministic IPC serializer guaranteeing every panel snapshot stays within Orca Host limits (`panels.post` <= 256 KiB, `panels.handle` RPC <= 1 MiB) while preserving all decision-harness and human-in-the-loop safety signals.

#### Exported Symbols & Signatures
- `MAX_TRANSPORT_SNAPSHOT_BYTES`: `number` = `180 * 1024` (184,320 bytes).
- `toPureJson(obj)`: `any` — strips `undefined`, functions, symbols, and non-serializable prototype state via `JSON.parse(JSON.stringify(obj))`.
- `slimDelegationForTransport(delegation, { isRecentMsg = false } = {})`: `SlimDelegation`
  - Always preserves: `key`, `title`, `role`, `agentId`, `status`, `elapsedMs`, `traceCount`, `changedFileCount`, `hasFullDetail`, plus optional metadata (`agentLabel`, `vendor`, `jobId`, `async`, `startedAt`, `finishedAt`, `execMode`, `effort`, `modelUsed`, `modelProvider`, `modelSource`, `contextPreset`, `reviewVerdict`, `failoverNote` <= 180 chars, `error` <= 260 chars, `exitCode`, `isolatedBranch`, `mergeConflictBranch`, `outputLength`).
  - When `status === 'working'`: retains `progressTail` (last 240 chars), `traceEvents` (last 12), and watchdog fields (`timeoutSec`, `maxSec`, `idleSec`, `extendedSec`, `activityState`, `idleMs`, `procCount > 1`).
  - When settled and `isRecentMsg && !logPath`: retains `output` capped to 320 chars + `'…'`.
- `slimDispatchApprovalForTransport(approval)`: `SlimDispatchApproval`
  - Unsettled (`!resolvedAt && !decision && status === 'pending'`): returned intact so UI renders full approval card.
  - Settled: retains `id`, `status`, `decision`, `resolvedAt`, **`guardTriggered` (MUST be preserved when truthy)**, and per-item `{ index, isWorker, label, role, agentId, model, mode, effort, context, guardVerdict? }` (**`guardVerdict` MUST be preserved when present**).
- `slimMessageForTransport(message, { isRecentMsg = false, contentCap = 6000 } = {})`: `SlimMessage`
  - Caps `content` to `contentCap`, `recalledMemories` to 4 items (`id`, `title` <= 96, `layer`, recent `excerpt` <= 140), `intro` <= 240, `diffStat` <= 400, `error` <= 320.
  - **MUST preserve**: `groundingCheck`, `dispatchApproval` (via `slimDispatchApprovalForTransport`), `attention`, `savedToMemfw`, `meter`, `resumeCount`, async wakeup fields (`isAsyncWakeup`, `wakeupJobId`, `wakeupJobTitle`, `wakeupJobStatus`, `wakeupWorkerLabel`, `wakeupElapsedSec`).
- `slimSnapshotForTransport(snap, { maxBytes = MAX_TRANSPORT_SNAPSHOT_BYTES } = {})`: `SlimSnapshot`
  - Stage 1: caps `activeThread.messages` to latest `48` (`omittedMessageCount`), `overview.activeWorkers` to `20` (`progressTail` <= 160), `experience.recent` to last `15`.
  - Stage 2 (if UTF-8 bytes > `maxBytes`): trims older messages (`0 .. length - 5`) to `content <= 600`, clears older delegation `output`/`progressTail`/`traceEvents` and `recalledMemories`.
  - Stage 3 (if still > `maxBytes`): keeps latest `14` messages while incrementing `omittedMessageCount` and **never silently dropping an unanswered `attention` message** (if an unanswered attention exists outside the last 14, preserve it).
  - Stage 4 (if still > `maxBytes`): clears `experience.recent`.

#### Failure Modes
- Non-object / `null` / `undefined` inputs: **fail-open** (return input unchanged without throwing).
- Circular or BigInt values inside `toPureJson`: MUST NOT crash snapshot delivery; callers pass plain POJOs, and `toPureJson` returns pure JSON-cloned output.

---

### 3.2 `worker/chat-thread-store.mjs`

**Purpose**: Durable persistence, crash recovery, compaction, thread/wakeup formatting, and pure workspace/git-delta utilities for `~/.conductor/super-threads.json`.

#### Exported Symbols & Signatures
- `DEFAULT_THREADS_PATH`: `string` = `path.join(os.homedir(), '.conductor', 'super-threads.json')`.
- `MAX_PERSISTED_THREADS`: `number` = `30`.
- `MAX_PERSISTED_MSGS_PER_THREAD`: `number` = `120` (caps unbounded message history on disk while keeping newest messages intact).
- `compactThreadsForDisk(threads)`: `Thread[]`
  - Slices to `MAX_PERSISTED_THREADS`.
  - Slices per-thread `messages` to latest `MAX_PERSISTED_MSGS_PER_THREAD` when exceeded.
  - On settled messages (`status` not in `['thinking', 'delegating', 'synthesizing']`): slims `recalledMemories` to `<= 6` items (`title` <= 120, `snippet` <= 140), trims settled delegation `output` to `<= 1200` chars when `logPath` exists, and trims `traceEvents` to last `30`.
- `loadThreadsSync(storePath, { validateHostFn, getLocalHostIdFn } = {})`: `Thread[]`
  - Parses JSON array from `storePath`; on missing/corrupt/non-array file, **fail-open** to `[]`.
  - Crash/restart recovery invariants:
    - Forces `th.engine = 'freehand'`.
    - Validates `th.targetHost` via `validateFleetHostId` (fallback to local host ID on error).
    - Pins legacy unpinned threads (`!isConcreteWorktreeSelector`) via `inferLegacyAnchorWorktree(th)`.
    - Converts in-flight assistant messages (`thinking | delegating | synthesizing`) to `status: 'error'` with recovery hint.
    - Expires unresolved `awaiting_dispatch` / pending `dispatchApproval` (`decision: 'expired'`, `status: 'expired'`, `resolvedAt`).
    - Marks `working | pending` delegations as `status: 'cancelled'`.
- `saveThreadsSync(threads, storePath)`: `void`
  - Ensures parent dir (`recursive: true`), compacts via `compactThreadsForDisk`, writes to `${storePath}.${pid}.${rand6}.tmp` with mode `0o600`, `fs.chmodSync(tmp, 0o600)`, then atomic `fs.renameSync(tmp, storePath)`.
- `extractCleanThreadTitle(rawText, { fallback = '新协作对话', maxChars = 36 } = {})`: `string`
  - Strips leading slash commands, markdown fences/headings, ANSI escapes, and collapses whitespace into a single clean title `<= maxChars`.
- `formatCleanWakeupWorkerLabel(agentLabel, agentId, modelUsed)`: `string`
  - Normalizes model identity via `formatModelIdentity`, strips trailing `· 默认`, avoids duplicate `Agent · Agent`.
- `buildWakeupJobExcerpt(pill, maxChars = 360)`: `string`
  - Extracts readable output via `extractReadableOutput`, drops `[sa-worker]` and `{"type":` protocol lines, joins up to 5 non-empty lines capped to `maxChars`.
- `isConcreteWorktreeSelector(sel)`: `boolean`
- `inferLegacyAnchorWorktree(thread)`: `{ path: string, name: string } | null`
- `buildInstantWorkspaceBrief(worktreePath)`: `string` (<= 1,800 chars; read-only).
- `isWorkbenchArtifactPath(filePath)`: `boolean` (filters `.orca/**`, `*.superagent`, `*.memhub`).
- `diffChangedFiles(beforeList, afterList)`: `Array<{ status: string, path: string }>`
- `mergeChangedFileLists(uncommitted, committed)`: `Array<{ status: string, path: string }>` (<= 60 entries).

#### Failure Modes
- Corrupt or truncated JSON in `loadThreadsSync`: **fail-open** returning `[]` (never crashes plugin activation).
- `saveThreadsSync` disk error: temp file never partially overwrites live `super-threads.json` (atomic rename invariant); error propagates to caller (`flushPersist`) which catches and logs without crashing the turn.
- File permission invariant: persisted thread store MUST always be `0o600` (never world-readable).

---

### 3.3 `worker/chat-routing-helpers.mjs`

**Purpose**: Pure, deterministic routing, parallel batch safety, human dispatch-approval override rewriting, and thread status projection.

#### Exported Symbols & Signatures
- `USER_AGENT_MENTION_PATTERNS`: frozen map of canonical agent ID -> `RegExp` for explicit user mentions.
- `analyzeParallelBatchPlan(batchEntries = [])`: `{ repoBuildEntries: Entry[], scratchOnlyEntries: Entry[], conflictingFiles: Map<string, Entry[]> }`
  - Distinguishes true repo-modifying `build` workers from scratch-only writers (explicit read-only repo constraint + scratch target + no repo-write intent) so scratch-only tasks skip wasteful git worktree clones.
  - Detects same-scratch-file write collisions (`>= 2` writers targeting the same basename) so colliding writers serialize while disjoint workers execute in parallel.
- `matchUserExplicitAgent(userText, specAgent, roster = [])`: `Agent | null`
  - Returns an eligible (`available && !depleted`) roster agent ONLY when the Brain specified `--agent <x>` AND `userText` genuinely mentions that agent/vendor. Prevents silent routing hijack.
- `resolveUnifiedWorkerDispatch({ spec, userText, roster, livePolicy, learnedRec, decision, learningMode, pairedReviewer, excludeVendors })`: `{ agent, authority, profile, costProfile }`
  - Enforces the 6-tier Single Unified Routing Authority:
    1. `user-explicit` (user explicitly named agent in `userText`)
    2. `role-binding` (pinned `livePolicy.roleBindings[role]`)
    3. `paired-reviewer` (locked cross-vendor reviewer for `review` after `implement`)
    4. `fugu-trusted` (scoped trusted rule, disabled when `learningMode === 'shadow'`)
    5. `decision.engine` / `local-bandit` / `fugu-posterior` (active when `learningMode` is neither `shadow` nor `auto_trusted`)
    6. `codexbar-fallback` (`pickBestAgent`)
  - **Model-leak invariant**: Never leaks a foreign vendor's `--model` flag onto a rerouted agent when `!resolvedAgentMatchesSpec` and `authority !== 'user-explicit'`.
- `applyApprovedDispatchOverrides({ bashActions, approvalItems, overrideItems = [], rememberRole = false, rewriteCommandFn = rewriteSaWorkerCommand })`:
  - Returns `{ approvedBashActions, updatedItems, roleBindingPatch, roleProfilePatch }`.
  - Pure transformation of pending `bashActions` using user overrides indexed by `item.index`, setting `chosen`, `userOverrode`, rewriting the `sa-worker` command, and building `roleBindingPatch` / `roleProfilePatch` when `rememberRole === true` for valid roles (`architect | implement | review | research | debug`).
- `findUnansweredAttention(thread)`: `{ msgId: string, attention: object, createdAt: number } | null`
  - Scans `thread.messages` from newest to oldest for `role === 'assistant' && m.attention && !m.attention.answeredAt`.
- `buildThreadSummary(thread, { runningJobsCount = 0 } = {})`: `{ id, title, worktreeSelector, worktreePath, worktreeName, brainId, targetHost, messageCount, updatedAt, createdAt, status, hasUnansweredAttention, runningJobsCount, lastPreview }`
  - Pure sidebar list projection of a thread without mutating `thread`.
- Optional pure helpers migrated if needed to hit the `< 4,200` line target: `detectVerifiedTestPass(output)`, `shellQuote(str)`, `serializeJobSummary(job)`, `collectThreadJobsHistory(thread, limit)`.

#### Failure Modes
- Unknown/depleted/excluded agent in `resolveUnifiedWorkerDispatch`: **fail-closed** on eligibility (never returns a depleted, unavailable, or `excludeVendors`-matched agent; falls through to next priority tier or `codexbar-fallback`).
- Invalid override indices in `applyApprovedDispatchOverrides`: ignored safely (non-worker actions pass through unmodified).

---

## 4. Size & Quality Acceptance Gates

| Gate ID | Criterion | Threshold / Expected Result |
|---|---|---|
| `MOD-G1` | Backwards-compatible exports | All 17 baseline exports of `supervisor-chat.mjs` remain exported and pass 100% of existing 177+ `test:conductor` tests untouched. |
| `MOD-G2` | Line-count reduction | `supervisor-chat.mjs` drops by `>= 900` lines from 5,669 baseline (TDD regression guard `<= 4,769`; v8.3 target `< 4,200` lines). |
| `MOD-G3` | Acyclicity | Zero imports of `supervisor-chat.mjs` in any of the 3 extracted modules. |
| `MOD-G4` | IPC budget & Decision Harness retention | `slimSnapshotForTransport` keeps UTF-8 output `<= maxBytes` (default 180 KiB) while preserving `groundingCheck`, `guardTriggered`, `guardVerdict`, and unanswered `attention`. |
| `MOD-G5` | Atomic persistence & `0600` mode | `saveThreadsSync` writes via temp file + `0600` + atomic rename; `loadThreadsSync` recovers interrupted turns/approvals and fails open on corrupt JSON. |
| `MOD-G6` | Routing determinism | `resolveUnifiedWorkerDispatch` respects all 6 priority tiers, blocks cross-vendor model leakage, and `analyzeParallelBatchPlan` detects same-scratch collisions while keeping scratch-only writers out of `repoBuildEntries`. |
| `MOD-G7` | Privacy / Hygiene | Zero PII/personal paths/secrets in all new and modified files; zero edits to pre-existing dirty files. |

---

## 5. SDD / TDD / AIDD / EDD Verification Matrix

| Pillar | Verification Artifact / Command | Pass Condition | Auditor Check |
|---|---|---|---|
| **SDD** | `docs/specs/SPEC-v83-modular-architecture.md` | All exported signatures, schemas, invariants, and failure modes match implementation 1:1. | `qa-auditor` diffs exports against Section 2–3. |
| **TDD** | `TMPDIR=/tmp node --test extensions/orca-plugin/tests/v83-modular-decomposition.test.mjs` | Tests written red-first; direct unit coverage of all 3 new modules + `supervisor-chat.mjs` line-count regression assertion. | 100% pass, 0 skipped. |
| **AIDD** | `TMPDIR=/tmp npm run test:conductor` & `npm run build:panels && npm run validate:all` | Full regression suite (177+ baseline + new v8.3 tests), panel bundle build, and manifest/contract validation pass with zero regressions. | All commands exit 0. |
| **EDD** | Transport preservation of `groundingCheck` / `guardTriggered` / `guardVerdict` + `events.jsonl` compatibility | Downstream `trace-evaluator.mjs` and UI badges receive intact 4-state judge metadata after IPC slimming and disk reload. | Verified via round-trip test in `v83-modular-decomposition.test.mjs`. |
