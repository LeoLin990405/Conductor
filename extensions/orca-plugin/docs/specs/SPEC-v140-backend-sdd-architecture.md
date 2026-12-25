# SPEC-v140: Conductor Backend SDD Architecture & Module Contracts (`v14.0.0`)

**Status**: Canonical (supersedes `SPEC-v83-modular-architecture.md` for `v9.0`–`v14.0` capabilities)  
**Scope**: `extensions/orca-plugin/worker/**` & `extensions/orca-plugin/bin/sa-*`  
**Runtime**: Pure Node.js 20+ ESM, **zero runtime npm dependencies**, Orca Desktop native plugin APIs only.

---

## 1. Purpose & Motivation

Between `v8.3` and `v13.8`, Conductor evolved rapidly with 12 major architectural subsystems (Prefix Ledger, Security Guard, Router Calibration, Anti-Entropy Audit, L1×L2 Subagent Fan-Out, Planner-Dispatcher Separation, Free-Tier Demotion, Mid-Run Checkpoint Handoff & Post-Restart Recovery, Universal Subagents + Managed `pi` Extension, Orca `1.4.322` Hybrid Native Harness, and Goal-Driven Iterative Autopilot).

While the 5-domain DAG remained clean, 9 backend modules crossed the `1,500`-line modularity ceiling (`sa-entropy` baseline: **78/100**, `oversizedFiles: 9`, `duplicateBlocks: 1`). This specification establishes the **Spec-Driven Development (SDD)** architectural contract for `v14.0.0`, decomposing every oversized module along cohesive responsibility seams with **100% backward-compatible barrel exports** and machine-verified invariants.

---

## 2. Five-Domain Acyclic DAG Contract

```text
worker/
├── main.mjs                # Thin Orca plugin worker composition root (< 650 LOC)
├── index.mjs               # Unified 5-domain namespace barrel
├── runtime/                # Layer 0: DAG deps = []
├── decision/               # Layer 0: DAG deps = []
├── knowledge/              # Layer 1: DAG deps = ['decision']
├── verification/           # Layer 1: DAG deps = ['decision']
└── orchestrator/           # Layer 2: DAG deps = ['runtime', 'decision', 'knowledge']
```

### Hard Invariants (`INV-SDD-1..6`)

| ID | Invariant | Enforcement |
|---|---|---|
| `INV-SDD-1` | **Zero Oversized Modules**: Every `.mjs` file in `worker/` is `<= 1500` lines (`oversizedFiles === 0`). Key orchestrator cores (`supervisor-chat.mjs`, `turn-executor.mjs`, `turn-step-dispatcher.mjs`, `scheduler.mjs`) remain `<= 1400` lines. | `sa-entropy` + `v140-sdd-backend-architecture.test.mjs` |
| `INV-SDD-2` | **Zero Duplicate Logic Blocks**: `duplicateBlocks === 0` across `worker/` (e.g., POSIX process-group termination shared via `runtime/process-group.mjs`). | `sa-entropy` + `v140-sdd-backend-architecture.test.mjs` |
| `INV-SDD-3` | **Zero Intra-Domain Circular Imports**: Acyclic import graph inside **all 5 domains** (`runtime`, `decision`, `knowledge`, `verification`, `orchestrator`), not only across domains. | `v140-sdd-backend-architecture.test.mjs` |
| `INV-SDD-4` | **Strict Cross-Domain Barrel Discipline**: Cross-domain imports and `bin/sa-*` CLIs import exclusively via `../<domain>/index.mjs` (or `./<domain>/index.mjs` from `worker/main.mjs`). Root `worker/` contains only `main.mjs` and `index.mjs`. | `backend-architecture.test.mjs` |
| `INV-SDD-5` | **Engineering Health Floor**: `sa-entropy --cwd .` deterministic health score `>= 85/100` (baseline `78/100`). | `v140-sdd-backend-architecture.test.mjs` |
| `INV-SDD-6` | **Zero Breaking Public API Regressions**: Every symbol previously exported from `worker/<domain>/index.mjs` or any split parent module remains exported (parent modules re-export extracted sibling modules) and all existing 623+ tests pass unchanged. | `npm run test:conductor` + `eval:edd` + `validate:all` |

---

## 3. Domain Module Decomposition Plan (9 Oversized Files -> 0)

