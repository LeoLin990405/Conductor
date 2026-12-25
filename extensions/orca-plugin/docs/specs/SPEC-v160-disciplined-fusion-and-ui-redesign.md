# SPEC-v160: Disciplined 4-Skill Fusion, Backend Consolidation & Precision Instrument UI Redesign (`v16.0.0`)

**Status**: Canonical (extends `SPEC-v140-backend-sdd-architecture.md` and `SPEC-v150-3fs-continuous-orchestrator.md`)  
**Scope**: `extensions/orca-plugin/worker/**`, `extensions/shared-ui/**`, `extensions/orca-plugin/editor/src/**`, `extensions/orca-plugin/panel/src/**`, `extensions/orca-plugin/ui-shared/**`, `extensions/orca-plugin/tests/v160-*.test.mjs`  
**Runtime**: Pure Node.js 20+ ESM, **zero runtime npm dependencies**, Orca Desktop native plugin APIs only.

---

## 1. Motivation & Methodological Fusion (SDD + TDD + AIDD + EDD)

Building on `v15.0.0`'s 3FS-inspired continuous orchestrator (`Meta Backlog`, `SQ/CQ`, `Chunk Budget`, `CRAQ 3-Tier Context`), `v16.0.0` closes four remaining engineering gaps:

1. **Disciplined Engineering Methodology Across Roles**: Workers previously lacked a compact, single-source-of-truth engineering playbook enforcing vertical slicing, TDD for code logic, minimalism/YAGNI, systematic debugging, and runtime anti-tamper guardrails.
2. **Backend Consolidation**: Small overlapping helpers and shims across `worker/decision/` and `worker/orchestrator/` accumulated across `v11–v15`.
3. **Frontend Architecture & Craft**: `ComposerDock.tsx` (958 LOC), `MemorySheet.tsx` / `MemoryProposalCard.tsx` (~791 LOC each), `panel/src/App.tsx` (776 LOC), `chat.css` (1294 LOC), and `composer.css` (1147 LOC) had outgrown maintainable budgets, while `tokens.css` carried warm-cream/terracotta styling rather than a precision multi-agent cockpit aesthetic.
4. **Live 3FS & Discipline Visibility**: The UI lacked live read-only visibility into `meta-backlog.json`, `craq-context.json` (`L0/L1/L2` + `committed`/`dirty` badges), and interactive `ponytailLevel` / `tddStrictForCode` / `chunkBudgetMode` controls.

`v16.0.0` fuses four complementary engineering disciplines into deterministic, testable runtime contracts:

| Discipline | Source Methodology | Conductor `v16.0.0` Enforcement |
|---|---|---|
| **Vertical Slicing & `/grill`** | Matt Pocock (`write-a-prd`, `/grill`, `/diagnose`) | `chunk-budget-gate.mjs` (`horizontal_layer_slice`), `engineering-playbooks.mjs` (`buildGrillInterviewPrompt`, `shouldAutoGrillGoal`), `freehand-slash.mjs` (`/grill`), `turn-context-builder.mjs` |
| **7-Step Minimalism Ladder** | Ponytail (`lite` / `full` / `ultra`) | `engineering-playbooks.mjs` (`PONYTAIL_LEVELS`, `sanitizePonytailLevel`, `buildRolePlaybookBlock`), `roster-quota.mjs` (`ponytailLevel`), `verification/contract.mjs` (L1 over-engineering advisory), `/ponytail` slash command |
| **Hard Guardrails & Instinct Promotion** | ECC (Everything Claude Code) | `shell-command-guard.mjs` (`--no-verify`/`-n` bypass, quality-config tampering, secret literals), `verification/contract.mjs` (diff config tamper + secret addition), `knowledge/harness-profile.mjs` (`promoteHighConfidenceInstincts`) |
| **Role-Bound Iron Laws** | Superpowers | `engineering-playbooks.mjs` (`implement` TDD Red→Green→Refactor with docs/config/style auto-skip via `isCodeLogicSlice`; `debug` 4-phase root cause; `review` verification-before-completion + minimalism + security audit) |

---

## 2. SDD / TDD / AIDD / EDD Contracts

### 2.1 SDD — Single-Source Contracts & File Budgets (`INV-V16-1..3`)

- **Zero runtime npm dependencies** in both root `package.json` and `extensions/orca-plugin/package.json`.
- **Hard backend LOC ceilings**:
  - Zero files `> 1500` LOC anywhere under `worker/`.
  - `supervisor-chat.mjs`, `turn-executor.mjs`, `turn-step-dispatcher.mjs`, `scheduler.mjs` ALL `<= 1400` LOC.
  - `async-job-plane.mjs <= 1450` LOC.
  - New leaf `engineering-playbooks.mjs <= 420` LOC (`node:*` imports only; zero sibling imports).
  - `chunk-budget-gate.mjs <= 450` LOC (`node:*` imports only).
  - `shell-command-guard.mjs <= 1100` LOC.
  - `verification/contract.mjs <= 750` LOC.
