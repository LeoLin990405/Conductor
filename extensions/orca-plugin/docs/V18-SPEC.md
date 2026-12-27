# v18.0.0 SPEC — Homelab OS × `ha500` LanceDB × Async Memory Lifecycle (SDD + TDD)

Status: **Approved by user request (2026-12-27)**
Scope: `extensions/orca-plugin/` in `Conductor-dev` only.
Out of scope: external `memfw` repo, `AlphaCN` repo, `Orca.app`, pre-existing untracked scratch files.

## 1. Goals & Problem Statement

1. **Super-Agent → Homelab OS live integration**: Super-Agent previously depended solely on local `~/bin/homelab-status` CLI for host reachability and had no native read-only primitive to query `homelab-os v3.0.0` MCP (`https://gateway.example.ts.net:8443/mcp`, stateless JSON-RPC).
2. **Off-M5 LanceDB vector memory & async lifecycle**: M5 must NOT run LanceDB locally. `ha500` NAS already runs `HA500 Unified LanceDB Service 0.1.0` (`LanceDB 0.42.1`, `bge-m3` 1024-dim via `memfw-ollama`, daily backup to `gen8` MinIO). Task memories need:
   - **4-tier Admission** (stop writing transient noise; cap per-task candidates),
   - **Async Non-blocking Queue** (`~/.conductor/memory-queue.jsonl`, `0o600`),
   - **Dual-path Consolidation** (offline JS 3-gram Jaccard fast path + `ha500` LanceDB semantic slow path → `SKIP`/`MERGE`/`SUPERSEDE`/`ADD` with graph links),
   - **Reversible Decay / Forgetting** (half-life + hit reinforcement + `anchor`/`activeRef`/`disputed` exemptions; `keep`/`demote`/`archive` via `valid_to`, zero hard deletion).
3. **Frontend ↔ Backend Cohesion**: Upgrade the right-rail `机队` tab (`FleetHomelabPanel.tsx`) to unify HomeLab OS gateway telemetry, `ha500` LanceDB / `gen8` MinIO health, async memory lifecycle status & dry-run consolidation, and per-host load/RAM/temp metrics with graceful fallback.

## 2. Hard Invariants (All Mandatory)

- **Pure Node.js 20+ ESM, zero runtime npm dependencies.**
- **DAG**: `orchestrator -> knowledge -> decision -> runtime` (no reverse imports, 0 cycles).
- **LOC caps**:
  - `event-log-store.mjs <= 700`
  - `rpc-registry.mjs <= 1400` (currently 1395 → register new RPCs via `homelab-rpc.mjs`)
  - `turn-executor.mjs <= 1400` (currently 1386 → 0 net LOC growth)
  - `turn-step-dispatcher.mjs <= 1400` (currently 1398 → untouched)
  - Every file under `worker/` `<= 1500`
- **Prompt budget**: `buildFreehandSystemPrompt()` `<= 260` words.
- **Security & privacy**:
  - NEVER print, log, return, or persist `HOMELAB_API_TOKEN` or any credential.
  - NEVER pass write/exec/power/destructive Homelab OS tools through the `homelab` read-only Brain primitive or `supervisor.homelabCall` (`HOMELAB_READONLY_TOOLS` strict allowlist).
  - ALWAYS enforce local `blockedHosts` (e.g. `m2`) even if HomeLab OS returns them.
  - `ha500` LanceDB client allows ONLY loopback/LAN/Tailscale hosts (`127.*`, `10.*`, `192.168.*`, `100.64-127.*`, `*.ts.net`, `localhost`), refuses redirects, and redacts all text via `redactSecretTokens` before sending.
  - All local queue/state files use `0o600` atomic writes and reject symlinks.
- **Fail-open resilience**: When HomeLab OS or `ha500` LanceDB is unreachable (e.g., travelling on `M2`), fall back cleanly to `~/bin/homelab-status` and local 3-gram consolidation without blocking turns or crashing UI.

## 3. Module Contracts

### A. `worker/runtime/homelab-os-client.mjs` (Layer 0)
- `loadHomelabEnv({ envPath?, env? })` → `{ url, hasToken, nasProbes }` (token stays internal via `readHomelabToken()` helper, never exposed in public snapshots!)
- `HOMELAB_READONLY_TOOLS` (`Set` / frozen array of verified read-only HomeLab OS v3.0.0 tools)
- `isHomelabToolAllowed(toolName)` → `boolean`
- `callHomelabMcpTool(toolName, args, opts)` → `{ ok, tool, data, latencyMs, errorCode, error }`
- `probeNasServices(nasProbes, opts)` → `[{ host, name, url, ok, status, latencyMs, details, error }]`
- `fetchHomelabSummary(opts)` → `{ ok, source, overview, alerts, nasServices, checkedAt, error }`
- `probeFleetWithHomelabOs(opts)` → upgraded `probeFleetHosts` result with extra `{ source: 'homelab-os'|'local-cli'|'fallback', overview, nasServices, alertCount }` and per-host `{ load1, memUsedGb, memTotalGb, tempC, maxTempC, group, tags, uptimeSec }` when available; preserves `blockedHosts` exclusion!

