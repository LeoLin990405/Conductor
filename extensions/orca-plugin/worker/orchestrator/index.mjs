/**
 * worker/orchestrator/index.mjs — Orchestrator Domain Barrel (Layer 3)
 *
 * Re-exports all public APIs from the consolidated Orchestrator Domain:
 *   - `./scheduler.mjs`: Unified Cron/Blurt Auto-Scheduler + Event-Driven Wakeup & Liveness Engine
 *   - `./control-socket.mjs`: Private 0o600 Unix domain control socket (`sa-ctl`)
 *   - `./chat-store.mjs`: Thread persistence, events.jsonl log, brain trace & transport slimming
 *   - `./chat-routing-helpers.mjs`: Batch dispatch evaluation, overrides & Hidden Cross-Worker Handoff Summary
 *   - `./freehand-slash.mjs`: Freehand `/slash` command discovery & preflight
 *   - `./freehand-runtime.mjs`: Freehand loop runtime, compaction, process-group liveness & bash classifier
 *   - `./prefix-ledger.mjs`: Content-addressed prefix ledger & epoch compaction for LLM prompt-cache stability
 *   - `./roster-quota.mjs`: Multi-vendor roster, CodexBar quota clamping & routing policy load/save
 *   - `./worktree-briefs.mjs`: Worktree discovery, project matching & async project brief generation/caching
 *   - `./super-agent.mjs`: Mission planning & Super-Agent DAG manager
 *   - `./supervisor-chat.mjs`: Supervisor chat orchestration & unified worker dispatch
 *   - `./workspace-sync.mjs`: Workbench opener, status bar payload, Orca context sync & Skill Hub sync
 *   - `./control-handlers.mjs`: Control socket handlers, handoff inbox drainer & attention notifications
 *   - `./mobile-tui.mjs`: Mobile-first interactive terminal client (`sa-ctl chat`) for Orca Mobile
 *   - `./interrupt-advisor.mjs`: Recoverable `interrupt_id` HITL protocol & mid-run advisor consultation
 *   - `./event-index-store.mjs`: Pure-Node incremental read-only cross-thread event index & query store
 *   - `./rpc-registry.mjs`: Grouped Orca panel RPC handlers (`super.*`, `supervisor.*`, `skillHub.*`, `harness.*`, `okf.*`, `sched.*`)
 */

export * from './scheduler.mjs'
export * from './control-socket.mjs'
export * from './chat-store.mjs'
export * from './chat-routing-helpers.mjs'
export * from './freehand-slash.mjs'
export * from './freehand-runtime.mjs'
export {
  ROLE_WATCHDOG_CEILING_SEC,
  analyzeProcessGroupEntries,
  classifyProcessCommand,
  parsePsProcessEntries
} from './process-watchdog.mjs'
export * from './prefix-ledger.mjs'
export * from './roster-quota.mjs'
export * from './worktree-briefs.mjs'
export * from './super-agent.mjs'
export * from './supervisor-chat.mjs'
export * from './workspace-sync.mjs'
export * from './control-handlers.mjs'
export * from './mobile-tui.mjs'
export * from './interrupt-advisor.mjs'
export * from './batch-wakeup-barrier.mjs'
export * from './lane-scheduler.mjs'
export * from './orca-session-reconciler.mjs'
export * from './meta-backlog-store.mjs'
export * from './sq-cq-loop.mjs'
export * from './chunk-budget-gate.mjs'
export * from './craq-context-store.mjs'
export * from './engineering-playbooks.mjs'
export * from './wave-pipeline.mjs'
export * from './plan-compiler.mjs'
export * from './swarm-plan-gate.mjs'
export * from './thread-consolidation.mjs'
export * from './thread-experience-distiller.mjs'
export * from './goal-autopilot.mjs'
export * from './midrun-handoff.mjs'
export * from './peer-review-loop.mjs'
export * from './pr-quorum-merge.mjs'
export * from './github-intake.mjs'
export * from './event-index-store.mjs'
export * from './model-arena-runner.mjs'
export * from './warmstart-runner.mjs'
export * from './codexbar-statusbar.mjs'
export * from './toolkit-commands.mjs'
export * from './auto-memory-handoff.mjs'
export * from './homelab-watchdog-service.mjs'
export * from './rpc-registry.mjs'
