# Changelog

All notable changes to the **Conductor** Orca-native Super-Agent plugin suite (`extensions/orca-*`).

## [20.0.0] — 2026-12-29

### Added & Changed (Flagship 6-Step Experience Distiller Pipeline: `qwen4:35b-a3b` → `gemma4:26b` → DeepSeek Cloud)
- **Experience Distiller (`worker/orchestrator/thread-experience-distiller.mjs`)**: Replaces tail truncation with a 6-step pipeline collecting multi-turn corpus (goal, answered human decisions, error→fix recoveries, `changedFiles`, verify commands, review verdicts, mid-thread samples, final summary) with secret redaction *before* any model call. Runs `qwen4:35b-a3b` (local 35B MoE flagship) → `gemma4:26b` (local 26B backup) → optional DeepSeek Cloud (`deepseek-chat` when `DEEPSEEK_API_KEY` is configured and `cloudAssist !== false`) → enhanced deterministic structured extractor (no 9B model).
- **Anti-Hallucination Grounding & Strict `memfw` Admission**: Verifies every extracted `keyFile`, `verifyCmd`, `decision.evidence`, and `pitfall.evidence` verbatim against real thread text; drops hallucinated paths/commands and promotes **only** `verified: true`, injection-screened decisions/pitfalls into the `memfw` async queue (`selectVerifiedMemfwEntries`).
- **Brain Context Inheritance & UI (`turn-context-builder.mjs`, `thread-consolidation.mjs`, `InheritedHandoffBanner.tsx`)**: Wires `formatInheritedHandoffsBlock(thread)` into live Brain turn grounding (`groundingParts`), and displays distiller badge, decisions, and pitfalls inside the collapsible chat banner.
- **Tests (`tests/v200-experience-distiller.test.mjs`, `tests/v199-thread-consolidation.test.mjs`)**: Covers flagship-only model list, secret redaction, grounding hallucination stripping, strict `memfw` admission, and full tier failover.

## [19.9.0] — 2026-12-29

### Added (Project-Aware Thread Consolidation, Archive & Experience Handoff)
- **Local Decision-Model Lifecycle Classifier (`worker/decision/semantic-classifier.mjs`)**: Adds `classifyThreadLifecycleAction` (`supersede_into_latest` | `archive_done` | `active_distinct` | `discard_empty`) backed by the local SystemOne Decision Model with deterministic empty-shell handling and safe fallback.
- **Consolidation Engine & Reversible RPCs (`worker/orchestrator/thread-consolidation.mjs`, `thread-tidy-rpc.mjs`, `rpc-registry.mjs`, `supervisor-chat.mjs`, `wakeup-supervision.mjs`)**: Adds 4-state reversible lifecycle (`active` | `superseded` | `archived`), hard protection for running / needs-person / anchor threads, secret-redacted `inheritedHandoffs[]` digests queued to the async `memfw` queue (`enqueueMemoryCandidate(baseDir, item)`), and `supervisor.planThreadTidy` / `supervisor.applyThreadTidy` / `supervisor.restoreThread` RPCs while preserving all LOC and SDD invariants (`INV-SDD-1..6`).
- **Execution Board & Inherited Experience UI (`editor/src/components/ThreadTidyCard.tsx`, `Views.tsx`, `chat/InheritedHandoffBanner.tsx`, `ChatPane.tsx`, `chat.css`)**: Adds `已归档 N` tab (with 1-click `恢复`), inline `整理建议` card powered by live local decision-model grouping, and collapsible inherited-experience banner inside active chats.

## [19.8.0] — 2026-12-29

### Added & Changed (Local Decision-Model Review Verdict & Swarm Plan Gate)
- **SystemOne Semantic Classifiers (`worker/decision/semantic-classifier.mjs`)**: Adds `classifyReviewVerdict` (`APPROVE` | `APPROVE_WITH_NITS` | `REQUEST_CHANGES`, handling Chinese/English negations like "无阻塞问题") and `classifySwarmPlanGate` (`hold_for_confirm` | `auto_execute`) targeting the active local SystemOne Decision Model (e.g., `SenseNova-Decision-4B`), with `5000ms` async timeout and clean deterministic fallback when offline.
- **Planner Integration (`worker/orchestrator/plan-compiler.mjs`, `async-job-plane.mjs`, `swarm-plan-gate.mjs`)**: Delegates non-redline `smart` plan-gate holds and headerless review verdicts to the local decision model while keeping explicit `VERDICT:` headers, `'always'`/`'auto'` overrides, and high-risk `ownedPaths` redlines deterministically enforced.

## [19.7.1] — 2026-12-29

### Fixed (Live QA Bug Fixes)
- **`SwarmPlanCard` Button Styling (`editor/src/components/chat/SwarmPlanCard.tsx`, `editor/src/styles/chat.css`)**: Replaced undefined `.fd-btn--primary` / `.fd-btn--ghost` classes with native `.fd-btn-primary .fd-btn-sm` / `.fd-btn-ghost .fd-btn-sm` tokens and added icon spacing + textarea focus styling.
- **Negated Chinese Blocker Fallback (`worker/orchestrator/peer-review-loop.mjs`)**: Added negative lookbehinds so deterministic fallback parsing ignores negated phrases (`无`/`零`/`不`/`没有`/`未见`/`未发现` + `阻塞问题`).

## [19.7.0] — 2026-12-29

### Added (Hybrid Plan-First Swarm Gate & `SwarmPlanCard` Live Concurrency Grid)
- **Swarm Plan Gate (`worker/orchestrator/swarm-plan-gate.mjs`, `plan-compiler.mjs`, `supervisor-chat.mjs`, `homelab-rpc.mjs`)**: Introduces `smart` (default) / `always` / `auto` confirmation policies before Wave 1 dispatch, read-only constraint pre-check, `planId` + `planSha256` freshness validation, and `supervisor.confirmSwarmPlan` RPC (`approve` / `revise` / `cancel`) while honoring all file-length and SDD invariants (`INV-SDD-1..6`).
- **Live Concurrency Card (`editor/src/components/chat/SwarmPlanCard.tsx`, `ChatPane.tsx`, `supervisorApi.ts`)**: Renders a 2–3 column responsive plan confirmation card that transforms in-place into a live multi-wave concurrency grid synced with `wavePipeline` and clickable to focus any worker's CLI trace.

## [19.6.0] — 2026-12-29

### Fixed & Improved (Skill Auto-Mount Discovery & Precision Routing)
- **`worker/knowledge/skill-auto-mount.mjs` & `tests/v196-skill-auto-mount-tuning.test.mjs`**: Allows symlinked skill directories in default user roots (`~/.agents/skills`, `~/.gemini/config/skills`) when resolved inside `$HOME` or `/Applications/*.app/` (while keeping symlinked `SKILL.md` and custom `extraRoots` strictly blocked), restoring discovery for `ego-browser`, `blurt`, and `bailian-docs-llm-wiki`. Excludes meta-router `skill-hub` from auto-recall, gates `arkcli-*` behind Volcano/Ark/Doubao intent, adds `fleet-thermal` / `homelab-storage-tier` / `homelab-compute-offload` / `ai-egress-failover` clusters, and demotes `ui-research` on concrete polish/style tasks.

## [19.5.0] — 2026-12-29

### Added & Changed (Orca `1.4.326` Native Chat Harness Alignment & Read-Only `sa-mcp` Stdio Server)
- **Native Chat Harness Alignment (`worker/runtime/vendor-capability-matrix.mjs`, `worker/runtime/orca-native-harness.mjs`)**: Upgrades `glm-53` (`zcode`) and `minimax-m3` (`minimax-code`) from `terminal-only` to `orcaNativeHarness: true` / `orcaNativeTransport: 'native-chat'` matching Orca `1.4.326` `NATIVE_CHAT_AGENTS`, while keeping default silent worker execution on `direct-cli` (no popup tabs). Adds `NATIVE_CONFIG_ONLY_MODEL_AGENTS` (`zcode`, `minimax-code`) so `buildOrcaLaunchArgs()` omits `--model` and `--effort` per Orca `1.4.326` CLI contract (config-owned model).
- **Zero-Dependency Read-Only MCP Server (`bin/sa-mcp`)**: Exposes newline-delimited JSON-RPC 2.0 MCP tools (`conductor_capability_matrix`, `conductor_memory_handoff_status`, `homelab_readonly_query`, `homelab_incidents_list`) with strict `isHomelabToolAllowed()` enforcement, symlink-refused status reads (`256KB` cap), zero shell execution, zero secrets, and clean `EPIPE` exit handling. Leaves `orca-plugin.json` untouched so existing plugin approval stays `kept`.
- **Tests (`tests/v137-orca-native-harness.test.mjs`, `tests/v195-orca-326-compat.test.mjs`)**: Covers `zcode`/`minimax-code` native eligibility, default `direct-cli` preservation, `--model`/`--effort` omission on config-owned-model agents, JSON-RPC 2.0 protocol & allowlist blocking, and symlink refusal.

## [19.4.0] — 2026-12-28

### Added (Verified Native Slash Matrix, `dispatch_worker` `slash_command` Forwarding & `getSlashToolHint`)
- **Capability Matrix & Hints (`worker/runtime/vendor-capability-matrix.mjs`, `cli-command-builders.mjs`)**: Populates verified headless `nativeSlashCommands` for `antigravity` (`/plan`, `/review`, `/fix`, `/test`, `/explain` via print-mode expansion) and `qwen-code` (`/review`, `/fix`) alongside `claude`; adds `BLOCKED_HEADLESS_SLASH_COMMANDS` (blocks interactive/auth commands such as `/login`, `/clear`, `/model`, `/logout`, `/exit`), `getSlashToolHint(orcaAgent)` (vendor-tailored native slash/skill hints including `zcode` plugin commands & local skills), and `resolveHeadlessSlashForVendor()`.
- **Structured Forwarding (`freehand-action-parser.mjs`, `sa-worker-command-parser.mjs`, `bin/sa-worker`)**: Accepts optional `slash_command` on `dispatch_worker`, rejects blocked/injected values, single-quotes to `--slash-cmd '/xxx'`, resolves `native_slash` vs `prompt_emulated` per target vendor in `sa-worker`, and appends `[Native Slash Hint: ...]` in both dry-run and live execution.
- **Tests (`tests/v194-agent-slash-commands.test.mjs`)**: Verifies native command matrices, blocked interactive commands, native vs `prompt_emulated` fallback, vendor hints, safe compilation, and `bin/sa-worker --dry-run --slash-cmd /review`.

## [19.3.1] — 2026-12-28

### Added & Changed (HomeLab OS Incident Bus Watchdog Fusion & HDD-Sleep Offload Guard)
- **Watchdog Service & Scheduler (`worker/orchestrator/homelab-watchdog-service.mjs`, `worker/main.mjs`)**: Bridges `homelab-watchdog.mjs` into the worker runtime with non-blocking 5-min periodic polling (90s initial delay, single-instance lock) and quota-aware agent selection (`pickWatchdogAgent` routes around depleted quota among `agy` / `claude` / `codex`). Strictly enforces Option A defaults (`mode: 'plan'`, daily cap 5, 30m per-fingerprint cooldown, storm breaker, `m2`/`q2c` hard-isolated); keeps `worker/main.mjs` at `598` lines (`<= 600` guard).
- **Capability Kernel & RPC Parity (`plugin-bundles.mjs`, `plugin-kernel.mjs`, `homelab-rpc.mjs`, `supervisorApi.ts`)**: Adds 10th canonical bundle `homelab-watchdog` (optional, requires `super-core` + `homelab-os`, disabled cleanly under `minimal` profile); registers `supervisor.watchdogStatus` and `supervisor.watchdogTick` (manual default `dryRun: true`, `mode: 'plan'`) inside `homelab-rpc.mjs` (`314/320` lines) with 1:1 `RPC_METHODS` parity.
- **Incident Watchdog Card (`editor/src/components/rail/IncidentWatchdogCard.tsx`, `FleetHomelabPanel.tsx`)**: Displays `plan` badge, active incident count, storm breaker status, daily wakeup budget (`x / 5`), selected agent, compact incident rows, and `预演巡检` / `只读诊断唤醒` controls.
- **Compute Offload HDD-Sleep Guard (`worker/runtime/homelab-compute-offload.mjs`)**: `rankComputeNodes()` skips sleeping HDD NASes (`hddSleeping` / `standby`) by default and exposes `os` / `runner` (`powershell-tar` for Windows vs `rsync`).
- **Tests (`tests/v193-watchdog-fusion.test.mjs`, `tests/v180-homelab-brain-rpc.test.mjs`, `tests/v190-plugin-kernel.test.mjs`, `tests/v190-homelab-p0p1.test.mjs`)**: Verifies quota routing, status snapshot, pause/disable & Option A guardrails, 10 bundles, 10 `homelab-rpc` handlers, HDD sleep filtering, and runner tagging.

## [19.3.0] — 2026-12-28

### Added (HomeLab OS Incident Bus Watchdog Runtime)
- **`worker/runtime/homelab-watchdog.mjs` & `homelab-os-client.mjs`**: Adds read-only `homelab_incidents_list` to `HOMELAB_READONLY_TOOLS` (`40 → 41`), isolates write tools (`homelab_incident_claim`, `homelab_incident_update`, `homelab_incident_resolve`) inside `WATCHDOG_ALLOWED_TOOLS`, and implements Option A read-only `plan` escalation with storm circuit-breaker, `blockedHosts` (`m2`/`q2c`), 30m cooldown, and `0o600` daily budget ledger (`~/.conductor/homelab-watchdog-budget.json`).

## [19.2.0] — 2026-12-28

### Added & Changed (Interactive Ponytail Switcher & Automated Memory Self-Management → `memfw` Handoff)
- **Interactive TopBar Ponytail Switcher (`editor/src/components/TopBar.tsx`, `layout.css`, `App.tsx`)**: Converts the static `lite` / `full` / `ultra` indicator into a clickable Radix `Popover` switcher wired directly to `actions.handleSavePolicy({ ponytailLevel })`, and adds `flex-shrink: 0` on `.fd-topbar-ghost` to prevent narrow-pane squishing.
- **Automated Memory Self-Management & `memfw` Handoff (`worker/orchestrator/auto-memory-handoff.mjs`, `worker/main.mjs`)**: Ties together the `v18.0` async memory queue (`consolidateMemoryBatch` + reversible `evaluateMemoryDecay`, LanceDB semantic slow path when healthy) and `v17.4` 3FS → `memfw` incremental bridge (`exportAllThreadsToBridge` + `writeMemfwBridgeExportFiles`). Stages secret-redacted, taint-checked bundles in `~/.conductor/memfw-handoff/` (`0o700` dir / `0o600` atomic files, symlink-safe, preserves existing non-empty bundles on empty incremental ticks) without mutating the authoritative `memfw` vault; optional `dreamCheck` stays strictly `dryRun: true`. Starts 60s after boot and ticks every 30 min (respects `policy.autoMemoryHandoff !== false` and scheduler pause).
- **Brain Self-Management & UI Controls (`dispatcher-ops.mjs`, `homelab-rpc.mjs`, `knowledge/index.mjs`, `supervisorApi.ts`, `MemoryMemfwTab.tsx`)**: Extends in-process Brain `memory` action with `status`, `enqueue` (admission-gated & redacted), and `handoff` (dry-run default; dynamic import prevents intra-domain cycles per `INV-SDD-3`); adds `supervisor.memoryHandoffStatus` / `supervisor.memoryHandoffRun` RPCs (8 total in `homelab-rpc.mjs`) and a compact `自动交接` status bar + manual `立即交接` trigger in `MemoryMemfwTab`.
- **Tests (`tests/v192-auto-memory-handoff.test.mjs`, `tests/v180-homelab-brain-rpc.test.mjs`)**: Covers queue consolidation, non-clobbering empty ticks, `0o600` status perms, policy/pause guards, Brain `memory` ops, RPC handlers, and `TopBar` popover wiring.

## [19.1.1] — 2026-12-28

### Fixed (Non-Blocking Cold Boot & Self-Documenting `.superagent` Stub)
- **`worker/main.mjs`**: Moves `refreshOrcaContext()` and `superAgent.refreshEnvironment(true)` into a background `warmEnv()` task during live activation (`!options.disablePoller`, guarded by `disposed`) so cold starts finish in `~434ms` instead of tripping Orca's `10000ms` readiness timeout; keeps `main.mjs` at `596` lines (`<= 600` guard).
- **`worker/orchestrator/workspace-sync.mjs` & `templates/empty.superagent`**: Replaces bare `{"kind":"conductor-super-agent","version":6}` defaults with self-documenting JSON (`_readme`, `_shortcuts`, `_tip`) while keeping per-project `.orca/` + `.git/info/exclude` scoping intact.

