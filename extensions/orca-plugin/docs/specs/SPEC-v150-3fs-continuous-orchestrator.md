# SPEC-v150: 3FS-Inspired Continuous Orchestrator & Reconciliation Hardening (`v15.0.0` / `v14.3.1`)

**Status**: Canonical (extends `SPEC-v140-backend-sdd-architecture.md`)  
**Scope**: `extensions/orca-plugin/worker/orchestrator/**`, `extensions/orca-plugin/tests/v143-*.test.mjs`, `extensions/orca-plugin/tests/v150-*.test.mjs`  
**Runtime**: Pure Node.js 20+ ESM, **zero runtime npm dependencies**, Orca Desktop native plugin APIs only.

---

## 1. Motivation & Design Analogies

Production multi-hour sessions on `v14.3.0` surfaced two classes of architectural friction:

1. **Reconciliation & Deduplication Edge Cases (`v14.3.1`)**:
   - Mutating merge/push dispatches reusing a common scratch report basename (e.g., `evo-timing-merge.md`) could falsely short-circuit in `0s` as green duplicates of an earlier blocked/incomplete pill.
   - Loose token-overlap matching (`tokHits >= 2`) without lifetime session ownership or time-window bounds could mis-bind a brand-new Orca session to an older failed pill.
2. **Continuous Multi-Hour Orchestration Bottlenecks (`v15.0.0`)**:
   - The Brain previously tracked multi-phase progress only when `dispatch_planner` was explicitly invoked, lacked deterministic chunk-sizing boundaries (allowing monolithic edit + full-test + merge workers), relayed shared facts through conversational prose, and lacked an explicit Submission Queue / Completion Queue (SQ/CQ) refill loop backed by acceptance oracles.

`v15.0.0` applies four core systems principles from DeepSeek's **3FS (Fire-Flyer File System)** to multi-agent orchestration:

| 3FS Mechanism | Conductor `v15.0.0` Equivalent | Module |
|---|---|---|
| **Stateless Meta Service + CAS Metadata** | Atomic `0600` CAS-versioned Goal & Chunk DAG (`meta-backlog.json`) with auto-seeding and deterministic termination contract | `worker/orchestrator/meta-backlog-store.mjs` |
| **Fixed-Size Atomic Chunking** | Deterministic Chunk Budget Gate (`<= 5` files, single lifecycle phase, `600s` soft budget) with split recommendations | `worker/orchestrator/chunk-budget-gate.mjs` |
| **CRAQ (Chain Replication with Apportioned Queries) + Leases** | Write-Chain (`dirty` -> Reviewer Chain Tail -> `committed`, monotonic `contextEpoch`), Read-Any 3-Tier Manifest (`L0/L1/L2` on disk at `craq-manifest.md`), and TTL File Leases | `worker/orchestrator/craq-context-store.mjs` |
| **USRBIO Asynchronous SQ/CQ Ring** | Submission Queue batch planner (dependency + lease + Fast/Long lane admission) & Completion Queue harvester (`sq_refill` vs `wake_brain_*` vs `goal_complete`) | `worker/orchestrator/sq-cq-loop.mjs` |

---

## 2. `v14.3.1` Live Production Fixes (`orca-session-reconciler.mjs`)

### 2.1 Anti-False-Green Deduplication & Non-Colliding Output Files
- **Mutating Dispatch Protection**: In `findDuplicateCompletedOrActiveDispatch` / `resolveDuplicateDispatchShortCircuit`, mutating/write tasks (`role` in `implement`/`debug`, `mode === 'build'`, or title/prompt containing `merge`/`push`/`合入`/`推送`/`合并`) **MUST NEVER** short-circuit solely because a prior completed pill shared the same `outputFile` basename.
- **Non-Colliding Output Naming**: `resolveNonCollidingOutputFile({ thread, outputFile, scratchDir })` deterministically appends `-r2`, `-r3`, ... when an `outputFile` basename already belongs to a different completed task so artifacts are never overwritten while new tasks execute normally.
- **Strict Short-Circuit Contract**: Duplicate short-circuit fires only when:
  1. Normalized title matches, no commit SHA / branch anchor differs, and the previous pill genuinely completed (not halted/blocked at a gate such as `未合并` / `未推送` / `红线`), **or**
  2. A read-only/`plan` task targets the exact same `outputFile` and anchors, **or**
  3. A matching live `working` Orca session is still running.
- **Explicit UI Attribution**: Genuinely short-circuited pills set `pill.livenessLabel = '已复用已有产物'` to distinguish artifact reuse from `0s` execution.