### B. `worker/knowledge/ha500-lancedb-client.mjs` & `worker/knowledge/memory-lifecycle.mjs` (Layer 2)
- `ha500-lancedb-client.mjs`:
  - `resolveLanceDbUrl(opts)` (defaults from `CONDUCTOR_LANCEDB_URL` / `~/.config/homelab-os/mcp.env` `HOMELAB_NAS_PROBES` / `http://127.0.0.1:8765`)
  - `isAllowedLanceDbUrl(url)` (private LAN / loopback / Tailscale only, HTTP/HTTPS, no userinfo)
  - `checkLanceDbHealth`, `upsertLanceDbSources`, `upsertLanceDbChunks`, `upsertLanceDbLinks`, `searchLanceDb`, `deleteLanceDbSource`, `rebuildLanceDbFts`
- `memory-lifecycle.mjs`:
  - `MEMORY_QUEUE_FILENAME = 'memory-queue.jsonl'`, `DEFAULT_MAX_CANDIDATES_PER_TASK = 5`
  - `classifyTaskMemoryAdmission(item, opts)` → `{ admit, tier: 'drop'|'working_ttl'|'experience'|'fact', withheld, reason, sanitized }`
  - `enqueueMemoryCandidate(baseDir, item, opts)` → atomic/private `0o600` append, symlink-safe, `contentHash` dedup
  - `loadMemoryQueue(baseDir, opts)` / `writeMemoryQueue(baseDir, items)`
  - `computeTrigramJaccard(a, b)` (NFKC + CJK whitespace normalization + 3-gram shingle Jaccard)
  - `consolidateMemoryBatch({ baseDir, existingMemories, lanceDbClient?, judgeFn?, dryRun = true, maxBatch = 20 })` → `{ ok, dryRun, processed, counts: { skip, merge, supersede, add, withheld, failed }, decisions, links, semanticUsed }`
  - `scoreMemoryStrength(mem, { nowMs })` → `{ strength, ageDays, halfLifeDays, exempt, exemptReason }`
  - `evaluateMemoryDecay(memories, { nowMs, demoteThreshold = 0.45, archiveThreshold = 0.2, defaultIdleDays = 30 })` → `{ keep, demote, archive, exempt, counts }`

### C. `worker/orchestrator/homelab-rpc.mjs` + Brain `homelab` tool
- New RPCs (registered from `rpc-registry.mjs` via 1 line `registerHomelabHandlers(ctx)`):
  - `supervisor.homelabOverview`
  - `supervisor.homelabCall` (strict `isHomelabToolAllowed` check)
  - `supervisor.probeFleet` (uses `probeFleetWithHomelabOs`)
  - `supervisor.memoryLifecycleStatus` (queue stats + decay preview + `ha500` LanceDB health)
  - `supervisor.memoryLifecycleProcess` (`dryRun` defaults `true`)
- Brain native action `homelab`:
  - `op: 'overview' | 'fleet' | 'alerts' | 'nas' | 'lancedb' | 'call'`
  - Optional `tool`, `args` (strictly allowlisted on `op: 'call'`)
  - Returns compact redacted observation inline without spawning a worker or shell command.

### D. Frontend `editor/src/components/rail/FleetHomelabPanel.tsx`
- Renders Gateway Overview strip, `ha500` LanceDB + `gen8` MinIO health pills, Memory Lifecycle mini-card (queue count, decay summary, dry-run consolidate action), and enriched host cards (load/RAM/temp/latency, `Ego` chip, collapsible offline/secondary hosts, never showing `m2`).
- Typed client methods in `editor/src/lib/supervisorApi.ts` and types in `editor/src/lib/types.ts`.

## 4. TDD Verification Plan

- `tests/v180-homelab-os-client.test.mjs` — env parsing (zero token leak), read-only allowlist (refuses `terminal_exec`, `machine_power`, etc.), SSE/JSON MCP parsing, `blockedHosts` stripping (`m2`), NAS probe parsing, dual-source fail-open fallback.
- `tests/v180-ha500-lancedb-memory.test.mjs` — private URL allowlist, secret redaction before send, 4-tier admission + cap, `0o600` symlink-safe queue, offline 3-gram dedup + LanceDB slow-path merge/supersede/skip/add, reversible decay & exemptions.
- `tests/v180-homelab-brain-rpc.test.mjs` — `homelab` action parser + `dispatcher-ops` read-only execution + `homelab-rpc` allowlist & `dryRun` defaults + prompt word-count `<= 260`.
- Full regression: `npm test`, `npm run build:panels`, `npm run validate:all`, architecture invariants (`v140`), and live read-only smoke test against `homelab-os` MCP + `ha500` LanceDB `/health`.