## [19.1.0] — 2026-12-28

### Changed (Single-Plugin Consolidation)
- **Absorbed CodexBar Status Bar (`worker/orchestrator/codexbar-statusbar.mjs`, `fonts/CodexBarLogos.woff2`, `scripts/codexbar_snapshot.py`)**: Embeds all 7 vendor brand quota logo items (`cb-step..cb-qwen`, paired with `cond-status` = 8 `statusBarItems`, Orca's per-plugin schema limit) and `codexbar.refresh` / `codexbar.summary` commands directly inside `local.conductor`, making the plugin self-contained inside Orca's content-hash install directory. The standalone `cb-refresh` status bar icon is retired in favor of the command palette action.
- **Absorbed Utility Commands (`worker/orchestrator/toolkit-commands.mjs`)**: Consolidates `conductor.cli.check` and `conductor.blurt.record` (non-HomeLab OS utilities) into `local.conductor`.
- **Manifest & Lifecycle (`orca-plugin.json`, `worker/main.mjs`)**: Registers the `CodexBar Logos` font face, 4 absorbed commands, and 7 brand status bar items (zero new host capabilities) behind `options.disablePoller`. Enables retiring `local.codexbar-status`, `local.agent-toolkit`, and `local.host-resource-board` in favor of a lean `local.conductor` + `local.codegraph` runtime.
- **Tests (`tests/v191-single-plugin-consolidation.test.mjs`)**: Verifies manifest item cap, self-contained asset paths, status bar formatting, and absorbed command registrations.

## [19.0.1] — 2026-12-28

### Fixed
- **`plugin-bundles.mjs` & `homelab-rpc.mjs`**: Awaits `kernel.mount({})` inside `buildDefaultKernelStatus()` so `supervisor.pluginStatus` accurately reports `{ active: 9, disabled: 0, failed: 0, total: 9 }` instead of `0/9`.

## [19.0.0] — 2026-12-28

### Added & Changed (DSH-Style Capability Kernel, HomeLab OS `flash`/Queue/Power Sync & Toolkit Deprecation)
- **Spec (`docs/V19-SPEC.md`)**: Documented capability bundle layers, HomeLab OS v3.0.0 sync, offload client, and plugin consolidation invariants.
- **DSH-Style Capability Kernel (`worker/orchestrator/plugin-kernel.mjs`, `plugin-bundles.mjs`)**: Zero-dependency pure Node.js ordered patch-layer kernel (`shipped → profile (minimal|default|full) → ~/.conductor/plugins.patch.json (0o600/symlink-safe) → overrides`), topological dependency sort with cycle/missing detection, fault-isolated optional mounts, fail-loud required mounts, strict reverse-order `dispose()`, secret-redacted `dumpConfig()`, and `supervisor.pluginStatus` across 9 canonical bundles.
- **HomeLab OS v3.0.0 Sync (`worker/runtime/homelab-os-client.mjs`, `homelab-compute-offload.mjs`)**: Expands `HOMELAB_READONLY_TOOLS` (`37 → 40`) with `homelab_task_queue`, `homelab_jobs_get`, and `homelab_power_mode_status` while keeping all task-write & power-switch tools blocked; fetches `taskQueue` and `powerMode` in parallel; adds dry-run-by-default `homelab_task_*` offload client (`rankComputeNodes` prefers all-flash idle nodes and excludes blocked hosts).
- **Dynamic Frontend (`VectorPipelineCard.tsx`, `FleetHomelabPanel.tsx`, `types.ts`, `supervisorApi.ts`, `rail.css`)**: Removes all hardcoded `ha500`/`gen8` labels in favor of live `nasServices` (`flash · LanceDB`, `flash · Qdrant`) and `vectorWorkflow.nodeId`; adds `powerMode` badge, compute queue card, and collapsible DSH plugin kernel status strip.
- **Plugin Consolidation Prep**: Added `@deprecated` notices to `orca-toolkit/worker/{homelab-service,candidates-service}.mjs` (superseded by HomeLab OS v3.0.0 MCP).

## [18.2.0] — 2026-12-28

### Added (Headless CLI Session Isolation)
- **`cli-command-builders.mjs`, `cli-runner.mjs`, `model-identity-prober.mjs`**: Isolates headless worker sessions from desktop apps by default (`codex exec --ephemeral`, `claude -p --no-session-persistence`, `dsh headless` isolated `DSH_HOME=~/.conductor/cli-homes/dsh` symlinking config/auth only and keeping `sessions/` + `storages/` separate). Added `SA_KEEP_CLI_SESSIONS=1` debug escape hatch and updated `readDshRuntimeModel()` to probe the isolated directory.

## [18.1.1] — 2026-12-27

### Changed (M4a + M5 Parallel Embedder Pool Sync)
- **`FleetHomelabPanel.tsx` & `types.ts`**: Renders live HomeLab OS `embedders[]` parallel compute pool (`M4a Metal bge-m3` primary + `M5 Metal bge-m3` burst) with `并行 N` / `单机` / `运行中` / `离线` badges and per-node latency & chunk counts; sleeping `burst` nodes render neutral grey `待机` instead of false red.

## [18.1.0] — 2026-12-27

### Added & Fixed (HomeLab OS Vector Workflow, LanceDB Hybrid Search & Router Dedup)
- **`homelab-os-client.mjs`**: Pulls read-only `knowledge_stack_status` in parallel inside `fetchHomelabSummary()`; adds UI-only `triggerKnowledgeVectorRun({ pipeline, scope })` (strictly excluded from `HOMELAB_READONLY_TOOLS`, handles `exit=75` busy lock as `{ ok: true, skipped: true, reason: 'ALREADY_RUNNING' }`); deduplicates `-direct` router aliases (`r4s`/`datang`) and matches gateway `n100` via `overview.host`.
- **`homelab-rpc.mjs`**: Exposes `knowledgeStack` in `supervisor.homelabOverview` and adds UI-only `supervisor.knowledgeVectorRun`.
- **`dispatcher-ops.mjs`, `brain-transport.mjs`, `freehand-action-parser.mjs`, `freehand-protocol.mjs`**: Adds `memory(op: "search_lancedb")` hybrid dual-domain search (`memory` / `knowledge` / `all`), redacted and fail-open.
- **`FleetHomelabPanel.tsx`, `supervisorApi.ts`, `rail.css`**: Displays `memfw-memory` / `obsidian-knowledge` progress bars, `LanceDB` / `QMD` / `Qdrant` KPIs, and human-only `补嵌记忆` / `补嵌知识` / `重连隧道` controls.

## [18.0.0] — 2026-12-27

### Added (HomeLab OS MCP Integration, `ha500` LanceDB Memory Lifecycle & Right-Rail Unification — SDD + TDD)
- **Spec (`docs/V18-SPEC.md`)**: Documented module contracts, security invariants, DAG constraints, and TDD verification plan before implementation.
- **Runtime (`worker/runtime/homelab-os-client.mjs`)**: Stateless JSON-RPC 2.0 client for HomeLab OS v3.0.0 MCP with strict 37-tool `HOMELAB_READONLY_TOOLS` allowlist, symlink-safe env loading without token exposure, private/Tailscale/loopback URL enforcement, `redirect: 'error'`, `NAS` probes (`ha500` LanceDB + `gen8` MinIO), and fail-open dual-source `probeFleetWithHomelabOs` (enforcing `blockedHosts: ["m2"]`).
- **Knowledge (`worker/knowledge/ha500-lancedb-client.mjs`, `memory-lifecycle.mjs`)**: Native `fetch` client for `HA500 Unified LanceDB Service 0.1.0` (`bge-m3`, `auto_embed: true`, pre-send secret redaction); 4-tier task memory admission gate, `0o600` symlink-safe async queue (`memory-queue.jsonl`), dual-path consolidation (offline 3-gram Jaccard + `ha500` semantic slow path → `skip`/`merge`/`supersede`/`add` + graph links), and reversible half-life decay (`anchor`/`hasActiveRef`/`disputed` exempt).
- **Orchestrator (`worker/orchestrator/homelab-rpc.mjs`, `dispatcher-ops.mjs`, `brain-transport.mjs`, `freehand-action-parser.mjs`, `freehand-protocol.mjs`, `turn-executor.mjs`, `supervisor-chat.mjs`)**: Adds in-process read-only Brain `homelab` action (`overview|fleet|alerts|nas|lancedb|call`), registers panel RPCs outside `rpc-registry.mjs` (`1397/1400`), switches default `fleetProber` to `probeFleetWithHomelabOs`, and keeps system prompt at `216/260` words.
- **Frontend (`editor/src/components/rail/FleetHomelabPanel.tsx`, `RailOpsTab.tsx`, `types.ts`, `supervisorApi.ts`, `rail.css`)**: Unifies N100 gateway KPIs, NAS/LanceDB health, memory lifecycle dry-run card, and enriched collapsible host list.

## [17.4.0] — 2026-12-27

### Added (3FS Event Store ↔ `memfw` Conversations & Dream Bridge)
- **`worker/orchestrator/event-memfw-bridge.mjs`**: Incremental `0o600` cursor exporter (`headHash` + `lastByteOffset` / `sinceSeq`), noise filter, turn-episode & high-signal dream-event aggregator, fail-closed `redactSecretTokens` + `taintCheckMemoryProposal` (`withheld: true`), and `>= 2` distinct-thread independence gate (`authority: false`).
- **`worker/knowledge/memfw-dream-adapter.mjs`**: Verified `memfw 0.8.7` `dream run`/`skills` CLI adapter (`dryRun: true` default, never passes `--allow-config-judge`/`--judge`), read-only `_candidates/dream/` listing, and loopback-only SystemOne (`:8095`) shadow polarity comparator (8-key text-free `0o600` log outside vault, always returns `rulePolarity`).
- **`scripts/event-memfw-bridge.mjs`**: Dry-run-by-default `stats` / `export` / `dream` CLI.

## [17.3.0] — 2026-12-27

### Added (3FS Event Store — Phase 1 & Phase 2)
- **`worker/orchestrator/event-segment-store.mjs`**: Immutable 512 KiB chunk segments (`events/seg-XXXXXX.jsonl`), `manifest.json` with SHA-256 seals, sparse offset binary-search range reads, cold `.jsonl.gz` archiving (verified decompressed SHA-256 before unlink), `recoverManifest` forensic backups, and non-destructive streaming migration.
- **`worker/orchestrator/event-sidecar-index.mjs` & `event-index-store.mjs`**: Per-thread `events/index.json` sidecar with 256 KiB forward incremental cursor reads (`lastIndexedOffset` + `headHash`), eliminating the 1 MiB tail blind spot while preserving 100% `v12.4` `.event-index.json` compatibility.
- **`scripts/event-store-3fs.mjs`**: Read-only-by-default `audit` / `verify` / `migrate` / `archive` / `refresh` / `bench` maintenance CLI.

## [17.2.0] — 2026-12-27

### Fixed (Production Log & Trajectory Audit Optimizations)
- **`board.read_artifact` Prefix Stripping (`worker/orchestrator/dispatcher-ops.mjs`)**: Strips optional `scratch/`, `./scratch/`, `SA_SCRATCH_DIR/`, and `$SA_SCRATCH_DIR/` prefixes while keeping strict symlink and root containment checks.
- **CRAQ False Lease Conflicts (`worker/orchestrator/craq-context-store.mjs`)**: Skips unexpanded environment placeholders (`SA_SCRATCH_DIR/...`, `$VAR/...`) and absolute `/.local/` paths in `normalizeFileList`.
- **PR + CI Polling Split Advisory (`worker/orchestrator/chunk-budget-gate.mjs`)**: Adds `COMBINED_PR_AND_CI_WAIT` warning to discourage burning flagship workers waiting on remote CI queues.
- **Fake `no_progress_circuit_breaker` Fix (`worker/orchestrator/sq-cq-loop.mjs`)**: Stops incrementing `noProgressStreak` when untracked standalone workers (`!chunkId`) succeed (`status === 'done'`).
- **`judge.grounding` Peak Payload Halved (`worker/decision/runtime-gates.mjs`)**: Lowered per-fact floor from `3600` to `1200` chars (8-fact peak `28.8k` → `14k` chars; 1–2 facts stay `6000`/`3600`).

## [17.1.0] — 2026-12-27

### Added (Escalation Granularity & Redline Allowlist)
- **SystemOne Escalation Classifier (`worker/decision/semantic-classifier.mjs`)**: Added `classifyEscalationNeed()` (`auto_decide_default` / `wait_for_evidence` / `human_redline`, fail-open `'unknown'` when offline; live `SenseNova-Decision-4B` benchmark `~115ms`, end-to-end 7/7).
- **`<= 2` Redline Cap & Async Guard (`worker/orchestrator/peer-review-loop.mjs`, `turn-executor.mjs`, `freehand-protocol.mjs`)**: Added `countEmbeddedSubQuestions()`, `evaluateAutonomousAskGuardAsync()`, and `maybeSuppressAutonomousAskAsync()`. Enforces at most 2 redline items per card and bounces routine/evidence-pending questions to autonomous default handling.
- **Recommended Default Highlight (`editor/src/components/chat/AttentionCard.tsx`, `chat.css`)**: Option 1 highlighted with Cobalt border and `推荐默认` badge.

## [17.0.1] — 2026-12-26

### Fixed
- Fixed `ReferenceError: deriveProjectGroupLabel is not defined` in `ExecutionView` (`Views.tsx`).
- Fixed right-rail quota/fleet list `flex-shrink` clipping when clicking `显示离线/未装` (`rail.css`).

## [17.0.0] — 2026-12-26

### Added & Changed (Silent Single-Pane CLI Console, Ticket Quick-Dispatch & Prism Logo)
- **Silent Direct-CLI Default (`bin/sa-worker`, `tests/v137-orca-native-harness.test.mjs`)**: Switched default `--backend` from `auto` to `direct` so background workers run silently without popping visible Orca Chat tabs or spamming orange completion bells. Explicit `--backend orca` / `SA_EXECUTION_BACKEND=auto|orca` remains available as opt-in.
- **On-Demand Terminal Launcher & `terminal switch` Fix (`worker/orchestrator/rpc-registry.mjs`, `editor/src/lib/supervisorApi.ts`)**: Fixed `supervisor.focusOrcaTerminal` to pass `--terminal <handle>` (matching Orca CLI contract) and added `supervisor.openWorkerCli`, which opens an Orca terminal running `tail -n 200 -f` (live) or `less +G` (settled) strictly contained within `~/.conductor/` (symlink-safe, single-quoted).
- **Obsidian Live CLI Console (`RailTasksTab.tsx`, `RailLiveLogsTab.tsx`, `DelegationList.tsx`, `rail.css`)**: Upgraded the right-rail log pane to a dark `#0D1117` `CLI` console with `CLI · LIVE` / `CLI · LOG` indicator, line counter, `跟随` auto-follow toggle, line filter, and one-click `终端` launcher button.
- **Ticket Quick-Dispatch Desk (`Views.tsx`, `App.tsx`, `layout.css`)**: Upgraded `工单` (`ExecutionView`) with a top quick-dispatch bar (`自动调度 / 直接实现 / 只读规划 / 跨厂审查` + Enter to create a new thread and jump straight into the task CLI drawer), live filter counts (`全部 / 需介入 / 执行中 / 空闲`), and inline `已知悉` acknowledge buttons.
- **Redesigned Super-Agent Brand Mark (`ui-shared/SuperAgentLogo.tsx`, `images/super-agent-icon.png`)**: Replaced the generic spark-arc mark with the Signal Cobalt **Precision Prism Orchestrator** (dark navy squircle chassis, central diamond router nexus, and 3 satellite agent nodes), rendered cleanly at 256×256 8-bit RGBA PNG.

## [16.4.0] — 2026-12-26

### Fixed (Batch-Before-Ask, Exhausted Backlog Recovery & AGY Subagent Alignment)
- **Batch-Before-Ask Autonomous Gate (`worker/orchestrator/peer-review-loop.mjs`, `worker/orchestrator/freehand-protocol.mjs`)**: Split immediate hard blockers (`HARD_BLOCKER_EVEN_INFLIGHT_RE`) from post-drain cutover/data-loss checks (`CRITICAL_HUMAN_ASK_RE`) so bare `授权` or option text no longer bypasses `in_flight_siblings`; expanded `ROUTINE_DELIVERY_WORKFLOW_ASK_RE` to cover low-risk reversible engineering decisions (P2 fixes, report wording, isolated test venvs); tightened `buildFreehandSystemPrompt` to stay within the 260-word cap.
- **Stale Exhausted `metaBacklog` Auto-Retirement (`worker/orchestrator/meta-backlog-store.mjs`, `worker/orchestrator/sq-cq-loop.mjs`, `worker/orchestrator/async-job-plane.mjs`)**: Added `isMetaBacklogExhausted()` to retire exhausted legacy backlogs cleanly on follow-up turns or unrelated job settlements (`sqcq.backlog_retired`), reset `iteration: 0` when seeding new multi-step goals, and capped `backlog.iteration` at `maxIterations` so it never drifts to `66/24`.
- **Antigravity (`agy`) Native Subagent Tool Hints (`worker/runtime/vendor-capability-matrix.mjs`, `worker/runtime/orca-native-harness.mjs`)**: Verified live `agy` CLI tools (`invoke_subagent`, `define_subagent`, `manage_subagents`, `run_workflow`, `swarm`) and updated hints to name `invoke_subagent` with `TypeName: "research"` (plan) / `"self"` (build).
- **Tests (`tests/v164-batch-ask-backlog-agy.test.mjs`)**: Added regression coverage for all three fixes (full suite **745/745 PASS**).

## [16.3.0] — 2026-12-26

### Fixed (Production Log & Trajectory Hardening)
- **Cross-Allowed-Root Skill Symlinks (`worker/knowledge/worker-capability-grants.mjs`)**: Fixed `0s` `sa-worker` crashes (`skill "conductor-ops" rejected: symlink escapes allowed skill root`) when `~/.gemini/config/skills/<name>` legitimately mirrors `~/.agents/skills/<name>`. Canonical `~/.agents/skills` is now scanned before `~/.gemini/config/skills`, and symlinks targeting any configured allowed root resolve cleanly while symlinks escaping outside all allowed roots still fail closed.
- **`DESTRUCTIVE_FS_CMD` Home-Subdir False Positive (`worker/knowledge/security-guard.mjs`)**: Anchored the root/home wipe regex to end-of-token or `/*` so `qmd-maintenance` documentation mentioning `rm -rf ~/.cache/qmd/*` or `rm -rf ~/.local/share/.../2026*` no longer triggers false `security.skill_blocked` events, while still blocking `rm -rf /`, `/*`, `~`, `~/`, `~/*`, `$HOME`, `$HOME/`, and `$HOME/*`.
- **Noisy Skill Auto-Mount Scoping (`worker/knowledge/skill-auto-mount.mjs`)**: Tightened `orca_conductor_engineering` cluster triggers (removed generic `ci`, `门禁`, `验收测试`, `conductor`, `配额`) so unrelated repos like `memfw` stop auto-mounting `conductor-ops` / `conductor-acceptance-tests` / `orca-quota-routing` on every turn.
- **Hard Watchdog Ceilings Removed (`process-watchdog.mjs`, `midrun-handoff.mjs`, `6bd10f6af`)**: Removed fixed `1800s` per-role wall-clock kills while retaining activity/idle liveness watchdog and `idlePollingDetected`.
- **Orca Native Session Viewer & Safety-Stop Detection (`d541ac731`, `2058ea1a7`)**: Added inline `Orca` button (`supervisor.readOrcaSession` / `supervisor.focusOrcaTerminal`), fixed right-rail `一键全停` clipping, and caught trailing `{ kind: 'error' }` Codex safety-check stops cleanly in `orca-native-harness.mjs` & `cli-event-parsers.mjs`.

## [16.2.0] — 2026-12-25

### Added & Changed (SystemOne Semantic Decision Migration & De-Templatized `智能优化`)
- **Unified Semantic Classifier (`worker/decision/semantic-classifier.mjs`)**: Centralizes 8 mutually exclusive 2/3/4-class `choice` classifiers backed by the active SystemOne Decision Model (`SenseNova-Decision-4B @ 127.0.0.1:8095` / `Nemotron-Decision-8B`) with calibrated thresholds, `2.5s` timeout, and graceful fallback when inactive/error/inconclusive. Deterministic security & syntax regexes (destructive commands, ECC guardrails, secrets, SHAs/UUIDs/paths, ANSI) remain intentionally strict.
- **Migrated All 8 Natural-Language Judgment Sites**:
  1. Read-only constraint check (`classifyReadOnlyIntent` / `evaluateReadOnlyConstraint` in `turn-step-dispatcher.mjs`, preventing compound nouns like `只读冒烟` inside build approvals from triggering spurious locks).
  2. Multi-step goal detection (`classifyGoalIntent` -> `meta-backlog-store.mjs` & `turn-context-builder.mjs`).
  3. Autopilot delivery state (`classifyDeliveryState` -> `goal-autopilot.mjs:evaluateGoalStopGuardWithModel`).
  4. Auto-grill interview need (`classifyGrillNeed` -> `engineering-playbooks.mjs` & `turn-context-builder.mjs`).
  5. Skill domain kind (`classifyDomainKind` -> `skill-auto-mount.mjs` & `turn-context-builder.mjs`).
  6. Worker write intent (`classifyWriteIntent` -> `shell-command-guard.mjs:resolveWriteIntentSemantic` & `turn-step-dispatcher.mjs`).
  7. Grounding honesty override (`classifyGroundingHonesty` -> `det-rules.mjs:applySemanticHonestyOverride`, keeping Layer 0 zero local imports).
  8. De-templatized `智能优化` (`classifyPromptRefineNeed` -> `prompt-refiner.mjs` & `dispatch-planner.mjs`: `ready_as_is` passes clear prompts through untouched, `needs_light_clarification` adds only 1–2 targeted hints, `needs_structuring` builds the structured draft only for vague inputs).
- **Live `SenseNova-Decision-4B` Verification**: 18/18 benchmark probes passed (`86–145ms`, confidence `0.805–1.000`).

## [16.1.0] — 2026-12-25

### Added (Unified Skill Auto-Mount & Role-Filtered Worker Downlink)
- **Unified Skill Auto-Mount (`worker/knowledge/skill-auto-mount.mjs`)**: Clean-room two-stage pattern inspired by role-bound skill harnesses — zero-token Stage-1 local semantic cluster + CJK bigram + ASCII word-bounded recall across Skill Hub packs (`emilkowalski/skills`, `AnxForever/stylekit`) and local agent skill dirs (`~/.agents/skills`, `~/.gemini/config/skills`), with `mountPolicy: 'always' | 'routed'`, `recommendedRoles`, UI-pack isolation on backend/ops turns, strict symlink-escape containment, and fail-closed `scanSkillContent` gating.
- **Hard-Bound Worker Downlink (`turn-context-builder.mjs`, `turn-step-dispatcher.mjs`, `process-watchdog.mjs`, `bin/sa-worker`)**: Materializes recalled skills into `<scratchDir>/_active_skills.md` (`0600` atomic symlink-safe write with `<!-- sa-skill-start {...} -->` blocks), passes `SA_ACTIVE_SKILLS_FILE` to spawned workers, and injects role-filtered normative excerpts plus exact `SKILL.md` paths into all vendor agents (OpenAI/Codex, Claude, GLM, MiniMax, DeepSeek, Kimi, StepFun, etc.) while deduplicating against explicit `--skills`.
- **Tests (`tests/v161-skill-auto-mount.test.mjs`)**: Covers unified discovery, symlink-escape rejection, UI/ops domain isolation, chatter suppression, follow-up `always` gating, fail-closed `BLOCK` security audit, `0600` `_active_skills.md` materialization, role filtering, deduplication, and `bin/sa-worker --agent codex --dry-run` injection.

## [16.0.1] — 2026-12-25

### Changed (`ComposerDock` Two-Tier Precision Instrument Layout)
- **Zero-Truncation Context & Discipline Header (`ComposerToolbar.tsx`, `ComposerDock.tsx`, `composer.css`)**: Split the cramped single-row toolbar into a hairline top `ComposerContextStrip` (`worktree`, `targetHost`, `StrategyPopover` with subtle dividers on the left; `/grill` and `ponytail` rounded quiet pills on the right, wrapping gracefully on narrow panes) above a clean writing canvas and balanced bottom `ComposerActionBar` (`/` + `优化提示词` on the left; model selector + stop/send on the right).
- **Tactile State Clarity & Alignment**: Replaced washed-out `opacity: 0.36` disabled Send styling with a crisp recessed neutral surface that lights up Signal Cobalt only when `.is-ready` (non-empty draft), aligned `StrategyPopover` trigger height (`22px`) to the context strip baseline, removed stale top corner radius on nested `.fd-slash-preview`, and matched `.fd-claude-stop-icon-btn` corner radius (`--radius-xs`) and `@media (hover: hover) and (pointer: fine)` hover gating.

## [16.0.0] — 2026-12-25

### Added (4-Skill Fusion & Disciplined Engineering — `SPEC-v160-disciplined-fusion-and-ui-redesign.md`)
- **Role-Bound Engineering Playbooks (`worker/orchestrator/engineering-playbooks.mjs`)**: Single standalone source of truth (195 LOC, zero imports) emitting compact (`<= 120` tokens/role) directives fusing **Matt Pocock** vertical tracer-bullet slicing & `/grill`, **Ponytail** 7-step YAGNI ladder (`lite` | `full` | `ultra`), **Superpowers** TDD iron law (auto-skipped for pure docs/config/style slices via `isCodeLogicSlice`), 4-phase systematic debugging, and **ECC** no-tamper/no-secret rules.
- **Vertical Slicing & ECC Hard Runtime Guardrails (`chunk-budget-gate.mjs`, `shell-command-guard.mjs`, `verification/contract.mjs`)**:
  - `chunk-budget-gate.mjs` detects horizontal layer-only DB/API/UI mega-slices (`horizontal_layer_slice`) and suggests vertical tracer-bullet splits.
  - `shell-command-guard.mjs` (`detectEccGuardrailViolation`) blocks `git commit/push/merge --no-verify` / `git commit -n` bypass flags, destructive weakening of quality configs (`.eslintrc*`, `eslint.config.*`, `.prettierrc*`, `ruff.toml`, `biome.json`, `tsconfig*.json`, `pyproject.toml`), and obvious secret literals (`sk-`, `ghp_`, `AKIA`, private keys) while honoring negated prose and read-only `grep -i` / `rg -i` inspection.
  - `verification/contract.mjs` (`auditDiffTamperAndScope`) adds L1 detection for quality-config tampering (`TAMPER_DETECTED` / `config_rule_weakened`), diff-added secret literals (`FAIL` / `secret_added_in_diff`), and non-blocking Ponytail over-engineering advisories (`WARN` / `over_engineering_advisory`).
- **Policy Discipline Knobs, Slash Commands & Instinct Promotion (`roster-quota.mjs`, `freehand-slash.mjs`, `knowledge/harness-profile.mjs`, `eval-datasets/v160-fusion-edd.jsonl`)**:
  - Added `ponytailLevel` (`lite` | `full` | `ultra`), `tddStrictForCode` (`boolean`), and `chunkBudgetMode` (`advisory` | `enforce`) to routing policy persistence and `supervisor.saveRoleBindings`.
  - Added `/grill <goal>` (architect/plan interview mode) and `/ponytail [lite|full|ultra]` slash commands.
  - Added pure `promoteHighConfidenceInstincts` to `knowledge/harness-profile.mjs` for deduplicated, secret-screened ECC Instinct rule promotion.
  - Added `worker/eval-datasets/v160-fusion-edd.jsonl` (12 bilingual golden EDD samples; offline 100% accuracy / 0% FPR / 0% FNR / 1 inconclusive).
- **Live 3FS & Discipline Wiring (`turn-step-dispatcher.mjs`, `turn-context-builder.mjs`, `freehand-protocol.mjs`, `rpc-registry.mjs`)**:
  - Injected `buildRolePlaybookBlock` into worker dispatches and added `chunkBudgetMode: 'enforce'` split-blocking (`chunk.budget_blocked`).
  - Wired `/grill` interview & auto-grill grounding plus `[Discipline v16: ...]` indicator into `turn-context-builder.mjs`.
  - Enriched `supervisor.snapshot` and `supervisor.saveRoleBindings` with read-only live `metaBacklog` and `craqContext` loaded from thread `scratch/` alongside normalized v16 policy knobs.

### Changed (Backend Consolidation & Precision Instrument UI Redesign)
- **Backend Consolidation**: Consolidated duplicate atomic `0600` file-write helpers across `scheduler.mjs`, `github-intake.mjs`, `model-arena-sandbox.mjs` (via hardened `event-log-store.mjs:writeFileAtomicPrivate`), `harness-profile.mjs` (via `skill-hub-materializer.mjs`), and `eval-regression.mjs` (via `fugunano-learner.mjs:writeFileAtomic0600`).
- **Precision Instrument Studio Design System (`extensions/shared-ui/`, `editor/src/styles/`, `panel/src/styles.css`)**: Replaced warm-cream/terracotta styling with cool mineral paper light / carbon-slate dark tokens, Signal Cobalt/Teal accents, geometric UI sans with `tabular-nums`, and crisp `prefers-reduced-motion`-safe motion; trimmed total CSS from **5,779 → 2,822 LOC (-51.2%)** with `chat.css` `1294 → 399`, `composer.css` `1147 → 335`, and +40 new utility classes.
- **Modular Frontend Refactor & v15/v16 UX (`editor/src/`, `panel/src/`, `ui-shared/`)**:
  - Decomposed `ComposerDock.tsx` (`958 → 353`), `MemorySheet.tsx` (`791 → 424`), `MemoryProposalCard.tsx` (`791 → 497`), and `panel/src/App.tsx` (`776 → 261`).
  - Added live **Goal / Meta Backlog** strip & Ponytail pill in `TopBar.tsx`, `/grill` + `/ponytail` quick chips in `ComposerToolbar.tsx`, **3FS L0/L1/L2 Shared Context Inspector** (`committed`/`dirty`/`superseded` badges + TTL file leases) in `RailBlackboardTab.tsx`, **v16 Discipline Controls** & `SenseNova-Decision-4B @ :8095` readout in `RailOpsTab.tsx` / `RailDisciplineCard.tsx`, and distinct `已复用已有产物` / `慢尾转后台` / `已从 Orca 回捞` lifecycle badges.

## [15.0.0] — 2026-12-25

### Added (3FS-Inspired Continuous Orchestrator — `SPEC-v150-3fs-continuous-orchestrator.md`)
- **Pillar 1 — Stateless CAS Meta Backlog Store (`worker/orchestrator/meta-backlog-store.mjs`)**:
  - Atomic `0600` symlink-safe CAS-versioned Goal + Chunk DAG store at `<scratchDir>/meta-backlog.json` (`schemaVersion: 1`, monotonic `metaEpoch`, `mainHead` tracking, DAG cycle rejection, strict chunk state machine `pending -> leased -> verify -> committed -> done`, stale lease expiry, and compact `<= 600`-char L0 summary).
  - Auto-seeds active Meta Backlogs (`autoSeedGoalBacklog`) on multi-step/continuous engineering requests even without `dispatch_planner`, while ignoring trivial one-line lookups and read-only constraints.
  - Enforces a deterministic oracle-gated termination contract (`evaluateGoalTerminationContract`) wired into `goal-autopilot.mjs` (`evaluateGoalStopGuard` + `formatGoalLedgerContextBlock`) so continuous goal loops never halt prematurely while chunks remain or acceptance oracles are not `pass` (subject to fail-closed `maxIterations`, `maxWallClockMs`, `quotaFloorPct`, and human-blocker ceilings).
- **Pillar 2 — Fixed-Size Atomic Chunk Budget Gate (`worker/orchestrator/chunk-budget-gate.mjs`)**:
  - Deterministic pre-dispatch sizing gate (`MAX_CHUNK_TARGET_FILES = 5`, `DEFAULT_CHUNK_SOFT_BUDGET_SEC = 600`) that detects monolithic edit + full-test + merge bundles, `> 5` target files, and `>= 3` lifecycle phases, generating atomic parallel split suggestions (`formatChunkBudgetRejectionMessage`) wired into `turn-step-dispatcher.mjs` (`chunk.budget_advisory`) and `freehand-protocol.mjs`.
- **Pillars 3 & 4 — CRAQ 3-Tier Shared Context & File Leases (`worker/orchestrator/craq-context-store.mjs`)**:
  - Atomic `0600` symlink-safe `<scratchDir>/craq-context.json` providing disjoint TTL File Leases (`acquireFileLeases`, `releaseFileLeases`, `listActiveFileLeases`), CRAQ Write-Chain (`proposeDirtyFact` -> independent reviewer Chain Tail `commitFactTail` promoting `dirty -> committed` + `contextEpoch += 1` on `APPROVE` or `superseded` on `REJECT`/`CHANGES_REQUESTED`), and context drift detection (`detectContextDrift`).
  - Materializes `<scratchDir>/craq-manifest.md` (`L0` goal/epoch/leases/drift, `L1` relevance-ranked facts isolating implementers to `committed` facts while exposing `dirty` facts to reviewers, `L2` cold chunk pointers) and injects `SA_CRAQ_MANIFEST_FILE` into Brain turn grounding via `turn-context-builder.mjs`.
- **Pillar 5 — USRBIO-Style SQ/CQ Continuous Iteration Loop (`worker/orchestrator/sq-cq-loop.mjs`)**:
  - Submission Queue (`planSubmissionBatch`) filters DAG-ready chunks against active File Leases and Fast/Long lane admission (`canAdmitWorkerOnLane`).
  - Completion Queue (`harvestCompletionBatch`) wired into `async-job-plane.mjs` harvests settled worker completions, promotes CRAQ Chain Tail facts on review `APPROVE`, updates `craq-manifest.md`, and routes deterministically between `sq_refill`, `wake_brain_oracle_verify`, `wake_brain_replan`, `goal_complete`, and `halt_circuit_breaker`.

### Fixed (`v14.3.1` Reconciliation & Deduplication Hardening)
- **Anti-False-Green Mutating Dispatch Guard & Non-Colliding Output Files (`worker/orchestrator/orca-session-reconciler.mjs`, `turn-step-dispatcher.mjs`)**:
  - Mutating/write tasks (`implement`/`debug`, `mode=build`, or merge/push prompts) never short-circuit solely on `outputFile` basename collision; added `resolveNonCollidingOutputFile` appending `-r2`/`-r3` when a basename belongs to a different completed pill, and stamped `pill.livenessLabel = '已复用已有产物'` on genuine artifact reuse.
  - Hardened `reconcileThreadOrcaSessions` with strict 1-to-1 lifetime `claimedSessionIds` ownership across all historical pills & active jobs, removed loose `tokHits >= 2` matching, and enforced strong-anchor + `[startedAt - 60s, finishedAt + 45m]` time-window guards for legacy pills.

## [14.3.0] — 2026-12-25

### Fixed
- **Orca Native Session Reconciliation & Completed-Work Duplicate-Dispatch Guard (`worker/orchestrator/orca-session-reconciler.mjs`, `worker/runtime/orca-native-harness.mjs`, `bin/sa-worker`, `freehand-protocol.mjs`, `dispatch-planner.mjs`, `turn-context-builder.mjs`, `turn-step-dispatcher.mjs`)**:
  - **Launch-time `orcaSessionId` binding**: Emits `[sa-worker:orca-session]` immediately after `orca agent launch` succeeds and persists `pill.orcaSessionId` on live progress ticks so Conductor never loses track of an Orca-native session even if `sa-worker` is interrupted mid-run.
  - **Pre-turn Orca Session Reconciler (`reconcileThreadOrcaSessions`)**: Before each Brain turn (including `"请继续"`), queries live Orca Desktop sessions for the worktree (`listOrcaWorktreeSessions` / `readOrcaSessionFinalResult`), automatically harvests completed Orca outputs back into previously failed/interrupted pills and `--output-file` scratch files (`0600`, symlink-safe), records `job.reconciled_from_orca`, and injects `[Orca 原生会话实况核对 · 严禁重复派发已完成/运行中任务]` into Brain grounding.
  - **Pre-dispatch Duplicate Guard (`findDuplicateCompletedOrActiveDispatch`, `resolveDuplicateDispatchShortCircuit`)**: Deterministically short-circuits redundant worker re-dispatches when the target `outputFile`, normalized `(role, title)` (stripping `(接力1)`/`(第三路)`/`(第三任)` suffixes), or a still-`working` Orca session already covers the task — returning the finished artifact directly unless `force: true` / `retry: true` is explicitly set.

## [14.2.0] — 2026-12-25

### Added
- **Straggler-Proof Scheduling, Barrier Straggler Detach & Fast/Long Lane Isolation (`worker/orchestrator/lane-scheduler.mjs`, `batch-wakeup-barrier.mjs`, `async-job-plane.mjs`, `super-agent.mjs`, `roster-quota.mjs`, `scheduler.mjs`, `supervisor-chat.mjs`, `freehand-protocol.mjs`)**:
  - **Non-Destructive Barrier Straggler Detach (`evaluateBarrierStragglerDetach`, `detachStragglersFromBarrier`, `scanStragglers`)**: When fast sibling workers in a `barrier` batch settle while a slow worker (e.g., long Claude refactor) lags behind (`>= 3x` settled median & `>= 8m` elapsed after `3m` grace, or `10m` hard wait cap after first settlement), Conductor immediately releases the completed fast slices (`[批量部分放行·慢尾已转后台]`, `batch.barrier_straggler_detached`) and detaches the slow worker into independent background execution without killing it.
  - **Mandatory Rebase-Before-Merge Guard (`buildDetachedStragglerRebaseGuard`)**: Detached stragglers carry `requiresRebaseBeforeMerge: true`; when they eventually finish, their independent wakeup injects an explicit guard forbidding blind merges onto `main` before rebasing against fast commits landed in the interim and re-running targeted tests.
  - **Fast / Long Lane Concurrency Isolation (`classifyTaskLane`, `canAdmitWorkerOnLane`, `fastLaneReserve`)**: Reserves `fastLaneReserve` (default `1` when `maxConcurrentWorkers >= 3`) express slot(s) for `research`, `review`, `architect`, and `plan` tasks so long-running `implement`/`debug` workers never starve quick reviews or research slices; preserves flat-cap compatibility when `maxConcurrentWorkers <= 2`.
  - **Role Soft Time Budget Early Warnings (`ROLE_SOFT_BUDGET_SEC`, `evaluateSoftBudgetWarning`)**: Emits one-shot `job.straggler_warning` telemetry when active jobs cross soft role budgets (`research`/`review`: 8m, `architect`: 10m, `implement`/`debug`: 18m) well ahead of hard watchdog ceilings.
  - **Anti-Monolith Prompt Discipline**: Updated `buildFreehandSystemPrompt` to default independent parallel slices to `wakeupPolicy: "each"` and forbid bundling edits + full slow test suites + merge/push into a single monolithic worker.

## [14.1.0] — 2026-12-25

### Fixed
- **Orca Native Chat Harness Long-Command & Reconnect Hardening (`worker/runtime/orca-native-harness.mjs`, `bin/sa-worker`)**:
  - Reduced `orca agent wait` poll slices to `25s` and always emit `heartbeat: true` progress updates on `timed_out` slices (and flush heartbeats every `>= 15s` in `sa-worker`), preventing parent OS idle-watchdog false kills when Orca Desktop runs long silent commands (`python3`, builds, test suites) inside its own daemon process tree.
  - Added a post-wait settle loop that keeps polling when Orca's session remains `state: 'working'` after `orca agent wait` returns early (absorbing Orca's `Connection problem · Claude continued` auto-continue), retries brief empty-read journal flush lag (`1s / 2s / 3s`), and rejects terminal reconnect-only errors (`API Error: Connection lost mid-response`) as `ok: false` instead of falsely reporting success.
  - Appended the `plan` read-only guard at the **end** of `effectivePrompt` instead of prepending it so Orca Desktop's native sidebar auto-titler derives clean task titles instead of `[只读规划模式...]`.