- **Zero intra-domain circular imports** across all 5 backend domains (`runtime`, `decision`, `knowledge`, `verification`, `orchestrator`).
- **Zero duplicate function blocks**; `sa-entropy >= 88`.

### 2.2 TDD — Red → Green → Refactor for Code Logic (`INV-V16-4`)

- `isCodeLogicSlice({ role, mode, label, brief, targetFiles })` deterministically distinguishes executable logic changes from pure docs/markdown/CSS/config slices.
- When `tddStrictForCode` is `true` (default) and a slice targets code logic, `buildRolePlaybookBlock` injects the TDD iron law (write failing test → verify red → minimal green implementation → refactor). Pure docs/config/style slices skip TDD noise cleanly.
- All `v16.0.0` modules follow TDD with dedicated test suites: `tests/v160-playbooks-and-guardrails.test.mjs`, `tests/v160-backend-consolidation.test.mjs`, `tests/v160-integration-e2e.test.mjs`.

### 2.3 AIDD — Runtime Guardrails & Self-Improving Instincts (`INV-V16-5`)

- **Hard Shell Guardrails (`shell-command-guard.mjs`)**:
  - Hard-blocks `git commit|push|merge` using `--no-verify` / `-n` bypass flags (excluding quoted prose/comments).
  - Hard-blocks destructive mutations weakening repo quality configs (`.eslintrc*`, `eslint.config.*`, `.prettierrc*`, `ruff.toml`, `biome.json`, `tsconfig*.json`, `pyproject.toml` lint ignores) via `sed`/`perl`/`cat>`/`tee`/`echo>`.
  - Blocks shell commands echoing/committing obvious secret literals (`sk-...`, `ghp_...`, `AKIA...`, `BEGIN ... PRIVATE KEY`).
  - Zero false positives on read-only inspection (`cat`/`grep`/`git diff`) or test assertions.
- **L1 Diff Verification (`verification/contract.mjs`)**:
  - Flags ECC config tampering (`TAMPER_DETECTED` / `FAIL`) and added secret literals (`FAIL`) in diff hunks.
  - Emits non-blocking `WARN` advisory when small bugfix/chore diffs introduce large net-new unreferenced helper/abstraction files (`>= 120` added lines).
- **ECC Instinct Auto-Promotion (`knowledge/harness-profile.mjs`)**:
  - `promoteHighConfidenceInstincts({ observations, profile, minCount = 3, minConfidence = 0.8 })` deduplicates, bounds, and rejects secret literals before promoting repeated high-confidence corrections into concise domain harness rules.
- **Chunk Budget Mode (`advisory` vs `enforce`)**:
  - Controlled via `policy.chunkBudgetMode`. In `advisory` mode (default), monolithic or horizontal-layer slices attach `chunkBudgetAdvisory` and emit `chunk.budget_advisory`. In `enforce` mode, `severity === 'block'` emits a structured split block (`chunk.budget_blocked` + `[CHUNK_BUDGET_BLOCKED]` feedback) cleanly without crashing existing single-slice flows.

### 2.4 EDD — Evaluation-Driven Verification (`INV-V16-6`)

- New golden dataset `extensions/orca-plugin/worker/eval-datasets/v160-fusion-edd.jsonl` with 12 bilingual (ZH/EN) samples covering:
  - `--no-verify` / config-tampering guardrails
  - Secret-in-diff prevention
  - Ponytail over-engineering vs minimal fix grounding
  - TDD red-green-refactor verification claims
- Verified offline via `run-edd-eval.mjs --offline --dataset ...` and live against `SenseNova-Decision-4B @ http://127.0.0.1:8095/v1/systemone`.

---

## 3. Backend Module Wiring & RPC Contract

### 3.1 Policy Persistence & Slash Commands

| Field | Values | Default | Persisted In |
|---|---|---|---|
| `ponytailLevel` | `'lite' \| 'full' \| 'ultra'` | `'full'` | `routing-policy.json` (`roster-quota.mjs`), exposed in `supervisor.snapshot` & `supervisor.saveRoleBindings` |
| `tddStrictForCode` | `boolean` | `true` | `routing-policy.json`, exposed in `supervisor.snapshot` & `supervisor.saveRoleBindings` |
| `chunkBudgetMode` | `'advisory' \| 'enforce'` | `'advisory'` | `routing-policy.json`, exposed in `supervisor.snapshot` & `supervisor.saveRoleBindings` |
| `fastLaneReserve` | integer `>= 0` | `1` (existing) | Pass-through in `supervisor.saveRoleBindings` |

