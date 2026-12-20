/**
 * knowledge/index.mjs — Knowledge Domain barrel exports.
 *
 * Re-exports all public APIs from:
 * - `./memfw-briefs.mjs` (memfw closed-loop memory bridge, cross-App handoffs, Project Hub & rolling briefs)
 * - `./okf-engine.mjs`   (3-layer OKF v0.3 compiler, reverse staleness, 3-way fusion retrieval, candidate staging & 3D graph)
 * - `./skill-hub.mjs`    (On-demand Cold Skill Hub powered by `memfw notes` FTS5+jieba+hybrid engine)
 * - `./harness-profile.mjs` (Per-domain incremental Harness Profiles under `omitted-is-inherited` contract)
 * - `./memory-proposal.mjs` (Real-time in-chat memfw write confirmation proposals & pre-checks)
 */

export * from './memfw-briefs.mjs'
export * from './okf-engine.mjs'
export * from './skill-hub.mjs'
export * from './harness-profile.mjs'
export * from './memory-proposal.mjs'
export * from './memory-gate-policy.mjs'
