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
  rewriteSaWorkerCommand
} from './freehand-runtime.mjs'
import { readGitHead } from './git-evidence.mjs'
import { loadModelCatalog } from './model-arena-runner.mjs'
import {
  analyzeParallelBatchPlan,
  buildHiddenWorkerHandoff,
  detectDestructiveCommandMatch,
  formatHiddenHandoffBlock,
  isBlockedRawShellFallback,
  isDestructiveOrBlockingCommand,
  isShortControlFollowup,
  recordHiddenWorkerHandoff,
  redactHandoffText,
  resolveGuardUserConstraint,
  resolveSubstantiveTaskGoal,
  shellQuote,
  validateDispatcherCommand
} from './shell-command-guard.mjs'
import {
  SUPER_AGENT_ROSTER,
  buildExcludedVendorSet,
  formatWorktreeDisplayName,
  isAgentInVendorSet,
  pickBestAgent,
  readGitRemoteRepoName,
  resolveTargetWorktreeSelector
} from './super-agent.mjs'

export {
  analyzeParallelBatchPlan,
  buildHiddenWorkerHandoff,
  detectDestructiveCommandMatch,
  extractReviewVerdict,
  formatHiddenHandoffBlock,
  isBlockedRawShellFallback,
  isDestructiveOrBlockingCommand,
  isShortControlFollowup,
  recordHiddenWorkerHandoff,
  redactHandoffText,
  resolveGuardUserConstraint,
  resolveSubstantiveTaskGoal,
  shellQuote,
  validateDispatcherCommand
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
  if (wm.orcaSessionId && pill.orcaSessionId !== wm.orcaSessionId) {
    pill.orcaSessionId = wm.orcaSessionId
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
        policy: saSnap?.policy || {},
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