- **`/grill <goal>`** (`freehand-slash.mjs` + `turn-context-builder.mjs`): Activates structured Matt Pocock + Superpowers grill interview injection (2–4 crisp design/boundary questions with recommended defaults and acceptance oracle candidates). Auto-grill hint triggers only when `shouldAutoGrillGoal(text)` flags genuinely ambiguous multi-feature goals.
- **`/ponytail [lite|full|ultra]`** (`freehand-slash.mjs` + `turn-context-builder.mjs`): Switches `policy.ponytailLevel` cleanly with honest confirmation text and injects a compact `ponytailLevel` indicator into turn context.

### 3.2 Live 3FS Read-Only RPC Snapshot Enrichment (`rpc-registry.mjs`)

`supervisor.snapshot` (and post-save snapshots from `supervisor.saveRoleBindings`) enrich the returned object with read-only 3FS state loaded from `<scratchDir>`:

```ts
metaBacklog: {
  schemaVersion: 1
  goalId: string
  objective: string
  status: 'active' | 'completed' | 'paused' | 'failed'
  metaEpoch: number
  mainHead: string
  createdAt: number
  updatedAt: number
  iteration: number
  maxIterations: number
  maxWallClockMs: number
  quotaFloorPct: number
  oracles: Array<{ id: string; cmd: string; description: string; status: 'pending' | 'pass' | 'fail'; lastCheckedAt: number | null }>
  chunks: Array<{ id: string; title: string; role: string; mode: string; brief: string; targetFiles: string[]; dependsOn: string[]; status: string; lease: any; retries: number; maxRetries: number; commitSha: string | null; outputFile: string | null; lastError: string | null }>
} | null

craqContext: {
  schemaVersion: 1
  contextEpoch: number
  mainHead: string
  updatedAt: number
  leases: Record<string, { chunkId: string; jobId: string; agentId: string; acquiredAt: number; expiresAt: number }>
  facts: Array<{ id: string; chunkId: string; state: 'dirty' | 'committed' | 'superseded'; kind: string; module: string; files: string[]; summary: string; commitSha: string | null; proposedBy: string; proposedAt: number; verifiedBy: string | null; committedAt: number | null; epoch: number }>
} | null
```

Snapshot enrichment resolves `<scratchDir>` safely from `activeMemory.path` / `activeEventStore.path` (or `threadsBaseDir` fallback), returning `null` cleanly when no file exists yet (zero crash on older threads or tests).

### 3.3 Dispatcher Playbook Injection (`turn-step-dispatcher.mjs` <= 1400 LOC)

- On each worker dispatch, resolves `ponytailLevel = policy.ponytailLevel || 'full'` and `tddStrictForCode = policy.tddStrictForCode !== false`.
- Calls `buildRolePlaybookBlock({ role, mode, brief, label, ponytailLevel, tddStrictForCode })` and attaches/injects the compact role playbook (`<= 120` tokens) while leaving existing user constraints and single-authority routing untouched.
- Evaluates `evaluateChunkBudget(...)` (including vertical tracer-bullet slicing); when `policy.chunkBudgetMode === 'enforce'` and `budgetEval.severity === 'block'`, records `chunk.budget_blocked`, sets `pill.chunkBudgetBlocked = true`, and returns a clean split-guidance failure block without crashing the turn or breaking existing tests.

### 3.4 Dispatcher Prompt Discipline (`freehand-protocol.mjs`)

- `buildFreehandSystemPrompt` remains concise (`<= 260` words) and reflects:
  - Vertical tracer-bullet slicing & atomic Chunk Budget (`<= 5` files, single phase)
  - TDD-for-code (`Red→Green→Refactor`)
  - Ponytail minimalism
  - ECC no-tamper rules (`no --no-verify`, no lint/typecheck weakening, no secrets)
  - `$SA_CRAQ_MANIFEST_FILE` read-any context sharing

---

## 4. Backend Consolidation Targets & Invariants

1. Audit overlapping helpers and tiny shims across `worker/decision/` (`fugunano-learner.mjs`, `systemone-engine.mjs`) and `worker/orchestrator/` (`freehand-runtime.mjs`, atomic write / path-safety helpers).
2. Remove/merge genuinely duplicated non-trivial logic with **backward-compatible barrel exports** so zero existing tests break.
3. Preserve all `SPEC-v140` and `SPEC-v150` invariants (`0` oversized files, `0` intra-domain cycles, `0` duplicate blocks, `sa-entropy >= 88`).

