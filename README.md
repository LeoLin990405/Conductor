# Conductor — Orca Native Super-Agent Plugin Suite (`v10.5.0`)

Zero-dependency **Node.js ESM native plugin suite for [Orca Desktop](https://github.com/stablyai/orca)** (plugin manifest `6.0.0`, architecture release `v10.5.0`).  
An **event-driven, verification-engineered Super-Agent orchestrator** with Freehand task decomposition, **Jev Cost-to-Outcome `model@effort` budget routing**, **Sigma delayed memory recall gating**, **MoL hidden cross-worker handoff summaries**, **HCP repo-declarative `.conductor/harness.json`**, independent 4-layer Verification Engineering (`sa-verify`), real-time `memfw` memory confirmation cards, cold-storage Skill Hub recall, live **Worker Computer** trace, silent multi-CLI delegation, configurable SSH/Ego-lite fleet dispatch, and live CodexBar quota status.

*(The legacy v1 Python/FastAPI/Web/Desktop architecture is preserved read-only at git tag `archive/legacy-v1-python`.)*

## Included Orca Plugins

| Plugin Key | Path | Role |
|---|---|---|
| `local.conductor` | [`extensions/orca-plugin`](extensions/orca-plugin) | **Super-Agent Orchestrator**: Event-driven async wakeup supervisor, Freehand task decomposer & `/` slash commands, FuguNano × Decision Model single-authority router, 4-layer Verification Engineering (`sa-verify` + `DET-01..08`), Worker Live Computer (structured tool trace + changed-file stream + 1-click Diff), interactive `memfw` memory confirmation cards, cold-storage Skill Hub recall, silent multi-vendor CLI delegation (`sa-worker`), user-configured SSH/Ego-lite fleet (`sa-fleet`), and Auto-Scheduler / Blurt `#auto` intake. |
| `local.agent-toolkit` | [`extensions/orca-toolkit`](extensions/orca-toolkit) | **Agent Toolkit**: Safe CLI auto-updater (busy-session guard), Memory & Project Hub search, authoritative candidate review, and Ego-lite / CrossDesk browser fleet dispatch. |
| `local.codexbar-status` | [`extensions/orca-codexbar-status`](extensions/orca-codexbar-status) | **CodexBar Status Bar**: Live multi-provider quota telemetry in the Orca status bar (powered by standalone stdlib [`scripts/codexbar_snapshot.py`](scripts/codexbar_snapshot.py)). |
| `local.workspace-views` | [`extensions/orca-workspace-views`](extensions/orca-workspace-views) | **Workspace Views**: One-click native left-sidebar Focus Views (via `project.setHidden` without interrupting running agents), collapsible color-coded project groups, live agent & git-dirty filters, worktree quick-jump/rename, and idle auto-tidy. |

## Verification Engineering (`v10.3`–`v10.3.3`)

Conductor separates **Implementer** from **Verifier** via an independent 4-layer verification pipeline ([`worker/verification/`](extensions/orca-plugin/worker/verification)) and executable CLI [`bin/sa-verify`](extensions/orca-plugin/bin/sa-verify), producing a tamper-evident `VerificationReceipt` with `receiptSha256`:

- **Layer 1 — Scope & Test-Tamper Guard** ([`contract.mjs`](extensions/orca-plugin/worker/verification/contract.mjs)): Enforces `allowedPaths` and `protectedPaths` (with explicit `allowProtectedMutations`), blocks newly added `skip` / `xfail` / `.only` / `assert True` and assertion deletions, while distinguishing legitimate removal of obsolete `@pytest.mark.xfail` markers.
- **Layer 2 — Isolated Deterministic Oracle** ([`runner.mjs`](extensions/orca-plugin/worker/verification/runner.mjs)): Runs frozen acceptance commands in a fresh `HOME` / `TMPDIR` sandbox, strips `MEMFW_HOME` / `SA_MEMFW_VAULT` so live vaults are never touched, and auto-prepends worktree `src/` and `packages/*/src` to `PYTHONPATH` to prevent editable-venv cross-worktree leakage.
- **Layer 3 — Red-Green Differential Proof** ([`runner.mjs`](extensions/orca-plugin/worker/verification/runner.mjs)): Checks out `baseRef` in a temporary detached worktree, overlays **only** the changed test files from `headRef`, and verifies that regression tests **FAIL (Red)** without the fix and **PASS (Green)** on `headRef` — eliminating vacuous always-green tests.
- **Layer 4 — Trajectory Audit (`DET-01..08`)** ([`eval-regression.mjs`](extensions/orca-plugin/worker/decision/eval-regression.mjs)): Deterministically audits `events.jsonl` for shell prompt injection (`DET-05`), duplicate `turn.started` / `worker.runtime` emissions (`DET-06`), off-domain UI skill recalls (`DET-07`), and read-only wakeup build escalations (`DET-08`).
- **Per-Domain Verification Overrides** ([`harness-profile.mjs`](extensions/orca-plugin/worker/knowledge/harness-profile.mjs)): Supports `shadow` / `enforce` verification policies per project domain with one-click rollback.

```bash
# Run 4-layer verification directly on any repo/worktree
extensions/orca-plugin/bin/sa-verify \
  --cwd /path/to/repo --base main --head HEAD \
  --cmd "lint::ruff check src tests" \
  --cmd "test::pytest -q tests/test_feature.py" \
  --red-green-test tests/test_feature.py \
  --red-green-cmd "pytest -q tests/test_feature.py" \
  --out /tmp/verification-receipt.json --json
```

## Quick Start

```bash
# 1. Run all plugin test suites (Node 20+ required, zero runtime npm dependencies)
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

## Optional Multi-Machine Fleet Setup

All machine topology (hostnames, SSH targets, CrossDesk IDs, `reviewHost`, and `blockedHosts` isolation rules) lives strictly outside git in user-local `~/.conductor/fleet.json` (`chmod 0600`). Without it, Conductor defaults cleanly to your local workstation.

```bash
mkdir -p ~/.conductor
cp extensions/orca-plugin/fleet.example.json ~/.conductor/fleet.json
chmod 600 ~/.conductor/fleet.json
```

## Architecture Highlights

- **Event-Driven Async Wakeup**: Long-running multi-vendor workers (`Codex`, `Claude`, `Step-5`, `GLM-5.3`, `MiniMax-M3`, `Grok`, etc.) execute asynchronously in isolated worktrees and wake the Supervisor via `async_wakeup` events with circuit-breaker protection — zero busy polling.
- **Single-Authority & Jev Cost-to-Outcome Budget Routing (`v10.4`)** ([`budget-router.mjs`](extensions/orca-plugin/worker/decision/budget-router.mjs)): Expands eligible agents into valid joint `(agentId, model, effort)` arms (honoring real CLI constraints such as `zcode` `low|high` only), scores them under inference-time 4D utility weights `w = (quality, cost, latency, stability)` (`economy` / `balanced` / `quality`, configurable per domain in [`harness-profile.mjs`](extensions/orca-plugin/worker/knowledge/harness-profile.mjs)), masks depleted/cooldown nodes **before** softmax, locks the chosen arm per thread & phase (`session-sticky`, yielding cleanly on cross-vendor review, parallel fan-out, or upstream failure), and auto-escalates low-confidence non-trivial tasks while emitting verified `memfw` flywheel experience drafts.
- **Decision Model & Grounding Gates**: Supports Local Bandit, SystemOne (JEV), and NVIDIA Nemotron Decision providers for shadow/enforce guard verdicts, response grounding checks, and offline/live EDD evaluation.
- **Real-Time `memfw` Confirmation & Skill Hub**: Interactive memory confirmation cards let users select and approve long-term memories before committing to `memfw`; cold-storage UI/design skills (StyleKit, Emil Kowalski) are recalled on demand via `memfw` rather than permanently bloating prompt context.
- **Sigma Delayed Memory Gate, MoL Hidden Handoffs & HCP Repo Harness (`v10.5`)**:
  - **Delayed Memory Read Gate** ([`memory-gate-policy.mjs`](extensions/orca-plugin/worker/knowledge/memory-gate-policy.mjs)): skips heavy `memfw` recall on fresh uncompacted short turns, wakes `fast` on explicit history cues, and automatically escalates to `deep` (`balanced` / `accurate` + 1-hop SAG) after the first context compaction or cross-session resume.
  - **Hidden Cross-Worker Handoff Summary** ([`handoff-summary.mjs`](extensions/orca-plugin/worker/orchestrator/handoff-summary.mjs)): builds compact, secret-redacted internal handoffs injected **only** on phase transitions (`implement → review`) or failover model switches, leaving same-worker prompt prefixes untouched for KV/Prompt Cache reuse.
  - **Repo-Declarative `.conductor/harness.json` & `--dry-run`** ([`harness-profile.mjs`](extensions/orca-plugin/worker/knowledge/harness-profile.mjs)): 3-tier `global → repo → local` resolution under strict non-secret allowlist & symlink rejection, with per-field provenance inspection (`dryRunHarnessResolution`).
- **Zero-Secret Telemetry**: All runtime state under `~/.conductor/*` uses `0600` permissions; raw prompts, code snippets, and credentials are never stored in routing ledgers or training exports.

## Changelog

See [CHANGELOG.md](CHANGELOG.md) for the v6.0.0 → v10.5.0 release history.

## License

See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