### 2.2 Strict 1-to-1 Lifetime Orca Session Ownership
- Before Pass 1 matching in `reconcileThreadOrcaSessions`, collect `claimedSessionIds` from **all** historical pills in the thread (including `done` and `reconciledFromOrca` pills) and `activeJobs`. Any session in `claimedSessionIds` **MUST NEVER** bind to another pill.
- Remove the loose `tokHits >= 2` heuristic from `matchPillToSession`. Legacy pills lacking `pill.orcaSessionId` match only when:
  1. At least one strong anchor matches (exact 7–10 hex commit SHA, exact branch name, or exact scratch filename), **and**
  2. `session.updatedAt` falls within `[pill.startedAt - 60_000, (pill.finishedAt || pill.startedAt) + 45 * 60_000]`.

---

## 3. `v15.0.0` 3FS Continuous Orchestrator Architecture

### 3.1 Acyclic Module Graph (Preserves `INV-SDD-1..6`)

```text
worker/orchestrator/
├── meta-backlog-store.mjs    # Leaf (node:* only, <= 650 LOC)
├── chunk-budget-gate.mjs     # Leaf (node:* only, <= 450 LOC)
├── craq-context-store.mjs    # Leaf (node:* only, <= 650 LOC)
├── sq-cq-loop.mjs            # Imports ONLY node:*, ./meta-backlog-store.mjs, ./lane-scheduler.mjs (<= 500 LOC)
├── orca-session-reconciler.mjs # <= 650 LOC (node:* + ../runtime/index.mjs)
├── turn-context-builder.mjs  # Wires autoSeedGoalBacklog + CRAQ L0/L1/L2 manifest -> SA_CRAQ_MANIFEST_FILE
├── goal-autopilot.mjs        # Wires evaluateGoalTerminationContract into evaluateGoalStopGuard
├── turn-step-dispatcher.mjs  # <= 1400 LOC; wires Chunk Budget Gate, resolveNonCollidingOutputFile, File Leases
├── async-job-plane.mjs       # <= 1450 LOC; wires CQ harvest + CRAQ dirty->committed tail promotion
├── freehand-protocol.mjs     # Concise prompt guidance for Chunk Budget (<= 5 files) & CRAQ shared manifest
└── index.mjs                 # Re-exports all 4 new modules via orchestrator barrel
```

Zero intra-domain circular imports exist across all 5 backend domains (`runtime`, `decision`, `knowledge`, `verification`, `orchestrator`).

### 3.2 Pillar 1: Stateless Meta Backlog Store (`meta-backlog-store.mjs`)

Persists an atomic `0600` symlink-safe JSON ledger at `<scratchDir>/meta-backlog.json`:

```json
{
  "schemaVersion": 1,
  "goalId": "goal_...",
  "objective": "Concise multi-phase engineering objective",
  "status": "active",
  "metaEpoch": 3,
  "mainHead": "abc1234",
  "createdAt": 0,
  "updatedAt": 0,
  "iteration": 1,
  "maxIterations": 24,
  "maxWallClockMs": 14400000,
  "quotaFloorPct": 15,
  "oracles": [
    { "id": "oracle-1", "cmd": "npm test", "description": "Unit tests", "status": "pending", "lastCheckedAt": null }
  ],
  "chunks": [
    {
      "id": "chunk-1",
      "title": "Implement parser",
      "role": "implement",
      "mode": "build",
      "brief": "...",
      "targetFiles": ["src/parser.mjs"],
      "dependsOn": [],
      "status": "pending",
      "lease": null,
      "retries": 0,
      "maxRetries": 2,
      "commitSha": "",
      "outputFile": "",
      "lastError": ""
    }
  ]
}
```

**Core Operations**:
- `loadMetaBacklog(scratchDir)` / `saveMetaBacklog(scratchDir, backlog)`: atomic temp-file + `rename` with `0600` permissions, symlink refusal, and realpath containment.
- `autoSeedGoalBacklog({ thread, userText, scratchDir, mainHead, nowMs })`: deterministically identifies multi-step / iterative / continuous engineering goals (even without `dispatch_planner`) and initializes/refreshes an active Meta Backlog without hijacking trivial single-line questions or read-only lookups.
- `upsertChunksToBacklog(backlog, chunks, { nowMs })`: idempotent upsert with DAG cycle detection over `dependsOn` (rejects cyclic graphs fail-closed).
- `transitionChunkState(backlog, chunkId, nextStatus, meta)`: enforces state transitions (`pending -> leased -> verify -> committed -> done`, plus `failed`/`blocked`), bumps `metaEpoch`, and records `lease` / `commitSha`.
- `expireStaleLeases(backlog, nowMs)`: reclaims expired chunk leases back to `pending`.
- `evaluateGoalTerminationContract({ backlog, remainingQuotaPct, nowMs })`: deterministic stop contract returning `{ shouldStop, reason, readyCount, inFlightCount, remainingCount, oraclesPassed, oraclesTotal }`. Refuses to stop while `pending`/`leased`/`verify` chunks remain or required oracles are not `pass`, unless a hard safety ceiling triggers (`maxIterations`, `maxWallClockMs`, `quotaFloorPct`, all remaining blocked, or user `paused`).
- `formatMetaBacklogL0Summary(backlog)`: compact `<= 600`-char L0 status digest for Brain and workers.

