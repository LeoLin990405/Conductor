# Changelog

All notable changes to the **Conductor** Orca-native Super-Agent plugin suite (`extensions/orca-*`).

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
