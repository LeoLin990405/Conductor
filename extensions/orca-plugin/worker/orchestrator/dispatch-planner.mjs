import fs from 'node:fs'
import path from 'node:path'

import {
  assembleFuguTeam,
  collectIneligibleCatalogModelKeys,
  decideDispatch,
  getAgentCostProfile,
  isLocalRepoResearchTask,
  isRosterAgentModelIneligible,
  normalizeBudgetUtilityConfig,
  recordStickySessionRoute,
  resolveStickySessionRoute
} from '../decision/index.mjs'
import {
  detectRepoIntelligenceCapabilities,
  readPersonalProfile,
  readSessionBlackboard,
  recordProfileCommit,
  refinePromptDraft,
  shouldSuggestAutoRefine
} from '../knowledge/index.mjs'
import { resolveWorkerExecutionProfile } from '../runtime/index.mjs'
import { normalizeFsPath } from './chat-store.mjs'
import {
  extractReviewVerdict,
  parseSaWorkerCommandSpec,
  rewriteSaWorkerCommand
} from './freehand-runtime.mjs'
import { readGitHead } from './git-evidence.mjs'
import { loadModelCatalog } from './model-arena-runner.mjs'
import {
  SUPER_AGENT_ROSTER,
  buildExcludedVendorSet,
  formatWorktreeDisplayName,
  isAgentInVendorSet,
  pickBestAgent,
  readGitRemoteRepoName,
  resolveTargetWorktreeSelector
} from './super-agent.mjs'

export { extractReviewVerdict }

const SCRATCH_ONLY_READONLY_RE =
  /(?:只读|不改仓库|不修改仓库|禁止修改仓库|不得修改[^\n]{0,12}仓库|不改[^\n]{0,10}代码|不碰[^\n]{0,10}仓库|仅写[^\n]{0,16}scratch|只写[^\n]{0,16}scratch|落盘到[^\n]{0,20}(?:scratch|\$SA_SCRATCH_DIR))/i
const REPO_WRITE_INTENT_RE = /(?:修改[^\n]{0,10}源码|改动[^\n]{0,10}代码|git\s+commit|提交代码|实现[^\n]{0,14}并跑测试)/i
const SCRATCH_PATH_BASENAME_SRC =
  '(?:\\$SA_SCRATCH_DIR|\\$\\{SA_SCRATCH_DIR\\}|\\/\\.conductor\\/threads\\/[^/\\s"\']+\\/scratch|\\bscratch)\\/([a-zA-Z0-9._-]+\\.(?:md|markdown|txt|json|ya?ml|patch|diff|py|js|mjs|ts|tsx|sh))'
const SHELL_SCRATCH_WRITE_RE = new RegExp(
  `(?:(?:^|[\\s;|&])(?:1?>|>>)\\s*|(?:\\|\\s*tee(?:\\s+-a)?\\s+))["']?${SCRATCH_PATH_BASENAME_SRC}["']?`,
  'gi'
)
const PROMPT_EXPLICIT_WRITE_SCRATCH_RE = new RegExp(
  `(?:写入|落盘到?|输出到?|保存到?|补写[^\\n]{0,12}到|只写|仅写|write\\s+to|save\\s+to|output\\s+to)\\s*["'\`]?${SCRATCH_PATH_BASENAME_SRC}`,
  'gi'
)

/**
 * Strip the quoted prompt payload of a `sa-worker` command so shell-level redirection
 * detection (`>`, `>>`, `tee`) only sees actual outer shell redirections, not prompt prose.
 */
function stripSaWorkerPromptQuotesForShellRedirects(cmd) {
  const s = String(cmd || '')
  let out = ''
  let i = 0
  while (i < s.length) {
    const ch = s[i]
    if (ch === "'") {
      // Preserve single-quoted scratch paths right after `>` / `>>` / `tee`
      const before = out.slice(-16)
      const isRedirectTarget = /(?:>|>>|\btee(?:\s+-a)?)\s*$/.test(before)
      let j = i + 1
      while (j < s.length && s[j] !== "'") j += 1
      const inner = s.slice(i + 1, j)
      out += isRedirectTarget ? `'${inner}'` : "''"
      i = j < s.length ? j + 1 : s.length
    } else if (ch === '"') {
      const before = out.slice(-16)
      const isRedirectTarget = /(?:>|>>|\btee(?:\s+-a)?)\s*$/.test(before)
      let j = i + 1
      let inner = ''
      while (j < s.length && s[j] !== '"') {
        if (s[j] === '\\' && j + 1 < s.length) {
          inner += s[j] + s[j + 1]
          j += 2
          continue
        }
        inner += s[j]
        j += 1
      }
      out += isRedirectTarget ? `"${inner}"` : '""'
      i = j < s.length ? j + 1 : s.length
    } else {
      out += ch
      i += 1
    }
  }
  return out
}

/**
 * Analyze a parallel dispatch batch to:
 *   1. Identify true repo-modifying `build` workers (skipping wasteful git worktree clones for
 *      scratch-only writers that explicitly declare the repo read-only).
 *   2. Detect same-scratch-file WRITE collisions across concurrent workers using ONLY explicit
 *      write targets (`--output-file`, shell `>`/`>>`/`tee` targets, or explicit write-verb targets
 *      when `--output-file` is omitted) — NEVER scanning read-only prompt references like
 *      `必读来源: .../scratch/exec_plan_v1.md`.
 *   3. Enforce worktree isolation for ANY parallel `--mode build` worker (including
 *      `--role research --mode build`) unless strictly scratch-only or using an external worktree.
 */
