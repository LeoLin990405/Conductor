/**
 * knowledge/index.mjs — Knowledge Domain barrel exports.
 *
 * Re-exports all public APIs from:
 * - `./memfw-briefs.mjs` (memfw closed-loop memory bridge, cross-App handoffs, Project Hub & rolling briefs)
 * - `./okf-engine.mjs`   (3-layer OKF v0.3 compiler, reverse staleness, 3-way fusion retrieval, candidate staging & 3D graph)
 */

export * from './memfw-briefs.mjs'
export * from './okf-engine.mjs'