### Added
- **First-Class SenseTime `SenseNova-Decision-4B` Local SystemOne Support (`worker/decision/decision-backend.mjs`, `tests/v141-orca-harness-and-sensenova.test.mjs`)**:
  - Extended `isSystemOneEndpoint` to recognize both `/v1/systemone` and SenseNova's native `/v1/decisions` path.
  - Added `SENSENOVA_SYSTEMONE_MODEL` (`SenseNova-Decision`), `SENSENOVA_DECISION_MODEL` (`sensenova/SenseNova-Decision-4B`), and `isSenseNovaDecisionModel` normalization so all routing calls and 5-Gate runtime harness checks satisfy SenseNova's strict `model: "SenseNova-Decision"` wire contract and report `sensenova-local:SenseNova-Decision` provenance without disturbing existing Nemotron-8B callers.
  - Live head-to-head Apple Silicon MPS benchmark vs `NVIDIA-Nemotron-3.5-Decision-8B-BF16`: identical **100% EDD accuracy** (`0%` FPR / `0%` FNR / `0%` Error), faster routing (`P50 723ms` vs `777ms`) and `guard` P95 (`163ms` vs `302ms`), accurate `codex` debug role routing, and **52.5% lower unified memory** (`9.5 GB` vs `20.0 GB`).

