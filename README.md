<div align="center">

<img src="extensions/orca-plugin/images/super-agent-icon.png" width="72" height="72" alt="Conductor Super-Agent logo">

# Conductor

**Event-driven, verification-engineered multi-agent orchestrator suite for [Orca Desktop](https://github.com/stablyai/orca)**

Coordinate parallel coding agents silently across isolated git worktrees, inspect live CLI consoles inside one focused workbench, route tasks with calibrated local semantic decisions, and enforce independent 4-layer verification — with zero runtime npm dependencies.

**English** · [**简体中文**](README.zh-CN.md)

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="License: MIT"></a>
  <a href="https://github.com/LeoLin990405/Conductor/releases/tag/v17.2.0"><img src="https://img.shields.io/badge/release-v17.2.0-0B5FFF?style=flat-square" alt="Release v17.2.0"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-20%2B_(zero_runtime_deps)-10B981?style=flat-square" alt="Node 20+"></a>
  <a href="#included-plugins"><img src="https://img.shields.io/badge/orca_plugins-3-8B5CF6?style=flat-square" alt="3 Orca Plugins"></a>
  <a href="#3-verification-engineering-and-anti-entropy"><img src="https://img.shields.io/badge/sa--verify-4_layers_(L1--L4)-0EA5E9?style=flat-square" alt="sa-verify 4 layers"></a>
  <a href="#repository-layout--development"><img src="https://img.shields.io/badge/tests-753_passing-0E8A57?style=flat-square" alt="753 tests passing"></a>
</p>

<p>
  <a href="#why-conductor">Why Conductor</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#included-plugins">Plugins</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#core-capabilities">Capabilities</a> ·
  <a href="#cli-reference">CLI</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="#security-model">Security</a>
</p>

</div>

---

## Why Conductor?

Most multi-agent wrappers blur planning, execution, routing, and verification into one fragile shell loop. Conductor separates them into deterministic, auditable layers:

| Challenge | How Conductor Solves It |
|---|---|
| **Orchestrators bloat context & stall on long runs** | Event-driven **Pure Dispatcher** architecture: the supervisor delegates via typed primitives into isolated git worktrees, sleeps between async wakeups, and chains multi-wave pipelines automatically. |
| **Agents self-certify broken changes** | **Implementer ≠ Verifier**: independent cross-vendor review plus `sa-verify` 4-layer verification (scope/tamper guard, isolated oracle, red-green differential proof, and `DET-01..13` trajectory audit). |
| **Static model routing wastes quota or underperforms** | **Unified Decision Plane (`decideDispatch`)**: combines live model discovery, preemptible idle benchmarking, 3-tier warm-start priors, 4D cost-to-outcome utility, and live ECE confidence calibration. |
| **Long sessions thrash prompt caches & lose findings** | **SHA-256 Prefix Ledger** freezes history in immutable epochs, **Sigma Delayed Memory Gate** skips redundant recalls, and a per-thread **Session Blackboard** shares findings across worktrees. |
| **Heavy runtimes & opaque cloud state** | **Pure Node.js 20+ ESM** with zero runtime npm dependencies; all runtime ledgers, trust stores, and fleet configs live locally under `~/.conductor/` (`0600`). |

---

## Quick Start

### Prerequisites

- **Node.js 20+** (zero runtime npm dependencies; `devDependencies` are only needed if you rebuild React UI panels)
- **Git** (used for isolated worker worktrees and differential verification)
- **[Orca Desktop](https://github.com/stablyai/orca)** (required for installing plugins and using the desktop UI panels)

### Install & Verify

```bash
# 1. Clone the repository
git clone https://github.com/LeoLin990405/Conductor.git
cd Conductor

# 2. Run all 3 plugin test suites
npm test

# 3. Run offline Evaluation-Driven Development (EDD) trajectory checks
npm run eval:edd

# 4. Validate all plugin manifests with Orca CLI
npm run validate:all

# 5. Hot-install plugins into a running Orca Desktop instance
npm run install:conductor
npm run install:toolkit
npm run install:codexbar
```

> **Note:** Pre-built UI bundles are included in the repository. Only run `npm install && npm run build:panels` when modifying React/TypeScript panel source files.

---

## Included Plugins

Conductor ships as a cohesive suite of **3 native Orca Desktop plugins**:

| Plugin ID | Directory | Purpose |
|---|---|---|
| `local.conductor` | [`extensions/orca-plugin`](extensions/orca-plugin) | **Super-Agent Orchestrator** — Event-driven supervisor workbench, Pure Dispatcher primitives, Unified Decision Plane, Model Radar & Warm-Start Arena, 4-layer verification (`sa-verify`), anti-entropy scanner (`sa-entropy`), live worker telemetry, and interactive `memfw` memory loop. |
| `local.agent-toolkit` | [`extensions/orca-toolkit`](extensions/orca-toolkit) | **Agent Toolkit & Workspace Views** — Unified companion plugin hosting two independent sidebar panels (`项目导航` Workspace Views with non-disruptive Focus Views, color-coded project groups, worktree/terminal/automation/session navigation; plus `工具箱` with busy-session-safe CLI auto-updater, `:8093` model bridge, `.memhub` Memory Hub, and Blurt queue) ([plugin docs](extensions/orca-toolkit/README.md)). |
| `local.codexbar-status` | [`extensions/orca-codexbar-status`](extensions/orca-codexbar-status) | **CodexBar Status Bar** — Live multi-provider quota telemetry with 7 independent brand logos & status tones in the Orca status bar (backed by stdlib-only [`scripts/codexbar_snapshot.py`](scripts/codexbar_snapshot.py)). |

---

## Architecture

### End-to-End Execution Flow

```text
User Prompt / Slash Command (/plan /review /security /probe)
        │
        ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  Super-Agent Pure Dispatcher (Event-Driven Async Wakeup · Autopilot)    │
│   ├─ Prompt Refiner ──► Pre-send confirmation card & emergent profile   │
│   ├─ Typed Primitives ──► dispatch_planner / worker / batch / pipeline  │
│   │                       plan-compiler.mjs + zero-shell board & memory │
│   ├─ Context Hygiene ──► SHA-256 Prefix Ledger · Sigma Delayed Gate     │
│   │                      Session Blackboard · Event Index · AOCI/CG     │
│   └─ Unified Decision Plane (`decideDispatch`)                          │
│         ├─ Human-locked `trusted` hard priority + `avoidRoles` reroute  │
│         ├─ 3-Tier Evidence: real (1.0x) > warmstart (0.6x) > prior(0.25)│
│         ├─ Model Radar + 5-Gate Preemptible Idle Arena (`sa-models`)    │
│         └─ Jev 4D Utility Router + Live ECE `calibrationTemperatures`   │
└───────────────┬─────────────────────────────────────────┬───────────────┘
                │ Isolated Worktrees + Skills/MCP Grants  │ MoL Hidden Handoff
                ▼ (Barrier / Multi-Wave / L1×L2 Fan-Out)  ▼ (Phase / Failover)
   Parallel Execution Workers                 Cross-Vendor Independent Review
   (Codex / Claude / Step-5 / GLM /           (Implementer ≠ Reviewer)
    MiniMax / Qwen / Local Models)
                │
                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  4-Layer Verification Engineering (`sa-verify`) & Anti-Entropy          │
│   L1 Scope & Test-Tamper Guard     L2 Isolated Deterministic Oracle     │
│   L3 Red-Green Differential Proof  L4 DET-01..13 Trajectory Audit       │
│   └─ Tamper-evident VerificationReceipt (`receiptSha256`) + `sa-entropy`│
└─────────────────────────────────────────────────────────────────────────┘
                │
                ▼
   Interactive Memory Confirmation (`memfw`) & Scanned Skill Hub
```

### 5-Domain Acyclic Backend

All core orchestrator backend code under [`extensions/orca-plugin/worker/`](extensions/orca-plugin/worker) follows a strict 5-domain acyclic dependency graph permanently enforced by [`backend-architecture.test.mjs`](extensions/orca-plugin/tests/backend-architecture.test.mjs):

| Domain | Allowed Imports | Responsibilities |
|---|---|---|
| `runtime/` | `[]` | Headless CLI execution, process-tree watchdogs, git worktree isolation, MCP isolation, fleet transport |
| `decision/` | `[]` | `decideDispatch` kernel, FuguNano 3-tier experience ledger, Model Radar, 5-role Warm-Start suite, Jev budget router, ECE calibration, `DET-01..13` audit |
| `knowledge/` | `decision` | Security guard, `.conductor/harness.json` resolution, Session Blackboard, Prompt Refiner, memory proposals, per-worker Skill/MCP grants, AOCI/CodeGraph adapter |
| `verification/` | `decision` | 4-layer `sa-verify` runner & tamper guard, `sa-entropy` static repo health scanner, 5-dimension AND skill regression gate |
| `orchestrator/` | `runtime`, `decision`, `knowledge` | Pure Dispatcher protocol, turn executor, multi-wave pipeline & batch barrier, Prefix Ledger, cross-thread event index, typed 88-RPC registry |

Cross-domain imports must pass through each domain's `index.mjs` barrel, and all 88 backend RPC handlers are matched 1:1 by [`supervisorApi.ts`](extensions/orca-plugin/editor/src/lib/supervisorApi.ts).

---

## Core Capabilities

### 1. Event-Driven Orchestration & Multi-Wave Pipelines
- **Structured Pure Dispatcher with Native Tool Calling & Anti-Ghost-Dispatch Cure**: Replaces fragile shell-string assembly with typed actions (`dispatch_worker`, `dispatch_batch`, `dispatch_pipeline`, `dispatch_fleet`, in-process `board` and `memory`, `ask`, `reply`), supported by native OpenAI Function Calling (`SUPERVISOR_OPENAI_TOOLS` with automatic `400/422` fallback), deterministic host-rendered async dispatch receipts, and an Anti-Ghost-Dispatch safety gate.
- **3FS-Inspired Continuous Orchestrator (`v15.0.0`)**: Auto-seeded CAS **Meta Backlog Store** (`meta-backlog.json`) with oracle-gated Goal Autopilot, **Chunk Budget Gate** (`<= 5` files, single phase, `600s` soft budget), **CRAQ 3-Tier Context & File Leases** (`craq-manifest.md` + `SA_CRAQ_MANIFEST_FILE` with reviewer Tail promotion `dirty -> committed`), and **USRBIO-style SQ/CQ** continuous refill loop.
- **L1 × L2 Parallel Fan-Out & Multi-Wave Queues**: Dispatch up to 8 fine-grained parallel L1 workers in a single batch with a bounded `M × N ≤ 18` L2 sub-agent budget and per-role watchdog ceilings (`research/review: 1800s`, `architect: 2400s`, `implement/debug: 5400s`); chain 1–6 waves (`plan → implement → cross-vendor review → fix → merge`) automatically via `dispatch_pipeline` and `wakeupPolicy: "each" | "barrier"`.
- **Per-Worker Capability Grants**: Assign specific `skills` and allowlisted `mcps` per worker with fail-closed static scanning and ephemeral `0700`/`0600` configs; isolate headless `claude -p` workers with `--strict-mcp-config` by default.
- **Autonomous Multi-Round Peer Review & Zero-Confirm Delivery**: Loops `implement → cross-vendor review → fix → re-review` up to 3 rounds (configurable `0..5`, rotating reviewer vendors, with a stagnation circuit breaker) until `P0=0 && P1=0`, reserving human interruption strictly for missing external credentials or truly destructive commands (`git push --force`, `rm -rf`).
- **Dual-Gate Peer-Reviewed `memfw` Auto-Commit**: Clean `memfw` memory proposals pass deterministic evidence/dedup checks + independent Gate 4 review and auto-commit with a 1-click Undo receipt; tainted items are strictly blocked (`DET-13`), and `skill`/`harness` mutations remain human-confirmed.

### 2. Unified Decision Plane, Model Radar & Warm-Start FuguNano
- **Single Dispatch Kernel (`decideDispatch`)**: Evaluates human-locked FuguNano `trusted` rules (strict hard priority with non-blocking warnings if a verified capability card flags `avoidRoles`), automatic `avoidRoles` rerouting for unpinned dispatches, Jev 4D cost-to-outcome `model@effort` utility (`economy` / `balanced` / `quality`), pre-softmax cooldown masking, session-sticky locking, and live ECE temperature scaling (`calibrationTemperatures`).
- **3-Tier Evidence Hierarchy**: Eliminates cold-start guesswork without letting synthetic benchmarks override production truth:
  - **Tier 1 (`1.0x`)** — Real verified production runs (`sa-verify` / approved review; the **only** tier permitted to auto-promote to `trusted`)
  - **Tier 2 (`0.6x`)** — Built-in 5-role anti-contamination `warmstart-v1` suite (`implement`, `debug`, `review`, `architect`, `research`) or safely imported external JSONL datasets (`--dataset`)
  - **Tier 3 (`0.25x`)** — Weak-Beta priors mapped from public benchmark profiles
- **Model Radar & Preemptible Idle Arena**: Automatically discovers new models from local ACP, ZCode, `pi --list-models`, and localhost bridges using version-agnostic capability priors and live catalog defaults, benchmarking newly released models only when Conductor is completely idle (5-gate admission + `AbortController` preemption on user activity) inside read-only Node `--permission` sandboxes.

### 3. Verification Engineering and Anti-Entropy
- **4-Layer Independent Verification (`bin/sa-verify`)**:
  - **L1 Scope & Test-Tamper Guard**: Enforces `allowedPaths` / `protectedPaths` and blocks newly introduced `skip`, `xfail`, `.only`, `assert True`, or deleted assertions.
  - **L2 Isolated Deterministic Oracle**: Runs frozen lint/test commands in a clean temporary `HOME`/`TMPDIR` with isolated `PYTHONPATH`.
  - **L3 Red-Green Differential Proof**: Overlays only changed test files onto `baseRef` to prove tests fail on base (Red) and pass on head (Green).
  - **L4 Trajectory Audit (`DET-01..13`)**: Deterministically checks session traces for injection, duplicate lifecycle events, off-domain skill recalls, failover violations, stall misclassifications, security bypasses, and prefix cache thrashing.
- **Repository Anti-Entropy & Skill Regression Gate (`bin/sa-entropy`)**: Deterministic `0–100` static ESM health score across unreferenced exports, oversized files, duplicate functions, and dead commented blocks, paired with a fail-closed 5-dimension AND skill regression gate.

### 4. Context Cache Hygiene, Session Blackboard & Memory Loop
- **Content-Addressed Prefix Ledger**: Batches tool-result compaction into SHA-256-indexed immutable epochs so historical message prefixes remain byte-identical between epochs, preserving upstream Prompt Cache hits while retaining structured verification anchors (`exitCode`, `receiptSha256`, `logPath`).
- **Sigma Delayed Memory Gate & MoL Hidden Handoffs**: Skips heavy memory retrieval on fresh short turns, auto-escalates after compaction or cross-session resume, and injects redacted handoff summaries only across phase or failover boundaries.
- **Cross-Worktree Session Blackboard & Event Index**: Shares `claim_lock` and commit-aware findings across parallel worktrees via `SA_BLACKBOARD_BRIEF_FILE` (strictly separated from permanent memory), pairs with optional read-only AOCI/CodeGraph context, indexes cross-thread `events.jsonl` incrementally via `bin/sa-events`, and surfaces end-of-run learnings as interactive `memfw` confirmation cards.

---

## CLI Reference

All standalone CLIs live in [`extensions/orca-plugin/bin/`](extensions/orca-plugin/bin) and require only Node.js 20+:

| CLI | Purpose |
|---|---|
| `sa-worker` | Silent multi-vendor headless worker runner with worktree isolation, failover, provenance & MCP isolation |
| `sa-verify` | 4-layer independent verification runner emitting tamper-evident `VerificationReceipt` JSON |
| `sa-pr-merge` | Multi-party 2-vendor quorum PR auto-merge gate (4 fail-closed gates) & GitHub repo-mapped PR/Issue intake (`intake --dry-run`) |
| `sa-models` | Model Radar discovery, 5-role Warm-Start benchmarking (`--full` / `--dataset`), and live ECE calibration |
| `sa-entropy` | Deterministic repository anti-entropy health scanner (`0–100` score + evidence-backed hotspots) |
| `sa-events` | Pure-Node incremental cross-thread `events.jsonl` index and query tool |
| `sa-mem` | Cross-worktree Session Blackboard CLI (`board-put`, `board-claim`, `board-list`, `board-brief`) |
| `sa-advisor` | Restart-recoverable `interrupt_id` HITL checkpoint & mid-run blackboard advisor |
| `sa-fleet` | Optional multi-machine SSH / browser fleet dispatcher |
| `sa-harness-profile` | Inspect and dry-run 3-tier `.conductor/harness.json` resolution |
| `sa-skill-hub` | On-demand scanned cold-storage skill lookup and auditing |
| `sa-ctl` | Local supervisor health ping (`activeJobsCount`, `busy`), live job status (`sa-ctl status`), control CLI, and Orca Mobile interactive terminal (`sa-ctl chat`) |

### Common CLI Examples

```bash
# Independent 4-layer verification with Red-Green differential proof
extensions/orca-plugin/bin/sa-verify \
  --cwd /path/to/repo --base main --head HEAD \
  --cmd "test::npm test" \
  --red-green-test tests/feature.test.mjs \
  --red-green-cmd "node --test tests/feature.test.mjs" \
  --out /tmp/verification-receipt.json --json

# Model Radar status, 5-role Warm-Start, external JSONL import, and ECE calibration
extensions/orca-plugin/bin/sa-models status
extensions/orca-plugin/bin/sa-models warmstart --full --model claude/sonnet
extensions/orca-plugin/bin/sa-models warmstart --dataset /path/to/eval.jsonl --model codex/gpt-5.4
extensions/orca-plugin/bin/sa-models calibrate --json

# Repository anti-entropy baseline scan
extensions/orca-plugin/bin/sa-entropy --cwd . --json

# Multi-party quorum PR auto-merge & GitHub PR/Issue repo-mapped intake
extensions/orca-plugin/bin/sa-pr-merge intake --dry-run --json
extensions/orca-plugin/bin/sa-pr-merge merge --repo owner/repo --pr 123 --cwd /path/to/repo --dry-run --json
```

---

## Configuration

### Repository Harness (`.conductor/harness.json`)

Place an optional `.conductor/harness.json` at any repository root to declare routing presets, memory gate policy, and verification rules. Conductor applies a strict `omitted-is-inherited` 3-tier merge (`global → repo → local`) where local user overrides always win:

```json
{
  "version": 1,
  "budgetUtility": { "preset": "balanced", "stickySession": true },
  "memoryGate": { "mode": "delayed", "compactTriggerChars": 12000 },
  "verification": {
    "mode": "enforce",
    "protectedPaths": ["package-lock.json"],
    "commands": [{ "name": "test", "cmd": "npm test" }]
  }
}
```

### Optional Multi-Machine Fleet (`~/.conductor/fleet.json`)

Conductor defaults to local-only execution. To distribute workers across additional machines over SSH, keep your topology strictly outside git with `0600` permissions:

```bash
mkdir -p ~/.conductor
cp extensions/orca-plugin/fleet.example.json ~/.conductor/fleet.json
chmod 600 ~/.conductor/fleet.json
```

---

## Security Model

- **Local Private State (`0600`)**: All runtime ledgers, blackboards, trust lists, and fleet configs live under `~/.conductor/*` with `0600` permissions; raw prompts, code snippets, and credentials are never written to routing ledgers or telemetry exports.
- **Zero-Dependency Static Defense (`security-guard.mjs`)**: Scans recalled skills, `.conductor/harness.json` prompt addenda, and memory proposals for indirect prompt injection, Unicode bidi/zero-width obfuscation, credential exfiltration, and config tampering. Untrusted repo addenda require explicit trust in `~/.conductor/trusted-repo-harnesses.json`; tainted memory proposals cannot auto-commit and require 2-step confirmation.
- **Sandboxed Execution & Isolation**: Repo harness configs reject symlinks and strip secret/env keys; headless Claude workers run with `--strict-mcp-config` by default; benchmark oracles execute inside Node `--permission` read-only sandboxes with minimal env allowlists; external `--dataset` imports refuse symlinks and never execute untrusted shell commands.

---

## Repository Layout & Development

```text
Conductor/
├── extensions/
│   ├── orca-plugin/              # local.conductor — 5-domain worker/, bin/, editor/, tests/
│   ├── orca-toolkit/             # local.agent-toolkit — unified Toolkit + Workspace Views
│   ├── orca-codexbar-status/     # local.codexbar-status — 7-vendor bottom status bar
│   └── shared-ui/                # Shared UI primitives synced across plugins
├── scripts/                      # Panel bundlers, parity checks, CodexBar snapshot script
├── DESIGN.md                     # Architecture & design notes
├── CHANGELOG.md                  # Full release history (v6.0.0 → v13.5.1)
└── package.json
```

### Development Commands

```bash
npm test                                   # Run all 3 plugin test suites (including architecture guards)
npm run eval:edd                           # Run offline EDD trajectory regression suite (DET-01..13)
node scripts/check-shared-modules.mjs      # Verify zero drifted shared modules across plugins
npm run build:panels                       # Rebuild all React/TypeScript panel bundles (after npm install)
npm run validate:all                       # Validate all 3 Orca plugin manifests
```

*(The legacy v1 Python/FastAPI/Web/Desktop implementation is preserved read-only at git tag `archive/legacy-v1-python`.)*

---

## What's New in v16.1–v17.2

- **Telemetry & Runtime Optimizations (`v17.2.0`)**: `board.read_artifact` strips optional `scratch/` / `SA_SCRATCH_DIR/` prefixes; CRAQ `acquireFileLeases` skips unexpanded env placeholders and `/.local/` system paths; `chunk-budget-gate` flags `COMBINED_PR_AND_CI_WAIT` bundles to avoid burning flagship models polling CI; untracked `done` workers no longer trip fake `no_progress_circuit_breaker`; `judge.grounding` 8-fact excerpt peak capped from `28.8k` down to `14k` chars.
- **Escalation Granularity & Redline Allowlist (`v17.1.0`)**: Hard `<= 2` redline sub-questions per `AttentionCard` (`countEmbeddedSubQuestions`) paired with local `SenseNova-Decision-4B` (`classifyEscalationNeed`: `auto_decide_default` / `wait_for_evidence` / `human_redline`, `~115ms`, fail-open offline) and highlighted `推荐默认` option in `AttentionCard`.
- **Single-Pane Silent CLI Default (`v17.0.0–v17.0.1`)**: `sa-worker` defaults to `--backend direct` (zero popup Orca Chat tabs or orange completion bells; `--backend orca` explicit opt-in), embedded obsidian **Live CLI Console** (`#0D1117`, line filter, `跟随`), on-demand **终端** launcher (`supervisor.openWorkerCli`), fixed `orca terminal switch --terminal <handle>`, `ExecutionView` ReferenceError hotfix, and `rail.css` flex-shrink clipping fix.
- **Ticket Quick-Dispatch & Prism Brand Mark (`v17.0.0`)**: Upgraded `工单` (`ExecutionView`) with a top quick-dispatch bar (auto / build / plan / review + Enter to launch straight into the task CLI drawer), live filter counts, and inline acknowledge controls. Redesigned `SuperAgentLogo` and `super-agent-icon.png` (256×256) as a Signal Cobalt **Precision Prism Orchestrator**.
- **Batch-Before-Ask & Exhausted Backlog Recovery (`v16.4.0`)**: Split immediate hard blockers from cutover/data-loss checks so scope questions wait for in-flight probe jobs and low-risk reversible steps settle autonomously; automatically retires exhausted legacy `metaBacklog` entries and caps `iteration` at `maxIterations`; aligns `antigravity` subagent hints to native `invoke_subagent` / `run_workflow` / `manage_subagents`.
- **Semantic Decision Migration & Auto-Mount Skills (`v16.1–v16.3`)**: Zero-config skill auto-mount via atomic `0600` `_active_skills.md` (`SA_ACTIVE_SKILLS_FILE`), 8 natural-language classifiers migrated to local `SenseNova-Decision-4B` (`18/18` live accuracy), adaptive idle/liveness watchdog without hard per-role wall-clock ceilings, cross-root skill symlink validation, and tightened domain scoping.

---

## Changelog & License

- **Changelog**: Full version-by-version release history (`v6.0.0` → `v17.2.0`) is maintained in [CHANGELOG.md](CHANGELOG.md).
- **License**: [MIT License](LICENSE) · Third-party notices in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