### 3.3 Pillar 2: Fixed-Size Atomic Chunk Budget Gate (`chunk-budget-gate.mjs`)

- Hard constants: `MAX_CHUNK_TARGET_FILES = 5`, `DEFAULT_CHUNK_SOFT_BUDGET_SEC = 600` (10 min).
- `evaluateChunkBudget({ role, mode, label, brief, command, targetFiles })`:
  - Detects monolithic bundles: (a) combining mutating edits + full test suite (`pytest` without target / `npm test` / `全量测试`) + `git merge`/`push` in one worker; (b) `> MAX_CHUNK_TARGET_FILES` explicit target files; (c) `>= 3` distinct lifecycle phases in a single worker brief.
  - Read-only single-concern slices and single-phase build slices (`<= 5` files) pass cleanly (`ok: true, severity: 'ok'`).
  - Returns `{ ok, severity: 'ok'|'warn'|'block', violations, suggestedChunks, extractedFiles, softBudgetSec }`.
- `formatChunkBudgetRejectionMessage(evalRes)`: concise bilingual guidance instructing Brain how to split oversized tasks into atomic parallel chunks.

### 3.4 Pillars 3 & 4: CRAQ 3-Tier Context Store & File Leases (`craq-context-store.mjs`)

Persists an atomic `0600` symlink-safe store at `<scratchDir>/craq-context.json`:
- **File Leases**:
  - `acquireFileLeases(store, { chunkId, jobId, agentId, files, ttlMs = 30*60_000, nowMs })`: checks active non-expired lease overlaps (`{ ok: false, conflicts }`) and atomically acquires disjoint file leases.
  - `releaseFileLeases(store, { chunkId, jobId })`: releases leases upon completion, failure, or cancellation.
  - `listActiveFileLeases(store, nowMs)`: purges expired leases and returns live lease map.
- **CRAQ Write-Chain / Read-Any**:
  - `proposeDirtyFact(store, { chunkId, kind, module, files, summary, commitSha, proposedBy, nowMs })`: appends a `dirty` fact (`summary <= 240` chars).
  - `commitFactTail(store, { factId, chunkId, verifiedBy, verdict = 'APPROVE', mainHead, nowMs })`: Chain Tail commit — promotes matching `dirty` facts to `committed` and bumps `contextEpoch += 1` (and updates `mainHead` when supplied); marks `superseded` on `REJECT` / `CHANGES_REQUESTED`.
  - `detectContextDrift({ baseMainHead, baseEpoch, currentMainHead, currentEpoch })`: returns `{ drifted, headChanged, epochDelta, advisory }`.
- **3-Tier Context Manifest (Zero-Middleman Read-Any)**:
  - `renderThreeTierContextManifest({ store, backlogL0, role, targetFiles, focusModule, baseMainHead, maxChars = 3200, nowMs })`:
    - **L0 (~500 tokens)**: Goal L0 summary, `contextEpoch`, `mainHead`, active File Leases, and drift advisory.
    - **L1 (CRAQ Facts)**: Relevant `committed` facts ranked by `targetFiles` / `focusModule`; when `role === 'review'`, **also** includes `dirty` facts awaiting Tail verification while isolating `implement` workers to `committed` facts only.
    - **L2 (Cold Pointers)**: Compact pointer list to chunk artifacts (`scratch/chunks/<chunkId>.md`).
  - `writeCraqManifestFile(store, scratchDir, opts)`: atomically writes `<scratchDir>/craq-manifest.md` (`0600`, symlink-safe) exposed to Brain grounding via `SA_CRAQ_MANIFEST_FILE`.

### 3.5 Pillar 5: USRBIO-Style SQ/CQ Continuous Iteration Loop (`sq-cq-loop.mjs`)

- **Submission Queue (`planSubmissionBatch`)**: Evaluates ready chunks whose `dependsOn` are all `committed`/`done`, excludes chunks with active File Lease conflicts, and applies Fast/Long lane admission (`canAdmitWorkerOnLane`), returning `{ toDispatch, deferredByLane, deferredByLease, deferredByDeps }`.
- **Completion Queue (`harvestCompletionBatch`)**: Applies chunk completion transitions (`build` chunks move to `verify` unless `verifyRequired === false`; `review`/`research`/`test` chunks move to `committed`/`done`), computes batch progress state, and returns `{ action: 'sq_refill' | 'wake_brain_replan' | 'wake_brain_oracle_verify' | 'goal_complete' | 'halt_circuit_breaker', reason, nextReadyChunks, summary }`.