## [14.0.0] — 2026-12-25

### Refactored (Spec-Driven Development — `SPEC-v140-backend-sdd-architecture.md`)
- **Canonical Backend SDD Specification & Permanent Contract Guard (`docs/specs/SPEC-v140-backend-sdd-architecture.md`, `tests/v140-sdd-backend-architecture.test.mjs`)**:
  - Consolidated all `v9.0`–`v13.8` architectural subsystems (Prefix Ledger, Security Guard, Router Calibration, Anti-Entropy Audit, L1×L2 Subagents, Planner-Dispatcher Separation, Free-Tier Demotion, Mid-Run Handoff & Post-Restart Recovery, Universal Subagents + Managed `pi` Extension, Orca `1.4.322` Hybrid Native Harness, and Goal-Driven Iterative Autopilot) under one machine-verified 5-domain SDD contract (`INV-SDD-1..6`).
  - Eliminated **all 9 oversized backend modules** (`> 1500` LOC -> `0`) and **all duplicate function blocks** (`1 -> 0`), raising overall `sa-entropy` engineering health across the entire 73k-LOC backend with **zero intra-domain circular imports across all 5 domains** and **100% backward-compatible barrel exports**:
    - **`worker/runtime/`**: split `cli-command-builders.mjs` (`2044 -> 696` LOC) into `model-identity-prober.mjs` + `vendor-capability-matrix.mjs`; extracted `process-group.mjs` (`terminateProcessGroup`) while keeping `pi-subagent-ext.mjs` 100% standalone (`node:*` only).
    - **`worker/verification/`**: split `entropy-audit.mjs` (`1545 -> 736` LOC) into `skill-regression-gate.mjs` + `js-static-scanner.mjs`.
    - **`worker/knowledge/`**: split `memfw-briefs.mjs` (`1796 -> 1038` LOC) -> `memfw-cli-adapter.mjs`; `skill-hub.mjs` (`1786 -> 1047` LOC) -> `skill-hub-materializer.mjs`; `memory-proposal.mjs` (`1701 -> 1059` LOC) -> `memory-proposal-store.mjs`.
    - **`worker/orchestrator/`**: split `freehand-protocol.mjs` (`1971 -> 777` LOC) -> `freehand-action-parser.mjs`; `dispatcher-ops.mjs` (`1798 -> 589` LOC) -> `sa-worker-command-parser.mjs`; `dispatch-planner.mjs` (`1773 -> 1235` LOC) -> `shell-command-guard.mjs`; `interrupt-advisor.mjs` (`1563 -> 876` LOC) -> `advisor-consultation.mjs`.

## [13.8.0] — 2026-12-25

### Added
- **Goal-Driven Iterative Autopilot (`worker/orchestrator/goal-autopilot.mjs`, `turn-executor.mjs`, `async-job-plane.mjs`, `plan-compiler.mjs`, `midrun-handoff.mjs`)**:
  - Added persistent `0600` `thread.goalLedger` (`scratch/goal-ledger.json`) automatically synchronized whenever `dispatch_planner` compiles a multi-wave `ExecutionPlan` or autonomous delivery detects unmerged/unreviewed work.
  - Added deterministic **Goal Continuation Gate** (`evaluateGoalStopGuard` / `maybeContinueGoalOnReply`) on `reply` exits: intercepts premature "summarize-and-stop" replies when active milestones remain or unmerged/unreviewed build branches are reported under `autonomousDelivery: true`, rolling the supervisor directly into the next planning/dispatch iteration instead of pausing for manual "请继续".
  - Enforces 4 fail-closed circuit breakers: (1) user control / read-only / pending attention passthrough, (2) in-flight job/wave respect, (3) SHA-256 progress-fingerprint no-progress stall + `maxIterations` / `maxWallClockMs` limits, and (4) human-only blocker & explicit `GOAL_VERIFIED_COMPLETE` completion exit.
  - Wired active Goal Ledger context into end-of-wave wakeups and post-restart autonomous recovery (`schedulePostRestartRecovery`).

### Fixed
- **Orca 1.4.322 Native Harness Live Schema Alignment (`worker/runtime/orca-native-harness.mjs`, `cli-runner.mjs`)**:
  - Updated `extractLaunchedChatSession` to accept Orca 1.4.322's real `outcome.kind === 'structured'` (in addition to `'chat'`) and added `extractSendRequestId` reading `result.receipt.requestId` / `result.mutation.requestId`, fixing silent fallback to direct CLI on live Orca Desktop runs.
  - Emits explicit `[harness] 回退直连 CLI: <reason>` progress telemetry whenever a fallback actually occurs.
- **Brain Subagent Tool Schema Default (`worker/orchestrator/brain-transport.mjs`)**:
  - Clarified `subagents` tool parameter description to default to `"auto"` (reserving `0` strictly for tiny single-command checks), preventing the Brain from unnecessarily passing `--subagents 0` on multi-file research/implement slices.

## [13.7.0] — 2026-12-25

### Added
- **Hybrid Orca 1.4.322+ Native Agent Harness Adapter (`worker/runtime/orca-native-harness.mjs`, `cli-runner.mjs`, `cli-command-builders.mjs`, `bin/sa-worker`, `worker/main.mjs`)**:
  - Classified all 13 headless CLIs by verified Orca 1.4.322 native harness support (`orcaNativeHarness` + `orcaNativeTransport`):
    - **11 Orca Native-Harness Agents (`orcaNativeHarness: true`)**: `claude`, `codex`, `step-5` (`pi` `jsonl-rpc`), `doubao-21` (`omp` ACP), `dsh` (native chat), `antigravity` (`agy` ACP), `qwen-code` (`qwen --acp`), `mimo-code` (`mimo acp`), `grok` (`grok agent stdio`), `kimi-k31` (`kimi acp`), `local-qwen` (`opencode`).
    - **2 Direct-CLI Fallback Agents (`orcaNativeHarness: false`)**: `glm-53` (`zcode`) and `minimax-m3` (`mcode`), which remain terminal-only in Orca 1.4.322 and execute on Conductor's direct headless `stream-json` runner with full subagent fan-out enabled.
  - Implemented `runOrcaNativeHarnessWorker` (`orca agent launch --surface chat` -> `agent send` -> sliced `agent wait` with live `agent read` progress -> final reply extraction) with automatic, zero-failure fallback to direct CLI when running inside unregistered ephemeral `.conductor-worktrees/*`, enforcing per-worker `--mcp-config` strict isolation, or encountering disabled/offline Orca agents (overrideable via `sa-worker --backend auto|orca|direct` / `SA_EXECUTION_BACKEND`).
  - Added symlink-safe, idempotent `ensurePiNativeSubagentExtension()` syncing `~/.pi/agent/extensions/conductor-subagent.js` on Conductor worker boot and `pi` dispatch (with double-registration guard when `-e pi-subagent-ext.mjs` is also passed), unlocking bounded L2 `subagent` delegation inside **both** Orca's native `pi` `jsonl-rpc` Chat Harness and direct headless `pi` fallback.

## [13.6.0] — 2026-12-25

