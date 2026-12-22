/**
 * worker/decision/index.mjs — Decision & Eval Domain Barrel (Layer 1, zero cross-domain deps)
 *
 * Re-exports the consolidated Decision & Eval Domain:
 *   - `./fugunano-learner.mjs`: FuguNano evidence ledger, verifier posterior, playbook & Qwen distillation
 *   - `./systemone-engine.mjs`: Pluggable Decision Model (local-bandit / nemotron-api / local-http) + 5-Gate Harness
 *   - `./budget-router.mjs`: Jev-inspired Cost-to-Outcome `model@effort` router, 4D utility & sticky session routing
 *   - `./router-calibration.mjs`: Binned ECE/Brier router calibration, drift alerts, temperature scaling & policy proposals
 *   - `./det-rules.mjs`: Deterministic trajectory & thread event audit rules (`DET-01`..`DET-13`) + `/probe` pair detection
 *   - `./edd-evaluator.mjs`: EDD dataset loader, 4-state metrics, gate threshold calibration & scorecard formatter
 *   - `./eval-regression.mjs`: Feedback capture, Promptfoo A/B regression, `/probe` contrastive scorer & compatibility re-exports
 *   - `./model-radar.mjs`: Multi-source Model Radar diffing, zero-token capability priors, idle admission gates & arena scoring
 */

export * from './fugunano-learner.mjs'
export * from './systemone-engine.mjs'
export * from './budget-router.mjs'
export * from './router-calibration.mjs'
export * from './det-rules.mjs'
export * from './edd-evaluator.mjs'
export * from './eval-regression.mjs'
export * from './model-radar.mjs'
export * from './model-arena-oracle.mjs'
