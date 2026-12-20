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
 *   - `./super-agent.mjs`: Quota-aware multi-vendor roster, routing policy & Super-Agent manager
 *   - `./supervisor-chat.mjs`: Supervisor chat orchestration & unified worker dispatch
 */

export * from './scheduler.mjs'
export * from './control-socket.mjs'
export * from './chat-store.mjs'
export * from './chat-routing-helpers.mjs'
export * from './freehand-slash.mjs'
export * from './freehand-runtime.mjs'
export * from './super-agent.mjs'
export * from './supervisor-chat.mjs'
