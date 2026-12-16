# AGENTS.md — Conductor Orca Plugin Monorepo (`v6.0.0`)

This repository is a **pure Orca Desktop native plugin monorepo** (zero Python backend, zero classic `:8000` control plane).

## Architecture Rules
1. **Pure Node.js ESM (`extensions/*`)**: Keep all 3 plugins (`orca-plugin`, `orca-toolkit`, `orca-codexbar-status`) zero-dependency Node ESM.
2. **Single-Authority Routing (`local.conductor`)**:
   - Freehand Supervisor Brain only decomposes tasks and chooses `--role` / `--mode` (always passing `--agent auto` unless the user explicitly names an agent).
   - `resolveUnifiedWorkerDispatch` is the single routing authority: `user-explicit → role-binding → paired-reviewer (generation ≠ review) → fugu-trusted → decision-model (Bandit / Nemotron 3.5) → codexbar-fallback`.
3. **DSH Design Discipline**:
   - Attention-first companion sidebar + `.superagent` workbench with live Worker Computer trace (`traceEvents` + `changedFiles`).
   - Single neutral alpha palette, DeepSeek blue accent (`#4d6bfe` light / `#679efe` dark), semantic colors reserved strictly for status, crisp 5–8px radii, tabular-nums, zero idle animation.
4. **Security & Privacy Invariants**:
   - `0600` permissions on all `~/.conductor/*` runtime files.
   - Never persist raw prompts, code snippets, or API keys in policy/telemetry files.
   - Fleet isolation: machine topology and `blockedHosts` live strictly in user-local `~/.conductor/fleet.json` (`0600`) — never commit personal hostnames, Tailscale IPs, CrossDesk device IDs, or local paths into the repository.
   - `memfw` write gate: only human-confirmed decisions / promoted `Trusted` rules write to `memfw` (via `memfw supersede` when replacing a prior synced rule).

## Verification Before Merging
```bash
npm test
npm run validate:all
```
