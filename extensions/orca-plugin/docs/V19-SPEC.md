# v19.0.0 SPEC — DSH-Style Composable Capability Kernel & HomeLab OS P0+P1 Sync

Status: **Approved by user request (2026-12-28)**
Scope: `extensions/orca-plugin/` (plus non-breaking deprecation notes in `extensions/orca-toolkit/worker/{homelab-service,candidates-service}.mjs`).
Out of scope: external `memfw`, `homelab-os`, `AlphaCN`, `Orca.app`, pre-existing untracked scratch files.

## 1. Goals

1. **Learn & adapt DeepSeek Harness (`@deepseek-ai/dsh`) plugin architecture** using pure zero-dependency Node.js 20+ ESM:
   - Empty root + ordered Capability Bundles (`{ id, version, provides, requires, optional, defaultEnabled, mount(ctx, config) }`).
   - Ordered Patch-Layer Overrides: `shipped` → `profile` (`minimal` | `default` | `full`) → user patch (`~/.conductor/plugins.patch.json`, `0o600`, symlink-safe) → runtime `overrides`.
   - Topological dependency resolution with cycle detection, fault-isolated optional mounts, fail-loud required mounts, reverse-order bounded `dispose()`, and `dumpConfig()` / `getStatus()`.
2. **Sync HomeLab OS v3.0.0 (`0285f69 → 23379af`, 68 tools)**:
   - Add 3 new read-only tools to `HOMELAB_READONLY_TOOLS` (`37 → 40`): `homelab_task_queue`, `homelab_jobs_get`, `homelab_power_mode_status`.
   - Keep `homelab_task_submit/claim/heartbeat/complete` and `homelab_power_mode_switch` strictly OUTSIDE `HOMELAB_READONLY_TOOLS`.
   - Pull `taskQueue` and `powerMode` in parallel inside `fetchHomelabSummary()`.
   - Add controlled compute-offload client `worker/runtime/homelab-compute-offload.mjs` (dry-run by default, prefers all-flash / idle nodes, enforces `blockedHosts`).
3. **Fix stale hardcoded UI labels & unify telemetry**:
   - Render `nasServices` dynamically (no hardcoded `ha500 · LanceDB` / `gen8 · MinIO`; shows live `flash · LanceDB` and `flash · Qdrant`!).
   - Show real `vectorWorkflow.nodeId` (`flash`), live `powerMode` (`low-power` / `301.8W` / elastic `1/6`), `taskQueue` idle capacity / leases, and collapsible `pluginStatus` kernel view.
4. **Begin clean plugin consolidation**:
   - Mark `orca-toolkit/worker/homelab-service.mjs` and `candidates-service.mjs` as deprecated/superseded by HomeLab OS v3.0.0 + `local.conductor v18–v19` (no deletion yet until `views`/`topic`/`codexbar` disposition is confirmed).

## 2. Hard Invariants

- Pure Node.js 20+ ESM, zero runtime npm dependencies.
- DAG: `orchestrator -> knowledge -> decision -> runtime` (0 intra-domain cycles).
- LOC caps: `event-log-store.mjs <= 700`, `rpc-registry.mjs <= 1400`, `turn-executor.mjs <= 1400`, `turn-step-dispatcher.mjs <= 1400`, every `worker/**/*.mjs <= 1500`.
- Exact 1:1 RPC parity between `editor/src/lib/supervisorApi.ts` and worker handlers (`rpc-registry.mjs` + `homelab-rpc.mjs`).
- Zero hardcoded user-home paths, zero real secrets, zero private tailnet/LAN literals in source/docs/tests.
- Strict symlink rejection (`lstatSync`) and `0o600` permissions on local config/patch files.

## 3. Contracts

### A. `worker/orchestrator/plugin-kernel.mjs` & `plugin-bundles.mjs`
- `BUILTIN_PROFILES`: `{ minimal, default, full }`
- `DEFAULT_PLUGIN_PATCH_PATH`: `~/.conductor/plugins.patch.json`
- `loadUserPluginPatch(patchPath)` (symlink-safe, validates array/object rows `{ id, enable?, disable?, config? }`)
- `resolvePluginComposition({ bundles, profile, userPatch, overrides })` → `{ ordered, disabled, configById, layers, errors }`
- `createAgentKernel(opts)` → `{ mount(ctx), dispose(), dumpConfig(), getStatus() }`
- `createConductorBundles()` → canonical bundle descriptors for `super-core`, `supervisor-chat`, `homelab-os`, `memory-lifecycle`, `skill-hub`, `harness-profiles`, `okf`, `auto-scheduler`, `model-radar`.

### B. `worker/runtime/homelab-os-client.mjs` & `homelab-compute-offload.mjs`
- `HOMELAB_READONLY_TOOLS` includes `homelab_task_queue`, `homelab_jobs_get`, `homelab_power_mode_status`.
- `fetchHomelabSummary()` adds `taskQueue` and `powerMode` (fail-open individually).
- Export `invokeAllowlistedHomelabWrite(toolName, args, allowedSet, opts)` (internal/explicit contract for controlled L1 modules only; NEVER exposes arbitrary tool execution!).
- `homelab-compute-offload.mjs`: `OFFLOAD_ALLOWED_TOOLS` (`homelab_task_submit`, `homelab_task_claim`, `homelab_task_heartbeat`, `homelab_task_complete`), `rankComputeNodes(taskQueue, { avoidSpinningHdds, blockedHosts })`, `submitOffloadTask({ command, cwd, host, label, dryRun = true, ... })`, `heartbeatOffloadTask`, `completeOffloadTask`.

### C. `worker/orchestrator/homelab-rpc.mjs` & Frontend `FleetHomelabPanel.tsx` (+ `VectorPipelineCard.tsx`)
- `supervisor.homelabOverview` forwards `taskQueue` and `powerMode`.
- `supervisor.pluginStatus` returns `dumpConfig()` + `getStatus()` snapshot (zero secrets!).
- `FleetHomelabPanel.tsx` renders dynamic `nasServices` pills, `powerMode` badge, `taskQueue` idle/lease summary, extracted `VectorPipelineCard.tsx` (with real `nodeId`), and collapsible `插件内核 (DSH)` bundle status.
