/**
 * worker/index.mjs — Unified Conductor Backend Domain Facade (v10.6)
 *
 * Single top-level programmatic entrypoint exposing Conductor's 5 symmetric backend domains:
 *   - Layer 0: `runtime`      (CLI runner, 15-vendor slash adapter, local/SSH fleet & worktrees)
 *   - Layer 1: `decision`     (SystemOne 5-gate engine, Jev budget router, FuguNano learner, EDD/probe eval)
 *   - Layer 2: `knowledge`    (memfw bridge, OKF compiler, Skill Hub, Harness profiles, memory gate & proposals, Session Blackboard, AOCI/CodeGraph adapter, Prompt Refiner)
 *   - Layer 2: `verification` (L1 scope/tamper contract, L2 isolated oracle, L3 Red-Green proof, L4 DET-01..08)
 *   - Layer 3: `orchestrator` (Unified scheduler, control socket, chat store, Freehand runtime, Super-Agent)
 *   - Entry:   `createWorkerRuntime` (Orca plugin worker runtime)
 */

export * as runtime from './runtime/index.mjs'
export * as decision from './decision/index.mjs'
export * as knowledge from './knowledge/index.mjs'
export * as verification from './verification/index.mjs'
export * as orchestrator from './orchestrator/index.mjs'

export {
  BLACKBOARD_ENTRY_KINDS,
  BLACKBOARD_ENTRY_STATUSES,
  MAX_BLACKBOARD_ENTRIES,
  BLACKBOARD_BRIEF_FILENAME,
  getBlackboardPath,
  readSessionBlackboard,
  upsertBlackboardEntry,
  markStaleBlackboardEntries,
  compileBlackboardBrief,
  writeBlackboardBriefFile,
  detectRepoIntelligenceCapabilities,
  lookupAociEntries,
  formatRepoCapabilitiesBrief,
  SHORT_PROMPT_AUTO_THRESHOLD,
  DEFAULT_DEV_DIMENSIONS,
  shouldSuggestAutoRefine,
  composeRefinedPrompt,
  getDefaultPersonalProfilePath,
  readPersonalProfile,
  savePersonalProfile,
  recordProfileCommit,
  refinePromptDraft
} from './knowledge/index.mjs'

export { createWorkerRuntime, computeStatusBarPayload } from './main.mjs'

export const BACKEND_DOMAINS = Object.freeze([
  'runtime',
  'decision',
  'knowledge',
  'verification',
  'orchestrator'
])
