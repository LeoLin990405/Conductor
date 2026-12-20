/**
 * worker/verification/index.mjs — Conductor v10.3 Verification Engineering Public Surface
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
