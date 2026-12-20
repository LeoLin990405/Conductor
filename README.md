# Conductor — Orca Native DSH Super-Agent Plugin Suite (`v6.0.0`)

Zero-dependency **Node.js ESM native plugin suite for [Orca Desktop](https://github.com/stablyai/orca)**.  
Single-pane DSH-style Super-Agent orchestrator with Freehand task decomposition, FuguNano × Decision Model single-authority routing, live **Worker Computer** trace (`实时轨迹` + `改动文件` + 1-click Diff), `memfw` closed-loop memory, silent multi-CLI delegation, configurable SSH/Ego-lite fleet dispatch, and live CodexBar quota status.

*(The legacy v1 Python/FastAPI/Web/Desktop architecture is preserved read-only at git tag `archive/legacy-v1-python`.)*

## Included Orca Plugins

| Plugin Key | Path | Role |
|---|---|---|
| `local.conductor` | [`extensions/orca-plugin`](extensions/orca-plugin) | **DSH Super-Agent**: Freehand task decomposer, FuguNano × Decision Model (`Local Bandit` / `NVIDIA Nemotron 3.5 Decision` / local HTTP) single-authority router, Worker Live Computer (structured tool trace + changed-file stream + 1-click Diff), `memfw` bi-directional closed loop, multi-vendor silent CLI delegation (`sa-worker`), user-configured SSH/Ego-lite fleet (`sa-fleet`), and Auto-Scheduler / Blurt `#auto` intake. |
| `local.agent-toolkit` | [`extensions/orca-toolkit`](extensions/orca-toolkit) | **Agent Toolkit**: Safe CLI auto-updater (busy-session guard), Memory & Project Hub search, authoritative candidate review, and Ego-lite / CrossDesk browser fleet dispatch. |
| `local.codexbar-status` | [`extensions/orca-codexbar-status`](extensions/orca-codexbar-status) | **CodexBar Status Bar**: Live multi-provider quota telemetry in the Orca status bar (powered by standalone stdlib [`scripts/codexbar_snapshot.py`](scripts/codexbar_snapshot.py)). |
| `local.workspace-views` | [`extensions/orca-workspace-views`](extensions/orca-workspace-views) | **Workspace Views**: One-click native left-sidebar Focus Views (via `project.setHidden` without interrupting running agents), collapsible color-coded project groups, live agent & git-dirty filters, worktree quick-jump/rename, and idle auto-tidy. |

## Quick Start

```bash
# 1. Run all plugin test suites (Node 20+ required, zero npm dependencies)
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

All machine topology (hostnames, SSH targets, CrossDesk IDs, `reviewHost`, and `blockedHosts` isolation rules) lives strictly outside git in user-local `~/.conductor/fleet.json` (`chmod 0600`). Without it, Conductor defaults cleanly to your local workstation.

```bash
mkdir -p ~/.conductor
cp extensions/orca-plugin/fleet.example.json ~/.conductor/fleet.json
chmod 600 ~/.conductor/fleet.json
```

## Architecture Highlights

- **Single-Authority Routing**: Freehand Brain only decomposes tasks and selects `--role` / `--mode` (`--agent auto`). `resolveUnifiedWorkerDispatch` resolves the concrete worker deterministically: `user-explicit → role-binding → paired-reviewer (generation ≠ review) → fugu-trusted → decision-model → codexbar-fallback`.
- **DSH Design System**: Attention-first `.superagent` workbench + 3-tab companion sidebar (`总览` / `自动调度` / `额度 · 机队`), DeepSeek blue accent (`#4d6bfe` light / `#679efe` dark), single neutral alpha ramp, 5–8px radii, tabular-nums, zero idle animation.
- **Zero-Secret Telemetry**: All runtime state under `~/.conductor/*` uses `0600` permissions; raw prompts, code snippets, and credentials are never stored in routing ledgers or training exports.

## License

See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