### 3.1 `worker/runtime/` (`DAG -> []`)
- **`cli-command-builders.mjs` (`2044` -> `<= 1100` LOC)** splits cleanly along its 3 orthogonal responsibilities:
  1. `model-identity-prober.mjs`: `parseModelIdentity`, `formatModelIdentity`, `readDshRuntimeModel`, `readZcodeConfiguredProvider`, `resolveZcodeModelArg`, `readClaudeDefaultModel`, `resolveClaudeModelArg`, `readQwenDefaultModel`, `resolveEffectiveModelLabel`.
  2. `vendor-capability-matrix.mjs`: `SLASH_COMMAND_CATALOG`, `VENDOR_CAPABILITY_PROFILES` (all 15 vendors with `orcaNativeHarness`, `orcaNativeTransport`, `supportsSubagents`, `maxParallelSubagents`), `resolveProfile`, `parseSlashInput`, `resolveVendorSlashDispatch`, `selectBestVendorForSlash`, `buildCapabilityMatrix`, `expandSlashCommandPrompt`, `getSubagentToolHint`.
  3. `cli-command-builders.mjs`: `CLI_CAPABILITIES`, `CONTEXT_PRESETS`, `PI_SUBAGENT_EXT_PATH`, `resolveWorkerExecutionProfile`, `resolveClaudeMcpIsolationMode`, `resolveClaudeMcpArgs`, `buildHeadlessCommandSpec`, `loadDeepSeekEnvKey` + re-exports of (1) & (2).
- **`process-group.mjs`** (new shared helper): `terminateProcessTree(child, { useProcessGroup, sig, hardDelayMs })` reused by both `cli-runner.mjs` and `pi-subagent-ext.mjs` (eliminating `duplicateBlocks: 1 -> 0`).
- **Existing focused runtime modules preserved**: `cli-event-parsers.mjs`, `cli-runner.mjs`, `fleet-worktree.mjs`, `pi-subagent-ext.mjs`, `orca-native-harness.mjs`.

### 3.2 `worker/knowledge/` (`DAG -> ['decision']`)
- **`memfw-briefs.mjs` (`1796` -> `<= 1250` LOC)**:
  - Extract `memfw-cli-adapter.mjs` (local `memfw` CLI invocation, search/list/handoff/supersede/topic-archive transport helpers).
  - `memfw-briefs.mjs` retains recall planning, Sigma Delayed Memory Gate, and brief synthesis + re-exports `memfw-cli-adapter.mjs`.
- **`skill-hub.mjs` (`1786` -> `<= 1250` LOC)**:
  - Extract `skill-hub-materializer.mjs` (per-worker skill/MCP name validation, `scanSkillContent` gating, isolated skills/MCP file materialization, and dispatch context builder).
  - `skill-hub.mjs` retains pack registry, sync, search, and CRUD + re-exports `skill-hub-materializer.mjs`.
- **`memory-proposal.mjs` (`1701` -> `<= 1200` LOC)**:
  - Extract `memory-proposal-store.mjs` (atomic `0600` stage/drain ledger persistence, commit/undo execution, `deleteMemfwMemory`).
  - `memory-proposal.mjs` retains extraction, taint checks (`taintCheckMemoryProposal`), normalization, and bundle building + re-exports `memory-proposal-store.mjs`.

### 3.3 `worker/verification/` (`DAG -> ['decision']`)
- **`entropy-audit.mjs` (`1545` -> `<= 1250` LOC)**:
  - Extract `skill-regression-gate.mjs` (`evaluateSkillRegressionGate` 5-dim AND gate + regression report formatters).
  - `entropy-audit.mjs` retains static ESM export-graph & entropy scanner + re-exports `skill-regression-gate.mjs`.

### 3.4 `worker/orchestrator/` (`DAG -> ['runtime', 'decision', 'knowledge']`)
- **`freehand-protocol.mjs` (`1971` -> `<= 1250` LOC)**:
  - Extract `freehand-action-parser.mjs` (`parseFreehandAction`, `parseFreehandActions`, malformed/DSML detection, `dispatch_batch` / `dispatch_pipeline` / `subagents` validators).
  - `freehand-protocol.mjs` retains `buildFreehandSystemPrompt` (`<= 260 words`), compaction wrapper, and protocol constants + re-exports `freehand-action-parser.mjs`.