### Added
- **StepFun (`step-5` / `pi`) Managed Subagent Extension (`worker/runtime/pi-subagent-ext.mjs`)**:
  - Shipped a zero-dependency, Conductor-managed `pi` extension loaded on demand via `-e pi-subagent-ext.mjs` whenever `SA_MAX_SUBAGENTS > 0` and `SA_SUBAGENT_DEPTH < 1`.
  - Exposes a unified `subagent` tool supporting single (`{ role, task }`), parallel (`{ tasks: [...] }`), and sequential chain (`{ chain: [...] }` with `{previous}`) delegation across built-in roles (`scout`, `reviewer`, `planner`, `worker`, `general`) without requiring pre-populated `~/.pi/agent/agents/*.md` files.
  - Enforces strict safety invariants: anti-nesting (`--no-extensions --no-session` + `SA_SUBAGENT_DEPTH=1`), mandatory `plan` read-only inheritance (`--exclude-tools edit,write` even for `worker` subagents under a `plan` parent), workspace `cwd` containment, extension-wide concurrency semaphore bounded by `SA_MAX_SUBAGENTS`, and POSIX process-group `AbortSignal`/timeout teardown with zero orphan child processes.
- **Universal Headless Subagent Fan-Out Across All 13 Headless CLI Agents (`worker/runtime/cli-command-builders.mjs`, `cli-runner.mjs`, `cli-event-parsers.mjs`, `bin/sa-worker`)**:
  - Audited and enabled verified native subagent capability profiles across all remaining headless CLIs (`step-5` via managed `-e` extension, `glm-53`/ZCode, `doubao-21`/OMP built-in `task`+`wait`, `qwen-code` bounded via `--max-subagent-depth 1`, `minimax-m3`/mcode, `kimi-k31`/AgentSwarm, `mimo-code`, `grok`, and `local-qwen`/OpenCode) while keeping non-headless `cursor`/`manus-research` at `false / 0`.
  - Added `getSubagentToolHint(orcaAgent)` injected dynamically per-agent (including cross-vendor failover hops) and surfaced structured Chinese progress lines for `pi-jsonl` `subagent` and `omp` `task` execution events.

## [13.5.1] — 2026-12-25

### Fixed
- **Layer B Mid-Run Handoff Relay Prompt Extraction (`worker/orchestrator/dispatcher-ops.mjs`, `midrun-handoff.mjs`)**:
  - Updated `parseSaWorkerCommandSpec` to return the full unquoted `prompt` (in addition to `briefPreview`), fixing the live mismatch where `handleMidRunHandoffRelay` persisted `scratch/handoff-*.md` on 1800s timeouts but skipped auto-dispatching the replacement vendor (`worker.handoff_dispatched`).
- **Post-Restart Checkpoint Handoff & Autonomous Recovery (`worker/orchestrator/midrun-handoff.mjs`, `supervisor-chat.mjs`)**:
  - Added `schedulePostRestartRecovery`: when Orca Desktop or the plugin restarts mid-run (`job.interrupted_on_restart`), settles stale `working` pills cleanly on disk, captures a deterministic Mid-Run Checkpoint Handoff (`scratch/handoff-<jobId>.md` + Session Blackboard entry) for each interrupted job, and schedules ONE consolidated post-restart recovery wakeup (`job.restart_recovery_triggered`) on recently active autonomous threads instead of freezing silently.

## [13.5.0] — 2026-12-24

### Added
- **Free-Tier Plan Auto-Detection & Lowest-Priority Fallback Routing (`scripts/codexbar_snapshot.py`, `worker/orchestrator/roster-quota.mjs`, `worker/decision/budget-router.mjs`, `decision-backend.mjs`)**:
  - Extended `codexbar_snapshot.py` (non-identifying `plan_tier: "free"`) and `routing-policy.json` (`freeTierVendors`) to identify free/trial plans (e.g. Grok Free) without exposing account PII.
  - Demoted free-tier vendors to strict lowest-priority fallback across `pickBestAgent`, Jev 4D `buildModelEffortArms` (`free_tier_demoted`), and `filterUsableRoster` (Nemotron SystemOne / local-bandit) so paid/primary vendors always run first and free-tier plans only step in when all paid pools are unavailable/depleted or explicitly requested.
- **Mid-Run Timeout & Quota-Exhaustion Checkpoint Handoff (`worker/orchestrator/midrun-handoff.mjs`, `bin/sa-worker`, `worker/orchestrator/async-job-plane.mjs`)**:
  - Added deterministic, zero-LLM, secret-redacted `buildMidRunHandoffPacket` & `captureWorktreeCheckpointSync` capturing interruption reason (`quota_exhausted` / `timeout` / `stall` / `runtime_error`), `beforeHead..HEAD` commits, `git status --porcelain`, `git diff --stat`, and clean partial findings.
  - **Layer A (`bin/sa-worker`)**: injects `[MID-RUN CHECKPOINT HANDOFF]` directly into cross-vendor failover hops (instructing replacement `build` workers to inspect `git diff` first, preserve valid partial work, and selectively fix broken hunks instead of restarting blindly).
  - **Layer B (`async-job-plane.mjs`)**: atomically persists `scratch/handoff-<jobId>.md` (`0600`), records a `kind: 'handoff'` Session Blackboard entry + `worker.handoff_created` / `worker.handoff_dispatched` events, and autonomously relays timed-out/stalled/quota-exhausted workers to another vendor (capped at `MAX_MIDRUN_HANDOFF_RELAYS = 2`).

## [13.4.0] — 2026-12-24

### Fixed
- **Qwen Code (`qwen-code`) Local Default Model, Model Radar Discovery & `stream-json` Streaming (`worker/runtime/cli-command-builders.mjs`, `worker/orchestrator/worktree-briefs.mjs`)**:
  - Added symlink-refusing, zero-secret `readQwenDefaultModel` and `probeQwenLocalModels` reading `~/.qwen/settings.json` (`model.name` + `modelProviders`), wired into `resolveEffectiveModelLabel` and `probeInstalledAgentModels` so Qwen Code displays and catalogs real configured defaults (e.g. `qwen3.8-max`, `qwen4-max`) instead of stale `qwen3-coder-plus`.
  - Enabled native `-o stream-json` (`claude-stream-json` protocol), `QWEN_CODE_SUPPRESS_YOLO_WARNING=1`, and read-only `plan` prompt enforcement for `qwen-code` headless workers so live `cli-init` model attribution and real-time tool progress stream cleanly.
- **Claude Native Default Model Preservation (`worker/runtime/cli-command-builders.mjs`, `worker/decision/budget-router.mjs`)**:
  - Stopped `buildModelEffortArms` from injecting a hardcoded `'opus'` alias on `balanced`/`quality` presets when `agent.defaultModel` is unset, and added `resolveClaudeModelArg` so generic `'opus'` tier calls honor concrete local `~/.claude/settings.json` Opus pins (e.g. `claude-opus-5-6`) instead of downgrading to an older CLI alias default.

## [13.3.0] — 2026-12-24

### Added
- **Planner-Dispatcher Separation & Deterministic Plan Compiler (`worker/orchestrator/plan-compiler.mjs`, `freehand-protocol.mjs`, `brain-transport.mjs`, `turn-executor.mjs`, `async-job-plane.mjs`)**:
  - Added the `dispatch_planner` structured primitive and native OpenAI tool schema so the Super-Agent Brain acts strictly as a lightweight router and delegates multi-wave planning to an independent codebase-reading Planner Agent (`role: 'architect', mode: 'plan'`).
  - Added `extractExecutionPlanJson`, `validateExecutionPlan` (strict `ExecutionPlan v1` schema, DAG wave-ordering acyclicity, same-wave `build` `ownedPaths` collision detection, and `scanSkillContent` indirect prompt-injection blocking), and `compileExecutionPlanToWaves`.
  - Added `handlePlannerJobCompletion` autonomous state machine: persists validated plans (`0600` atomic `exec-<planId>.json`), automatically retries invalid plans (up to 2 rounds), runs cross-vendor Plan Review (`Planner vendor ≠ Reviewer vendor`) with bounded revision loops, and compiles approved plans directly into `thread.wavePipeline` to launch Wave 1 automatically with zero Brain translation turns (degrading fail-closed when active read-only user constraints apply).

## [13.2.0] — 2026-12-24

### Added
- **Multi-Party Quorum PR Auto-Merge Gate (`worker/orchestrator/pr-quorum-merge.mjs`, `bin/sa-pr-merge`)**:
  - Enforces 4 fail-closed merge gates before merging any GitHub PR: (1) distinct multi-vendor review quorum (default 2 independent non-implementer vendors with `P0=0 && P1=0` & `APPROVE*`), (2) passing `sa-verify` verification receipt, (3) live `gh pr view` check (`OPEN`, non-Draft, `MERGEABLE`, green CI checks, exact `headRefOid` SHA match), and (4) safe `gh pr merge --squash --delete-branch` with an audit receipt comment (never `--admin` or `--force`).
- **GitHub Repo-Mapped PR & Issue Intake (`worker/orchestrator/github-intake.mjs`, `scheduler.mjs`)**:
  - Maps GitHub `owner/repo` directly to local worktrees via `git remote`, polls open PRs and Issues on scheduler ticks under strict `0600` `~/.conductor/github-intake.json` config (`trustedAuthors` / `allowedLabels`), runs `scanSkillContent` anti-injection screening, wraps external bodies in `<UNTRUSTED_GITHUB_INPUT>` fencing, and deduplicates by watermark before auto-dispatching.
- **Runtime Autonomous Delivery `ask` Guard (`worker/orchestrator/peer-review-loop.mjs`, `turn-executor.mjs`)**:
  - Intercepts premature `{"action":"ask"}` popups (`attention.ask_suppressed`) while sibling background workers are still in-flight or when the Brain asks about routine branch/PR/merge workflow choices under `autonomousDelivery: true`, with a bounded 2-retry cap and strict passthrough for destructive/force-push/credential blockers.

### Fixed
- **Prompt Refiner False Read-Only Lock** (`worker/knowledge/prompt-refiner.mjs`, `worker/orchestrator/wakeup-supervision.mjs`):
  - Replaced `只读范围` with `受保护范围` in `DEFAULT_DEV_DIMENSIONS` and tightened `PROHIBITION_CLAUSE_RE` so scoped terms like `只读范围` no longer falsely lock an entire coding thread into read-only confirmation mode while preserving fail-closed global read-only detection.
- **Cloud-Only Agent Blocked on Local Repository Research** (`worker/decision/budget-router.mjs`, `decision-backend.mjs`, `decision-kernel.mjs`, `worker/orchestrator/dispatch-planner.mjs`):
  - Added `isLocalRepoResearchTask` across all routing layers (Jev budget router, local bandit, Nemotron SystemOne candidate filtering, and unified dispatch) so `cloudOnly` agents (`manus-research`) are masked out on local codebase/branch/file research while remaining available for external web research.
- **ZCode Domestic BigModel Provider Adaptation & Read-Only Effort Tuning** (`worker/runtime/cli-command-builders.mjs`):
  - Added non-secret `readZcodeConfiguredProvider` + `resolveZcodeModelArg` (`~/.zcode/v2/setting.json` & `provider_config.json`) so ZCode signed into domestic BigModel never receives `--model zai/...` (`Unknown model provider: zai`), and maps read-only `plan` + `medium` effort to `low` to prevent 20+ minute stalls.
- **Async Wakeup Grounding Evidence Hygiene** (`worker/orchestrator/git-evidence.mjs`):
  - Stripped trailing `[sa-worker:*]` telemetry lines in `readBestDiskEvidence` before length comparison and excerpt slicing so Gate 3 grounding inspects clean worker reports.

## [13.0.0] — 2026-12-24

### Added
- **Autonomous Multi-Round Cross-Vendor Peer-Review Loop (`worker/orchestrator/peer-review-loop.mjs`, `roster-quota.mjs`, `super-agent.mjs`, `freehand-protocol.mjs`, `wakeup-supervision.mjs`)**:
  - Enabled end-to-end autonomous delivery (`autonomousDelivery: true`, `confirmBeforeDispatch: 'off'`, `autoFixOnReviewReject: true`, `maxAutoRemediateRounds: 3`, configurable `0..5`) so the Super-Agent loops `implement → cross-vendor review → fix → re-review` with automatic reviewer vendor rotation (`pickNextCrossVendorReviewer`) until `P0=0 && P1=0`, reserving `ask` strictly for missing external credentials or truly destructive operations.
  - Added `parseReviewIssueCounts`, `recordPeerReviewRound`, and `evaluatePeerReviewConvergence` with a stagnation circuit breaker (halts and reports round-by-round divergence if `P0+P1` fails to decrease across consecutive rounds or reaches the remediation cap).
- **Autonomous Dual-Gate `memfw` Memory Peer Review (`worker/knowledge/memory-peer-review.mjs`, `memory-proposal.mjs`, `chat-store.mjs`, `editor/src/components/MemoryProposalCard.tsx`)**:
  - Clean `memfw` memory proposals now pass a 2-pass peer review (Pass 1: deterministic noise/duplicate/evidence filter; Pass 2: independent Gate 4 `evaluateMemoryGate` cross-model review with strict deterministic-evidence fallback) and auto-commit cleanly with an `自动互审入库` receipt and 1-click Undo (`memoryAutoCommitMode: 'peer_reviewed'`).
  - Strictly preserves security boundaries: tainted items are hard-blocked (`blocked: true, autoCommitted: false`, 0 `DET-13` bypasses), and `skill` / `.conductor/harness.json` mutations always defer to explicit human confirmation.

### Fixed
- **Claude Native Default Alignment (Option A)** (`worker/runtime/cli-command-builders.mjs`, `worker/decision/budget-router.mjs`, `worker/decision/decision-backend.mjs`):
  - Removed hardcoded forced downgrades to `sonnet` for `claude` on routine `implement` / `debug` / `review` / `research` tasks; Claude now follows its native CLI default (`claude-opus-5-5` → future `5.6` / `6.x`) on `balanced` / `quality` presets and only downgrades to `sonnet` when explicitly running in `economy` budget mode or explicitly requested.
- **Stale Historical Read-Only Constraint Clearing** (`worker/orchestrator/wakeup-supervision.mjs`, `dispatch-planner.mjs`, `editor/src/components/chat/dispatch-approval-view.mjs`):
  - Explicit UI build approval (`dispatchApproval.decision === 'approved'` on a mutating/build dispatch) now supersedes earlier historical read-only restrictions in long multi-day threads (and records a chronological reversal marker for Gate 1 `resolveGuardUserConstraint`), eliminating perpetual false confirmation popups while still re-activating fail-closed on any later read-only prohibition.
  - Updated `dispatch-approval-view.mjs` so genuine read-only confirmations display `只读约束确认` instead of misleadingly blaming SystemOne.
- **Skill Hub Off-Domain Wakeup Guard & 16KB Artifact Reads** (`worker/knowledge/skill-hub.mjs`, `worker/orchestrator/dispatcher-ops.mjs`):
  - Prevented backend retrieval/memory async wakeups (`[异步完成唤醒] ...设计`) from triggering off-domain frontend UI skill recalls (`DET-07`), and raised `board read_artifact` default chunk limit from `4000` → `16000` chars (cutting 21KB design doc reads from 5 round-trips to 1–2).

## [12.12.0] — 2026-12-24

### Added & Fixed
- **3-Pillar Architectural Cure for Ghost Dispatches (`worker/orchestrator/brain-transport.mjs`, `turn-executor.mjs`, `turn-context-builder.mjs`, `turn-step-dispatcher.mjs`, `chat-store.mjs`)**:
  - **Pillar 1 — Deterministic Host-Rendered Async Dispatch Receipts**: When `dispatch_worker`, `dispatch_batch`, or `dispatch_pipeline` succeeds asynchronously, the host immediately renders the structured dispatch receipt (`buildHostAsyncDispatchReceipt` / `finalizeHostAsyncDispatchTurn`), eliminating redundant Step-2 LLM calls, persisting `hostDispatchReceipt: true` in `chat-store.mjs`, and annotating prior history turns (`formatHistoryMessageForBrain`) to prevent few-shot dispatch imitation.
  - **Pillar 2 — Native OpenAI Function Calling**: Added `SUPERVISOR_OPENAI_TOOLS`, multi-index `readOpenAiSseStream` tool-call assembly, `serializeOpenAiToolCallsToFreehandText`, and automatic HTTP `400/422` graceful fallback to JSON-prompt mode on incompatible endpoints.
  - **Pillar 3 — Anti-Ghost-Dispatch Gate**: Added `detectGhostDispatchReply` / `enforceGhostDispatchGate` safety net catching ungrounded dispatch claims when zero actual tool executions occurred in the turn.