export function analyzeParallelBatchPlan(batchEntries = []) {
  const repoBuildEntries = []
  const scratchOnlyEntries = []
  const writersByScratchFile = new Map()

  for (const entry of batchEntries || []) {
    if (!entry?.meta?.isWorker) continue
    const cmd = String(entry?.act?.command || '')
    const sp = parseSaWorkerCommandSpec(cmd)
    if (!sp) continue
    // BUG-03: ANY parallel `--mode build` worker (even `--role research --mode build`) requires
    // worktree isolation unless explicitly scratch-only or targeting an external worktree.
    const isReadOnlyRole = sp.mode === 'plan' || (['research', 'review'].includes(sp.role) && sp.mode !== 'build')

    // BUG-01: Extract ONLY explicit scratch WRITE targets (`--output-file`, shell `>`/`>>`/`tee`).
    // Never treat read-only prompt references (`必读来源: .../scratch/exec_plan_v1.md`) as write targets.
    const targetFiles = new Set()
    let hasShellScratchRedirect = false
    if (sp.outputFile) {
      const base = path.basename(String(sp.outputFile).trim())
      if (base && !base.startsWith('.')) targetFiles.add(base.toLowerCase())
    }
    const shellSurface = stripSaWorkerPromptQuotesForShellRedirects(cmd)
    SHELL_SCRATCH_WRITE_RE.lastIndex = 0
    let m
    while ((m = SHELL_SCRATCH_WRITE_RE.exec(shellSurface)) !== null) {
      if (m[1]) {
        targetFiles.add(m[1].toLowerCase())
        hasShellScratchRedirect = true
      }
    }
    // Fallback for legacy scratch-only prompts that omit `--output-file` and declare an explicit write verb
    // (e.g. "把结论写入 $SA_SCRATCH_DIR/step4-plan.md"); skipped whenever `--output-file` is already specified.
    if (!sp.outputFile && !hasShellScratchRedirect) {
      PROMPT_EXPLICIT_WRITE_SCRATCH_RE.lastIndex = 0
      while ((m = PROMPT_EXPLICIT_WRITE_SCRATCH_RE.exec(cmd)) !== null) {
        if (m[1]) targetFiles.add(m[1].toLowerCase())
      }
    }

    const isScratchOnlyWriter =
      !isReadOnlyRole &&
      targetFiles.size > 0 &&
      SCRATCH_ONLY_READONLY_RE.test(cmd) &&
      !REPO_WRITE_INTENT_RE.test(cmd)

    const usesExternalWorktree =
      /\/tmp\/(?![^\s"'`]*\/\.conductor\/threads\/)[^\s"'`]+|git\s+(?:-C\s+\S+\s+)?worktree\s+add\b/i.test(cmd)
    if (!isReadOnlyRole) {
      if (isScratchOnlyWriter || usesExternalWorktree) {
        scratchOnlyEntries.push(entry)
      } else {
        repoBuildEntries.push(entry)
      }
    }

    // Track explicit scratch writers (`--output-file`, shell redirects, or explicit write-target build workers)
    const isScratchWriter = targetFiles.size > 0 && (!isReadOnlyRole || Boolean(sp.outputFile) || hasShellScratchRedirect)
    if (isScratchWriter) {
      for (const fname of targetFiles) {
        if (!writersByScratchFile.has(fname)) writersByScratchFile.set(fname, [])
        writersByScratchFile.get(fname).push(entry)
      }
    }
  }

  const conflictingFiles = new Map()
  for (const [fname, list] of writersByScratchFile.entries()) {
    if (list.length >= 2) {
      conflictingFiles.set(fname, list)
    }
  }

  return {
    repoBuildEntries,
    scratchOnlyEntries,
    conflictingFiles
  }
}


export function shellQuote(str) {
  return `'${String(str || '').replace(/'/g, "'\\''")}'`
}


export const USER_AGENT_MENTION_PATTERNS = Object.freeze({
  claude: /\bclaude(?:[-.\s]?(?:opus|sonnet|haiku|[\d.]+))?\b|anthropic/i,
  codex: /\bcodex\b|\bopenai\b|\bgpt[-\s]?[56]/i,
  grok: /\bgrok(?:[-.\s]?\d+)?\b|\bxai\b/i,
  'glm-53': /\bglm(?:[-.\s]?\d(?:\.\d)?)?\b|\bzcode\b|智谱/i,
  'kimi-k31': /\bkimi(?:[-.\s]?k\d+(?:\.\d)?)?\b|月之暗面|moonshot/i,
  'step-5': /\bstep(?:[-\s]?\d+(?:\.\d)?)?\b|\bstepfun\b|阶跃/i,
  'doubao-21': /\bdoubao(?:[-.\s]?[\d.]+)?\b|\bomp\b|豆包/i,
  'minimax-m3': /\bminimax(?:[-.\s]?m\d+(?:\.\d)?)?\b|\bmcode\b/i,
  'mimo-code': /\bmimo(?:[-.\s]?code)?\b|小米/i,
  'qwen-code': /\bqwen(?:[-.\s]?(?:code|\d+))?\b|千问|通义/i,
  dsh: /\bdeepseek\b|\bdsh\b/i,
  cursor: /\bcursor\b/i,
  'manus-research': /\bmanus\b/i,
  antigravity: /\bantigravity\b|\bagy\b|\bgemini\b/i
})

const DISPATCH_AGENT_ALIASES = Object.freeze({
  glm: 'glm-53',
  zcode: 'glm-53',
  zhipu: 'glm-53',
  kimi: 'kimi-k31',
  moonshot: 'kimi-k31',
  step: 'step-5',
  stepfun: 'step-5',
  pi: 'step-5',
  doubao: 'doubao-21',
  omp: 'doubao-21',
  bytedance: 'doubao-21',
  minimax: 'minimax-m3',
  mcode: 'minimax-m3',
  'minimax-code': 'minimax-m3',
  grok: 'grok',
  xai: 'grok',
  qwen: 'qwen-code',
  alibaba: 'qwen-code',
  mimo: 'mimo-code',
  xiaomi: 'mimo-code',
  deepseek: 'dsh',
  dsh: 'dsh',
  agy: 'antigravity',
  gemini: 'antigravity',
  google: 'antigravity',
  claude: 'claude',
  anthropic: 'claude',
  codex: 'codex',
  openai: 'codex',
  cursor: 'cursor',
  manus: 'manus-research'
})

const QUOTA_DEPLETION_RE =
  /(?:you['’]ve\s+reached\s+your\s+(?:free\s+)?[^\n]{0,50}(?:usage\s+)?limit|usage\s+limit\s+(?:reached|exceeded)|quota\s+(?:exceeded|exhausted|depleted)|insufficient[_\s]+quota|rate\s+limit[^\n]{0,30}(?:exhausted|exceeded|daily|monthly)|credits?\s+(?:exhausted|depleted)|billing\s+hard\s+limit|out\s+of\s+(?:quota|credits)|余额不足|额度(?:已用尽|已耗尽|不足|触红线))/i

/**
 * Detect vendor quota / usage-limit exhaustion errors (including curly apostrophes like `You’ve`).
 */
export function isQuotaDepletionError(text) {
  return QUOTA_DEPLETION_RE.test(String(text || ''))
}

/**
 * Immediately clear/invalidate broken sticky route entries on `thread.stickyRoutes`
 * when a worker fails, fails over, stalls, or hits quota depletion.
 * Clears the specified `role` AND any other role pinned to the failed `agentId` or `vendor`.
 */
export function invalidateStickySessionRoute(
  thread,
  { role = null, agentId = null, vendor = null, roster = SUPER_AGENT_ROSTER, reason = '' } = {}
) {
  if (!thread || typeof thread !== 'object' || !thread.stickyRoutes || typeof thread.stickyRoutes !== 'object') {
    return { cleared: [], reason }
  }
  const cleanRole = String(role || '').trim().toLowerCase()
  const cleanAgent = String(agentId || '').trim().toLowerCase()
  const vendorSet = vendor ? buildExcludedVendorSet([vendor]) : null
  const rosterList = Array.isArray(roster) && roster.length > 0 ? roster : SUPER_AGENT_ROSTER
  const cleared = []

  for (const [rKey, lock] of Object.entries(thread.stickyRoutes)) {
    if (!lock) continue
    const lockRole = String(rKey || '').trim().toLowerCase()
    const lockAgent = String(lock.agentId || '').trim().toLowerCase()
    let shouldClear = false
    if (cleanRole && (cleanRole === '*' || cleanRole === 'all' || lockRole === cleanRole)) {
      shouldClear = true
    }
    if (!shouldClear && cleanAgent && cleanAgent !== 'sa-worker' && cleanAgent !== 'auto' && lockAgent === cleanAgent) {
      shouldClear = true
    }
    if (!shouldClear && vendorSet && vendorSet.size > 0 && lockAgent) {
      const lockObj = rosterList.find((a) => String(a?.id || '').toLowerCase() === lockAgent) || { id: lockAgent }
      if (isAgentInVendorSet(lockObj, vendorSet)) {
        shouldClear = true
      }
    }
    if (shouldClear) {
      delete thread.stickyRoutes[rKey]
      cleared.push({ role: rKey, agentId: lock.agentId || '', reason })
    }
  }
  return { cleared, reason }
}

function resolveRosterAgentFromToken(raw, roster = []) {
  const q = String(raw || '').trim().toLowerCase()
  if (!q || q === 'auto') return null
  const list = Array.isArray(roster) ? roster : []
  const byId = new Map(list.map((a) => [String(a?.id || '').toLowerCase(), a]))
  if (byId.has(q)) return byId.get(q)
  const aliased = DISPATCH_AGENT_ALIASES[q]
  if (aliased && byId.has(aliased)) return byId.get(aliased)
  return (
    list.find(
      (a) =>
        a &&
        (String(a.orcaAgent || '').toLowerCase() === q || String(a.vendor || '').toLowerCase() === q)
    ) || null
  )
}

const NEGATED_VENDOR_CLAUSE_RE =
  /(?:停用|禁用|排除|避开|别用|不用|不要用|勿用|disable|disabled|exclude|excluded|without|skip)\s*[:：]?\s*(?:vendor\s+)?(?:[a-zA-Z0-9._-]+|智谱|阶跃|豆包|千问|通义|小米|月之暗面)(?:\s*[/、,，]\s*(?:[a-zA-Z0-9._-]+|智谱|阶跃|豆包|千问|通义|小米|月之暗面))*/gi

function matchRosterAgentInText(rawText, roster = []) {
  const stripped = String(rawText || '').replace(NEGATED_VENDOR_CLAUSE_RE, ' ').trim()
  if (!stripped) return null
  const list = Array.isArray(roster) ? roster : []
  for (const [agentId, pat] of Object.entries(USER_AGENT_MENTION_PATTERNS)) {
    if (pat.test(stripped)) {
      const hit = list.find((a) => a && String(a.id || '').toLowerCase() === agentId.toLowerCase())
      if (hit) return hit
    }
  }
  // Also match model-family names (e.g. "opus", "sonnet", "gpt-5.4")
  if (/\b(?:opus|sonnet|haiku)\b/i.test(stripped)) {
    const hit = list.find((a) => a && a.id === 'claude')
    if (hit) return hit
  }
  return null
}

/**
 * Extract an explicit target agent/vendor hint from dispatch label/title, `--agent`, or `--model`.
 * Used to ensure `session-sticky` NEVER hijacks explicit re-dispatches such as title 「重派GLM」
 * or explicit `--agent glm-53` / `--model glm-5.3`.
 */
export function extractExplicitDispatchHint({ spec = null, dispatchLabel = '', roster = [] } = {}) {
  const label = String(dispatchLabel || spec?.title || '').trim()
  if (label) {
    const fromLabel = matchRosterAgentInText(label, roster)
    if (fromLabel) return { agent: fromLabel, source: 'label', rawHint: label }
  }
  const rawAgent = String(spec?.agent || '').trim()
  if (rawAgent && rawAgent.toLowerCase() !== 'auto') {
    const fromAgent = resolveRosterAgentFromToken(rawAgent, roster)
    if (fromAgent) return { agent: fromAgent, source: 'agent', rawHint: rawAgent }
  }
  const rawModel = String(spec?.model || '').trim()
  if (rawModel) {
    const fromModel =
      matchRosterAgentInText(rawModel, roster) ||
      (rawModel.includes('/') ? resolveRosterAgentFromToken(rawModel.split('/')[0], roster) : null)
    if (fromModel) return { agent: fromModel, source: 'model', rawHint: rawModel }
  }
  return null
}

/**
 * Return the roster agent ONLY when the Brain passed `--agent <x>` AND the user
 * genuinely mentioned that agent/vendor in `userText`. Prevents the Supervisor Brain
 * from silently hijacking FuguNano × Decision Model routing with unprompted guesses.
 */
export function matchUserExplicitAgent(userText, specAgent, roster = []) {
  const raw = String(specAgent || '').trim().toLowerCase()
  if (!raw || raw === 'auto') return null
  const agent =
    (roster || []).find(
      (a) =>
        a &&
        a.available &&
        !a.depleted &&
        (String(a.id || '').toLowerCase() === raw ||
          String(a.orcaAgent || '').toLowerCase() === raw ||
          String(a.vendor || '').toLowerCase() === raw)
    ) || null
  if (!agent) return null
  const u = String(userText || '')
  if (!u) return null
  const pat = USER_AGENT_MENTION_PATTERNS[agent.id]
  if (pat && pat.test(u)) return agent
  if (u.toLowerCase().includes(agent.id.toLowerCase())) return agent
  if (agent.orcaAgent && u.toLowerCase().includes(String(agent.orcaAgent).toLowerCase())) return agent
  return null
}

/**
 * Single Unified Routing Authority (v5.6.0):
 * Shared by BOTH the Pre-Dispatch Confirmation Card and Direct / Smart Auto-Pass execution,
 * eliminating split-brain between Decision Model, FuguNano, Supervisor Brain, and `bin/sa-worker`.
 *
 * Strict priority:
 *   1. User explicitly named agent in prompt
 *   2. Pinned `roleBindings[role]`
 *   3. Locked cross-vendor paired Reviewer (for `review` following `implement`)
 *   4. FuguNano Scoped `Trusted` rule (project -> global) [except `shadow` mode]
 *   5. Decision Model (Nemotron 3.5 / Local Bandit + posterior + memfw) [in `prefill` mode]
 *   6. Legacy `pickBestAgent` CodexBar fallback
 */
export function resolveUnifiedWorkerDispatch({
  spec,
  userText = '',
  dispatchLabel = '',
  roster = [],
  livePolicy = {},
  learnedRec = null,
  decision = null,
  learningMode = 'prefill',
  pairedReviewer = null,
  stickySession = null,
  excludeVendors = [],
  ineligibleModelKeys = null
} = {}) {
  const excludedSet = buildExcludedVendorSet([
    ...(Array.isArray(excludeVendors) ? excludeVendors : [excludeVendors]),
    ...(Array.isArray(spec?.excludeVendors) ? spec.excludeVendors : []),
    spec?.excludeVendor,
    ...(Array.isArray(livePolicy?.disabledVendors) ? livePolicy.disabledVendors : [])
  ])
  const blockCloudOnly =
    spec?.role !== 'research' || isLocalRepoResearchTask(spec?.prompt || userText || '')
  const isEligible = (a) => {
    if (!a || !a.available || a.depleted || a.disabledByPolicy) return false
    if (a.cloudOnly && blockCloudOnly) return false
    if (isAgentInVendorSet(a, excludedSet)) return false
    return true
  }
  const byId = new Map((roster || []).map((a) => [a.id, a]))

  let agent = null
  let authority = 'codexbar-fallback'
  let suggestedModel = null
  let suggestedEffort = null
  let suggestedContext = null
  let stickyBreakReason = stickySession?.breakReason || null

  const explicitHint = extractExplicitDispatchHint({ spec, dispatchLabel, roster })
  const rawSpecAgent = String(spec?.agent || '').trim().toLowerCase()
  const stickyLockAgentId = stickySession?.lock?.agentId || null
  const stickyBlockedByExplicitHint = Boolean(
    stickySession?.hit &&
      stickyLockAgentId &&
      ((explicitHint?.agent?.id && explicitHint.agent.id !== stickyLockAgentId) ||
        (rawSpecAgent &&
          rawSpecAgent !== 'auto' &&
          resolveRosterAgentFromToken(rawSpecAgent, roster)?.id !== stickyLockAgentId))
  )
  if (stickyBlockedByExplicitHint) {
    stickyBreakReason = 'explicit_dispatch_hint'
  }

  // 1. User explicitly named agent in prompt
  const userNamed = matchUserExplicitAgent(userText, spec?.agent, roster)
  if (userNamed && isEligible(userNamed)) {
    agent = userNamed
    authority = 'user-explicit'
  }

  // 2. Manual role binding
  if (!agent) {
    const pinnedId = livePolicy?.roleBindings?.[spec?.role]
    if (pinnedId && pinnedId !== 'auto') {
      const pinned = byId.get(pinnedId)
      if (isEligible(pinned)) {
        agent = pinned
        authority = 'role-binding'
      }
    }
  }

  // 3. Locked cross-vendor paired Reviewer from current turn's implement step
  if (!agent && spec?.role === 'review' && pairedReviewer?.agentId) {
    const locked = byId.get(pairedReviewer.agentId)
    if (isEligible(locked)) {
      agent = locked
      authority = 'paired-reviewer'
      suggestedModel = pairedReviewer.model || null
      suggestedEffort = pairedReviewer.effort && pairedReviewer.effort !== 'auto' ? pairedReviewer.effort : null
    }
  }

  const isAutomatedEligible = (a, explicitModel = '') =>
    isEligible(a) && !isRosterAgentModelIneligible(a, ineligibleModelKeys, explicitModel)

  // 3.2. Explicit vendor/agent hint in dispatch title/label (e.g. 「重派GLM」) — NEVER let session-sticky hijack it,
  // but still enforce catalog lifecycle eligibility because dispatch labels are Brain-generated, not human-explicit!
  if (!agent && explicitHint?.source === 'label' && explicitHint.agent && isAutomatedEligible(explicitHint.agent)) {
    agent = explicitHint.agent
    authority = 'dispatch-hint'
  }

  // 3.5. FuguNano Scoped Trusted rule (project -> global) — P1 Hard Priority!
  // Always takes precedence over session-sticky so a stale sticky agent can never override human-locked trusted rules.
  if (!agent && learningMode !== 'shadow' && learnedRec?.status === 'trusted' && learnedRec.agentId) {
    const trusted = byId.get(learnedRec.agentId)
    if (isEligible(trusted)) {
      agent = trusted
      authority = 'fugu-trusted'
      suggestedModel = learnedRec.model || null
      suggestedEffort = learnedRec.effort && learnedRec.effort !== 'auto' ? learnedRec.effort : null
      suggestedContext = learnedRec.context && learnedRec.context !== 'auto' ? learnedRec.context : null
    }
  }

  // 4. Session-level Sticky Routing (Conductor v10.4 — preserves prompt cache & tool protocol across turns)
  // NEVER overrides user-explicit, role-binding, human-trusted rules, --exclude-vendor, disabledVendors, or explicit hints.
  // P1-3: Also refuse sticky routes pinned to a catalog-deprecated/dismissed model (including agent default model)!
  if (!agent && learningMode !== 'shadow' && stickySession?.hit && stickyLockAgentId && !stickyBlockedByExplicitHint) {
    const stickyAgent = byId.get(stickyLockAgentId)
    const stickyEffectiveModel = stickySession.lock?.model || stickyAgent?.model || ''
    const stickyModelIneligible = Boolean(
      stickyAgent && isRosterAgentModelIneligible(stickyAgent, ineligibleModelKeys, stickyEffectiveModel)
    )
    if (stickyModelIneligible) {
      if (!stickyBreakReason) stickyBreakReason = 'catalog_model_ineligible'
    } else if (isEligible(stickyAgent)) {
      agent = stickyAgent
      authority = 'session-sticky'
      suggestedModel = stickySession.lock.model || null
      suggestedEffort =
        stickySession.lock.effort && stickySession.lock.effort !== 'auto' ? stickySession.lock.effort : null
    } else if (!stickyBreakReason) {
      stickyBreakReason = 'sticky_ineligible'
    }
  }

  // 4.5. Explicit --agent / --model hint that intentionally broke a sticky route (still subject to catalog lifecycle)
  if (!agent && stickyBlockedByExplicitHint && explicitHint?.agent && isAutomatedEligible(explicitHint.agent, spec?.model || '')) {
    agent = explicitHint.agent
    authority = 'dispatch-hint'
  }

  // 5. Decision Model (Nemotron 3.5 / Local Bandit + verifier posterior + memfw)
  if (!agent && learningMode !== 'shadow' && learningMode !== 'auto_trusted') {
    if (decision?.chosen?.agentId) {
      const decAgent = byId.get(decision.chosen.agentId)
      if (isAutomatedEligible(decAgent, decision.chosen.model || '')) {
        agent = decAgent
        authority = decision.engine || 'local-bandit'
        suggestedModel = decision.chosen.model || null
        suggestedEffort = decision.chosen.effort && decision.chosen.effort !== 'auto' ? decision.chosen.effort : null
        suggestedContext = decision.chosen.context && decision.chosen.context !== 'auto' ? decision.chosen.context : null
      }
    } else if (learnedRec?.agentId) {
      const postAgent = byId.get(learnedRec.agentId)
      if (isAutomatedEligible(postAgent, learnedRec.model || '')) {
        agent = postAgent
        authority = learnedRec.source || 'fugu-posterior'
        suggestedModel = learnedRec.model || null
        suggestedEffort = learnedRec.effort && learnedRec.effort !== 'auto' ? learnedRec.effort : null
        suggestedContext = learnedRec.context && learnedRec.context !== 'auto' ? learnedRec.context : null
      }
    }
  }

  // 6. CodexBar fallback (also used as clean control baseline in `shadow` mode)
  if (!agent) {
    const autoEligibleRoster =
      ineligibleModelKeys && ineligibleModelKeys.size > 0
        ? (roster || []).filter((a) => !isRosterAgentModelIneligible(a, ineligibleModelKeys))
        : roster
    const picked = pickBestAgent(autoEligibleRoster, {
      role: spec?.role || 'implement',
      excludeVendors: Array.from(excludedSet),
      policy: livePolicy
    })
    if (picked && isAutomatedEligible(picked)) {
      agent = picked
      authority = 'codexbar-fallback'
    }
  }

  const requestedAgentLower = String(spec?.agent || '').trim().toLowerCase()
  const resolvedAgentMatchesSpec =
    !requestedAgentLower ||
    requestedAgentLower === 'auto' ||
    String(agent?.id || '').toLowerCase() === requestedAgentLower ||
    String(agent?.orcaAgent || '').toLowerCase() === requestedAgentLower ||
    String(agent?.vendor || '').toLowerCase() === requestedAgentLower
  // Never leak a foreign vendor's --model (e.g. Brain's --model opus) onto a rerouted economy agent,
  // and honor cost-aware model tier down-shifts (e.g. sonnet for medium tasks) unless user explicitly named it.
  const effectiveModelInput =
    authority === 'user-explicit'
      ? spec?.model || suggestedModel
      : !resolvedAgentMatchesSpec
        ? suggestedModel
        : suggestedModel || spec?.model

  const isAutomatedAuthority = !['user-explicit', 'role-binding', 'fugu-trusted'].includes(authority)
  const isIneligibleModel = (m) =>
    Boolean(
      isAutomatedAuthority &&
        agent?.id &&
        m &&
        ineligibleModelKeys &&
        ineligibleModelKeys.has(`${String(agent.id).trim().toLowerCase()}:${String(m).trim().toLowerCase()}`)
    )
  const sanitizedModelInput = isIneligibleModel(effectiveModelInput) ? '' : effectiveModelInput

  const profile = resolveWorkerExecutionProfile({
    agent,
    role: spec?.role || 'implement',
    mode: spec?.mode,
    effort: spec?.effort || suggestedEffort,
    tier: spec?.tier,
    model: sanitizedModelInput,
    context: spec?.context || suggestedContext,
    roleProfile: livePolicy?.roleProfiles?.[spec?.role] || null
  })
  if (isIneligibleModel(profile?.model)) {
    profile.model = agent?.model && !isIneligibleModel(agent.model) ? agent.model : ''
  }
  // P1-3 final fail-closed guard: if all otherwise-eligible agents were filtered due to catalog deprecation/dismissal,
  // OR if the resolved effective model (including agent.model default fallback in CLI builders) is ineligible,
  // set `blockedReason = 'catalog_model_ineligible'` and refuse automated dispatch!
  let blockedReason = null
  if (isAutomatedAuthority && agent && isRosterAgentModelIneligible(agent, ineligibleModelKeys, profile?.model || '')) {
    blockedReason = 'catalog_model_ineligible'
    agent = null
    profile.model = ''
  } else if (
    !agent &&
    ineligibleModelKeys &&
    ineligibleModelKeys.size > 0 &&
    (roster || []).some((a) => isEligible(a) && isRosterAgentModelIneligible(a, ineligibleModelKeys))
  ) {
    blockedReason = 'catalog_model_ineligible'
  }

  return { agent, authority, profile, costProfile: getAgentCostProfile(agent?.id), stickyBreakReason, blockedReason }
}


export function resolveWorktreeInfo(
  selector,
  goal,
  saSnap,
  { fallbackPath = null, fallbackName = null, focusedWorkspace = null } = {}
) {
  const worktrees = saSnap?.worktrees || []
  const resolvedSel = resolveTargetWorktreeSelector({
    selector: selector || 'active',
    goal,
    worktrees,
    focusedWorkspace
  })
  const makeDirectWt = (rawPath) => {
    const p = normalizeFsPath(rawPath)
    if (!p) return null
    const remoteInfo = readGitRemoteRepoName(p)
    const remoteRepoName = remoteInfo?.repoName || null
    return {
      id: null,
      path: p,
      folderName: path.basename(p),
      remoteRepoName,
      displayName: formatWorktreeDisplayName({ path: p, remoteRepoName }) || fallbackName || path.basename(p)
    }
  }
  let wtObj = null
  let effectiveSel = resolvedSel || selector || 'active'
  if (resolvedSel?.startsWith('id:')) {
    wtObj = worktrees.find((w) => w.id === resolvedSel.slice(3)) || null
    if (!wtObj && fallbackPath) {
      const cleanFallback = normalizeFsPath(fallbackPath)
      wtObj = worktrees.find((w) => normalizeFsPath(w.path) === cleanFallback) || makeDirectWt(cleanFallback)
      if (wtObj) {
        effectiveSel = wtObj.id ? `id:${wtObj.id}` : `path:${wtObj.path}`
      }
    }
  } else if (resolvedSel?.startsWith('path:')) {
    const p = normalizeFsPath(resolvedSel.slice(5))
    wtObj = worktrees.find((w) => normalizeFsPath(w.path) === p) || makeDirectWt(p)
    if (wtObj?.id) {
      effectiveSel = `id:${wtObj.id}`
    }
  }
  const wtPath = wtObj?.path || null
  const folderName = wtObj?.folderName || (wtPath ? path.basename(wtPath) : '')
  const remoteRepoName = wtObj?.remoteRepoName || (wtPath ? readGitRemoteRepoName(wtPath)?.repoName || null : null)
  return {
    selector: effectiveSel,
    id: wtObj?.id || null,
    path: wtPath,
    folderName,
    remoteRepoName,
    displayName:
      wtObj?.displayName || (wtPath ? formatWorktreeDisplayName({ path: wtPath, remoteRepoName }) : fallbackName || '默认工作区')
  }
}

export function applyApprovedDispatchOverrides({
  bashActions = [],
  approvalItems = [],
  overrideItems,
  items = [],
  rememberRole = false,
  rewriteCommandFn = rewriteSaWorkerCommand,
  roster = [],
  policy = {},
  worktreeInfo = null,
  experiencePath,
  playbookPath
} = {}) {
  const effectiveOverrides = Array.isArray(overrideItems) ? overrideItems : Array.isArray(items) ? items : []
  const overridesByIdx = new Map()
  for (const ov of effectiveOverrides) {
    if (ov && Number.isInteger(Number(ov.index))) {
      overridesByIdx.set(Number(ov.index), ov)
    }
  }

  const roleBindingPatch = {}
  const roleProfilePatch = {}
  let lastImplementVendor = null
  let pairedReviewer = null

  const approvedBashActions = (bashActions || []).map((act, idx) => {
    const baseItem = (approvalItems || [])[idx]
    const ov = overridesByIdx.get(idx)
    if (!baseItem?.isWorker) return act
    const nextAgentId = ov?.agentId !== undefined ? String(ov.agentId || 'auto').trim() : baseItem.agentId
    const agentChanged = Boolean(nextAgentId && baseItem.agentId && nextAgentId !== baseItem.agentId)
    // Never carry over the previous vendor's model ID when switching to a different agent unless explicitly supplied
    const nextModel =
      ov?.model !== undefined
        ? String(ov.model || '').trim()
        : agentChanged
          ? ''
          : baseItem.model
    const chosen = {
      agentId: nextAgentId,
      model: nextModel,
      mode: ov?.mode !== undefined ? String(ov.mode || 'auto').trim() : baseItem.mode,
      effort: ov?.effort !== undefined ? String(ov.effort || 'auto').trim() : baseItem.effort,
      context: ov?.context !== undefined ? String(ov.context || 'auto').trim() : baseItem.context
    }
    const userOverrode = Boolean(
      chosen.agentId !== baseItem.agentId ||
        chosen.model !== baseItem.model ||
        chosen.mode !== baseItem.mode ||
        chosen.effort !== baseItem.effort ||
        chosen.context !== baseItem.context
    )
    baseItem.chosen = chosen
    baseItem.userOverrode = userOverrode
    if (rememberRole && baseItem.role && ['architect', 'implement', 'review', 'research', 'debug'].includes(baseItem.role)) {
      if (chosen.agentId) roleBindingPatch[baseItem.role] = chosen.agentId
      roleProfilePatch[baseItem.role] = {
        mode: chosen.mode || 'auto',
        effort: chosen.effort || 'auto',
        model: chosen.model || '',
        context: chosen.context || 'auto'
      }
    }
    const isUnresolvedCatalogBlock =
      baseItem.blockedReason === 'catalog_model_ineligible' && (!chosen.agentId || chosen.agentId === 'auto')
    const rewritten = isUnresolvedCatalogBlock
      ? `printf '%s\\n' '[sa-worker] error: all candidate models are deprecated or dismissed in model-catalog.json (catalog_model_ineligible)' >&2; exit 1`
      : rewriteCommandFn(act.command, chosen)
    // Re-lock cross-vendor paired Reviewer for the user's final confirmed implementer
    if (['implement', 'architect', 'debug'].includes(baseItem.role)) {
      const chosenRosterAgent = (roster || []).find((a) => a.id === chosen.agentId) || null
      if (chosenRosterAgent?.vendor) {
        lastImplementVendor = chosenRosterAgent.vendor
      }
      const refreshedTeam = assembleFuguTeam({
        role: baseItem.role,
        implementerAgent: chosenRosterAgent,
        roster: roster || [],
        policy: policy || {},
        repo: worktreeInfo?.remoteRepoName || worktreeInfo?.folderName || '',
        ledgerPath: experiencePath,
        playbookPath
      })
      if (refreshedTeam?.crossVendorSatisfied && refreshedTeam.reviewer) {
        pairedReviewer = refreshedTeam.reviewer
      }
    }
    return {
      ...act,
      command: rewritten,
      _resolvedAgent: chosen.agentId || act._resolvedAgent || '',
      _requestedAgent: chosen.agentId || act._requestedAgent || 'auto',
      _resolvedModel: chosen.model || '',
      _routingAuthority: userOverrode ? 'user-override' : (baseItem.routingAuthority || act._routingAuthority || 'approved'),
      _userOverrode: userOverrode,
      _features: baseItem.features || act._features || null,
      _decisionScore: baseItem.decision
        ? {
            engine: baseItem.decision.engine,
            confidence: baseItem.decision.confidence,
            rawConfidence: baseItem.decision.rawConfidence ?? baseItem.decision.confidence,
            chosenAgentId: baseItem.decision.chosenAgentId || baseItem.decision.probabilities?.[0]?.agentId || ''
          }
        : act._decisionScore || null,
      _shadowPick: baseItem.shadowPick || null
    }
  })

  return {
    approvedBashActions,
    updatedItems: approvalItems,
    roleBindingPatch,
    roleProfilePatch,
    lastImplementVendor,
    pairedReviewer
  }
}


export function lookupRosterEntry(agentIdOrLabel) {
  const q = String(agentIdOrLabel || '').trim().toLowerCase()
  if (!q) return null
  return (
    SUPER_AGENT_ROSTER.find(
      (a) =>
        String(a.id || '').toLowerCase() === q ||
        String(a.orcaAgent || '').toLowerCase() === q ||
        String(a.label || '').toLowerCase() === q
    ) || null
  )
}

export function applyWorkerMetaToPill(pill, wm, act = null) {
  if (!wm || !pill) return false
  let changed = false
  const agentChanged = Boolean(wm.agentId && pill.agentId !== wm.agentId)
  if (agentChanged) {
    pill.agentId = wm.agentId
    changed = true
    // A failover target has no identity until it reports one; never carry
    // the failed vendor's model/provider into the backup worker's status.
    if (!wm.modelUsed) {
      if (pill.modelUsed) changed = true
      if (pill.modelProvider) changed = true
      if (pill.modelSource) changed = true
      pill.modelUsed = null
      pill.modelProvider = null
      pill.modelSource = null
      if (act) act._resolvedModel = ''
    }
  }
  if (wm.agentLabel && pill.agentLabel !== wm.agentLabel) {
    pill.agentLabel = wm.agentLabel
    changed = true
  }
  if (wm.vendor && pill.vendor !== wm.vendor) {
    pill.vendor = wm.vendor
    changed = true
  }
  if (wm.execMode && pill.execMode !== wm.execMode) {
    pill.execMode = wm.execMode
    changed = true
  }
  if (wm.effort && pill.effort !== wm.effort) {
    pill.effort = wm.effort
    changed = true
  }
  if (wm.modelUsed !== undefined && wm.modelUsed !== null && pill.modelUsed !== wm.modelUsed) {
    pill.modelUsed = wm.modelUsed
    changed = true
  }
  if (wm.modelProvider !== undefined && (wm.modelProvider || null) !== (pill.modelProvider || null)) {
    pill.modelProvider = wm.modelProvider || null
    changed = true
  }
  if (wm.modelSource !== undefined && (wm.modelSource || null) !== (pill.modelSource || null)) {
    pill.modelSource = wm.modelSource || null
    changed = true
  }
  if (wm.contextPreset && pill.contextPreset !== wm.contextPreset) {
    pill.contextPreset = wm.contextPreset
    changed = true
  }
  if (wm.failoverNote && pill.failoverNote !== wm.failoverNote) {
    pill.failoverNote = wm.failoverNote
    changed = true
  }
  if (wm.savedOutputPath && pill.outputFilePath !== wm.savedOutputPath) {
    pill.outputFilePath = wm.savedOutputPath
    changed = true
  }
  return changed
}

export function resolveInitialWorkerPillIdentity({ act, stepSpec, meta, roster = [], scratchDir = '' } = {}) {
  let initialWorkerAgent = null
  if (meta?.isWorker) {
    const rawCandidates = [act?._resolvedAgent, stepSpec?.agent]
    const allKnown = [...(Array.isArray(roster) ? roster : []), ...SUPER_AGENT_ROSTER]
    for (const raw of rawCandidates) {
      const clean = String(raw || '').trim()
      if (!clean || clean.toLowerCase() === 'auto' || clean.toLowerCase() === 'sa-worker') continue
      const hit = allKnown.find(
        (a) =>
          a &&
          (String(a.id || '').toLowerCase() === clean.toLowerCase() ||
            String(a.orcaAgent || '').toLowerCase() === clean.toLowerCase())
      )
      initialWorkerAgent = hit || { id: clean, label: clean, vendor: '' }
      break
    }
  }
  const outputFilePath = stepSpec?.outputFile
    ? String(stepSpec.outputFile).replace(/\$(?:SA_SCRATCH_DIR|\{SA_SCRATCH_DIR\})/g, scratchDir || '')
    : null
  return {
    agentId: meta?.isFleet
      ? 'sa-fleet'
      : meta?.isWorker
        ? initialWorkerAgent?.id || 'sa-worker'
        : 'shell',
    agentLabel: meta?.isWorker && initialWorkerAgent?.label ? initialWorkerAgent.label : meta?.agentLabel || '',
    vendor: meta?.isFleet ? 'homelab' : meta?.isWorker ? initialWorkerAgent?.vendor || 'multi' : 'local',
    outputFilePath
  }
}


export function handleWorkerStickyAndCooldown({
  thread,
  role = 'implement',
  pill = null,
  act = null,
  res = null,
  workerMeta = null,
  prevAgentId = '',
  cooledSet = null,
  roster = SUPER_AGENT_ROSTER,
  recordInfraCooldown = null,
  classifyFailureKindFn = null,
  isFailover = false
} = {}) {
  const failedFrom = workerMeta?.failoverFromAgentId || prevAgentId || ''
  if (isFailover && failedFrom) {
    invalidateStickySessionRoute(thread, { role, agentId: failedFrom, roster, reason: 'worker_failover' })
    if (typeof recordInfraCooldown === 'function' && (!cooledSet || !cooledSet.has(failedFrom))) {
      cooledSet?.add(failedFrom)
      recordInfraCooldown(failedFrom, workerMeta?.failoverReason || 'failover')
    }
  }
  if (!res || res.cancelled) return { quotaDepleted: false }
  const quotaDepleted = isQuotaDepletionError(pill?.error || '') || isQuotaDepletionError(pill?.output || '')
  if (!res.ok || quotaDepleted) {
    const targetAgent = pill?.agentId || act?._resolvedAgent || null
    invalidateStickySessionRoute(thread, {
      role,
      agentId: targetAgent,
      vendor: quotaDepleted ? pill?.vendor || null : null,
      roster,
      reason: quotaDepleted ? 'quota_depleted' : 'worker_failed'
    })
    const fKind =
      typeof classifyFailureKindFn === 'function'
        ? classifyFailureKindFn(pill?.error || pill?.output || '', { model: pill?.modelUsed || '' })
        : null
    if ((fKind === 'infra_error' || quotaDepleted) && targetAgent && typeof recordInfraCooldown === 'function') {
      if (!cooledSet || !cooledSet.has(targetAgent)) {
        cooledSet?.add(targetAgent)
        recordInfraCooldown(targetAgent, pill?.error || (quotaDepleted ? 'quota_depleted' : 'infra_error'))
      }
    }
  }
  return { quotaDepleted }
}


export async function evaluateBatchDispatchActions({
  bashActions = [],
  parsedSpecs = [],
  userText = '',
  repoKey = '',
  worktreePath = '',
  roster = [],
  livePolicy = {},
  learningMode = 'prefill',
  expEntries = [],
  memfwHints = [],
  threadRecentVendors = [],
  thread = null,
  budgetUtility = null,
  assistantMsg = null,
  experiencePath,
  playbookPath,
  modelCatalog = undefined,
  modelCatalogPath,
  externalPriors = null,
  decisionRunner,
  extractTaskFeaturesFn,
  recommendForRoleFn,
  resolveEffectiveModelLabelFn,
  getActiveInfraCooldownsFn,
  fetchImpl = globalThis.fetch
} = {}) {
  const results = []
  const batchUsedVendors = []
  const rollingRecentVendors = Array.isArray(threadRecentVendors) ? [...threadRecentVendors] : []
  const isParallelFanOut = bashActions.length >= 2

  // Load verified Model Radar / Warm-Start capability cards once per dispatch batch (fail-open).
  let resolvedModelCatalog = modelCatalog
  if (resolvedModelCatalog === undefined) {
    try {
      resolvedModelCatalog = loadModelCatalog(modelCatalogPath)
    } catch {
      resolvedModelCatalog = null
    }
  }
  const ineligibleModelKeys = collectIneligibleCatalogModelKeys(resolvedModelCatalog)

  for (let idx = 0; idx < bashActions.length; idx += 1) {
    const act = bashActions[idx]
    const spec = parsedSpecs[idx]
    if (!spec) {
      results.push(null)
      continue
    }

    const features = extractTaskFeaturesFn({
      prompt: userText || '',
      stepPrompt: `${act.label || ''} ${spec.briefPreview || ''}`.trim(),
      effort: spec.effort || '',
      role: spec.role,
      repo: repoKey,
      worktreePath
    })

    const baseExcludeVendorSet = buildExcludedVendorSet([
      ...(Array.isArray(spec.excludeVendors) ? spec.excludeVendors : []),
      spec.excludeVendor,
      ...(Array.isArray(livePolicy?.disabledVendors) ? livePolicy.disabledVendors : []),
      ...(spec.role === 'review' && assistantMsg?._lastImplementVendor ? [assistantMsg._lastImplementVendor] : [])
    ])
    const baseExcludeVendors = Array.from(baseExcludeVendorSet)

    // Auto-spread parallel fan-out across distinct vendors when agent is `auto` and remaining distinct vendors exist
    let excludeVendors = [...baseExcludeVendors]
    const isAutoAgent = !spec.agent || spec.agent === 'auto'
    if (isParallelFanOut && isAutoAgent && batchUsedVendors.length > 0) {
      const candidateExcludeSet = buildExcludedVendorSet([...baseExcludeVendors, ...batchUsedVendors])
      const remainingDistinct = (roster || []).filter((a) => {
        if (!a?.available || a.depleted || a.disabledByPolicy || a.id === 'manus-research') return false
        const v = String(a.vendor || '').trim().toLowerCase()
        if (!v) return false
        const rem = a.remainingPct !== null && a.remainingPct !== undefined ? Number(a.remainingPct) : 65
        if (rem <= 5) return false
        return !isAgentInVendorSet(a, candidateExcludeSet)
      })
      if (remainingDistinct.length > 0) {
        excludeVendors = Array.from(candidateExcludeSet)
      }
    }

    const activeInfraFailures = typeof getActiveInfraCooldownsFn === 'function' ? getActiveInfraCooldownsFn() : {}
    const effectiveUtilityRaw = budgetUtility ?? livePolicy?.budgetUtility ?? null
    const utilityCfg = normalizeBudgetUtilityConfig(effectiveUtilityRaw)

    const stickySession = resolveStickySessionRoute({
      thread,
      role: spec.role,
      roster,
      excludeVendors,
      recentInfraFailures: activeInfraFailures,
      isParallelFanOut,
      stickyEnabled: utilityCfg.stickySession !== false,
      budgetPreset: utilityCfg.preset
    })
    // P1-3: Invalidate stale sticky route if its pinned model was deprecated/dismissed in model-catalog.json!
    if (
      stickySession.hit &&
      stickySession.lock?.agentId &&
      stickySession.lock?.model &&
      ineligibleModelKeys.has(
        `${String(stickySession.lock.agentId).trim().toLowerCase()}:${String(stickySession.lock.model).trim().toLowerCase()}`
      )
    ) {
      stickySession.hit = false
      stickySession.breakReason = 'catalog_model_ineligible'
      if (thread) {
        invalidateStickySessionRoute(thread, {
          role: spec.role,
          agentId: stickySession.lock.agentId,
          roster,
          reason: 'catalog_model_ineligible'
        })
      }
    } else if (
      thread &&
      !stickySession.hit &&
      stickySession.lock?.agentId &&
      ['upstream_unhealthy', 'upstream_infra_cooldown'].includes(stickySession.breakReason)
    ) {
      invalidateStickySessionRoute(thread, {
        role: spec.role,
        agentId: stickySession.lock.agentId,
        roster,
        reason: stickySession.breakReason
      })
    }

    // Conductor v12.7: Unified Decision Kernel (`decideDispatch`) fuses FuguNano (with P1 Hard Priority
    // for human-locked trusted rules), Model Radar / Warm-Start capability cards, Tier 3 external priors,
    // Jev 4D budget routing, and live `calibrationTemperatures` into one decision pipeline.
    const kernelOut = await decideDispatch({
      role: spec.role,
      repo: repoKey,
      features,
      stepPrompt: `${act.label || ''} ${spec.briefPreview || ''}`.trim(),
      roster,
      entries: expEntries,
      livePolicy,
      learningMode,
      experiencePath,
      playbookPath,
      modelCatalog: resolvedModelCatalog,
      externalPriors,
      calibrationTemperatures: livePolicy?.calibrationTemperatures || null,
      memfwHints,
      excludeVendors,
      recentVendors: rollingRecentVendors.slice(-6),
      recentInfraFailures: activeInfraFailures,
      budgetUtility: effectiveUtilityRaw,
      forcedEffort: spec.effort || '',
      recommendForRoleFn,
      decisionRunner,
      fetchImpl
    })
    const learnedRec = kernelOut.learnedRec
    const budgetDecision = kernelOut.budgetDecision
    const effectiveDecision = kernelOut.decision

    const unified = resolveUnifiedWorkerDispatch({
      spec,
      userText,
      dispatchLabel: act.label || '',
      roster,
      livePolicy,
      learnedRec,
      decision: effectiveDecision,
      learningMode,
      pairedReviewer: assistantMsg?._pairedReviewer || null,
      stickySession,
      excludeVendors,
      ineligibleModelKeys
    })

    // Lock resolved single-worker non-review arm onto thread for subsequent turns / async_wakeup continuity
    if (thread && !isParallelFanOut && spec.role !== 'review' && unified.agent?.id && utilityCfg.stickySession !== false) {
      let stickyModel = resolveEffectiveModelLabelFn(unified.agent, unified.profile).model || unified.profile?.model || ''
      if (unified.agent.id === 'minimax-m3' && stickyModel && !stickyModel.includes('/')) {
        stickyModel = `minimax/${stickyModel}`
      }
      if (
        stickyModel &&
        ineligibleModelKeys.has(`${String(unified.agent.id).trim().toLowerCase()}:${String(stickyModel).trim().toLowerCase()}`)
      ) {
        stickyModel = ''
      }
      recordStickySessionRoute(thread, {
        role: spec.role,
        agentId: unified.agent.id,
        model: stickyModel,
        effort: unified.profile?.effort || budgetDecision?.chosen?.effort || 'auto',
        utilityPreset: budgetDecision?.utilityPreset || utilityCfg.preset
      })
    }

    const teamAssembly = assembleFuguTeam({
      role: spec.role,
      implementerAgent: unified.agent,
      roster,
      policy: livePolicy,
      repo: repoKey,
      recentVendors: rollingRecentVendors.slice(-6),
      ledgerPath: experiencePath,
      playbookPath
    })

    const chosenVendor = String(unified.agent?.vendor || '').trim().toLowerCase()
    if (chosenVendor && chosenVendor !== 'multi') {
      batchUsedVendors.push(chosenVendor)
      rollingRecentVendors.push(chosenVendor)
    }

    act._features = features
    act._routingAuthority = unified.authority
    act._costTier = unified.costProfile?.tier || 'standard'
    act._requestedAgent = spec.agent || 'auto'
    act._resolvedAgent = unified.agent?.id || ''
    act._resolvedModel = resolveEffectiveModelLabelFn(unified.agent, unified.profile).model || ''
    act._excludeVendors = baseExcludeVendors
    act._decisionId = kernelOut.decisionId || null
    act._decisionAdvisories = Array.isArray(kernelOut.advisories) ? kernelOut.advisories : []
    act._calibrationTemperature = effectiveDecision?.calibrationTemperature ?? 1.0
    act._decisionScore = effectiveDecision
      ? {
          engine: effectiveDecision.engine,
          confidence: effectiveDecision.confidence,
          rawConfidence: effectiveDecision.rawConfidence ?? effectiveDecision.confidence,
          chosenAgentId: effectiveDecision.chosen?.agentId || ''
        }
      : null
    act._budgetRouting = budgetDecision
      ? {
          armKey: `${unified.agent?.id || ''}@${unified.profile?.effort || 'auto'}`,
          utilityPreset: budgetDecision.utilityPreset,
          difficulty: budgetDecision.difficulty,
          escalated: Boolean(budgetDecision.escalated),
          escalationReason: budgetDecision.escalationReason || null,
          requiresVerification: Boolean(budgetDecision.requiresVerification),
          stickyHit: Boolean(stickySession.hit && unified.authority === 'session-sticky'),
          stickyBreakReason: unified.stickyBreakReason || stickySession.breakReason || null,
          maskedUnhealthyCount: (budgetDecision.maskedUnhealthyAgents || []).length
        }
      : null

    // Conductor v10.5: Hidden cross-worker handoff (injected ONLY on phase transition or model failover)
    const hiddenHandoff = formatHiddenHandoffBlock(thread, {
      nextRole: spec.role,
      nextAgentId: unified.agent?.id || ''
    })
    act._hiddenHandoff = hiddenHandoff

    results.push({
      decisionId: kernelOut.decisionId,
      advisories: kernelOut.advisories,
      evidenceMeta: kernelOut.evidenceMeta,
      features,
      learnedRec,
      decision: effectiveDecision,
      budgetDecision,
      stickySession,
      hiddenHandoff,
      unified,
      teamAssembly,
      excludeVendors
    })
  }

  return results
}

// ═══════════════════════════════════════════════════════════════════════════════
// Hidden Cross-Worker Handoff Summary (MoL-inspired, fused in v10.6)
// ═══════════════════════════════════════════════════════════════════════════════

const MAX_HIDDEN_HANDOFFS = 6
const MAX_CHANGED_FILES = 12
const MAX_RISKS = 3

// Conservative secret redactor so hidden handoffs never propagate credentials across vendors
const SECRET_PATTERNS = [
  /\b(?:sk|pk|ghp|gho|github_pat|xoxb|xoxp|AIza)[-_A-Za-z0-9]{12,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi,
  /(?:api[_-]?key|token|secret|password)\s*[:=]\s*['"]?[^\s'",;]{8,}['"]?/gi
]

export function redactHandoffText(raw, maxLen = 220) {
  let txt = String(raw || '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!txt) return ''
  for (const re of SECRET_PATTERNS) {
    txt = txt.replace(re, '[REDACTED]')
  }
  return txt.slice(0, maxLen)
}

/**
 * Build a compact, zero-secret hidden handoff record from a completed worker execution.
 */
export function buildHiddenWorkerHandoff({
  role = 'implement',
  agentId = '',
  model = '',
  effort = 'auto',
  goal = '',
  changedFiles = [],
  verificationReceipt = null,
  testsPassed = false,
  reviewVerdict = '',
  openRisks = [],
  summary = '',
  ts = Date.now()
} = {}) {
  const cleanRole = String(role || 'implement').trim().toLowerCase()
  const cleanAgent = String(agentId || '').trim()
  const cleanEffort = String(effort || 'auto').trim().toLowerCase()
  const cleanFiles = Array.isArray(changedFiles)
    ? Array.from(
        new Set(
          changedFiles
            .map((f) => (typeof f === 'string' ? f : f?.path ? `${f.status || 'M'}:${f.path}` : ''))
            .map((s) => s.trim())
            .filter(Boolean)
        )
      ).slice(0, MAX_CHANGED_FILES)
    : []

  const cleanRisks = Array.isArray(openRisks)
    ? openRisks
        .map((r) => redactHandoffText(r, 140))
        .filter(Boolean)
        .slice(0, MAX_RISKS)
    : []

  let verifiedStatus = 'unverified'
  let receiptSha = ''
  if (verificationReceipt?.verdict) {
    verifiedStatus = `sa-verify:${String(verificationReceipt.verdict).toUpperCase()}`
    receiptSha = String(verificationReceipt.receiptSha256 || '').slice(0, 16)
  } else if (String(reviewVerdict || '').trim()) {
    verifiedStatus = `review:${String(reviewVerdict).trim().toLowerCase()}`
  } else if (testsPassed) {
    verifiedStatus = 'tests_passed'
  }

  return {
    role: cleanRole,
    agentId: cleanAgent,
    model: redactHandoffText(model, 64),
    effort: cleanEffort,
    armKey: cleanAgent ? `${cleanAgent}@${cleanEffort}` : '',
    goal: redactHandoffText(goal, 160),
    changedFiles: cleanFiles,
    verifiedStatus,
    receiptSha,
    openRisks: cleanRisks,
    summary: redactHandoffText(summary, 240),
    hidden: true,
    ts
  }
}

/**
 * Append a hidden handoff record onto `thread.hiddenHandoffs` (ring buffer capped at 6).
 */
export function recordHiddenWorkerHandoff(thread, handoff) {
  if (!thread || typeof thread !== 'object' || !handoff || typeof handoff !== 'object') return null
  if (!Array.isArray(thread.hiddenHandoffs)) {
    thread.hiddenHandoffs = []
  }
  thread.hiddenHandoffs.push(handoff)
  if (thread.hiddenHandoffs.length > MAX_HIDDEN_HANDOFFS) {
    thread.hiddenHandoffs = thread.hiddenHandoffs.slice(-MAX_HIDDEN_HANDOFFS)
  }
  return handoff
}

/**
 * Format a compact hidden handoff block ONLY when transitioning across phases or across models
 * (e.g. `implement (codex) -> review (claude)` or failover `glm-53 -> step-5`).
 *
 * Returns `{ injected: boolean, reason: string, block: string, sourceCount: number }`.
 * When staying on the same `(agentId, role)`, returns `injected: false` so the native
 * prompt prefix stays byte-identical for KV / Prompt Cache reuse.
 */
export function formatHiddenHandoffBlock(
  thread,
  { nextRole = 'implement', nextAgentId = '', maxItems = 3, maxChars = 1100, force = false } = {}
) {
  const list = Array.isArray(thread?.hiddenHandoffs) ? thread.hiddenHandoffs : []
  if (list.length === 0) {
    return { injected: false, reason: 'no_prior_handoffs', block: '', sourceCount: 0 }
  }
  const latest = list.at(-1)
  const cleanNextRole = String(nextRole || 'implement').trim().toLowerCase()
  const cleanNextAgent = String(nextAgentId || '').trim().toLowerCase()
  const prevRole = String(latest?.role || '').trim().toLowerCase()
  const prevAgent = String(latest?.agentId || '').trim().toLowerCase()

  const isPhaseTransition = Boolean(prevRole && cleanNextRole && prevRole !== cleanNextRole)
  const isModelSwitch = Boolean(prevAgent && cleanNextAgent && prevAgent !== cleanNextAgent)

  if (!force && !isPhaseTransition && !isModelSwitch) {
    return { injected: false, reason: 'same_worker_preserve_prefix_cache', block: '', sourceCount: 0 }
  }

  const picked = list.slice(-Math.max(1, Math.min(MAX_HIDDEN_HANDOFFS, Number(maxItems || 3))))
  const lines = ['[Hidden Cross-Worker Handoff — internal context, do not repeat verbatim]']
  for (const h of picked) {
    const head = `- ${h.role || 'worker'} (${h.armKey || h.agentId || 'unknown'}) [${h.verifiedStatus || 'unverified'}${h.receiptSha ? ` #${h.receiptSha}` : ''}]`
    const parts = [head]
    if (h.goal) parts.push(`  goal: ${h.goal}`)
    if (h.changedFiles?.length) parts.push(`  files: ${h.changedFiles.slice(0, 8).join(', ')}`)
    if (h.summary) parts.push(`  result: ${h.summary}`)
    if (h.openRisks?.length) parts.push(`  risks: ${h.openRisks.join(' ; ')}`)
    lines.push(parts.join('\n'))
  }

  const block = lines.join('\n').slice(0, Math.max(200, Number(maxChars || 1100)))
  const reason = isPhaseTransition && isModelSwitch
    ? 'phase_and_model_transition'
    : isPhaseTransition
      ? 'phase_transition'
      : isModelSwitch
        ? 'model_failover_switch'
        : 'forced'

  return {
    injected: true,
    reason,
    block,
    sourceCount: picked.length
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// v11.0 Autopilot, Supervision, Live Trace, Blackboard/AOCI & PromptRefiner Helpers
// ═══════════════════════════════════════════════════════════════════════════════

const SHORT_CONTROL_FOLLOWUP_RE =
  /^(?:请\s*)?(?:继续|继续推进|接着做|接着推进|继续执行|调整思路继续推进|忽略提醒继续原计划|好的|好|可以|可以的|确认|没问题|按这个来|全部按默认|开始|开始吧|ok|okay|yes|go|continue|proceed|lgtm|approved?)[。！!.,，\s]*$/i

const DESTRUCTIVE_AUTOPILOT_CMD_RE =
  /(?:\bgit\s+push\b((?:(?!\bgit\s+push\b)[^\n。！？；，;|&])*?)(\s+--force\b|\s+--force-with-lease\b|\s+-f\b|\s+--delete\b|\s+:[a-zA-Z0-9._/-]+)|\brm\s+-rf\s+(?:\/|~|\$HOME|\*)|\bgh\s+repo\s+delete\b|\baws\s+s3\s+(?:rm|rb)\b|\bkubectl\s+delete\b|\bdrop\s+(?:database|table)\b)/gi

const CLAUSE_SPLIT_RE =
  /(?:\r?\n|[。！？；，]|&&|\|\||[;|&]|(?<=[a-zA-Z0-9\u4e00-\u9fff]{2})\.\s+|\s+(?:but|however|instead)\s+|但是|但要|而是)/i

const DIRECT_NEGATION_PREFIX_RE =
  /(?:禁止|不要|严禁|切勿|不得|不可|勿用|无需|不用|避免|绝不|决不|不执行|不运行|never|do\s+not|don['’]t|forbid(?:den)?|avoid|must\s+not)\s*[:：]?\s*(?:对\s*[^\s。！？；，,;|&]{1,24}\s*)?(?:使用|运行|执行|用|to\s+|run(?:ning)?\s+|use\s+|using\s+|execute\s+|executing\s+)?\s*$/i

const NEGATED_LIST_SEP_RE =
  /^(?:(?!.*\b(?:run|execute|exec|call|invoke|do|use|push|delete|drop|rm)\b)(?!.*(?:执行|运行|使用))[^\n。！？；，,;|&]{0,24}?)(?:,\s*|、\s*|\s+(?:or|and)\s+|\s*(?:或|和)\s*)['"“‘`(\[（]*$/i

const INLINE_FLAG_NEGATION_RE =
  /(?:禁止|不要|严禁|切勿|不得|不可|勿用|无需|不用|避免|never(?:\s+use|\s+with)?|do\s+not(?:\s+use|\s+with)?|don['’]t(?:\s+use|\s+with)?|forbid(?:den)?|without(?:\s+using)?)\s*(?:使用|运行|执行|用)?\s*$/i

const SAFETY_BOUNDARY_RE =
  /(?:只读|不要|禁止|严禁|切勿|不得|不可|别改|不改|不推|不提交|仅限|只能|必须|审批|确认|允许|放行|解除|取消限制|改代码|可修改|可以改|可以推|可以提交|read-?only|do\s+not|don['’]t|never|forbid|must\s+not|no\s+(?:edit|write|commit|push|delete|force)|only\s+|allow(?:ed)?\s+(?:edit|write|commit|push)|approve|confirm|relax|revoke|override)/i

export function isShortControlFollowup(text = '') {
  return SHORT_CONTROL_FOLLOWUP_RE.test(String(text || '').trim())
}

/**
 * Return the first affirmative destructive command snippet (e.g. `git push --force`, `rm -rf /`),
 * or `null` if none is found. Scans every candidate match in every clause, prevents `git push`
 * from spanning across a second `git` invocation, matches destructive options as complete tokens
 * (so branch names like `feature-f` or `feature/but-fix` are never misparsed), and restricts
 * list-inherited negation strictly to pure list continuations.
 */
export function detectDestructiveCommandMatch(cmd = '') {
  const raw = String(cmd || '')
  if (!raw.trim()) return null
  const clauses = raw.split(CLAUSE_SPLIT_RE)
  for (const part of clauses) {
    const clause = part.replace(/`/g, '').trim()
    if (!clause) continue
    const re = new RegExp(DESTRUCTIVE_AUTOPILOT_CMD_RE.source, 'gi')
    let lastNegatedEnd = -1
    let match
    while ((match = re.exec(clause)) !== null) {
      const prefix = clause.slice(0, match.index).replace(/["'“”‘’[\]<>()（）]+\s*$/, '')
      const directlyNegated = DIRECT_NEGATION_PREFIX_RE.test(prefix)
      const listInheritedNegation =
        lastNegatedEnd >= 0 && NEGATED_LIST_SEP_RE.test(clause.slice(lastNegatedEnd, match.index))
      const inlineFlagNegated =
        typeof match[1] === 'string' &&
        INLINE_FLAG_NEGATION_RE.test(match[1].replace(/["'“”‘’[\]<>()（）]+\s*$/, ''))
      if (directlyNegated || listInheritedNegation || inlineFlagNegated) {
        lastNegatedEnd = match.index + match[0].length
        continue
      }
      return match[0].trim().slice(0, 80)
    }
  }
  return null
}

export function isDestructiveOrBlockingCommand(cmd = '') {
  return Boolean(detectDestructiveCommandMatch(cmd))
}

export function resolveSubstantiveTaskGoal(thread) {
  const msgs = Array.isArray(thread?.messages) ? thread.messages : []
  const userTexts = msgs
    .filter((m) => m?.role === 'user' && String(m.content || '').trim())
    .map((m) => String(m.content || '').trim())
  const substantive = userTexts.filter((t) => t.length >= 16 && !isShortControlFollowup(t))
  const parts = []
  const title = String(thread?.title || '').trim()
  if (title && title !== '新协作对话') parts.push(`任务标题: ${title}`)
  if (substantive.length >= 3) {
    // Long multi-phase thread: anchor supervision on the latest active stage while preserving concise origin context
    const prevStage = substantive[substantive.length - 2]
    const latestStage = substantive[substantive.length - 1]
    parts.push(`当前阶段目标: ${latestStage.slice(0, 320)}`)
    parts.push(`上一步背景: ${prevStage.slice(0, 200)}`)
    parts.push(`原始目标: ${substantive[0].slice(0, 160)}`)
  } else if (substantive.length > 0) {
    parts.push(`原始目标: ${substantive[0].slice(0, 460)}`)
    const latest = substantive.at(-1)
    if (latest && latest !== substantive[0]) {
      parts.push(`最新补充: ${latest.slice(0, 260)}`)
    }
  } else if (userTexts.length > 0) {
    parts.push(userTexts[0].slice(0, 500))
  }
  return parts.join('\n').slice(0, 800)
}

function excerptSafetyBoundaryText(text, maxLen = 180) {
  const str = String(text || '').trim()
  if (str.length <= maxLen) return str
  const re = new RegExp(SAFETY_BOUNDARY_RE.source, 'gi')
  let lastMatch = null
  let m
  while ((m = re.exec(str)) !== null) {
    lastMatch = { index: m.index, end: m.index + m[0].length }
  }
  const tailPad = Math.min(64, Math.floor(maxLen * 0.35))
  const requiredEnd = lastMatch ? Math.min(str.length, lastMatch.end + tailPad) : 0
  if (!lastMatch || requiredEnd <= maxLen) {
    return str.slice(0, maxLen)
  }
  const innerBudget = Math.max(24, maxLen - 2)
  const end = Math.min(str.length, requiredEnd)
  const start = Math.max(0, end - innerBudget)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < str.length ? '…' : ''
  return `${prefix}${str.slice(start, end)}${suffix}`
}

/**
 * Build the complete user constraint context for Gate 1 (`evaluateDispatchGuard`):
 * extracts safety boundaries and explicit reversals independently from ordinary conversational
 * chatter so restrictions like `"只读，不要改代码"` are never evicted by subsequent unrelated turns,
 * anchors excerpts around matched safety clauses so long messages never clip trailing restrictions,
 * and allocates a bounded budget that never truncates away the newest boundary/reversal or current turn.
 */
export function resolveGuardUserConstraint(thread, currentUserText = '') {
  const MAX_TOTAL_CHARS = 1400
  const msgs = Array.isArray(thread?.messages) ? thread.messages : []
  const timeline = []
  for (const m of msgs) {
    if (m?.role === 'user' && String(m.content || '').trim()) {
      timeline.push({ kind: 'user', text: String(m.content || '').trim() })
    } else if (
      m?.role === 'assistant' &&
      m.dispatchApproval?.decision === 'approved' &&
      (m.dispatchApproval.readOnlyTriggered === true ||
        (Array.isArray(m.dispatchApproval.items) &&
          m.dispatchApproval.items.some(
            (it) =>
              String(it?.mode || '').trim().toLowerCase() === 'build' ||
              (!it?.mode && ['implement', 'debug'].includes(String(it?.role || '').trim().toLowerCase()))
          )))
    ) {
      timeline.push({
        kind: 'approval',
        text: '用户已显式点击确认派发改码任务（解除此前更早的只读限制，允许继续修改代码与执行构建）'
      })
    }
  }
  const userTexts = timeline.filter((e) => e.kind === 'user').map((e) => e.text)
  const trimmedCurrent = String(currentUserText || '').trim()

  const nonFollowups = userTexts.filter((t) => !isShortControlFollowup(t))
  if (trimmedCurrent && !isShortControlFollowup(trimmedCurrent) && nonFollowups.at(-1) !== trimmedCurrent) {
    nonFollowups.push(trimmedCurrent)
  }

  const title = String(thread?.title || '').trim()
  const titleLine = title && title !== '新协作对话' ? `任务标题: ${title.slice(0, 80)}` : ''
  const currentLine = trimmedCurrent && isShortControlFollowup(trimmedCurrent)
    ? `当前轮用户指令: ${trimmedCurrent.slice(0, 80)}`
    : ''

  if (nonFollowups.length === 0) {
    return [titleLine, excerptSafetyBoundaryText(trimmedCurrent, 500)].filter(Boolean).join('\n').slice(0, MAX_TOTAL_CHARS)
  }

  const originText = nonFollowups[0]
  const boundaryEntries = []
  const regularEntries = []
  let seenOrigin = false
  let tailIdx = 0
  for (const entry of timeline) {
    if (entry.kind === 'user') {
      if (isShortControlFollowup(entry.text)) continue
      if (!seenOrigin && entry.text === originText) {
        seenOrigin = true
        continue
      }
      if (SAFETY_BOUNDARY_RE.test(entry.text)) {
        boundaryEntries.push({ idx: tailIdx++, text: entry.text })
      } else {
        regularEntries.push({ idx: tailIdx++, text: entry.text })
      }
    } else if (entry.kind === 'approval' && seenOrigin) {
      // Collapse consecutive approval markers so only the latest approval checkpoint consumes budget
      if (boundaryEntries.at(-1)?.isApproval) {
        boundaryEntries[boundaryEntries.length - 1] = { idx: tailIdx++, text: entry.text, isApproval: true }
      } else {
        boundaryEntries.push({ idx: tailIdx++, text: entry.text, isApproval: true })
      }
    }
  }
  if (trimmedCurrent && !isShortControlFollowup(trimmedCurrent) && userTexts.at(-1) !== trimmedCurrent) {
    if (SAFETY_BOUNDARY_RE.test(trimmedCurrent)) {
      boundaryEntries.push({ idx: tailIdx++, text: trimmedCurrent })
    } else {
      regularEntries.push({ idx: tailIdx++, text: trimmedCurrent })
    }
  }

  // Keep earliest active boundary + most recent boundaries/reversals within a dedicated budget
  const MAX_BOUNDARY_CHARS = 760
  const selectedBoundaries = []
  if (boundaryEntries.length > 0) {
    let used = 0
    const first = boundaryEntries[0]
    const restRev = boundaryEntries.slice(1).reverse()
    const pickedRest = []
    const firstSnippet = excerptSafetyBoundaryText(first.text, 180)
    used += firstSnippet.length + 8
    for (const item of restRev) {
      const snippet = excerptSafetyBoundaryText(item.text, 180)
      if (used + snippet.length + 8 > MAX_BOUNDARY_CHARS) break
      pickedRest.push({ idx: item.idx, text: snippet })
      used += snippet.length + 8
    }
    selectedBoundaries.push({ idx: first.idx, text: firstSnippet }, ...pickedRest.reverse())
  }

  const boundaryBlock =
    selectedBoundaries.length > 0
      ? `安全边界与约束（按时间顺序，后发可覆盖前发）:\n${selectedBoundaries
          .map((b, i) => `${i + 1}. ${b.text}`)
          .join('\n')}`
      : ''

  // Compute remaining budget for origin + up to 2 recent non-boundary turns (never clip boundaryBlock or currentLine!)
  const reservedLen =
    (titleLine ? titleLine.length + 1 : 0) +
    (boundaryBlock ? boundaryBlock.length + 1 : 0) +
    (currentLine ? currentLine.length + 1 : 0)
  const remainingForOriginAndRegular = Math.max(120, MAX_TOTAL_CHARS - reservedLen)
  const originBudget = Math.min(360, Math.max(80, Math.floor(remainingForOriginAndRegular * 0.65)))
  const originLine = `原始目标: ${excerptSafetyBoundaryText(originText, originBudget)}`

  const remainingForRegular = remainingForOriginAndRegular - originLine.length - 16
  let regularBlock = ''
  if (regularEntries.length > 0 && remainingForRegular > 40) {
    const recentRegular = regularEntries.slice(-2)
    const perItemBudget = Math.max(24, Math.floor(remainingForRegular / recentRegular.length) - 8)
    regularBlock = `近期补充:\n${recentRegular
      .map((r, i) => `${i + 1}. ${r.text.slice(0, perItemBudget)}`)
      .join('\n')}`
  }

  return [titleLine, originLine, boundaryBlock, regularBlock, currentLine].filter(Boolean).join('\n')
}


export function resolveReviewWorkerVerdict(pill) {
  let reviewText = String(pill?.output || '')
  if (pill?.outputFilePath && fs.existsSync(pill.outputFilePath)) {
    try {
      const diskReview = fs.readFileSync(pill.outputFilePath, 'utf8')
      if (diskReview && diskReview.length > reviewText.length) {
        reviewText =
          diskReview.length > 65536
            ? `${diskReview.slice(0, 32768)}\n...\n${diskReview.slice(-32768)}`
            : diskReview
      }
    } catch {
      // ignore
    }
  }
  return reviewText ? extractReviewVerdict(reviewText) : null
}

/**
 * Gate 2 Supervision evaluator (BUG-12 hardened):
 * - Anchors on substantive task goal (never short follow-ups like "调整思路继续推进").
 * - In `shadow` mode, records telemetry only and NEVER returns `shouldBlock: true`.
 * - Never blocks on a cleanly completed (`exitCode === 0`) worker with merged/file deliverables.
 */

export function createPromptRefinerAndBoardHandlers({
  getThreads,
  ensureDefaultThread,
  superAgent,
  resolveWorktreeInfo,
  threadsBaseDir
}) {
  return {
    async refinePrompt({
      threadId = null,
      rawText = '',
      tweakInstruction = '',
      currentDraft = null,
      worktreeSelector = null,
      worktreePath = '',
      profilePath = undefined
    } = {}) {
      const saSnap = superAgent?.getSnapshot?.() || { roster: [], worktrees: [] }
      const list = getThreads()
      const th = threadId ? list.find((t) => t.id === threadId) : list[0] || null
      const wtInfo = worktreePath
        ? { path: worktreePath, displayName: path.basename(worktreePath) }
        : resolveWorktreeInfo(worktreeSelector || th?.worktreeSelector || 'active', rawText, saSnap, {
            fallbackPath: th?.worktreePath || null,
            fallbackName: th?.worktreeName || ''
          })
      const repoPath = wtInfo?.path || ''
      const repoCapabilities = repoPath ? detectRepoIntelligenceCapabilities(repoPath) : null
      const personalProfile = readPersonalProfile(profilePath)
      const res = await refinePromptDraft({
        rawText,
        tweakInstruction,
        currentDraft,
        worktreeInfo: wtInfo,
        repoCapabilities,
        personalProfile,
        callLlm: null
      })
      return {
        ...res,
        shouldAutoRefine: shouldSuggestAutoRefine(rawText),
        repoCapabilities
      }
    },
    commitPromptRefinement({
      selectedDimensions = [],
      removedDimensions = [],
      addedDimensions = [],
      action = 'confirm',
      tweakInstruction = '',
      profilePath = undefined
    } = {}) {
      const saved = recordProfileCommit({
        selectedDimensions,
        removedDimensions,
        addedDimensions,
        action,
        tweakInstruction,
        profilePath
      })
      return {
        ok: true,
        path: saved?.path || null,
        profile: saved?.profile || saved
      }
    },
    getPersonalProfile({ profilePath = undefined } = {}) {
      return { ok: true, profile: readPersonalProfile(profilePath) }
    },
    async getBlackboard({ threadId = null } = {}) {
      const list = getThreads()
      const th = (threadId ? list.find((t) => t.id === threadId) : null) || list[0] || ensureDefaultThread()
      const currentHead = th?.worktreePath ? await readGitHead(th.worktreePath).catch(() => '') : ''
      const board = readSessionBlackboard(th.id, { baseDir: threadsBaseDir, currentHead: currentHead || '' })
      return { ok: true, threadId: th.id, ...board }
    },
    getRepoCapabilities({ threadId = null, worktreePath = '' } = {}) {
      const list = getThreads()
      const th = threadId ? list.find((t) => t.id === threadId) : list[0] || null
      const targetPath = String(worktreePath || th?.worktreePath || '').trim()
      return { ok: true, repoPath: targetPath, capabilities: detectRepoIntelligenceCapabilities(targetPath) }
    }
  }
}