---

## 4. End-to-End Wiring Contracts

1. **Pre-Turn Grounding (`turn-context-builder.mjs`)**:
   - On non-wakeup user turns with a `scratchDir`, calls `autoSeedGoalBacklog` (strict fail-open) so multi-step goals immediately receive a durable `meta-backlog.json`.
   - Loads `meta-backlog.json` + `craq-context.json`, generates `<scratchDir>/craq-manifest.md` via `writeCraqManifestFile`, and injects `[3FS Meta Backlog & CRAQ Shared Context · SA_CRAQ_MANIFEST_FILE=<path>]` into turn grounding.
2. **Goal Stop Guard (`goal-autopilot.mjs`)**:
   - `evaluateGoalStopGuard` loads `<scratchDir>/meta-backlog.json` (when `scratchDir` is provided or stored on `thread`) and invokes `evaluateGoalTerminationContract`.
   - When Meta Backlog still has unfinished chunks or unverified acceptance oracles (and no safety ceiling / read-only / human-blocker / in-flight job applies), `evaluateGoalStopGuard` intercepts premature `reply` stops and rolls the Brain forward with backlog + oracle status.
3. **Dispatch & File Lease Lifecycle (`turn-step-dispatcher.mjs`)**:
   - Applies `resolveNonCollidingOutputFile` before launching mutating workers whose `outputFile` collides with a distinct completed task.
   - Evaluates `evaluateChunkBudget` on worker dispatches, emitting `chunk.budget_advisory` telemetry (and attaching split guidance to `pill.chunkBudgetAdvisory` / loop feedback when `severity !== 'ok'`) while remaining non-breaking for existing single-slice flows.
   - Acquires CRAQ File Leases (`acquireFileLeases`) when target files are declared on mutating dispatches and releases them (`releaseFileLeases`) in `finally` on completion, error, or cancellation; proposes a `dirty` CRAQ fact on successful mutating worker completion.
4. **CQ Harvesting & CRAQ Chain Tail Commit (`async-job-plane.mjs`)**:
   - On background worker settlement (`proceedWithWakeup` / `triggerAsyncJobWakeup`), releases job file leases, harvests completion state via `harvestCompletionBatch` when an active Meta Backlog matches the job/chunk, and performs CRAQ Tail promotion (`commitFactTail`) when a `review` worker finishes with verdict `approved` (`APPROVE`) or `changes_requested`/`rejected` (`CHANGES_REQUESTED`/`REJECT`), re-rendering `craq-manifest.md` atomically.
5. **Dispatcher Prompt Discipline (`freehand-protocol.mjs`)**:
   - Concisely directs Brain to honor atomic Chunk Budgets (`<= 5` files, single lifecycle phase, `<= 10m` target) and direct workers to read the shared CRAQ manifest (`$SA_CRAQ_MANIFEST_FILE`) instead of relaying lengthy prose.

---

## 5. Verification & Architectural Invariants (`INV-3FS-1..6`)

| ID | Invariant | Verification |
|---|---|---|
| `INV-3FS-1` | All `SPEC-v140` invariants remain green (`0` files `> 1500` LOC, core orchestrators `<= 1400` LOC, `async-job-plane.mjs <= 1450` LOC, `0` duplicate blocks, `0` intra-domain cycles, `sa-entropy >= 88`). | `tests/v140-sdd-backend-architecture.test.mjs` |
| `INV-3FS-2` | Mutating dispatches never falsely short-circuit on output basename collision, and Orca sessions enforce strict 1-to-1 lifetime ownership with anchor + time-window guards. | `tests/v143-orca-reconcile-and-dedup.test.mjs` |
| `INV-3FS-3` | Meta Backlog enforces `0600` symlink-safe CAS writes, DAG cycle rejection, stale lease expiry, SQ lane/lease scheduling, and oracle-gated termination safety ceilings. | `tests/v150-meta-backlog-sqcq.test.mjs` |
| `INV-3FS-4` | Chunk Budget detects monolithic bundles and CRAQ enforces lease exclusivity, `dirty -> committed` Tail promotion + `contextEpoch` bump, drift detection, and reviewer-vs-implementer tier visibility. | `tests/v150-chunk-budget-craq.test.mjs` |
| `INV-3FS-5` | End-to-end integration connects auto-seeded Meta Backlog -> SQ refill -> Chunk Budget -> File Leases -> CRAQ `dirty -> committed` -> `goal-autopilot` continuation until acceptance oracles pass. | `tests/v150-integration-e2e.test.mjs` |
| `INV-3FS-6` | All new stores write atomically (`0600`, symlink-safe) under thread `scratch/` with zero credentials or external npm dependencies. | All `v150-*.test.mjs` suites |