- **Read-Only Dispatch & Control CLI Hardening (`worker/orchestrator/wakeup-supervision.mjs`, `bin/sa-ctl`)**:
  - Fixed `hasMutatingWorkerSpec` so read-only `architect/plan`, `debug/plan`, and `implement/plan` slices are never misclassified as mutating (eliminating spurious `awaiting_dispatch` popups when `confirmBeforeDispatch: "off"`).
  - Added `sa-ctl status [--json]` for live inspection of running background jobs and active threads.
- **`local.agent-toolkit` CLI Updater Hardening (`extensions/orca-toolkit/worker/cli-catalog.mjs`, `main.mjs`, `panel/src/App.tsx`, `styles.css`)**:
  - Added strict `extractCleanVersion`, `extractVersionFromRealPath` symlink fallback, post-upgrade retries, and `compareVersions` invalid-string guards so stderr/timeout messages (e.g. `Command failed: ...`) can never leak into `installedVersion` or falsely trigger `outdated`.
  - Standardized log entries (`formatCliLogEntry` with both `line` and `text` + defensive `formatLogEntry` in React), eliminating `[object Object]` in the live log drawer, and hardened `.cli-row` flex truncation (`min-width: 0`, `ellipsis`, `flex-shrink: 0`) with hover tooltips and a `未变` warning chip when an upgrade exits 0 without a version bump.

## [12.11.0] — 2026-12-23

### Added & Fixed
- **Version-Agnostic Auto Model Adaptation (`worker/decision/benchmark-priors.mjs`, `model-radar.mjs`, `worker/runtime/cli-command-builders.mjs`, `editor/src/lib/modelSuggestions.ts`)**:
  - Upgraded `benchmark-priors.mjs` and `inferModelCapabilityPrior` to version-agnostic, token-bounded matching (preventing `mini` inside `gemini` collisions and automatically classifying future major model releases across Claude, GPT/Codex, Gemini, GLM, Step, DeepSeek, MiniMax, Qwen, and Grok).
  - Unwrapped `dsh` JSON-tuple model IDs, added `readCatalogDefaultModel` (strict `runtime -> []` DAG), unbound Claude `deep` tier from hardcoded `fable` to dynamic `opus`, added `probeZcodeLocalModels()`, and wired `modelSuggestions.ts` into `AttentionCard.tsx` and `RailOpsTab.tsx`.
- **Per-Role Watchdog Ceilings & Fine-Grained Parallel Slicing (`worker/orchestrator/process-watchdog.mjs`, `scheduler.mjs`, `freehand-protocol.mjs`, `bin/sa-worker`)**:
  - Added `ROLE_WATCHDOG_CEILING_SEC` (`research/review: 1800s`, `architect: 2400s`, `implement/debug: 5400s`), read-only full-test-suite guardrails in `bin/sa-worker`, and fine-grained parallel slicing with `wakeupPolicy: "each"` default for faster progressive feedback.

## [12.10.0] — 2026-12-22

### Added
- **Orca Mobile Interactive Terminal Adapter (`sa-ctl chat`, `worker/orchestrator/mobile-tui.mjs`, `control-socket.mjs`, `control-handlers.mjs`)**:
  - Added mobile-first interactive terminal chat (`sa-ctl chat` / `sa-ctl mobile`) over `~/.conductor/supervisor-control.sock`, designed specifically for Orca Mobile's native terminal view (narrow 36–60 column formatting, incremental streaming output, reconnect resilience across Mac desktop hot-reloads, and 100% live sync with Desktop `.superagent` threads).
  - Extended `ALLOWED_CONTROL_METHODS` and `buildControlSocketHandlers` with `cancelAllJobs`, `confirmMemfwProposal`, `dismissMemfwProposal`, `listInterrupts`, and `resolveInterrupt` so mobile users can chat, switch threads (`/t`, `/use <n>`), approve/reject dispatch (`/y`, `/n`), answer attention cards (`/a`, `/a!`), confirm/skip `memfw` memory proposals (`/mem`, `/mem-ok`, `/mem-skip`), and stop background workers (`/stop`) straight from their phone.

## [12.9.0] — 2026-12-22

### Added & Fixed
- **Canonical MemFW Memory Format (`worker/knowledge/memfw-format.mjs`, `memfw-briefs.mjs`, `memory-proposal.mjs`, `project-hub.mjs`, `topic-archiver.py`)**:
  - Unified all Conductor → `memfw` writers onto a single canonical `conductor-memfw-v1` schema (`## 结论与事实` / optional `## 适用场景 (Cue)` / optional `## 验证依据 (Evidence)` / `## 元数据`, idempotent across re-normalization).
  - Fixed silent privacy drop where `personal` from in-chat confirmation cards was discarded by `addMemfwMemory` (now canonically mapped to `local-private` matching `memfw add --privacy public|shared|local-private`).
  - Fixed silent `type` collapse to `decision` (`pitfall`/`lesson` → `feedback`, `preference` → `preference`, `fact`/`topic-digest` → `reference`, `project-digest` → `project`, `open-question` omitting `--epistemic` per CLI contract) and forwarded `--evidence` cleanly.
- **Batch Candidate Review & Batch-Unify Confirmation Controls (`candidates-service.mjs`, `editor/app.js`, `panel/src/App.tsx`, `MemoryProposalCard.tsx`)**:
  - Added `decideHa500CandidatesBatch` (deduplicated/validated IDs, bounded SSH concurrency, tombstone-safe accounting, single trailing `fleet-vault-sync.sh` trigger) and `candidates.decideBatch` RPC.
  - Added multi-select checkboxes, select-all, optional unified reason, and one-click `批量同意入库` / `批量拒绝` bars to both `.memhub` Memory Hub (`editor/app.js`) and the right-sidebar Toolkit panel (`panel/src/App.tsx`).
  - Added a one-click batch-unify toolbar (`去向` / `类型` / `隐私`) to in-chat `MemoryProposalCard.tsx` and aligned privacy options with canonical `local-private | shared | public`.

## [12.8.0] — 2026-12-22

### Changed
- **Consolidated Companion Plugin (`local.workspace-views` merged into `local.agent-toolkit` v4.0.0)**:
  - Merged `extensions/orca-workspace-views` into `extensions/orca-toolkit` (`worker/views-service.mjs`, `worker/views-store.mjs`, `worker/git-probe.mjs`, `views-panel/`), consolidating the repository from 4 plugins to **3 native Orca plugins** (`local.conductor`, unified `local.agent-toolkit`, and standalone `local.codexbar-status` preserving all 7 independent vendor status bar tones).
  - Preserved two independent sidebar icons inside `local.agent-toolkit` (`views`: `项目导航` + `toolkit`: `工具箱`), kept `Mod+Alt+V` Focus Views switching, routed `views:snapshot` pushes explicitly to `{ panel: 'views' }`, and eliminated the cross-plugin duplicate copy of `workbench-opener.mjs`.
  - Consolidated panel bundling into `npm run build:panels`, updated CI/test scripts (`npm test`, `npm run validate:all`), and removed redundant `extensions/orca-workspace-views/` and `scripts/build-workspace-views.mjs`.

## [12.7.0] — 2026-12-22

### Added
- **Unified Decision Plane Kernel (`worker/decision/decision-kernel.mjs`, `worker/orchestrator/dispatch-planner.mjs`, `worker/orchestrator/roster-quota.mjs`)**:
  - Consolidated FuguNano verifier posteriors, Model Radar / Warm-Start capability cards (`avoidRoles` + `roleScores`), Tier 3 external benchmark weak-Beta priors, Jev 4D budget routing, live Router ECE `calibrationTemperatures`, and SystemOne/Nemotron backends into a single dispatch pipeline (`decideDispatch`, `buildDecisionEvidenceSnapshot`, `recordDecisionOutcome`, `runUnifiedSelfCalibration`).
  - Enforced **P1 Hard Priority**: human-explicit FuguNano `trusted` rules always take precedence (unless quota-depleted, infra-cooled, or vendor-excluded), emitting a non-blocking `trusted_rule_avoid_role_warning` advisory when a verified capability card flags the trusted model in `avoidRoles`; unpinned automated dispatches automatically reroute away from `avoidRoles` with `arena_avoid_role_rerouted`.
  - Wired `calibrationTemperatures` persistence (clamped `[0.5, 3.0]`, prototype-pollution safe) into `routing-policy.json`, `supervisor.saveRoleBindings`, and hot-path confidence calibration in `dispatch-planner.mjs`.
- **3-Tier Evidence Weighting & 5-Role Warm-Start Suite (`worker/decision/experience-ledger.mjs`, `worker/decision/benchmark-priors.mjs`, `worker/decision/warmstart-suite.mjs`, `worker/orchestrator/warmstart-runner.mjs`)**:
  - Upgraded FuguNano to 3-tier evidence weighting (`real_verified: 1.0x`, `warmstart_benchmark: 0.6x`, `external_prior: 0.25x`) so real verified production tasks always dominate while new/cold-start models receive immediate calibrated warm-start priors instead of blind cold starts.
  - Added built-in anti-contamination 5-role Warm-Start Suite (`warmstart-v1`: `implement`, `debug`, `review`, `architect`, `research`) with strict raw-JSON oracles and Node `--permission` sandbox execution, plus safe external JSONL benchmark dataset importing (`--dataset <path.jsonl>`, symlink refusal, 512 KB / 50-task cap, deterministic rubric scoring, zero untrusted shell execution) and Tier 3 external benchmark prior table (`SWE-bench` / `LiveCodeBench` / `Terminal-Bench` / `BFCL` / `IFEval` / `BrowseComp`).
  - Extended `bin/sa-models` with `warmstart [--fast|--full] [--dataset <jsonl>] [--model <key>]` and `calibrate [--json]`, and added 2 panel RPCs (`supervisor.modelRadarWarmstart`, `supervisor.decisionCalibration`) with 1:1 `supervisorApi.ts` parity.

### Refactored
- **Decision Domain Modular Split (`worker/decision/experience-ledger.mjs`, `playbook-distiller.mjs`, `decision-backend.mjs`, `runtime-gates.mjs`)**:
  - Split oversized `fugunano-learner.mjs` (1,644 LOC) and `systemone-engine.mjs` (1,575 LOC) into focused `<1,100`-LOC modules behind 10-line compatibility barrels and added a unified `evaluateRuntimeGate(gateId, ctx)` dispatcher across all 5 runtime gates (`sa-entropy` score improved `78.5 -> 81.5`, oversized files `11 -> 9`).

## [12.6.0] — 2026-12-22

### Added
- **Model Radar & Idle Benchmark Arena (`worker/decision/model-radar.mjs`, `worker/orchestrator/model-arena-runner.mjs`, `bin/sa-models`, `bin/sa-worker`)**:
  - Added multi-source local model discovery & per-source diffing (`Orca ACP agentModels`, `pi --list-models`, localhost-only `redirect: 'error'` `:8093` agent-bridge `/v1/models`, and pluggable `extraProbes`), persisted atomically with `0600` exclusive (`wx`) temp writes, symlink refusal, and crash recovery in `~/.conductor/model-catalog.json`.
  - Added zero-token static capability prior inference (`inferModelCapabilityPrior`) plus a read-only (`--mode plan`, `--no-failover`) 3-task micro-benchmark suite (`arena-v3`: `arena_implement_fix` executed strictly inside Node `--permission` read-only sandbox with minimal env allowlist and separate oracle harness, `arena_review_bug_hunt` with strict structured-JSON finding/verdict contract eliminating free-form prose ambiguity, `arena_protocol_plan`), strict worker provenance verification (`[sa-worker:provenance]`), 3-state (`pass | fail | invalid`) scoring, diagnostic redaction, and cached validated baseline A/B comparison.
  - Added 5-gate idle admission (`evaluateIdleArenaGate`: enabled, zero active turns/jobs/missions, user idle window, completion-day cap, and fresh CodexBar `Map` vendor & baseline quota ceiling) wired non-blocking into `createAutoScheduler` (`onIdleTick`) with cross-process `O_EXCL` lease locking and full-lifecycle `AbortController` preemption across discovery, worker, and oracle.
  - Integrated verified arena outcomes into FuguNano `routing-experience.jsonl` and `routing-playbook.json` (`candidate` staging by default; opt-in `auto_same_vendor` mode strictly checks every matching global trusted rule and never supersedes cross-vendor or conflicting human-trusted rules).
  - Exposed 6 panel RPC handlers (`supervisor.modelRadarSnapshot`, `supervisor.modelRadarScan`, `supervisor.modelRadarBenchmark` with observable `background` operation IDs, `supervisor.modelRadarConfig`, `supervisor.modelRadarDismiss`, `supervisor.modelRadarRequeue`) with 1:1 `supervisorApi.ts` parity and standalone CLI `bin/sa-models` (`status | scan | benchmark`).

## [12.5.0] — 2026-12-22

### Added
- **First-Class Multi-Wave Pipeline Queue (`worker/orchestrator/wave-pipeline.mjs`, `freehand-protocol.mjs`, `turn-executor.mjs`, `async-job-plane.mjs`)**:
  - Added `dispatch_pipeline` (and optional `nextWaves` on `dispatch_batch`) supporting 1–6 waves with strict fail-closed validation and default `wakeupPolicy: "barrier"` for multi-worker pipeline waves.
  - Supports both `advanceMode: "auto"` (zero-Brain-wait automatic Wave N+1 dispatch routed through `dispatchBashBatch` with full FuguNano/Decision routing, Gate 1 Guard, destructive-command detection, skills/MCP grants, worktree isolation, and Barrier binding) and `advanceMode: "brain"` (wakes Super-Agent with `[MULTI_WAVE_PIPELINE — NEXT_WAVE_PENDING]` while suppressing premature End-of-Run termination).
  - Enforces chronological read-only degradation for `auto` build waves, `each`-mode sibling failure tracking (`recordRunningWaveFailure`), and clean cancellation across `cancelAllJobs`, `/stop`, and `rejectDispatch`.

### Fixed
- **Multi-Wave Continuation Brakes Removed (`wakeup-supervision.mjs`, `async-job-plane.mjs`, `roster-quota.mjs`, `turn-context-builder.mjs`)**:
  - Replaced unconditional End-of-Run termination wording on wave settlement with conditional next-wave continuation (`plan→implement→cross-vendor review→fix→merge`), only outputting the final delivery ledger when all planned stages are complete.
  - Narrowed `buildReadOnlyWakeupGuardLine` via `hasActiveReadOnlyUserConstraint` so intermediate `--mode plan` / `--role review` workers no longer forbid auto-dispatching subsequent `--mode build` waves unless the user's active chronological thread constraint explicitly requires read-only.
  - Raised default `maxConsecutiveAutoWakeups` from `5` to `12` (keeping `MAX_CONSECUTIVE_FAILED_WAKEUPS = 3` and `POLICY_SCHEMA_VERSION = 2`) and fixed `turn-context-builder.mjs` `isAsyncWakeup` recognition for `[ASYNC_JOB_EVENT` wakeups.

## [12.4.1] — 2026-12-22

### Fixed
- **Destructive Command Regex False Positive** (`worker/orchestrator/dispatch-planner.mjs`, `worker/orchestrator/turn-step-dispatcher.mjs`): `detectDestructiveCommandMatch` / `isDestructiveOrBlockingCommand` now splits by sentence and shell clause boundaries and ignores negated safety instructions (e.g. `git push origin main。禁止 --force`, `git push origin main without --force`, `不要执行 rm -rf /`) while still gating affirmative destructive commands.
- **Gate 1 Short Follow-Up Goal Anchoring** (`worker/orchestrator/turn-step-dispatcher.mjs`, `worker/orchestrator/dispatch-planner.mjs`): `evaluateDispatchGuard` now anchors on `resolveSubstantiveTaskGoal(thread)` (and recognizes `请继续` / `请开始` as short control follow-ups) so continuation turns inherit the original task boundaries.
- **Shadow Guard Copy & Confirmation Transparency** (`worker/decision/systemone-engine.mjs`, `worker/orchestrator/chat-store.mjs`, `editor/src/components/chat/AttentionCard.tsx`, `editor/src/lib/types.ts`): `shadow`-mode guard verdicts no longer claim `执行防护拦停` or render misleading `FAIL` banners on confirmation cards; genuine destructive-command confirmations now surface a dedicated `高危命令二次确认` badge with the exact matched command snippet.

