# Changelog

All notable changes to the **Conductor** Orca-native Super-Agent plugin suite (`extensions/orca-*`).

## [10.8.0] — 2026-12-20

### Added & Hardened
- **`zcode` (`glm-53`) Real-Time `stream-json` Protocol & Incomplete-Stream Guard** (`worker/runtime/cli-runner.mjs`):
  - Upgraded `buildHeadlessCommandSpec` (`case 'zcode'`) to invoke `zcode` with `--output-format stream-json` (`streamProtocol: 'zcode-stream-json'`), streaming live JSONL events (`session.created`, `turn.started`, `model.streaming`, `tool.updated`, `message.upserted`, `turn.completed`, `turn.failed`, `permission.denied`, `streamRecovery.updated`, and terminal `result`) so active `zcode` workers continuously refresh `lastActivityAt` instead of buffering stdout silently until exit.
  - Added an incomplete-stream guard in `runHeadlessWorker` (`finish`): when `zcode-stream-json` emits JSONL events and exits with code 0 without a terminal `result` record (or assistant response), the run is flagged as `ok: false` (`ZCode stream-json exited 0 without terminal result record`), while remaining backward-compatible with plain-text outputs.
- **POSIX Process-Tree CPU-Aware `idleTimer`** (`worker/runtime/cli-runner.mjs`):
  - Added `parsePsCpuSeconds` and `probeChildProcessTreeCpu` (recursive POSIX `ps -eo pid=,ppid=,time=` process-tree CPU probe) so when `idleTimeoutMs` fires on a silent worker, Conductor checks whether the child process tree has accumulated CPU time (`>= 0.5s` delta); genuinely busy workers automatically receive up to 6 bounded idle extensions (`idleCpuExtensions`), while truly stalled zero-CPU processes are still terminated promptly.
- **Sliding Progress-Driven `timeoutMs` Extension** (`worker/runtime/cli-runner.mjs`, `bin/sa-worker`):
  - Added opt-in sliding deadline support (`slidingTimeout`, `maxTimeoutMs`, `slidingExtendStepMs`, `slidingActivityWindowMs`) to `runHeadlessWorker` and enabled it in `bin/sa-worker` (`maxTimeoutMs: Math.min(7200_000, Math.max(timeoutMs * 2, 3600_000))`) so long-running workers with recent meaningful progress slide smoothly past 1800s without being decapitated by `sa-worker`'s inner hard wall while still enforcing a hard upper ceiling (`slidingExtensions` surfaced in runner result).
- **Regression Suite** (`tests/v108-sliding-liveness-watchdog.test.mjs`):
  - Added 5 deterministic tests covering `zcode` `stream-json` spec/parsing/incomplete-stream guard, `parsePsCpuSeconds` + live process-tree CPU probing, CPU-aware idle extension vs zero-CPU stall kill, and sliding timeout extension + `maxTimeoutMs` hard ceiling.

## [10.7.0] — 2026-12-20

### Fixed & Hardened
- **P0-1 Sticky-Route Failure Invalidation & `mcode` Model Normalization** (`worker/runtime/cli-runner.mjs`, `worker/orchestrator/chat-routing-helpers.mjs`, `worker/orchestrator/supervisor-chat.mjs`):
  - Normalized bare `minimax-m3` (`mcode exec`) model names (e.g. `MiniMax-M4` → `minimax/MiniMax-M4`, preserving optional `#variant`) so `mcode exec` never fails on missing `provider/model` prefix.
  - Added immediate `invalidateStickySessionRoute` + `handleWorkerStickyAndCooldown` on worker failure, failover, stall, or quota depletion, and blocked `session-sticky` from overriding `--exclude-vendor`, policy `disabledVendors`, or explicit dispatch title/command vendor hints.
