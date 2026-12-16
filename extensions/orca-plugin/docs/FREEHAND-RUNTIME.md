# Conductor Super-Agent v4.1 — Freehand Supervisor Runtime

> Inspired by Microsoft Research's `microsoft/FreeHand` (*"The Bitter Lesson Comes to Agent Harnesses"*, Dec 2026):
> **Give the model a shell, its own editable memory, and a live meter — and let it decide everything else.**

## Architecture Overview

`local.conductor` runs inside Orca's zero-dependency Node.js `trusted-worker` process and provides a **Single-Pane Supervisor Workbench (`.superagent`)** where the user interacts with one Engineering Manager while all shell operations and multi-vendor coding/research agents run silently in the background (**zero popup Orca tabs**, **zero TUI title jitter**).

### Core Primitives

1. **Minimalist Descriptive Prompt (`worker/freehand-runtime.mjs`)**
   - ~190 words describing only the runtime contract (`bash` / `reply` JSON envelope, `$SA_MEMORY_FILE`, `$SA_SCRATCH_DIR`, `sa-worker`, and `[METER]`).
   - Leaves strategy, decomposition, and verification decisions to the Supervisor Brain (DeepSeek-1214 default, switchable to DeepSeek V4 Pro, Claude, or Codex).

2. **Single `bash(command, timeout_s?)` Tool + Silent `sa-worker` Bridge (`bin/sa-worker`)**
   - The Supervisor runs lightweight inspection/git/test commands directly with model-chosen `timeout_s` (5–900s) and process-group kill on abort/timeout.
   - Oversized command output (>7,000 chars) is preserved in full at `$SA_SCRATCH_DIR/step-<n>.log` with head+tail inline summary so the model can query exact slices.
   - Heavy coding, research, and cross-vendor reviews delegate silently via `sa-worker`, which reuses all 12 locally-authenticated subscription CLIs (`worker/headless-runner.mjs`) + Manus `direct-bridge` with live CodexBar quota routing and single automatic cross-vendor failover.

3. **Model-Managed Editable Context (`~/.conductor/threads/<threadId>/memory.md`)**
   - Exposed via `$SA_MEMORY_FILE` (`0600` permissions).
   - The Supervisor reads, appends, and prunes durable project facts itself instead of relying on opaque fixed-threshold truncation.
   - Inspectable and clearable anytime via the Workbench header `记忆` drawer.

4. **Live Meter (`formatMeter`)**
   - Appended every step to the Supervisor and surfaced inline in the Workbench UI:
     `[METER] step=k/15 | elapsed=Ns | ctx=Xk chars | memory=XB (YL) | quotas: claude:91%, codex:81%, ...`

5. **Configurable Fleet Machine Dispatch (`worker/fleet-hosts.mjs`, `bin/sa-fleet`, v6.0+)**
   - Exposes `sa-fleet` on the Supervisor's `PATH` for single-host (`--host <node>`), parallel multi-host fan-out (`--hosts a,b,c`), and remote Ego-lite browser tasks (`--ego`).
   - Loads authorized hosts and `blockedHosts` from user-local `~/.conductor/fleet.json` (`0600`, see `fleet.example.json`), defaulting to `local` when unconfigured, and hard-blocks every host in `blockedHosts` across CLI, RPC, persistence, and status probes.
   - Handles OS-specific shell safety automatically: UTF-16LE PowerShell `-EncodedCommand` on Windows, `sh -lc` single-quote escaping on macOS/Linux/NAS, and BusyBox `sh -c` on OpenWrt routers.
   - Exposed in `.superagent` via the composer machine picker (`本机` / `机队自动选机` / configured remote nodes) and the right-rail `机队` tab with on-demand `巡检` (`supervisor.probeFleet`).

## Single Runtime & Fail-Open

- **Pure Freehand Engine (v4.3+)**: Legacy static DAG supervisor mode and sidebar DAG draft/mission cards have been retired; Freehand is the sole Supervisor runtime.
- **Pure Dispatcher Guardrail (v4.6.3+)**: `validateDispatcherCommand()` enforces at runtime that the Supervisor acts strictly as an orchestrator — delegating all repository reading, architecture, coding, testing, and cross-vendor review to specialist agents via `sa-worker` (or remote machines via `sa-fleet`) and only touching `$SA_MEMORY_FILE` / `$SA_SCRATCH_DIR` directly. Direct repo reads/edits (`ls`, `cat`, `git`, `rg`, etc.) are intercepted before execution with a policy nudge so the Supervisor immediately re-dispatches via `sa-worker`.
- **Offline Fail-Open**: If the local Supervisor Brain bridge (`127.0.0.1:8093`) is unreachable on step 1, `supervisor-chat.mjs` automatically falls back to a direct silent `sa-worker --agent auto` execution so work still completes with live CodexBar routing.
- **Safety Invariants**: `AbortSignal` process-group termination, hard `maxSteps` cap (default 15) with forced summary synthesis, `0600` permissions on all state/memory files, and zero plaintext secret logging.

## Testing

```bash
cd extensions/orca-plugin
npm test
```
