<div align="center">

# Conductor

**Event-Driven, Verification-Engineered Super-Agent Plugin Suite for [Orca Desktop](https://github.com/stablyai/orca)**

Zero runtime npm dependencies · Pure Node.js ESM · 4 native Orca plugins · **Pure Dispatcher v2** (6-primitive zero-shell `board`/`memory` + structured `dispatch_worker`/`dispatch_fleet`) · **Unified Decision Plane & 3-Tier Warm-Start FuguNano** (`decideDispatch` + 5-role `warmstart-v1` + external JSONL importer + live ECE `calibrationTemperatures`) · Full modular backend & frontend architecture (typed 88-RPC layer) · AlphaCN-aligned pre-send Prompt Refiner & Autopilot · Realtime live log/trace streaming · Cross-worktree Session Blackboard + AOCI/CodeGraph adapter · Jev Cost-to-Outcome `model@effort` routing · 4-layer Verification Engineering (`sa-verify` + `DET-01..13`) · Sigma delayed memory gate · Real-time `memfw` memory loop.

**English** · [**简体中文**](README.zh-CN.md)

<a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="License"></a>
<a href="https://github.com/LeoLin990405/Conductor/releases/tag/v12.7.0"><img src="https://img.shields.io/badge/release-v12.7.0-2563EB?style=flat-square" alt="v12.7.0"></a>
<a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-20%2B_(zero_runtime_deps)-10B981?style=flat-square" alt="Node 20+"></a>
<a href="#included-orca-plugins"><img src="https://img.shields.io/badge/orca_plugins-4-8B5CF6?style=flat-square" alt="4 Orca plugins"></a>
<a href="#verification-engineering-v103"><img src="https://img.shields.io/badge/sa--verify-4_layers_(L1--L4)-0EA5E9?style=flat-square" alt="sa-verify 4 layers"></a>

</div>

*(The legacy v1 Python/FastAPI/Web/Desktop architecture is preserved read-only at git tag `archive/legacy-v1-python`.)*

---

## Architecture Overview

```text
User / Slash Command (/plan /review /security /probe)
        │
        ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  Super-Agent Pure Dispatcher v2 (Event-Driven Async Wakeup · Autopilot) │
│   ├─ 6 Structured Primitives (v12.0) ──► dispatch_worker / fleet /      │
│   │                                      in-process board & memory      │
│   ├─ Prompt Refiner (v11.0) ──► Pre-send card + emergent profile        │
│   ├─ Session Blackboard + AOCI/CodeGraph (v11.0) ──► L2/L1/L0 briefs    │
│   ├─ Sigma Delayed Memory Gate ──► skip (fresh) / fast (cue) / deep+SAG │
│   │                                 └─ auto-escalates after compaction  │
│   ├─ HCP 3-Tier Harness ──► global → .conductor/harness.json → local    │
│   └─ Jev Budget Router (v10.4) + Pair Flywheel (v11.1) ──► model@effort │
│         ├─ 4D utility weights w=(quality, cost, latency, stability)     │
│         ├─ Pre-softmax unhealthy/cooldown masking + re-normalization    │
│         ├─ Session-sticky lock (yields on review / fan-out / failover)  │
│         └─ Bayesian+UCB cross-vendor pair scoring + memfw drafts        │
└───────────────┬─────────────────────────────────────────┬───────────────┘
                │ structured dispatch (`sa-worker`/`fleet`)│ MoL hidden handoff
                ▼                                         ▼ (phase / failover only)
   Isolated Worktree Workers                 Cross-Vendor Reviewer
   (Codex / Claude / Step-5 / GLM-5.3 /      (generation ≠ review)
    MiniMax-M4 / Qwen / Local Qwen)
                │
                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  Independent 4-Layer Verification Engineering (`bin/sa-verify`, v10.3)  │
│   L1 Scope & Test-Tamper Guard   L2 Isolated Deterministic Oracle       │
│   L3 Red-Green Differential      L4 DET-01..12 Trajectory Audit         │
│   └─ Tamper-evident VerificationReceipt (`receiptSha256`)               │
└─────────────────────────────────────────────────────────────────────────┘
                │
                ▼
   memfw Real-Time Memory Confirmation Cards & Cold-Storage Skill Hub
```

---

## Included Orca Plugins

| Plugin Key | Path | Role |
|---|---|---|
| `local.conductor` | [`extensions/orca-plugin`](extensions/orca-plugin) | **Super-Agent Orchestrator**: Event-driven async wakeup supervisor with entry-confirmed Autopilot & End-of-Run Full Manifest, AlphaCN-aligned Pre-Send Prompt Refiner & emergent personal engineering profile, Cross-worktree Session Blackboard + read-only AOCI/CodeGraph adapter, Freehand task decomposer & `/` slash commands, Jev Cost-to-Outcome `model@effort` budget router, Sigma delayed memory gate, MoL hidden cross-worker handoffs, HCP `.conductor/harness.json`, 4-layer Verification Engineering (`sa-verify` + `DET-01..12`), Realtime Worker Live Computer (2s live log streaming + structured tool trace + changed-file stream + 1-click Diff), interactive `memfw` memory confirmation cards, cold-storage Skill Hub recall, silent multi-vendor CLI delegation (`sa-worker`), user-configured SSH/Ego-lite fleet (`sa-fleet`), and Auto-Scheduler / Blurt `#auto` intake. |
| `local.agent-toolkit` | [`extensions/orca-toolkit`](extensions/orca-toolkit) | **Agent Toolkit**: Safe CLI auto-updater (busy-session guard), Memory & Project Hub search, authoritative candidate review, and Ego-lite / CrossDesk browser fleet dispatch. |
| `local.codexbar-status` | [`extensions/orca-codexbar-status`](extensions/orca-codexbar-status) | **CodexBar Status Bar**: Live multi-provider quota telemetry in the Orca status bar (powered by standalone stdlib [`scripts/codexbar_snapshot.py`](scripts/codexbar_snapshot.py)). |
| `local.workspace-views` | [`extensions/orca-workspace-views`](extensions/orca-workspace-views) | **Workspace Views**: One-click native left-sidebar Focus Views (via `project.setHidden` without interrupting running agents), collapsible color-coded project groups, live agent & git-dirty filters, worktree quick-jump/rename, and idle auto-tidy. |

---

## Key Capabilities (`v10.3` → `v12.1`)

### 1. Verification Engineering (`v10.3` → `v11.0`)
Conductor strictly separates **Implementer** from **Verifier** via [`worker/verification/`](extensions/orca-plugin/worker/verification) and CLI [`bin/sa-verify`](extensions/orca-plugin/bin/sa-verify), producing a tamper-evident `VerificationReceipt` with `receiptSha256`:

- **L1 — Scope & Test-Tamper Guard** ([`contract.mjs`](extensions/orca-plugin/worker/verification/contract.mjs)): Enforces `allowedPaths` / `protectedPaths` (with explicit `allowProtectedMutations`), blocks newly added `skip` / `xfail` / `.only` / `assert True` and assertion deletions, while permitting legitimate removal of obsolete `@pytest.mark.xfail` markers.
- **L2 — Isolated Deterministic Oracle** ([`runner.mjs`](extensions/orca-plugin/worker/verification/runner.mjs)): Runs frozen checks under a fresh `HOME` / `TMPDIR` sandbox, unsets `MEMFW_HOME` / `SA_MEMFW_VAULT`, and auto-prepends worktree `src/` & `packages/*/src` to `PYTHONPATH` to prevent editable-venv cross-worktree leakage.
- **L3 — Red-Green Differential Proof** ([`runner.mjs`](extensions/orca-plugin/worker/verification/runner.mjs)): Checks out `baseRef` in a temporary detached worktree, overlays **only** the changed test files from `headRef`, and proves tests **FAIL (Red)** on base and **PASS (Green)** on head — eliminating vacuous always-green tests.
- **L4 — Trajectory Audit (`DET-01..12`)** ([`eval-regression.mjs`](extensions/orca-plugin/worker/decision/eval-regression.mjs)): Deterministically flags shell prompt injection (`DET-05`), duplicate `turn.started` / `worker.runtime` emissions (`DET-06`), off-domain UI skill recalls (`DET-07`), read-only wakeup build escalations (`DET-08`), swapped/excluded-vendor failovers (`DET-09`), incomplete scheduler telemetry (`DET-10`), unclosed turns or queued `step.serialized` stall kills (`DET-11`), and `shadow`-mode blocking attention or unisolated parallel `--mode build` workers (`DET-12`).

```bash
extensions/orca-plugin/bin/sa-verify \
  --cwd /path/to/repo --base main --head HEAD \
  --cmd "lint::ruff check src tests" \
  --cmd "test::pytest -q tests/test_feature.py" \
  --red-green-test tests/test_feature.py \
  --red-green-cmd "pytest -q tests/test_feature.py" \
  --out /tmp/verification-receipt.json --json
```

### 2. Jev Cost-to-Outcome Budget Router (`v10.4`)
Implemented in [`worker/decision/budget-router.mjs`](extensions/orca-plugin/worker/decision/budget-router.mjs):

- **Joint `model@effort` Action Arms**: Evaluates `(agentId, model, effort)` jointly by semantic task difficulty (not raw text length) while respecting per-CLI effort constraints (e.g., `glm-53` `low|high`, `claude` `sonnet` vs `opus`).
- **4D Utility Weights & Pre-Softmax Unhealthy Masking**: Switch presets at inference time without retraining — `economy` (`27/47/16/10`), `balanced` (`48/22/16/14`), `quality` (`72/4/20/4`), or custom weights (`quality`, `cost`, `latency`, `stability`). Depleted or cooldown nodes are masked **before** softmax so conditional probabilities re-normalize cleanly over healthy survivors.
- **Session-Level Sticky Routing (`session-sticky`)**: Locks chosen `model@effort` per thread & phase across multi-turn / `async_wakeup` loops to preserve prompt cache and tool conventions, yielding automatically on explicit user override, cross-vendor `review`, parallel `/swarm` fan-out, or upstream failure.
- **Low-Confidence Escalation & Zero-Training `memfw` Flywheel**: Arm-count-invariant normalized-entropy confidence escalates uncertain non-trivial tasks (never wasting flagship on trivial chores) and distills verified `sa-verify` / `approved` flagship wins into `requiresUserConfirm: true` `memfw` experience drafts.

### 3. Sigma Delayed Memory Gate, MoL Hidden Handoffs & HCP Repo Harness (`v10.5`)
- **Delayed Memory Read Gate** ([`harness-profile.mjs`](extensions/orca-plugin/worker/knowledge/harness-profile.mjs)): In `delayed` mode, skips heavy `memfw` recall on fresh uncompacted short turns, wakes `fast` on explicit history cues, and automatically escalates to `deep` (`balanced` / `accurate` + 1-hop SAG) once `compactFreehandLoopMessages` triggers context compaction or on cross-session resume.
- **Hidden Cross-Worker Handoff Summary** ([`chat-routing-helpers.mjs`](extensions/orca-plugin/worker/orchestrator/chat-routing-helpers.mjs)): Builds compact, secret-redacted internal handoff records on `thread.hiddenHandoffs` (capped at 6) and injects them **only** across phase transitions (`implement → review`) or failover model switches, preserving byte-identical prefixes for same-worker KV/Prompt Cache reuse.
- **Repo-Declarative `.conductor/harness.json` & Dry-Run** ([`harness-profile.mjs`](extensions/orca-plugin/worker/knowledge/harness-profile.mjs)): Strict 3-tier `omitted-is-inherited` merge (`global → repo → local`) with symlink/size/secret rejection and `dryRunHarnessResolution` per-field provenance inspection:

```json
{
  "version": 1,
  "budgetUtility": { "preset": "balanced", "stickySession": true },
  "memoryGate": { "mode": "delayed", "compactTriggerChars": 12000 },
  "verification": {
    "mode": "enforce",
    "protectedPaths": ["vault.yaml"],
    "commands": [{ "name": "lint", "cmd": "ruff check src tests" }]
  }
}
```

### 4. Realtime Streaming, Session Blackboard, AOCI/CodeGraph & Prompt Refiner (`v11.0`)
- **Realtime Running Log & Trace Viewer** ([`RightRail.tsx`](extensions/orca-plugin/editor/src/components/RightRail.tsx), [`chat-store.mjs`](extensions/orca-plugin/worker/orchestrator/chat-store.mjs), [`cli-runner.mjs`](extensions/orca-plugin/worker/runtime/cli-runner.mjs)): Coalesces `zcode`/`pi-jsonl` token deltas to eliminate 1-char spam, normalizes `tool.updated` actions (`⚡ Bash`, `📖 Read`, `✏️ Edit`, `🔌 MCP`), streams live 120KB `metaLogPath` logs & enriched `traceEvents` every 2s with auto-follow / scroll-pause, and guarantees `step-*.log` persistence on failure or watchdog timeout.
- **Cross-Worktree Shared Session Blackboard** ([`session-blackboard.mjs`](extensions/orca-plugin/worker/knowledge/session-blackboard.mjs), [`bin/sa-mem`](extensions/orca-plugin/bin/sa-mem)): Atomic `0600` per-thread store (strictly separated from `memfw`) with commit-aware staleness, `claim_lock` / `finding` sharing across parallel worktrees & failovers, and prompt-cache-ordered L2/L1/L0 briefs injected via `SA_BLACKBOARD_BRIEF_FILE`.
- **Optional Read-Only AOCI-CODE + CodeGraph Adapter** ([`aoci-adapter.mjs`](extensions/orca-plugin/worker/knowledge/aoci-adapter.mjs)): Detects `aoci.txt`/`aoci.code.txt` and `.codegraph/` without external coupling, injects relevant FRAS entries before blind scans, and forbids editing `aoci.*.txt` inside parallel worktrees.
- **AlphaCN-Aligned Pre-Send Prompt Refiner, Autopilot & End-of-Run Manifest** ([`prompt-refiner.mjs`](extensions/orca-plugin/worker/knowledge/prompt-refiner.mjs), [`PromptRefinerCard.tsx`](extensions/orca-plugin/editor/src/components/PromptRefinerCard.tsx)): Zero-preset emergent personal engineering profile (`~/.conductor/personal-profile.json`), instant client-side dimension toggles + 1-line tweak re-refine; confirming once at entry (`entryConfirmed: true`) enables mid-run Autopilot (gating only genuinely destructive actions/enforce guards) and produces ONE complete `[End-of-Run Full Manifest]` delivery ledger when the final background worker settles.
- **12+ Live-Run Reliability Fixes**: Eliminated false `same_scratch_file` serialization and queued `job.stalled` kills, isolated parallel `--role research --mode build` worktrees, added Chinese quota reset-time cooldown parsing (`[1308]` / `parseQuotaResetMs`), fixed `async_wakeup` grounding with 8KB on-disk artifact facts, upgraded EN/ZH `reviewVerdict` parsing, fixed dual-key restart recovery, and prevented `shadow` supervision false breakers.

### 5. Freehand Pure Dispatcher v2 & Modular Architecture (`v12.0`)
- **6-Primitive Pure Dispatcher v2** ([`freehand-protocol.mjs`](extensions/orca-plugin/worker/orchestrator/freehand-protocol.mjs), [`dispatcher-ops.mjs`](extensions/orca-plugin/worker/orchestrator/dispatcher-ops.mjs), [`turn-executor.mjs`](extensions/orca-plugin/worker/orchestrator/turn-executor.mjs)): Structured `dispatch_worker` / `dispatch_fleet` actions compile deterministically via `compileStructuredDispatchToBash` with zero shell-injection surface, while `board` and `memory` primitives run natively in-process (`executeInProcessDispatcherOp`) with zero `/bin/sh` spawns and strict symlink/path-traversal guards; strict mode (`isBlockedRawShellFallback`) blocks unsanctioned raw bash fallbacks.
- **Modular 5-Domain Backend & Typed Frontend RPC Architecture**: Decomposed all 6 legacy backend monoliths (`supervisor-chat.mjs`, `chat-routing-helpers.mjs`, `freehand-runtime.mjs`, `super-agent.mjs`, `cli-runner.mjs`, `worker/main.mjs`) and 5 frontend monoliths (`App.tsx`, `RightRail.tsx`, `SkillHubSheet.tsx`, `ChatPane.tsx`, `styles.css`) under permanent line-count, acyclic DAG, and export-identity guards; introduced [`supervisorApi.ts`](extensions/orca-plugin/editor/src/lib/supervisorApi.ts) matching all 86 handlers in [`rpc-registry.mjs`](extensions/orca-plugin/worker/orchestrator/rpc-registry.mjs) 1:1, unified [`PluginErrorBoundary.tsx`](extensions/orca-plugin/ui-shared/PluginErrorBoundary.tsx) across all 4 plugin UIs, and added [`scripts/check-shared-modules.mjs`](scripts/check-shared-modules.mjs) parity checks.
- **L4 Trajectory Audit Hardening (`DET-06` & `DET-07`)**: Deduplicated `turn.started` and `worker.runtime` events in [`chat-store.mjs`](extensions/orca-plugin/worker/orchestrator/chat-store.mjs) and eliminated off-domain UI skill recalls on backend/CLI/infra turns in [`skill-hub.mjs`](extensions/orca-plugin/worker/knowledge/skill-hub.mjs).

---

## Quick Start

```bash
# 1. Run all 4 plugin test suites (Node 20+, zero runtime dependencies)
npm test

# 2. Run offline EDD regression evals
npm run eval:edd

# 3. Validate manifests with Orca CLI
npm run validate:all

# 4. Hot-install into running Orca Desktop
npm run install:conductor
npm run install:toolkit
npm run install:codexbar
npm run install:views
```

---

## Optional Multi-Machine Fleet Setup

All machine topology (hostnames, SSH targets, CrossDesk IDs, `reviewHost`, and `blockedHosts` isolation rules) lives strictly outside git in user-local `~/.conductor/fleet.json` (`chmod 0600`). Without it, Conductor defaults cleanly to your local workstation.

```bash
mkdir -p ~/.conductor
cp extensions/orca-plugin/fleet.example.json ~/.conductor/fleet.json
chmod 600 ~/.conductor/fleet.json
```

---

## Security & Telemetry Invariants

- All runtime state under `~/.conductor/*` uses `0600` permissions; raw prompts, code snippets, and credentials are never stored in routing ledgers or training exports.
- Repo-level `.conductor/harness.json` enforces a strict non-secret allowlist (stripping `env`, `apiKey`, `token`, etc.), refuses symlinks, and never outranks local operator overrides (`~/.conductor/harness-profiles/<domain>.json`).

## Changelog & License

- **Context Cache Prefix Ledger, Security Guard, Router Calibration & Anti-Entropy (`v12.1`)**: Added deterministic SHA-256 epoch compaction (`prefix-ledger.mjs`), zero-dependency indirect-injection / repo-harness trust / memory-taint defense (`security-guard.mjs` + allowlisted telemetry + serialized 2-step tainted confirmation), ECE/Brier router calibration & `DET-13` trajectory checks (`router-calibration.mjs`), and fail-closed repo health scanner `bin/sa-entropy` + 5-dimension AND skill regression gate (`entropy-audit.mjs`).
- **Freehand Pure Dispatcher v2 & Full Modular Architecture (`v12.0`)**: Upgraded the Supervisor Brain to 6 typed pure-dispatcher primitives (`dispatch_worker`, `dispatch_fleet`, in-process zero-shell `board` & `memory`, `ask`, `reply`), decomposed 6 backend monoliths and 5 frontend monoliths under strict 5-domain DAG and line-count guards, introduced 1:1 typed `supervisorApi.ts` (86/86 RPC parity), unified `PluginErrorBoundary.tsx` across all 4 plugin UIs, added `scripts/check-shared-modules.mjs`, and fixed `DET-06` duplicate lifecycle events & `DET-07` off-domain UI skill recalls.
- **Custom-Editor Responsiveness & Panel-Post Coalescing (`v11.1.1`)**: Added `createDeltaCoalescer` (`140ms`/`220ms`) and `createPanelPostCoalescer` (per-channel + `50ms` global delta pacing), `requestAnimationFrame` delta batching + `docSession.dispose()` in `App.tsx`, and `WorkbenchErrorBoundary` to eliminate `orca.panels.post` rate-limit floods and iframe freezes.
- **Pair-Level Experience Flywheel, MemFW Card Fallback & Single-Row Composer (`v11.1`)**: Added `~/.conductor/pair-experience.jsonl` Bayesian+UCB cross-vendor `(implement × review)` pair self-iteration (`recordPairExperience`, `summarizePairExperience`, upgraded `assembleFuguTeam`), defaulted `confirmBeforeDispatch` to `'off'` (`经验自动`, zero routine pairing popups while still gating destructive actions), added `extractMarkdownSuggestedMemoryProposals` fallback + explicit JSON `memoryProposals` schema so end-of-run memory suggestions always pop an interactive `MemoryProposalCard`, enforced single-row `nowrap` composer bar (folding「短句自动优化」into the `⚡` strategy popover), and added `logPath` grounding fallback.
- **Sliding Liveness Watchdog & `zcode` Streaming (`v10.8`)**: Upgraded `zcode` (`glm-53`) to `--output-format stream-json` (`zcode-stream-json` + terminal `result` completeness guard), added POSIX process-tree CPU-aware `idleTimer` (`parsePsCpuSeconds`, `probeChildProcessTreeCpu`) to extend silently computing workers while still killing zero-CPU stalls, and enabled progress-driven sliding `timeoutMs` extension in `bin/sa-worker` up to a bounded 7,200s ceiling.
- **Sub-Agent Hardening, Failover Discipline & Trajectory Telemetry (`v10.7`)**: Fixed P0-1..P0-4 (`mcode` `minimax/` model normalization, sticky-route failure invalidation & hint/exclusion safety, persistent `disabledVendors` + comma-split `--exclude-vendor` + atomic cross-process quota cooldown `~/.conductor/vendor-cooldowns.json`, `grok` read-only `plan` mode & `PermissionCancelled` detection, `pi`/`omp` `--mode json` streaming JSONL & `zcode` stderr-noise idle guard), P1-1..P1-3 (clean `worker.failover`/`job.alive_extended`/`scheduler-cursor.json` telemetry, live `[Active Background Jobs]` Brain context injection, zero-factual-claim `SKIPPED` grounding + 6,000-char head+tail excerpt budget), and `DET-09`/`DET-10` trajectory audit rules.
- **Unified 5-Domain Backend Architecture (`v10.6`)**: Consolidated all backend modules under 5 symmetric barrelled domains (`runtime`, `decision`, `knowledge`, `verification`, `orchestrator`) with top-level facade [`worker/index.mjs`](extensions/orca-plugin/worker/index.mjs), unified [`scheduler.mjs`](extensions/orca-plugin/worker/orchestrator/scheduler.mjs), zero cross-domain barrel bypasses, acyclic DAG, and permanent enforcement via [`backend-architecture.test.mjs`](extensions/orca-plugin/tests/backend-architecture.test.mjs).
- Release history (`v6.0.0` → `v12.1.0`): [CHANGELOG.md](CHANGELOG.md)
- License: [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
