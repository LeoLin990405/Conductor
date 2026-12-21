/**
 * worker/decision/index.mjs — Decision & Eval Domain Barrel (Layer 1, zero cross-domain deps)
 *
 * Re-exports the consolidated Decision & Eval Domain:
 *   - `./fugunano-learner.mjs`: FuguNano evidence ledger, verifier posterior, playbook & Qwen distillation
 *   - `./systemone-engine.mjs`: Pluggable Decision Model (local-bandit / nemotron-api / local-http) + 5-Gate Harness
 *   - `./budget-router.mjs`: Jev-inspired Cost-to-Outcome `model@effort` router, 4D utility & sticky session routing
 *   - `./router-calibration.mjs`: Binned ECE/Brier router calibration, drift alerts & temperature scaling
 *   - `./eval-regression.mjs`: EDD trace evaluation, calibration, feedback capture, Promptfoo A/B & `/probe` contrastive scorer
 */

export * from './fugunano-learner.mjs'
export * from './systemone-engine.mjs'
export * from './budget-router.mjs'
export * from './router-calibration.mjs'
export * from './eval-regression.mjs'