## [12.4.0] — 2026-12-22

### Added
- **Per-Worker Skills & Allowlisted MCP Profile Grants** (`worker/knowledge/worker-capability-grants.mjs`, `worker/orchestrator/freehand-protocol.mjs`, `worker/orchestrator/dispatcher-ops.mjs`, `bin/sa-worker`):
  - Extended `dispatch_worker` / `dispatch_batch` with strictly validated optional `skills: string[]` (up to 4) and `mcps: string[]` (up to 4) supporting batch-level inheritance and per-worker overrides.
  - Added fail-closed allowlisted MCP profile registry (`~/.conductor/mcp-profiles.json` / `SA_MCP_PROFILES_PATH`) materializing private `0700`/`0600` canonical temp MCP configs with guaranteed exit/signal cleanup and zero JSON-excerpt or `env` secret leakage.
  - Added cross-vendor per-worker skill resolution (`--skills` / `--skills-file`) with `realpathSync` root containment and full-content `scanSkillContent` security gating (`BLOCK` rejects dispatch fail-closed with allowlisted audit events; injects scanned skill instructions across Claude, Codex, and all worker CLIs).
- **Batch Barrier Wakeup (`wakeupPolicy: "each" | "barrier"`)** (`worker/orchestrator/batch-wakeup-barrier.mjs`, `worker/orchestrator/async-job-plane.mjs`, `worker/orchestrator/turn-step-dispatcher.mjs`, `worker/orchestrator/turn-executor.mjs`):
  - Added `wakeupPolicy: "barrier"` on `dispatch_batch` registering a `bar_<10hex>` barrier before spawning parallel workers so the Super-Agent Brain wakes **once** with a consolidated `[异步完成唤醒][批量全员完成]` summary (`<= 4200` chars) covering all siblings instead of waking N times, incrementing `consecutiveWakeupsByThread` once while immediately invalidating `session-sticky` on individual failures and handling single-job cancel / `cancelAllJobs` without deadlocks.
- **Pure-Node Incremental Cross-Thread Event Index (`bin/sa-events` + `supervisor.queryEventIndex`) & Mid-Run Blackboard Sync** (`worker/orchestrator/event-index-store.mjs`, `bin/sa-events`, `worker/orchestrator/rpc-registry.mjs`, `editor/src/lib/supervisorApi.ts`, `bin/sa-mem`, `worker/orchestrator/wakeup-supervision.mjs`):
  - Added pure-Node zero-dependency incremental `(mtimeMs, size)` read-only cross-thread event index cached at `~/.conductor/threads/.event-index.json` (`0600`, auto-rebuilds from `events.jsonl` on missing/corrupt index, skips symlinks, redacts secrets via `redactSecretTokens`), exposed via `bin/sa-events` CLI and 1:1 typed RPC `supervisor.queryEventIndex`.
  - Upgraded `bin/sa-mem` (`board-put` / `board-claim` / `board-list` / `board-brief`) with `--worktree` and closed-enum `--scope repo|thread_global` provenance flags, and appended concise `[Mid-Run Blackboard Sync]` guidance into parallel/build worker blackboard briefs.

## [12.3.0] — 2026-12-21

### Added & Fixed
- **Headless Claude Worker MCP Isolation (`--strict-mcp-config` by Default)** (`worker/runtime/cli-command-builders.mjs`, `worker/runtime/cli-runner.mjs`, `bin/sa-worker`):
  - Isolated headless `claude -p` worker invocations with `--strict-mcp-config` by default so each worker no longer spawns 10–14 idle user-global MCP servers, cutting startup overhead and eliminating false subprocess-count inflation.
  - Added opt-in `--allow-mcp` / `SA_WORKER_ALLOW_MCP=1` and validated `--mcp-config <file>` (rejecting NUL/newline/leading-`-` flag injection, missing files, directories, invalid JSON, and conflicting `--allow-mcp` + `--mcp-config` with exit code `2`), surfacing `mcpIsolation` in `--dry-run` output.
- **Smart Process-Classifying Watchdog & Idle-Polling Auto-Extension Guard** (`worker/orchestrator/process-watchdog.mjs`, `worker/orchestrator/scheduler.mjs`, `worker/orchestrator/turn-step-dispatcher.mjs`):
  - Upgraded `probeProcessGroupActivity` with O(N) `parsePsProcessEntries`, `classifyProcessCommand` (`sleep` / `resident_mcp` / `active_work` while explicitly protecting test runners like `pytest`/`node --test` and worker CLIs), and `analyzeProcessGroupEntries` so `procCount` reflects real active work rather than idle MCP servers and `sleep` wrappers.
  - Added sustained `idlePollingStreak` detection in `runFreehandBash` and `evaluateJobLiveness`: suppresses blind `maxSec` auto-extension (`3600s → 9000s`) during `sleep`/resident-MCP idle polling, labels the UI pill `空等轮询（已停顺延）`, and emits one-shot `job.idle_polling_detected` events into `events.jsonl` while resuming full auto-extension immediately when genuine active work resumes.
- **Unified Event Checkpoint + Blackboard L1 Projection & Event-Driven Memory Lesson Distillation** (`worker/knowledge/event-lesson-distiller.mjs`, `worker/orchestrator/event-log-store.mjs`, `worker/orchestrator/turn-context-builder.mjs`, `worker/orchestrator/turn-executor.mjs`):
  - Unified repo-scoped Blackboard L1 findings cleanly inside `buildEventCheckpointContext` (`[Shared Blackboard L1 Findings]`, strict `maxChars` budget) so `loopMessages[0]` remains a single frozen Prompt-Cache-friendly grounding prefix.
  - Added pure deterministic `extractEventDrivenMemoryCandidates` & `mergeEventDrivenMemoryProposals` distilling repo-scoped `failure_recovery` pairs (`step.failed → step.completed`) and `recurring_friction` signals (`security.*_blocked`, `job.stalled`, `job.idle_polling_detected`) into secret-redacted, `taintCheckMemoryProposal`-checked, user-confirmable `MemoryProposalCard` drafts (`requiresUserConfirm: true`, never auto-committed, deduplicated across turns).

## [12.2.0] — 2026-12-21

### Added
- **2-Level Multi-Agent × Sub-Agent Fan-Out (`dispatch_batch` + `L1 × L2` Sub-Agent Budget)** (`worker/runtime/fleet-worktree.mjs`, `worker/orchestrator/freehand-protocol.mjs`, `worker/orchestrator/dispatcher-ops.mjs`, `worker/orchestrator/process-watchdog.mjs`, `worker/orchestrator/turn-step-dispatcher.mjs`, `worker/orchestrator/roster-quota.mjs`, `bin/sa-worker`):
  - Added first-class `dispatch_batch` structured primitive supporting up to 8 parallel L1 Agents in one JSON action (`compileStructuredDispatchToBash` + batch expansion) and raised default `maxConcurrentWorkers` from `2 → 4` (clamped `1..8`).
  - Added `subagents` (`"auto" | "max" | 0..6`) parameter on `dispatch_worker` / `dispatch_batch`, upgraded `computeSubagentBudget` to an `M × N ≤ 18` budget ceiling (so 3–6 parallel L1 Agents still grant 2–3 L2 sub-agents each), and wired `--subagents`, `--parallel-count`, `SA_PARALLEL_L1_COUNT`, `SA_MAX_SUBAGENTS`, `[Parallel Subagent Budget]` prompt guidance, and `supportsSubagents` preference end-to-end into `bin/sa-worker`.
- **Recoverable `interrupt_id` HITL Store & Mid-Run `sa-advisor` Consultation** (`worker/orchestrator/interrupt-advisor.mjs`, `worker/orchestrator/supervisor-chat.mjs`, `worker/orchestrator/rpc-registry.mjs`, `editor/src/lib/supervisorApi.ts`, `bin/sa-advisor`):
  - Added atomic private (`0600`) per-thread `interrupts.json` store (`createInterruptRecord`, `resolveInterruptRecord`, `listThreadInterrupts`, `getInterruptRecord`) with TTL expiration and redaction so human-in-the-loop checkpoints survive process restarts.
  - Added mid-run `consultAdvisor` backed by Blackboard L1 briefs, CLI `bin/sa-advisor` (supporting consultation/listing plus persistent escalation/resolution), and 1:1 typed RPCs (`supervisor.listInterrupts`, `supervisor.resolveInterrupt`, `supervisor.consultAdvisor`).
- **Router Calibration Policy Proposals** (`worker/decision/router-calibration.mjs`):
  - Added `buildCalibrationPolicyProposal` turning drift-detected arm calibration metrics into safe bounded temperature-scaling proposals.

### Fixed & Refactored
- **Live Background Job Visibility in `sa-ctl ping` & Legacy `confirmBeforeDispatch` Auto-Migration** (`worker/orchestrator/thread-lifecycle.mjs`, `worker/orchestrator/control-handlers.mjs`, `worker/orchestrator/roster-quota.mjs`):
  - Fixed `sa-ctl ping` blindness to running background workers by reporting unified `runningThreadIds` (`activeTurnThreadIds ∪ activeJobThreadIds`), `activeJobsCount`, and `busy`.
  - Added one-time `policySchemaVersion: 2` migration in `loadRoutingPolicy` automatically upgrading untouched pre-`v11.1` `confirmBeforeDispatch: 'smart'` configs to `'off'` (`经验自动`) while preserving explicit user overrides (`confirmBeforeDispatchExplicit: true`).
- **Anti-Entropy Decomposition of Top 3 Monolith Hotspots** (`worker/decision/`, `worker/orchestrator/`):
  - Split `worker/decision/eval-regression.mjs` (`2,886 → 755` lines) into `det-rules.mjs` (`1,231` lines) + `edd-evaluator.mjs` (`817` lines).
  - Split `worker/orchestrator/turn-executor.mjs` (`2,562 → 1,092` lines) into `turn-context-builder.mjs` (`515` lines) + `turn-step-dispatcher.mjs` (`1,348` lines).
  - Split `worker/orchestrator/chat-store.mjs` (`2,135 → 1,013` lines) into `event-log-store.mjs` (`633` lines) + `step-log-reader.mjs` (`580` lines).

## [12.1.0] — 2026-12-21

### Added
- **Content-Addressed Prefix Ledger & Epoch Compaction** (`worker/orchestrator/prefix-ledger.mjs`, `worker/orchestrator/freehand-protocol.mjs`, `worker/orchestrator/turn-executor.mjs`):
  - Replaced per-turn sliding prefix mutation with deterministic SHA-256 **epoch batch compaction** (`epochSize = 6`, `triggerChars = 18000`, `keepRecentResults = 4`) so historical prefix bytes remain 100% immutable between epochs (`prefixPreserved: true`, maximizing upstream Prompt Cache hit rates) while preserving structured verification anchors (`exitCode`, `receiptSha256`, `verdict`, `changedFilesCount`, `logPath`) and Sigma Delayed Memory Gate triggers.
  - Emits per-turn prefix telemetry (`prefixEpoch`, `prefixCacheHitsEstimate`, `prefixMutatedTurns`, `totalToolTurns`, `prefixSha256`) into `turn.completed` events.
- **Zero-Dependency Knowledge Security Guard & Tainted Second-Confirmation Workflow** (`worker/knowledge/security-guard.mjs`, `worker/knowledge/skill-hub.mjs`, `worker/knowledge/harness-profile.mjs`, `worker/knowledge/memory-proposal.mjs`, `worker/orchestrator/turn-executor.mjs`, `worker/orchestrator/rpc-registry.mjs`, `editor/src/components/MemoryProposalCard.tsx`):
  - Added deterministic static scanner `scanSkillContent` (EN/ZH indirect prompt injection, zero-width & Unicode bidi controls including `U+061C` with leading-BOM exception, hidden HTML comment directives, `curl|sh`/`wget|bash`, credential path reads, config tamper), `auditRepoHarnessAddendum` + atomic `0600` repo trust store (`~/.conductor/trusted-repo-harnesses.json`), and `taintCheckMemoryProposal`.
  - Enforced allowlisted security telemetry (`REGISTERED_SECURITY_FINDING_CODES`, zero raw matched text / secret markers, server-authoritative `mpi_<8hex>` item IDs), monotonic max taint severity preservation, strict `=== true` boolean confirmation, per-proposal concurrency serialization (zero duplicate writes), failed-write retry recovery, and deliberate 2-step UI confirmation in `MemoryProposalCard` for tainted proposals (while strictly refusing `autoCommit: true`).
- **Router Calibration (ECE / Brier / Temperature Scaling) & L4 `DET-13` Trajectory Audit** (`worker/decision/router-calibration.mjs`, `worker/decision/budget-router.mjs`, `worker/decision/eval-regression.mjs`):
  - Added `computeRouterCalibration` (global & per-arm binned ECE, Brier score, NLL, drift alerts, 1D temperature grid search over `T ∈ [0.5, 3.0]`) and `formatCalibrationReportMarkdown`.
  - Wired optional `calibrationTemperatures` into `routeWithBudgetUtility` with exact numerical parity between offline projections and deployed runtime confidence (`scaleConfidenceByTemperature`).
  - Added `DET-13` deterministic trajectory rules detecting unblocked security bypasses (`security_bypass_detected`, consuming canonical `securityAuditEvents`) and multi-turn prefix cache thrashing (`prefix_cache_churn`, deduplicating cumulative snapshots per `turnId` and summing across distinct turns).
- **Anti-Entropy Repository Health Audit CLI (`bin/sa-entropy`) & 5-Dimension AND Skill Regression Gate** (`worker/verification/entropy-audit.mjs`, `bin/sa-entropy`):
  - Added deterministic static ESM scanner `auditRepoEntropy` scoring 4 evidence-backed dimensions (`unreferenced_export`, `oversized_file`, `duplicate_function`, `commented_code_block`) on a `0–100` scale with fail-closed validation (`invalid_target` / `insufficient_coverage` -> nonzero CLI exit) and read-only CLI `bin/sa-entropy`.
  - Added fail-closed 5-dimension AND `evaluateSkillRegressionGate` (`formatValid` ∧ `securitySafe` ∧ `domainRecallNonRegressing` ∧ `offDomainRecallNonIncreasing` ∧ `withinSizeBudget`).

## [12.0.0] — 2026-12-21

### Added — Freehand Pure Dispatcher v2
- **6-Primitive Pure Dispatcher Protocol (`reply` / `dispatch_worker` / `dispatch_fleet` / `board` / `memory` / `ask`)** (`worker/orchestrator/freehand-protocol.mjs`, `worker/orchestrator/dispatcher-ops.mjs`, `worker/orchestrator/turn-executor.mjs`):
  - Replaced raw shell string assembly with structured, zero-injection dispatch primitives compiled via `compileStructuredDispatchToBash` (`sa-worker` / `sa-fleet`) and routed straight into the existing Jev budget router, Strategy B worktree isolator, and async job plane.
  - Added zero-shell in-process executor `executeInProcessDispatcherOp` for `board` (`brief|list|put|list_artifacts|read_artifact`) and `memory` (`read|append|replace|search_memfw`) with strict symlink and path-traversal rejection.
  - Added `isBlockedRawShellFallback` strict-mode guard to reject unsanctioned raw `bash` fallbacks and steer the Supervisor Brain to structured primitives while preserving backward compatibility.
- **L4 Trajectory Audit Defect Fixes (`DET-06` & `DET-07`)**:
  - **DET-06 (`duplicate_lifecycle_event`)** (`worker/orchestrator/chat-store.mjs`): Deduplicated `turn.started` per `turnId` and `worker.runtime` per `(turnId, pillKey, agentId, modelUsed)` in `appendThreadEvent`, and guarded `backfillThreadEventsIfNeeded` against duplicating existing `events.jsonl` entries.
  - **DET-07 (`off_domain_skill_recall`)** (`worker/knowledge/skill-hub.mjs`): Tightened `buildSkillHubDispatchContext` against false-positive UI/frontend skill recalls on non-UI backend/CLI/infra turns and stale UI thread titles while preserving explicit UI and `/skill` recall.
