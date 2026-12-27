/**
 * worker/decision/systemone-engine.mjs — Compatibility Barrel (v12.7.0)
 *
 * Split into focused modules:
 *   - `./decision-backend.mjs`: Routing backends (local-bandit / nemotron-api / local-http)
 *   - `./runtime-gates.mjs`: 5-Gate SystemOne harness + unified `evaluateRuntimeGate()`
 */

export * from './decision-backend.mjs'
export * from './runtime-gates.mjs'
export { classifyReadOnlyIntent as evaluateReadOnlyConstraint } from './semantic-classifier.mjs'
