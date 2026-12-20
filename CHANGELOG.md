# Changelog

All notable changes to the **Conductor** Orca-native Super-Agent plugin suite (`extensions/orca-*`).

## [10.6.0] — 2026-12-20

### Refactored & Unified
- **Symmetric 5-Domain Backend Architecture (`worker/index.mjs`, `worker/orchestrator/index.mjs`)**:
  - Consolidated 30 unevenly fragmented backend files into 26 clean modules across 5 symmetric barrelled domains (`runtime`, `decision`, `knowledge`, `verification`, `orchestrator`) plus a unified top-level facade `worker/index.mjs` and root entrypoint `worker/main.mjs`.
  - Merged orphaned root `worker/auto-scheduler.mjs` + `worker/orchestrator/event-scheduler.mjs` into unified `worker/orchestrator/scheduler.mjs`.
  - Fused small satellite modules into their cohesive parent domain modules: `probe-evaluator.mjs` → `decision/eval-regression.mjs`, `memory-gate-policy.mjs` → `knowledge/harness-profile.mjs`, `handoff-summary.mjs` → `orchestrator/chat-routing-helpers.mjs`.
  - Broke the `decision <-> knowledge` cycle by removing `eval-regression.mjs`'s direct import of `okf-engine.mjs`, establishing a strict acyclic 5-domain DAG (`runtime` / `decision` → `knowledge` / `verification` → `orchestrator` → `main` & `bin/sa-*`).
  - Aligned `worker/main.mjs`, `worker/verification/runner.mjs`, `worker/knowledge/okf-engine.mjs`, `worker/orchestrator/chat-store.mjs`, and all `bin/sa-*` CLIs to import exclusively through `<domain>/index.mjs` barrels.
  - Added automated architecture guard `tests/backend-architecture.test.mjs` permanently enforcing root cleanliness, barrel coverage, zero cross-domain bypasses, and strict DAG ordering.

## [10.5.0] — 2026-12-20

### Added
- **Sigma Delayed Memory Read Gate** (`worker/knowledge/memory-gate-policy.mjs`): configurable `memoryGate: { mode: 'delayed' | 'always' | 'off', compactTriggerChars }` skips heavy `memfw` recall on fresh uncompacted turns, wakes `fast` on explicit history cues, and escalates to `deep` (`balanced`/`accurate` + 1-hop SAG) once `compactFreehandLoopMessages` triggers context compaction or on cross-session resume.
- **MoL Hidden Cross-Worker Handoff Summary** (`worker/orchestrator/handoff-summary.mjs`): builds compact, secret-redacted internal handoff records on `thread.hiddenHandoffs` (capped at 6) and injects them **only** across phase transitions (`implement → review`) or failover model switches, preserving byte-identical prefixes for same-worker KV/Prompt Cache reuse.
- **HCP Repo-Declarative `.conductor/harness.json` & Dry-Run Resolver** (`worker/knowledge/harness-profile.mjs`): supports versioned non-secret repo contracts merged under strict 3-tier precedence (`global → repo → local`) with symlink/size/secret rejection and `dryRunHarnessResolution` per-field provenance reporting.

## [10.4.0] — 2026-12-20

### Added
- **Jev Cost-to-Outcome Budget Router** (`worker/decision/budget-router.mjs`):
  - **Joint `model@effort` Action Arms**: Evaluates `(agentId, model, effort)` jointly using semantic difficulty (not raw text length) while honoring per-CLI effort spaces (e.g. `glm-53` `low|high`, `claude` `sonnet` vs `opus`).
  - **4D Utility Weights & Pre-Softmax Unhealthy Masking**: Supports inference-time switching between `economy` (`27/47/16/10`), `balanced` (`48/22/16/14`), `quality` (`72/4/20/4`), or custom 4D weights (`quality`, `cost`, `latency`, `stability`) persisted per domain in `harness-profile.mjs` (`budgetUtility`, with 1-click rollback); masks depleted/cooldown agents before softmax to re-normalize conditional probabilities cleanly.
  - **Session-Level Sticky Routing (`session-sticky`)**: Locks chosen `model@effort` per thread & phase across multi-turn / `async_wakeup` loops to preserve prompt cache and tool conventions, yielding automatically on explicit user override, cross-vendor `review`, parallel `/swarm` fan-out, or upstream cooldown/failure.
  - **Low-Confidence Flagship Escalation & Zero-Training `memfw` Flywheel Drafts**: Auto-escalates low-confidence non-trivial tasks (`low_confidence_flagship_guard` / `low_confidence_effort_bump`) without wasting flagship on trivial chores, and emits zero-secret `requiresUserConfirm: true` experience drafts whenever verified flagship/escalated runs pass `sa-verify` or review.