---

## 5. Frontend Architecture Refactor & Precision Instrument UI Redesign

### 5.1 Design System Direction (Shared Tokens)

Replaces the legacy warm-cream/terracotta look (`#FAF9F5` / `#D97757`) with a **Precision Instrument Studio** cockpit aesthetic:
- **Light**: cool mineral paper canvas (`#F4F6F9`), `#FFFFFF` elevated surfaces, `#EAEEF4` recessed tracks, deep slate ink (`#0F172A` / `#475569` / `#64748B`), 1px architectural hairlines.
- **Dark**: deep carbon-slate (`#0E1217` canvas, `#151B23` surface, `#0B0F14` recessed/rail, `#E6EDF3` ink).
- **Signal Accents**: Signal Cobalt/Teal (`#0B5FFF` / `#1D4ED8` light, `#4C8DFF` dark), Emerald (`committed` / `PASS`), Amber (`dirty` / `WARN`), Crimson (`FAIL` / `BLOCK`).
- **Typography & Motion**: Geometric UI sans with `tabular-nums` for telemetry/timers/counts; mono reserved strictly for code/hashes/paths; crisp `120–180ms cubic-bezier(0.22, 1, 0.36, 1)` transform/opacity transitions honoring `@media (prefers-reduced-motion: reduce)`.
- **CSS Tightening**: `chat.css <= 900` LOC (down from 1294), `composer.css <= 800` LOC (down from 1147); all existing semantic class names preserved.

### 5.2 Modular Component Refactor & v15/v16 UX Surfaces

- **`ComposerDock.tsx <= 450` LOC** (down from 958): decomposed into `editor/src/components/composer/` (`SlashCommandPopover.tsx`, `ModelPickerPopover.tsx`, `ComposerToolbar.tsx`) with `/grill` and `/ponytail` quick-action chips.
- **`MemorySheet.tsx` & `MemoryProposalCard.tsx`**: deduplicated shared UI primitives with zero regressions.
- **`panel/src/App.tsx <= 450` LOC** (down from 776): extracted shared status/metric subcomponents.
- **`TopBar.tsx`**: compact live **Goal / Meta Backlog** progress strip (done/total chunks, oracle badge, epoch) + **Ponytail level pill**.
- **`RailBlackboardTab.tsx`**: **3FS Shared Context Inspector** segmented into `L0` (Goal/Epoch/File Leases), `L1` (CRAQ `committed` vs `dirty` fact badges), and `L2` (cold artifact pointers), gracefully falling back to legacy blackboard entries when `craqContext` is `null`.
- **`RailOpsTab.tsx`**: **工程纪律与防漂移（v16 融合）** controls for `ponytailLevel`, `tddStrictForCode`, `chunkBudgetMode`, `fastLaneReserve`, and local `SenseNova-Decision-4B @ :8095` readout.
- **`DelegationList.tsx` / `MessageBubble.tsx`**: distinct badges for `已复用已有产物`, `慢尾转后台`, and `已从 Orca 回捞`.
- **`SuperAgentLogo.tsx`**: minimal vector mark aligned to Signal Cobalt/Teal (no hardcoded terracotta).

---

## 6. Verification Gate (`INV-V16-1..7`)

| ID | Check | Command / Gate |
|---|---|---|
| `INV-V16-1` | Backend SDD invariants (LOC, cycles, dups, entropy >= 88) | `node --test extensions/orca-plugin/tests/v140-sdd-backend-architecture.test.mjs` & `sa-entropy --cwd . --json` |
| `INV-V16-2` | Playbooks, vertical slicing, ECC shell & L1 diff guardrails | `node --test extensions/orca-plugin/tests/v160-playbooks-and-guardrails.test.mjs` |
| `INV-V16-3` | Consolidation, policy knobs, `/grill`/`/ponytail`, Instinct promotion | `node --test extensions/orca-plugin/tests/v160-backend-consolidation.test.mjs` |
| `INV-V16-4` | End-to-end v16 integration (playbooks, guardrails, slash, RPC 3FS state) | `node --test extensions/orca-plugin/tests/v160-integration-e2e.test.mjs` |
| `INV-V16-5` | Full plugin suites (Conductor + Toolkit + CodexBar) | `npm test` |
| `INV-V16-6` | EDD offline golden + `v160-fusion-edd.jsonl` + live `SenseNova-Decision-4B` | `npm run eval:edd` & `run-edd-eval.mjs --live ...` |
| `INV-V16-7` | All 4 UI bundles + 3 plugin manifests + zero leak scan | `npm run build:panels && npm run validate:all` |