- **`dispatcher-ops.mjs` (`1798` -> `<= 1250` LOC)**:
  - Extract `sa-worker-command-parser.mjs` (`compileStructuredDispatchToBash`, `parseSaWorkerCommandSpec`, CLI arg tokenization/quoting).
  - `dispatcher-ops.mjs` retains in-process `board` / `memory` dispatcher operations + re-exports `sa-worker-command-parser.mjs`.
- **`dispatch-planner.mjs` (`1773` -> `<= 1250` LOC)**:
  - Extract `shell-command-guard.mjs` (`shellQuote`, `validateDispatcherCommand`, blocked raw-shell fallback classifiers, heredoc/control-char guards).
  - `dispatch-planner.mjs` retains worker/batch/fleet dispatch planning & routing resolution + re-exports `shell-command-guard.mjs`.
- **`interrupt-advisor.mjs` (`1563` -> `<= 1200` LOC)**:
  - Extract `advisor-consultation.mjs` (`sa-advisor` prompt/response contract, consultation execution, budget guards).
  - `interrupt-advisor.mjs` retains recoverable `interrupt_id` HITL state machine & `0600` store + re-exports `advisor-consultation.mjs`.

---

## 4. End-to-End Execution Plane Contracts (`v12.0`–`v14.0`)

1. **Unified Routing Authority (`decision/decision-kernel.mjs`)**: Single path `user-explicit -> role-binding -> paired-reviewer (implementer != reviewer) -> free-tier demotion -> fugu-trusted -> decision-model (4D utility + ECE calibration) -> codexbar-fallback`.
2. **Hybrid Harness Execution (`runtime/orca-native-harness.mjs` + `runtime/cli-runner.mjs`)**:
   - 11 Orca `1.4.322+` native-harness agents execute via `orca agent launch --surface chat` (`outcome.kind: 'structured' | 'chat'`) -> `agent send` (`receipt.requestId`) -> sliced `agent wait` + `agent read`.
   - 2 terminal-only agents (`glm-53`/`zcode`, `minimax-m3`/`mcode`) and isolated `.conductor-worktrees/*` / `--mcp-config` runs execute seamlessly on Conductor's direct headless `stream-json` runner with visible `[harness]` telemetry.
3. **Universal L1×L2 Subagent Fan-Out (`runtime/pi-subagent-ext.mjs` + `vendor-capability-matrix.mjs`)**:
   - All 13 headless CLIs declare `supportsSubagents: true` with bounded `M × L2 <= 18` budgets and CLI-specific `getSubagentToolHint`.
   - StepFun (`pi`) runs the zero-dependency managed `subagent` extension both via auto-discovered `~/.pi/agent/extensions/conductor-subagent.js` (Orca native `jsonl-rpc` Chat) and `-e pi-subagent-ext.mjs` (direct CLI), guarded against duplicate registration, L3 nesting (`SA_SUBAGENT_DEPTH=1` + `--no-extensions`), and `plan` read-only escapes.
4. **Autonomous Iterative Goal Loop (`orchestrator/goal-autopilot.mjs` + `plan-compiler.mjs` + `midrun-handoff.mjs`)**:
   - `dispatch_planner` -> validated `ExecutionPlan v1` -> cross-vendor Plan Review -> `thread.wavePipeline` + persistent `0600` `thread.goalLedger`.
   - Premature `reply` stops are intercepted by `evaluateGoalStopGuard` until `GOAL_VERIFIED_COMPLETE`, strictly bounded by 4 fail-closed circuit breakers (user control/read-only, in-flight jobs, SHA-256 progress-fingerprint no-progress stall & iteration/wall-clock caps, human-only blockers).
   - Timeout/quota/plugin-restart interruptions automatically capture worktree checkpoints (`scratch/handoff-*.md`, `0600`), update the Session Blackboard, and relay or recover autonomously.

---

## 5. Security & Privacy Invariants

- All runtime state under `~/.conductor/*` and thread `scratch/` persists atomically with mode `0600` and symlink refusal.
- Zero credentials, raw API keys, or personal host topology ever committed to the repository.
- Third-party `.conductor/harness.json` addenda, recalled cold-storage skills, and memory proposals pass deterministic static screening (`knowledge/security-guard.mjs`).