- **P0-2 Failover Exclusion Discipline, Persistent `disabledVendors`, & Cross-Process Quota Cooldown** (`bin/sa-worker`, `worker/runtime/cli-runner.mjs`, `worker/orchestrator/super-agent.mjs`, `worker/orchestrator/freehand-runtime.mjs`):
  - Fixed comma/semicolon/whitespace splitting for `--exclude-vendor` / `-x` across CLI and orchestrator, persisted `disabledVendors: []` in `routing-policy.json`, propagated exclusions via `--exclude-vendor` + `SA_EXCLUDE_VENDORS` + `SA_DISABLED_VENDORS`, and hard-blocked excluded/disabled vendors across routing and every failover hop.
  - Added atomic shared vendor cooldown store (`~/.conductor/vendor-cooldowns.json`, `0600`) triggered on usage-limit / quota exhaustion errors (handling both straight `'` and curly `’` apostrophes) so concurrent `sa-worker` processes immediately stop hammering depleted vendors.
- **P0-3 `grok --mode plan` Read-Only Execution & Cancel Detection** (`worker/runtime/cli-runner.mjs`):
  - Switched `grok` `plan` mode from `--permission-mode plan` to `--always-approve --disallowed-tools write,search_replace --no-plan` with an explicit read-only prompt guard so research tasks execute without `PermissionCancelled`.
  - Updated `parseStructuredCliEvent` (`claude-stream-json`) to flag `stop_reason === 'cancelled'`, `PermissionCancelled`, and `toolNotRun === 'cancelled'` as explicit errors instead of silent exit-0 successes.
- **P0-4 Streaming JSONL for `pi`/`omp` & `zcode` Stderr-Noise Idle Guard** (`worker/runtime/cli-runner.mjs`):
  - Enabled `--mode json --no-session` (`pi-jsonl`) on `pi` (`step-5`) and `omp` (`doubao-21`) with full JSONL progress/tool/retry event parsing to eliminate 600s/840s silent idle timeouts during active execution.
  - Filtered benign `zcode` CDN/built-in stderr noise so pure noise chunks no longer mask stalled processes by resetting `lastActivityAt`.
- **P1-1 Telemetry & Cursor Integrity** (`worker/orchestrator/scheduler.mjs`, `worker/orchestrator/chat-routing-helpers.mjs`, `worker/orchestrator/freehand-runtime.mjs`, `worker/orchestrator/supervisor-chat.mjs`):
  - `job.alive_extended` now emits real `pillKey`, `agentId`, `vendor`, `title`, and `elapsedMs` and refreshes `scheduler-cursor.json`.
  - Fixed `worker.failover` swapped/stale fields by replacing `stderrBuf + metaBuf` concatenation with monotonic `selectWorkerMetaSource`, resetting target `vendor` on failover, and emitting explicit `fromAgentId`/`prevVendor` vs `agentId`/`nextVendor` + `excludeVendors`.
  - Initialized worker pills and `scheduler-cursor.json` `activeJobs` with resolved real `agentId` upfront (never `"sa-worker"`).
- **P1-2 Live `[Active Background Jobs]` Injection** (`worker/orchestrator/freehand-runtime.mjs`, `worker/orchestrator/supervisor-chat.mjs`):
  - Injected a compact real-time `[Active Background Jobs]` summary (`jobId`, `title`, `agentId`, `elapsedSec`, `lastAliveSec`, `outputFile`) into Brain context on both `new` and `async_wakeup` turns to prevent blocked `ps`/`date`/`for` polling and false failure reports.
- **P1-3 Grounding False-FAIL Elimination & Multi-KB Report Excerpt Budget** (`worker/decision/systemone-engine.mjs`, `worker/orchestrator/chat-routing-helpers.mjs`):
  - `evaluateResponseGrounding` returns `SKIPPED` (`no_factual_claims`) on pure policy/preference/async-ack turns with zero substantive execution output, while still checking fabricated claims; expanded per-fact head+tail excerpt budget up to 6,000 chars and preserved `artifactPath`/`failoverNote`/`jobId`.

### Added
- **L4 Trajectory Audit Rules `DET-09` & `DET-10`** (`worker/decision/eval-regression.mjs`):
  - `DET-09` (`failover_violation_or_swap`): flags swapped/stale `worker.failover` agent/vendor fields and failovers into excluded vendors.
  - `DET-10` (`incomplete_scheduler_telemetry`): flags `job.alive_extended` missing `pillKey`/`agentId`/`elapsedMs` and `step.dispatched` / `scheduler-cursor.json` recording generic `agentId: "sa-worker"`.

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
