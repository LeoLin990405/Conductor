# Conductor: Orca Native Pure-Dispatcher Super-Agent Suite (`v10.1`)

Zero-dependency **Node.js ESM native plugin suite for [Orca Desktop](https://github.com/stablyai/orca)**.
Built around a **Pure-Dispatcher FreeHand runtime** (`31,465` LOC across `local.conductor/worker/`, `42` test suites, `353` PRs), decoupling orchestrator intent from worker execution noise across parallel isolated `git worktree` lanes, backed by a deterministic single-authority router, a local `NVIDIA-Nemotron-3.5-Decision-8B-BF16` MPS scorer, a 5-gate 4-state decision harness, and human-approved `memfw` memory writes.

*(The legacy v1 Python/FastAPI/Web/Desktop runtime is preserved read-only at git tag `archive/legacy-v1-python`.)*

## Included Orca Plugins

All four plugins share the unified **Claude.app Editorial** design system (`DESIGN.md`, warm alabaster `#FAF9F5` / warm charcoal `#262624`, single terracotta accent `#D97757`, WCAG AA dual-gate dark mode).

| Plugin Key | Path | Role |
| :--- | :--- | :--- |
| `local.conductor` | [`extensions/orca-plugin`](extensions/orca-plugin) | **Pure-Dispatcher Super-Agent (`v10.1`)**: FreeHand ~190-word supervisor loop (`DeepSeek` fast brain), runtime `validateDispatcherCommand()` firewall, `sa-worker` silent multi-CLI delegation (`HOME`/`TMPDIR` isolated per worktree), PGID descendant liveness & `SIGTERM` cascade, Policy A stall recovery, `FuguNano` × local `Nemotron-3.5-Decision-8B` single-authority routing, 5-gate 4-state decision harness, Skill Hub, and real-time in-chat `memfw` write confirmation with 1-click undo. |
| `local.agent-toolkit` | [`extensions/orca-toolkit`](extensions/orca-toolkit) | **Agent Toolkit**: Safe CLI auto-updater (busy-session guard), Memory & Project Hub search, authoritative candidate review, and configurable browser fleet dispatch. |
| `local.codexbar-status` | [`extensions/orca-codexbar-status`](extensions/orca-codexbar-status) | **CodexBar Status Bar**: Live multi-provider quota telemetry inside Orca's native status bar (`scripts/codexbar_snapshot.py`). |
| `local.workspace-views` | [`extensions/orca-workspace-views`](extensions/orca-workspace-views) | **Workspace Views**: One-click Focus Views (`project.setHidden` without interrupting running agents), collapsible project groups, live agent and git-dirty filters, worktree quick-jump, and idle auto-tidy. |

## Architecture Highlights

- **Context Decoupling (FreeHand × Pure Dispatcher)**: The supervisor brain holds only intent, `[METER]` telemetry, and `$SA_MEMORY_FILE`. `validateDispatcherCommand()` blocks direct repository reads (`cat`, `rg`) and `git` edits at runtime so raw logs never flood the planning window.
- **Single-Authority Deterministic Routing**: First match wins: `user-explicit -> role-binding -> paired-reviewer (gen != review) -> fugu-trusted -> local Nemotron-3.5-Decision-8B (MPS BF16, conf >= 0.72) -> CodexBar quota fallback (95% hard stop)`.
- **5-Gate 4-State Decision Harness**: `contextReadiness`, `guard`, `supervision`, `grounding`, and `memoryGate` return `PASS | FAIL | INCONCLUSIVE | ERROR` (uncertainty is never coerced to `0`). Active gates currently default to `shadow` mode.
- **Event-Store Scheduler & PGID Liveness (`v10.0 / v10.1`)**: Automated descendant process-group liveness tracking, auto-extension, stall wakeup, and cascading `SIGTERM` cleanup.
- **Memory Sovereignty (`v9.8`)**: Durable commits to `memfw` go through an in-chat confirmation card or explicit `/remember` command with 1-click undo and hash-linked audit history.

## Honest Status & Known Gaps (`v10.1`, `N = 106` Runs)

Measured directly from local `routing-experience.jsonl` on `2026-12-20`:

| Metric | Value | Notes |
| :--- | :--- | :--- |
| `unverified_ok` | `77 / 106 (72.6%)` | Exit code `0` only; automatic test/diff backfill is queued for `v10.2` |
| `repaired_pass` | `16 / 106 (15.1%)` | Passed after retry or repair |
| `verified_pass` | `10 / 106 (9.4%)` | Full verified acceptance proof |
| `fail` | `3 / 106 (2.8%)` | Hard failure |
| Decision vs actual divergence | `32 / 106` | Includes `13` cross-vendor `rescuedFailover` runs |
| Tracked diff (`hasDiff: true`) | `7 / 106` | Starving `FuguNano` auto-promotion (`min_verified = 3`) |

Known `v10.2` items:
1. Backfill real test outcomes and `git diff` refs into `routing-experience.jsonl`.
2. Add idempotency check to `harness-profile.mjs` so repeated identical `Gate 3 grounding` shadow alerts do not bump version numbers or overwrite `previousSnapshot`.
3. Split monolithic `supervisor-chat.mjs` (`4,744` LOC) to reduce parallel merge friction.

## Quick Start

```bash
# 1. Run all plugin test suites (Node 20+, zero npm dependencies)
npm test

# 2. Validate manifests with Orca CLI
npm run validate:all

# 3. Hot-install into running Orca Desktop
npm run install:conductor
npm run install:toolkit
npm run install:codexbar
npm run install:views
```

## Optional Multi-Machine Fleet Setup

All machine topology (hostnames, SSH targets, `reviewHost`, and `blockedHosts` isolation rules) lives strictly outside git in `~/.conductor/fleet.json` (`chmod 0600`). Without it, Conductor defaults cleanly to the local workstation.

```bash
mkdir -p ~/.conductor
cp extensions/orca-plugin/fleet.example.json ~/.conductor/fleet.json
chmod 600 ~/.conductor/fleet.json
```

## Design Notes & Write-Up

- Read the full bilingual engineering post: [Decoupling Orchestrator and Worker Context](https://leolin990405.github.io/blog/2026/12/20/conductor-pure-dispatcher-context-decoupling/)
- Companion memory engine: [LeoLin990405/memfw](https://github.com/LeoLin990405/memfw)

## License

See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