## [10.3.3] — 2026-12-20

### Fixed
- **L2 Deterministic Oracle `PYTHONPATH` Isolation** (`worker/verification/runner.mjs`): Hoisted `buildWorktreePythonPath` so Layer 2 (`runDeterministicVerificationOracle`) also auto-prepends worktree `src/` and `packages/*/src` to `PYTHONPATH` when not explicitly overridden, preventing editable-venv `.pth` files from importing another worktree's code.

## [10.3.2] — 2026-12-20

### Fixed
- **Eliminated `DET-06` Duplicate `worker.runtime` Events** (`worker/supervisor-chat.mjs`): Routed completion-phase `worker.runtime` emissions through `emitWorkerProgressEvents` so live thread event logs pass `DET-06` cleanly.

## [10.3.1] — 2026-12-20

### Fixed
- **ZCode Reasoning Effort Mapping** (`worker/runtime/cli-runner.mjs`): Mapped `--effort medium` to `high` for `zcode` (`glm-53`), which only supports `low | high | max`.
- **L3 Red-Green Auto `PYTHONPATH`** (`worker/verification/runner.mjs`): Automatically prepends target worktree `src/` and `packages/*/src` when running Red-Green differential tests against editable virtualenvs.
- **Async Wakeup Dispatch-Ack Grounding** (`worker/supervisor-chat.mjs`): Skipped redundant Gate 3 grounding rejections on wakeup dispatch-acknowledgment turns.

## [10.3.0] — 2026-12-20

### Added
- **4-Layer Independent Verification Engineering** (`worker/verification/{contract,runner,index}.mjs`, `bin/sa-verify`):
  - **L1 Scope & Test-Tamper Guard**: Checks `allowedPaths` / `protectedPaths` and blocks newly added `skip` / `xfail` / `.only` / `assert True` or assertion deletions while allowing legitimate old `@pytest.mark.xfail` removal.
  - **L2 Isolated Deterministic Oracle**: Runs frozen verification commands under isolated `HOME` / `TMPDIR`, unsetting `MEMFW_HOME` / `SA_MEMFW_VAULT`, and hashes outputs into a tamper-evident `VerificationReceipt` (`receiptSha256`).
  - **L3 Red-Green Differential Proof**: Overlays only changed test files onto a detached `baseRef` worktree to prove tests fail (Red) without the fix and pass (Green) on `headRef`.
  - **L4 Trajectory Audit (`DET-05..08`)** (`worker/decision/eval-regression.mjs`): Detects shell prompt injection, duplicate `turn.started`/`worker.runtime` events, off-domain UI skill recalls, and read-only wakeup build escalations.
  - **Per-Domain Verification Overrides** (`worker/knowledge/harness-profile.mjs`): Supports `shadow` / `enforce` policies per domain with one-click rollback.

## [10.2.0] — 2026-12-20

### Fixed
- Hardened `sa-worker` double-quoted prompt shell escaping (`backticks` and `$()`), Markdown/Chinese `parseReviewVerdict` parsing, `skill-hub` `\b` word-boundary domain matching, `sa-worker --help/-h/--list` metadata classification, `backfillThreadEventsIfNeeded` skip on active `thinking` turns, `dispatched_async` grounding facts, read-only wakeup build guard, and `worker.failover` / `worker.runtime` deduplication.

## [9.0.0–10.1.0] — 2026-12-19

### Added
- **Event-Driven Async Wakeup Supervisor**: Non-blocking multi-vendor delegation (`async_wakeup`), circuit breaker, and cross-vendor review loops.
- **Real-Time `memfw` Memory Confirmation Cards & Cold-Storage Skill Hub**: User-selected memory commits to `memfw` plus on-demand `memfw`-indexed recall of UI/design skills (StyleKit + Emil Kowalski).
- **Decision Model / SystemOne (JEV) Integration**: Shadow/enforce gating, grounding checks, and EDD offline/live regression evals.
- **Claude App-Aligned Workbench UI & Freehand `/` Slash Commands**: Streamed output rendering, project-isolated `.superagent` thread persistence, and unified visual polish across all 4 Orca plugins.

## [6.0.0] — 2026-12-17

### Added
- Initial pure Node.js ESM Orca Desktop plugin suite (`local.conductor`, `local.agent-toolkit`, `local.codexbar-status`, `local.workspace-views`), single-authority routing, Worker Live Computer, and zero-secret `~/.conductor/fleet.json` telemetry.
