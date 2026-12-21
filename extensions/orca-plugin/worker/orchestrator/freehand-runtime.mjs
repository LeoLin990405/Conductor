/**
 * freehand-runtime.mjs — Thin Backwards-Compatible Facade for Freehand Pure Dispatcher v2 (v12.0).
 *
 * Re-exports 100% of the Freehand runtime surface from three cohesive sibling modules:
 *   - `./freehand-protocol.mjs`  (Pure Dispatcher v2 prompt, 6-primitive parser, SSE stream, meter & traces)
 *   - `./dispatcher-ops.mjs`     (Structured dispatch compiler, zero-shell in-process board/memory ops,
 *                                 raw-shell fallback guard, thread memory workspace & command rewriter)
 *   - `./process-watchdog.mjs`   (Adaptive timeout policy, OS process-group activity probe & bash runner)
 */

export {
  DEFAULT_FREEHAND_MAX_STEPS,
  FREEHAND_V2_ACTIONS,
  MAX_ADAPTIVE_TIMEOUT_SEC,
  buildFreehandSystemPrompt,
  compactFreehandLoopMessages,
  computeTicketStage,
  extractPartialReplyStream,
  extractReviewVerdict,
  extractStructuredTraceEvents,
  extractTopLevelJsonObjects,
  formatActiveBackgroundJobsBlock,
  formatMeter,
  looksLikeMalformedProtocolOutput,
  parseFreehandAction,
  parseFreehandActions,
  parseSaWorkerMetadata
} from './freehand-protocol.mjs'

export {
  DEFAULT_THREADS_DIR,
  classifyBashStep,
  clearThreadMemoryFile,
  compileStructuredDispatchToBash,
  ensureThreadWorkspace,
  executeInProcessDispatcherOp,
  extractSaWorkerSemanticTitle,
  isBlockedRawShellFallback,
  isSaWorkerMetaCommand,
  parseSaWorkerCommandSpec,
  protectSaWorkerShellPrompt,
  readThreadMemoryFile,
  rewriteSaWorkerCommand,
  sanitizeFreehandShellCommand,
  shellSingleQuote,
  statThreadMemoryFile,
  validateDispatcherCommand,
  writeThreadMemoryFile
} from './dispatcher-ops.mjs'

export {
  PLUGIN_BIN_DIR,
  probeProcessGroupActivity,
  resolveAdaptiveTimeoutPolicy,
  runFreehandBash
} from './process-watchdog.mjs'