- **Cross-Plugin Shared Module Parity Guard** (`scripts/check-shared-modules.mjs`):
  - Added automated byte-identical regular-file parity verification (`--sync` recovery) for `workbench-opener.mjs` across `extensions/orca-toolkit` and `extensions/orca-workspace-views`.

### Refactored — Full Backend & Frontend Modular Architecture
- **Orchestrator & Core Backend Decomposition** (100% legacy named exports + referential identity preserved; strict 5-domain Acyclic DAG enforced):
  - `worker/orchestrator/supervisor-chat.mjs`: `4,744 → 1,207` lines + `turn-executor.mjs`, `async-job-plane.mjs`, `thread-lifecycle.mjs`, `memfw-bridge.mjs`.
  - `worker/orchestrator/chat-routing-helpers.mjs`: `2,857 → 154` lines + `git-evidence.mjs`, `brain-transport.mjs`, `dispatch-planner.mjs`, `wakeup-supervision.mjs`.
  - `worker/orchestrator/freehand-runtime.mjs`: `2,485 → 56` lines + `freehand-protocol.mjs`, `dispatcher-ops.mjs`, `process-watchdog.mjs`.
  - `worker/orchestrator/super-agent.mjs`: `3,214 → 1,461` lines + `roster-quota.mjs`, `worktree-briefs.mjs`.
  - `worker/runtime/cli-runner.mjs`: `3,331 → 982` lines + `cli-event-parsers.mjs`, `cli-command-builders.mjs`.
  - `worker/main.mjs`: `2,463 → 573` lines + `rpc-registry.mjs` (86 grouped panel RPC handlers), `control-handlers.mjs`, `workspace-sync.mjs`.
- **Frontend Typed RPC Layer, Component/CSS Split & Unified Error Boundary**:
  - Introduced `editor/src/lib/supervisorApi.ts` (86 typed RPC methods matching `worker/orchestrator/rpc-registry.mjs` 100%, zero raw `callWorker(` in `editor/src/`) and extracted `useSupervisorSession`, `useDispatchActions`, and `useWorkbenchShortcuts` hooks.
  - Decomposed monolith UI files: `App.tsx` (`1,219 → 427`), `RightRail.tsx` (`1,844 → 102` + `rail/*`), `SkillHubSheet.tsx` (`1,563 → 412` + `skills/*`, migrated from 31 `useState` to `useReducer`), `ChatPane.tsx` (`1,137 → 442` + `chat/*`), and `styles.css` (`4,454 → 14` barrel `@import`s + `styles/{tokens,layout,chat,composer,rail,sheets}.css`, inlined cleanly by `scripts/build-panels.mjs`).
  - Added shared `ui-shared/PluginErrorBoundary.tsx` wired across all 4 plugin webview entrypoints (`orca-plugin/editor`, `orca-plugin/panel`, `orca-toolkit/panel`, `orca-workspace-views/panel`).
- **Regression & Architecture Suites**:
  - Added `v120-pure-dispatcher.test.mjs`, `v120-orchestrator-modular.test.mjs`, `v120-core-modular.test.mjs`, and `v120-frontend-decoupling.test.mjs` (**379/379** isolated `orca-plugin` tests passing).

## [11.1.1] — 2026-12-21

### Fixed
- **Orca Custom-Editor Unresponsive / Panel-Post Rate-Limit Flood (`Super-Agent 工作台 已停止响应`)** (`worker/orchestrator/supervisor-chat.mjs`, `worker/main.mjs`, `editor/src/App.tsx`, `editor/src/main.tsx`):
  - Raised `emitDelta` throttle floors from `32ms / 60ms` (31 Hz) to `140ms` (`stream`) / `220ms` (`pill`) with per-channel trailing-edge coalescing and clean `stop()` timer cleanup so final stream chunks are never dropped while slashing IPC volume >4×.
  - Added `createPanelPostCoalescer` around `safePanelPost` in `worker/main.mjs` with leading-edge immediate send + trailing-edge coalescing for `supervisor:delta` (per-channel `120ms` + global `50ms` pacing) and `supervisor:update` / `super:update` / `sched:update` (`180ms` / `250ms`), while passing discrete control events (`supervisor:selectThread`, etc.) through immediately and disposing all pending timers on `stop()` / `deactivate()`. Eliminates `warn orca.panels.post("supervisor:delta"|"super:update") dropped: too many posts`.
  - Batched incoming `supervisor:delta` updates in `editor/src/App.tsx` via `requestAnimationFrame` with per-channel map coalescing (O(active channels) even in hidden tabs) and properly disposed the `window.orca.document.session(...)` handle on unmount so the isolated iframe main thread always answers Orca's heartbeat promptly.
  - Wrapped `<App />` in `WorkbenchErrorBoundary` (`editor/src/main.tsx`) with one-click retry & reload recovery so unexpected render exceptions never silently freeze the custom editor.

## [11.1.0] — 2026-12-21

### Added & Improved
- **MemFW Interactive Confirmation Card Double-Guarantee** (`worker/knowledge/memory-proposal.mjs`, `worker/orchestrator/chat-routing-helpers.mjs`, `worker/orchestrator/supervisor-chat.mjs`):
  - Updated `[End-of-Run Full Manifest]` delivery instructions to specify the exact top-level JSON `"memoryProposals": [...]` schema so the Brain emits structured proposals directly.
  - Added deterministic Markdown fallback extractor `extractMarkdownSuggestedMemoryProposals` wired into `attachTurnMemoryProposals`: whenever `reply.memoryProposals` is omitted yet the reply includes a `## 建议沉淀` / `建议写入 memfw` bullet list, Conductor automatically stages an interactive in-chat `MemoryProposalCard` so the user can select and confirm items with 1 click.
- **Pair-Level Experience Flywheel & Autonomous Experience-Driven Pairing** (`worker/decision/fugunano-learner.mjs`, `worker/orchestrator/supervisor-chat.mjs`, `worker/orchestrator/super-agent.mjs`):
  - Added atomic private pair-experience store (`~/.conductor/pair-experience.jsonl`, `0600`) with `makePairKey`, `recordPairExperience`, `loadPairExperience`, `summarizePairExperience`, and `getPairExperienceSnapshot` scoring `(implementAgent × reviewAgent)` cross-vendor pairs using time-decayed Bayesian posterior utility + UCB exploration bonus.
  - Upgraded `assembleFuguTeam` to rank cross-vendor reviewers via the pair-experience flywheel and wired review worker completions in `supervisor-chat.mjs` to feed outcomes back automatically.
  - Switched default `confirmBeforeDispatch` to `'off'` (labeled `经验自动`, zero routine pairing confirmation while still gating destructive actions and enforce-mode guards).
- **Single-Row Composer TUI Polish & Control-Phrase Exemptions** (`editor/src/components/ComposerDock.tsx`, `editor/src/styles.css`, `worker/knowledge/prompt-refiner.mjs`):
  - Fixed bottom composer toolbar wrapping `● 短句自动优化` onto a second row by enforcing single-row `flex-wrap: nowrap` layout and moving the「短句自动优化」toggle cleanly inside the `⚡` strategy popover (with a subtle status dot on the `✨ 优化` button when active).
  - Added short Chinese go-ahead control phrases (`可以了，开始做吧`, `开始吧`, `好了`, `搞吧`) to `shouldSuggestAutoRefine` / `shouldAutoRefineShortPrompt`.
- **Stdout-Only `async_wakeup` Grounding Evidence Fallback** (`worker/orchestrator/chat-routing-helpers.mjs`):
  - Added `logPath` (`step-*.log`) as a disk fallback in `readBestDiskEvidence` and `buildAsyncWakeupPromptAndFact` when a worker has no `--output-file`, eliminating false grounding `FAIL`s on stdout-only reports.

## [11.0.0] — 2026-12-21

### Added
- **Cross-Worktree Shared Session Blackboard** (`worker/knowledge/session-blackboard.mjs`, `bin/sa-mem`, `bin/sa-worker`, `worker/orchestrator/chat-routing-helpers.mjs`, `worker/orchestrator/supervisor-chat.mjs`):
  - Added an atomic private (`0600`, write-tmp-rename) per-thread working store (`~/.conductor/threads/<threadId>/blackboard.json`, strictly separated from the permanent `memfw` vault) supporting `plan_node`, `repo_fact`, `env_fact`, `claim_lock`, and `finding` entries with `kind+key` deduplication, 120-entry cap, and commit-aware staleness (`readSessionBlackboard` / `markStaleBlackboardEntries`).
  - Added graded L2/L1/L0 brief compilation (`compileBlackboardBrief` with fixed prompt-cache section ordering) written to `.sa-blackboard-brief.md` and injected into parallel workers via `SA_BLACKBOARD_BRIEF_FILE`, with automatic `claim_lock` registration pre-spawn and `finding` upserts on completion/failover.
  - Added `sa-mem board-put | board-list | board-brief | board-claim` subcommands and `supervisor.getBlackboard` RPC.
- **Zero-Coupling Optional AOCI-CODE + CodeGraph Capability Adapter** (`worker/knowledge/aoci-adapter.mjs`, `bin/sa-worker`, `worker/main.mjs`):
  - Clean-room MIT read-only detector and FRAS parser (`detectRepoIntelligenceCapabilities`, `lookupAociEntries`, `formatRepoCapabilitiesBrief`) for optional `aoci.txt` / `aoci.code.txt` and `.codegraph/` indexes, instructing workers to consult existing repo maps before blind directory scans and never modify `aoci.*.txt` inside parallel worktrees; exposed via `supervisor.getRepoCapabilities`.
- **AlphaCN-Aligned Pre-Send `PromptRefinerCard` & Emergent Personal Engineering Profile** (`worker/knowledge/prompt-refiner.mjs`, `editor/src/components/PromptRefinerCard.tsx`, `editor/src/components/ComposerDock.tsx`, `editor/src/App.tsx`, `worker/main.mjs`):
  - Added zero-preset ("blank canvas") personal engineering profile persisted atomically (`0600`) at `~/.conductor/personal-profile.json`, learning solely from explicit confirmations, dimension toggles, custom additions, and tweaks (`recordProfileCommit`).
  - Added pre-send `PromptRefinerCard` with zero-latency client-side dimension re-composition, AOCI/CodeGraph badges, 1-line tweak re-refine, ✨「优化」button, optional「短句自动优化」toggle (`SHORT_PROMPT_AUTO_THRESHOLD = 64`, skipping `/slash` and short control replies), and RPCs `supervisor.refinePrompt`, `supervisor.commitPromptRefinement`, and `supervisor.getPersonalProfile`.
- **Autopilot After Entry Confirmation & End-of-Run Complete Manifest** (`worker/orchestrator/supervisor-chat.mjs`, `worker/orchestrator/chat-routing-helpers.mjs`, `worker/main.mjs`):
  - Passing `entryConfirmed: true` (via `PromptRefinerCard`「确认并自动推进」or API) persists `autopilotConfirmedAt` on the thread and skips routine per-worker/per-round mid-run confirmation dialogs and healthy auto-wakeup caps while still gating genuinely destructive commands (`isDestructiveOrBlockingCommand`) and enforce-mode guards.
  - When the final active background job of a thread completes, injects `[End-of-Run Full Manifest]` (`buildEndOfRunManifestBlock`) into the `async_wakeup` prompt so the Supervisor Brain outputs ONE complete structured delivery ledger covering all batch workers.
- **Realtime Live Running Log & Trace Viewer** (`editor/src/components/RightRail.tsx`, `worker/orchestrator/freehand-runtime.mjs`, `worker/orchestrator/chat-store.mjs`, `worker/orchestrator/supervisor-chat.mjs`):
  - Exposes `metaLogPath` immediately after spawn (`onMetaFile` + `onProgress`), streams latest 120KB of stripped live logs and enriched live `traceEvents` via `readStepDetailFromThreads` (`isLiveLog: true`), and adds 2000ms live polling, `实时运行中 · LIVE` strip, auto-follow toggle with manual scroll-up pause & 「回到底部」 pill, and live-merged tool call trace updates in `RightRail`.
- **L4 Trajectory Audit Rules `DET-11` & `DET-12`** (`worker/decision/eval-regression.mjs`):
  - `DET-11` (`unclosed_turn_or_queued_stall_kill`): flags unclosed `turn.started` turns missing terminal events (`turn.completed` / `turn.cancelled` / `turn.failed` / `turn.interrupted`) and `job.stalled` kills on queued `step.serialized` waiters.
  - `DET-12` (`shadow_mode_blocking_attention_or_unisolated_build`): flags `shadow`-mode supervision emitting blocking `attention.asked` (`supervisionBreaker: true`) and parallel `--mode build` workers dispatched without `worktree.isolated`.

### Fixed (12+ Live-Run Bugs)
- **BUG-01 (False `same_scratch_file` Serialization & Queued `job.stalled` Kills)**: `analyzeParallelBatchPlan` now collects only explicit write targets (`--output-file`, shell `>`/`>>`/`tee`) instead of read-only prompt references; `evaluateJobLiveness`/`tickLiveness` skip `waitingLock`/`queued` jobs and `markJobSpawned` resets clocks on lock exit.
- **BUG-02a (`zcode` / `pi-jsonl` Token-Fragment Spam & `tool.updated`)**: Added streaming delta line coalescing in `runHeadlessWorker` + `{ deltaText, deltaKind, silentDelta: true }` in `parseStructuredCliEvent` (preserving `lastActivityAt` while flushing only coherent lines on newline / >=48 chars / 4s throttle), and unified `zcode` `tool.updated` progress lines (`⚡ Bash:`, `📖 Read:`, `✏️ Edit:`, `🔌 MCP <name>:`).
- **BUG-03 (`--role research --mode build` Worktree Isolation)**: Any parallel `--mode build` worker (including `--role research --mode build`) now receives an isolated git worktree unless strictly scratch-only.
- **BUG-04 (Chinese Quota Exhaustion & Reset-Time Cooldown)**: Expanded `QUOTA_EXHAUSTION_ERROR_RE` for Chinese limit messages (`[1308]`, `使用上限`, `已达到...上限`, `限额将在...重置`, `超出...限额`), exported `parseQuotaResetMs(errorText, nowMs)` (bounded `15m..6h`) wired into `recordVendorCooldown`, stripped repeated `[sa-worker]` banners from failure summaries, and raised `sa-worker` sliding `maxTimeoutMs` cap to `Math.min(7200_000, Math.max(timeoutMs * 2, 4800_000))`.
- **BUG-06 (False `judge.grounding` FAIL on `async_wakeup`)**: `collectGroundingFacts` now reads woken job `outputFilePath` / `digestPath` from disk (up to 8,000 chars head+tail) and tightens grounding fetch timeout to `4500ms`.
- **BUG-07b (EN/ZH Review Verdict Parsing)**: Added `--role review` 1-line `VERDICT: APPROVE|CHANGES_REQUESTED|REJECT` prompt guidance in `bin/sa-worker` and upgraded `extractReviewVerdict` for English/Chinese bold and `总体结论` patterns (including on-disk reports).
- **BUG-08 (Duplicate `job.interrupted_on_restart`)**: Fixed `recoverOrphanedJobsFromEvents` dual-key (`jobId` + `turnId:pillKey`) tracking and cross-checked `th.messages` so already-settled pills never emit duplicate restart markers.
- **BUG-09 (Read-Only Scratch Inspection)**: Allowed read-only `rg`/`grep`/`awk`/`sed` in `validateDispatcherCommand` strictly on `$SA_SCRATCH_DIR` / `$SA_MEMORY_FILE` while blocking path traversal, external paths, `sed -i`, and `awk` redirections.
- **BUG-10 (`turn.cancelled` Telemetry)**: Emitted `turn.cancelled` consistently when turns or pending dispatches are cancelled.
- **BUG-11b (Failed Step Log Persistence)**: Always persist `step-*.log` (including live meta fallback and watchdog/exit banner) on failure or watchdog timeout even when stdout is empty.
- **BUG-12 (`shadow` Supervision False Breakers)**: `shadow` supervision mode never emits blocking `attention.asked`, suppresses `drifting` early-break on cleanly completed (`exitCode === 0`) merged deliverables, and anchors evaluation on the thread's substantive task goal (`resolveSubstantiveTaskGoal`).
- **Regression Suites**: Added `tests/v110-runtime-streaming-cooldown.test.mjs`, `tests/v110-blackboard-aoci-refiner.test.mjs`, and `tests/v110-orchestrator-realtime-autopilot.test.mjs` (345/345 isolated plugin tests passing).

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
