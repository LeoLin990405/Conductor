/**
 * worker/verification/index.mjs — Conductor v10.3 / v14.0 Verification Engineering Public Surface
 */

export {
  DEFAULT_PROTECTED_PATTERNS,
  auditDiffTamperAndScope,
  globToRegExp,
  matchesAnyPattern,
  normalizeVerificationContract,
  parseUnifiedDiff
} from './contract.mjs'

export {
  formatVerificationReceiptMarkdown,
  runDeterministicVerificationOracle,
  runOneOracleCommand,
  runRedGreenDifferentialCheck,
  runVerificationPipeline,
  writeVerificationReceipt
} from './runner.mjs'

export {
  DEFAULT_ENTROPY_SCAN_DIRS,
  DEFAULT_MAX_FILE_LINES,
  auditRepoEntropy,
  formatEntropyReport
} from './entropy-audit.mjs'

export {
  DEFAULT_SKILL_MAX_BYTES,
  evaluateSkillRegressionGate
} from './skill-regression-gate.mjs'
