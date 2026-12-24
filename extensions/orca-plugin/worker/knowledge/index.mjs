/**
 * knowledge/index.mjs — Knowledge Domain Barrel (Layer 2, depends only on `decision/index.mjs`).
 *
 * Re-exports all public APIs from:
 * - `./memfw-format.mjs`    (Canonical memfw privacy/type/epistemic/Markdown format normalizer)
 * - `./memfw-briefs.mjs`    (memfw closed-loop memory bridge, cross-App handoffs, Project Hub & rolling briefs)
 * - `./okf-engine.mjs`      (3-layer OKF v0.3 compiler, reverse staleness, 3-way fusion retrieval, candidate staging & 3D graph)
 * - `./skill-hub.mjs`       (On-demand Cold Skill Hub powered by `memfw notes` FTS5+jieba+hybrid engine)
 * - `./harness-profile.mjs`    (Per-domain Harness Profiles, `.conductor/harness.json` HCP & Delayed Memory Gate Policy)
 * - `./memory-proposal.mjs`    (Real-time in-chat memfw write confirmation proposals & pre-checks)
 * - `./memory-peer-review.mjs` (Autonomous dual-gate peer review for zero-confirm clean memfw commits)
 * - `./session-blackboard.mjs` (Cross-worktree shared session blackboard with commit staleness & L2/L1/L0 briefs)
 * - `./aoci-adapter.mjs`       (Optional read-only AOCI-CODE FRAS + CodeGraph capability adapter)
 * - `./prompt-refiner.mjs`        (AlphaCN-aligned pre-send prompt refiner & emergent personal engineering profile)
 * - `./security-guard.mjs`            (Deterministic Skill/Harness/Memory security scanner, repo-trust store & taint check)
 * - `./event-lesson-distiller.mjs`    (Deterministic zero-LLM event-ledger memory lesson distiller & merger)
 * - `./worker-capability-grants.mjs`  (Per-worker skill & allowlist-only MCP profile grant validation/materialization)
 */

export * from './memfw-format.mjs'
export * from './memfw-briefs.mjs'
export * from './okf-engine.mjs'
export * from './skill-hub.mjs'
export * from './harness-profile.mjs'
export * from './memory-proposal.mjs'
export * from './memory-peer-review.mjs'
export * from './session-blackboard.mjs'
export * from './aoci-adapter.mjs'
export * from './prompt-refiner.mjs'
export * from './security-guard.mjs'
export * from './event-lesson-distiller.mjs'
export * from './worker-capability-grants.mjs'
