import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'

import {
  assembleFuguTeam,
  evaluateSupervisionProgress,
  getAgentCostProfile,
  normalizeBudgetUtilityConfig,
  recordStickySessionRoute,
  resolveStickySessionRoute,
  routeWithBudgetUtility
} from '../decision/index.mjs'
import {
  compileBlackboardBrief,
  detectRepoIntelligenceCapabilities,
  formatRepoCapabilitiesBrief,
  lookupAociEntries,
  readPersonalProfile,
  readSessionBlackboard,
  recordProfileCommit,
  refinePromptDraft,
  shouldSuggestAutoRefine,
  upsertBlackboardEntry,
  writeBlackboardBriefFile
} from '../knowledge/index.mjs'
import {
  SLASH_COMMAND_CATALOG,
  extractReadableOutput,
  getLocalHostId,
  parseSlashInput,
  resolveVendorSlashDispatch,
  resolveWorkerExecutionProfile,
  runHeadlessWorker,
  selectBestVendorForSlash
} from '../runtime/index.mjs'
import {
  diffChangedFiles,
  isWorkbenchArtifactPath,
  mergeChangedFileLists,
  normalizeFsPath
} from './chat-store.mjs'
import {
  computeTicketStage,
  extractPartialReplyStream,
  extractReviewVerdict,
  extractStructuredTraceEvents,
  parseSaWorkerCommandSpec,
  rewriteSaWorkerCommand
} from './freehand-runtime.mjs'
import {
  DEEPSEEK_FALLBACK_MODEL,
  DEEPSEEK_PLANNER_MODEL,
  SUPER_AGENT_ROSTER,
  buildExcludedVendorSet,
  formatWorktreeDisplayName,
  isAgentInVendorSet,
  pickBestAgent,
  readGitRemoteRepoName,
  resolveTargetWorktreeSelector
} from './super-agent.mjs'

import {
  FREEHAND_ORCHESTRATE_COMMANDS,
  discoverFreehandSlashCommands,
  resolveFreehandSlashPreflight
} from './freehand-slash.mjs'

export {
  FREEHAND_ORCHESTRATE_COMMANDS,
  diffChangedFiles,
  discoverFreehandSlashCommands,
  extractReviewVerdict,
  isWorkbenchArtifactPath,
  mergeChangedFileLists,
  resolveFreehandSlashPreflight
}

const execFileAsync = promisify(execFile)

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

export async function readGitDiffStat(cwd) {
  if (!cwd || !fs.existsSync(cwd)) return ''
  try {
    const { stdout } = await execFileAsync('git', ['-C', cwd, 'diff', '--stat'], { timeout: 4000 })
    return String(stdout || '').trim().slice(0, 1200)
  } catch {
    return ''
  }
}

export async function readGitHead(cwd) {
  if (!cwd || !fs.existsSync(cwd)) return null
  try {
    const { stdout } = await execFileAsync('git', ['-C', cwd, 'rev-parse', 'HEAD'], { timeout: 2500 })
    const sha = String(stdout || '').trim()
    return /^[0-9a-f]{7,40}$/i.test(sha) ? sha : null
  } catch {
    return null
  }
}

export async function readGitCommittedChangedFiles(cwd, beforeHead) {
  if (!cwd || !beforeHead || !fs.existsSync(cwd)) return []
  try {
    const afterHead = await readGitHead(cwd)
    if (!afterHead || afterHead === beforeHead) return []
    const { stdout } = await execFileAsync('git', ['-C', cwd, 'diff', '--name-status', `${beforeHead}..${afterHead}`], {
      timeout: 3500
    })
    const rows = []
    for (const line of String(stdout || '').split(/\r?\n/)) {
      const parts = line.trim().split('\t')
      if (parts.length < 2) continue
      const status = (parts[0] || 'M').slice(0, 2).trim() || 'M'
      const rel = (parts.at(-1) || '').trim()
      if (!rel || isWorkbenchArtifactPath(rel)) continue
      rows.push({ status, path: rel })
      if (rows.length >= 60) break
    }
    return rows
  } catch {
    return []
  }
}

export async function readGitChangedFiles(cwd) {
  if (!cwd || !fs.existsSync(cwd)) return []
  try {
    const { stdout } = await execFileAsync('git', ['-C', cwd, 'status', '--porcelain'], { timeout: 3500 })
    const rows = []
    for (const l of String(stdout || '').split(/\r?\n/)) {
      if (l.length < 4) continue
      const status = l.slice(0, 2).trim() || 'M'
      let rel = l.slice(3).trim()
      if (rel.includes(' -> ')) rel = rel.split(' -> ').at(-1).trim()
      rel = rel.replace(/^"(.*)"$/, '$1')
      if (!rel || isWorkbenchArtifactPath(rel)) continue
      let mtimeMs = null
      try {
        mtimeMs = fs.statSync(path.join(cwd, rel)).mtimeMs
      } catch {
        mtimeMs = null
      }
      rows.push({ status, path: rel, mtimeMs })
      if (rows.length >= 60) break
    }
    return rows
  } catch {
    return []
  }
}

export function shellQuote(str) {
  return `'${String(str || '').replace(/'/g, "'\\''")}'`
}

export function detectVerifiedTestPass(output) {
  const txt = String(output || '')
  if (!txt) return false
  if (/ℹ\s+pass\s+[1-9]\d*[\s\S]{0,160}ℹ\s+fail\s+0\b/.test(txt)) return true
  if (/\b[1-9]\d*\s+passed\b/i.test(txt) && !/\b[1-9]\d*\s+failed\b/i.test(txt) && !/\bFAIL\b/.test(txt)) {
    return true
  }
  if (/^ok\s+\S+\s+\d+(?:\.\d+)?s/m.test(txt) && !/^FAIL\b/m.test(txt)) return true
  return false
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
  excludeVendors = []
} = {}) {
  const excludedSet = buildExcludedVendorSet([
    ...(Array.isArray(excludeVendors) ? excludeVendors : [excludeVendors]),
    ...(Array.isArray(spec?.excludeVendors) ? spec.excludeVendors : []),
    spec?.excludeVendor,
    ...(Array.isArray(livePolicy?.disabledVendors) ? livePolicy.disabledVendors : [])
  ])
  const isEligible = (a) => {
    if (!a || !a.available || a.depleted || a.disabledByPolicy) return false
    if (a.cloudOnly && spec?.role !== 'research') return false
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

  // 3.2. Explicit vendor/agent hint in dispatch title/label (e.g. 「重派GLM」) — NEVER let session-sticky hijack it
  if (!agent && explicitHint?.source === 'label' && explicitHint.agent && isEligible(explicitHint.agent)) {
    agent = explicitHint.agent
    authority = 'dispatch-hint'
  }

  // 3.5. Session-level Sticky Routing (Conductor v10.4 — preserves prompt cache & tool protocol across turns)
  // NEVER overrides --exclude-vendor, disabledVendors, or explicit vendor/model hints in command/title.
  if (!agent && learningMode !== 'shadow' && stickySession?.hit && stickyLockAgentId && !stickyBlockedByExplicitHint) {
    const stickyAgent = byId.get(stickyLockAgentId)
    if (isEligible(stickyAgent)) {
      agent = stickyAgent
      authority = 'session-sticky'
      suggestedModel = stickySession.lock.model || null
      suggestedEffort =
        stickySession.lock.effort && stickySession.lock.effort !== 'auto' ? stickySession.lock.effort : null
    } else if (!stickyBreakReason) {
      stickyBreakReason = 'sticky_ineligible'
    }
  }

  // 4. FuguNano Scoped Trusted rule (project -> global)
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

  // 4.5. Explicit --agent / --model hint that intentionally broke a sticky route
  if (!agent && stickyBlockedByExplicitHint && explicitHint?.agent && isEligible(explicitHint.agent)) {
    agent = explicitHint.agent
    authority = 'dispatch-hint'
  }

  // 5. Decision Model (Nemotron 3.5 / Local Bandit + verifier posterior + memfw)
  if (!agent && learningMode !== 'shadow' && learningMode !== 'auto_trusted') {
    if (decision?.chosen?.agentId) {
      const decAgent = byId.get(decision.chosen.agentId)
      if (isEligible(decAgent)) {
        agent = decAgent
        authority = decision.engine || 'local-bandit'
        suggestedModel = decision.chosen.model || null
        suggestedEffort = decision.chosen.effort && decision.chosen.effort !== 'auto' ? decision.chosen.effort : null
        suggestedContext = decision.chosen.context && decision.chosen.context !== 'auto' ? decision.chosen.context : null
      }
    } else if (learnedRec?.agentId) {
      const postAgent = byId.get(learnedRec.agentId)
      if (isEligible(postAgent)) {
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
    agent = pickBestAgent(roster, {
      role: spec?.role || 'implement',
      excludeVendors: Array.from(excludedSet),
      policy: livePolicy
    })
    authority = 'codexbar-fallback'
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

  const profile = resolveWorkerExecutionProfile({
    agent,
    role: spec?.role || 'implement',
    mode: spec?.mode,
    effort: spec?.effort || suggestedEffort,
    tier: spec?.tier,
    model: effectiveModelInput,
    context: spec?.context || suggestedContext,
    roleProfile: livePolicy?.roleProfiles?.[spec?.role] || null
  })

  return { agent, authority, profile, costProfile: getAgentCostProfile(agent?.id), stickyBreakReason }
}

export function findUnansweredAttention(th) {
  if (!th || !Array.isArray(th.messages)) return null
  for (let i = th.messages.length - 1; i >= 0; i -= 1) {
    const m = th.messages[i]
    if (m?.role === 'assistant' && m.attention && !m.attention.answeredAt) {
      return { msgId: m.id, attention: m.attention, createdAt: m.createdAt }
    }
  }
  return null
}

export function buildThreadSummary(
  t,
  {
    running = false,
    runningJobCount,
    runningJobsCount,
    cutoff24h = 0,
    nowMs = Date.now(),
    localHostId = getLocalHostId(),
    last24h = null,
    activeWorkers = null
  } = {}
) {
  const effectiveRunningJobsCount = Number(runningJobsCount ?? runningJobCount ?? 0)
  const stage = computeTicketStage(t, { isRunning: running, runningJobCount: effectiveRunningJobsCount })
  const msgs = Array.isArray(t.messages) ? t.messages : []
  const lastAsst = [...msgs].reverse().find((m) => m?.role === 'assistant') || null
  const lastMsg = msgs.at(-1) || null
  const recentAgents = []
  const seenAgents = new Set()
  for (const m of msgs) {
    if (m?.role !== 'assistant') continue
    const ts = Number(m.createdAt || 0)
    if (last24h && ts >= cutoff24h) {
      last24h.turns += 1
      if (m.attention) last24h.questionsAsked += 1
      last24h.workerCalls += Number(m.meter?.workerCalls || 0)
      last24h.fleetCalls += Number(m.meter?.fleetCalls || 0)
    }
    for (const d of m.delegations || []) {
      if (d?.role === 'worker' || d?.role === 'fleet') {
        const key = d.agentId || d.agentLabel
        if (key && !seenAgents.has(key)) {
          seenAgents.add(key)
          recentAgents.push({ id: d.agentId, label: d.agentLabel || d.agentId, vendor: d.vendor || '' })
        }
      }
      if (activeWorkers && d?.status === 'working') {
        activeWorkers.push({
          threadId: t.id,
          threadTitle: t.title || '新协作对话',
          msgId: m.id,
          jobId: d.jobId || null,
          worktreeName: m.worktreeName || '',
          targetHost: m.targetHost || t.targetHost || localHostId,
          pillKey: d.key,
          title: d.title,
          agentId: d.agentId,
          agentLabel: d.agentLabel || d.agentId,
          vendor: d.vendor || '',
          execMode: d.execMode || null,
          effort: d.effort || null,
          modelUsed: d.modelUsed || null,
          modelProvider: d.modelProvider || null,
          modelSource: d.modelSource || null,
          startedAt: d.startedAt || m.createdAt || nowMs,
          timeoutSec: d.timeoutSec || null,
          maxSec: d.maxSec || null,
          idleSec: d.idleSec || null,
          idleMs: Number(d.idleMs || 0),
          activityState: d.activityState || 'active',
          progressTail: d.progressTail || ''
        })
      }
    }
  }
  const pendingAtt = findUnansweredAttention(t)
  const rawPreview = String(lastAsst?.content || lastMsg?.content || '').replace(/\s+/g, ' ').trim()
  return {
    id: t.id,
    title: t.title,
    worktreeSelector: t.worktreeSelector,
    worktreeName: t.worktreeName || lastAsst?.worktreeName || '',
    worktreePath: t.worktreePath || lastAsst?.worktreePath || null,
    brainId: t.brainId,
    targetHost: t.targetHost || localHostId,
    engine: 'freehand',
    createdAt: t.createdAt || null,
    updatedAt: t.updatedAt,
    messageCount: msgs.length,
    running,
    runningJobCount: effectiveRunningJobsCount,
    runningJobsCount: effectiveRunningJobsCount,
    status: lastAsst?.status || (running ? 'thinking' : 'idle'),
    lastStatus: lastAsst?.status || null,
    stage,
    hasUnansweredAttention: Boolean(pendingAtt),
    attention: pendingAtt?.attention || null,
    hasDiff: Boolean(lastAsst?.diffStat),
    lastPreview: rawPreview.slice(0, 120),
    recentAgents: recentAgents.slice(-4)
  }
}

export function buildThreadsOverview(
  threads,
  { activeAborts = new Map(), runningJobsByThread = new Map(), nowMs = Date.now(), localHostId = getLocalHostId() } = {}
) {
  const cutoff24h = nowMs - 24 * 60 * 60 * 1000
  const last24h = { turns: 0, workerCalls: 0, fleetCalls: 0, questionsAsked: 0 }
  const activeWorkers = []
  const threadSummaries = (threads || []).slice(0, 25).map((t) =>
    buildThreadSummary(t, {
      running: activeAborts.has(t.id),
      runningJobCount: runningJobsByThread.get(t.id) || 0,
      cutoff24h,
      nowMs,
      localHostId,
      last24h,
      activeWorkers
    })
  )
  const attentionCount = threadSummaries.filter((t) => t.stage?.group === 'person').length
  const needsAnswerCount = threadSummaries.filter((t) => t.stage?.code === 'needs_answer').length
  const needsReviewCount = threadSummaries.filter((t) => t.stage?.code === 'needs_review').length
  const blockedCount = threadSummaries.filter((t) => t.stage?.code === 'blocked').length
  const workingCount = threadSummaries.filter((t) => t.stage?.group === 'working').length
  const idleCount = threadSummaries.filter((t) => t.stage?.group === 'idle').length
  return {
    threadSummaries,
    last24h,
    activeWorkers,
    attentionCount,
    needsAnswerCount,
    needsReviewCount,
    blockedCount,
    workingCount,
    idleCount
  }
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
    const rewritten = rewriteCommandFn(act.command, chosen)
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
            chosenAgentId: baseItem.decision.probabilities?.[0]?.agentId || ''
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

export async function readOpenAiSseStream(resp, onChunk) {
  const reader = resp.body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buf = ''
  let contentAccum = ''
  let reasoningAccum = ''
  let toolName = ''
  let toolArgsAccum = ''

  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    const lines = buf.split(/\r?\n/)
    buf = lines.pop() || ''
    for (const rawLine of lines) {
      const line = rawLine.trim()
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (!payload || payload === '[DONE]') continue
      try {
        const obj = JSON.parse(payload)
        const delta = obj?.choices?.[0]?.delta || {}
        if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
          reasoningAccum += delta.reasoning_content
          onChunk?.({ contentAccum, reasoningAccum })
        }
        if (typeof delta.content === 'string' && delta.content) {
          contentAccum += delta.content
          onChunk?.({ contentAccum, reasoningAccum })
        }
        if (Array.isArray(delta.tool_calls) && delta.tool_calls[0]) {
          const tc = delta.tool_calls[0]
          if (tc.function?.name) toolName += tc.function.name
          if (tc.function?.arguments) toolArgsAccum += tc.function.arguments
        }
      } catch {
        // ignore partial/keepalive frames
      }
    }
  }
  return { content: contentAccum.trim(), toolName: toolName.trim(), toolArgs: toolArgsAccum.trim() }
}

/**
 * Call the configured Supervisor Brain (default DeepSeek-1214 via local 8093 bridge,
 * supporting real SSE token streaming with seamless JSON fallback).
 */
export async function callSupervisorBrain({
  brainId = 'deepseek-flash',
  brains = [],
  systemPrompt,
  messages,
  cwd,
  fetchImpl = globalThis.fetch,
  headlessRunner = runHeadlessWorker,
  deepseekUrl = 'http://127.0.0.1:8093/deepseek/v1/chat/completions',
  timeoutMs = 60_000,
  signal = null,
  onStreamDelta = null
}) {
  const brain = brains.find((b) => b.id === brainId) || brains[0]

  if (brain.kind === 'headless-brain') {
    const flatPrompt = [
      systemPrompt,
      '',
      ...messages.map((m) => `${m.role === 'user' ? '用户' : '主管'}: ${m.content}`)
    ].join('\n\n')
    const res = await headlessRunner({
      agent: { id: brain.id, label: brain.label, orcaAgent: brain.orcaAgent },
      prompt: flatPrompt,
      cwd,
      timeoutMs: Math.max(timeoutMs, 90_000),
      signal
    })
    if (res?.ok && res.output) return res.output
    throw new Error(res?.error || `${brain.label} 无响应`)
  }

  // DeepSeek HTTP path (with automatic flash -> v4-pro fallback)
  const models =
    brain.model === DEEPSEEK_PLANNER_MODEL
      ? [DEEPSEEK_PLANNER_MODEL, DEEPSEEK_FALLBACK_MODEL]
      : [brain.model, DEEPSEEK_PLANNER_MODEL]

  // Strip internal underscore metadata keys before sending messages over HTTP
  const wireMessages = messages.map((m) => ({ role: m.role, content: m.content }))
  const wantStream = typeof onStreamDelta === 'function'

  let lastErr = null
  for (const model of models) {
    try {
      const resp = await fetchImpl(deepseekUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          temperature: 0.2,
          stream: wantStream,
          messages: [{ role: 'system', content: systemPrompt }, ...wireMessages]
        }),
        signal: signal || (typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined)
      })
      if (!resp?.ok) {
        lastErr = new Error(`HTTP ${resp?.status || 0}`)
        continue
      }

      const ct = String(resp.headers?.get?.('content-type') || '').toLowerCase()
      if (wantStream && ct.includes('text/event-stream') && typeof resp.body?.getReader === 'function') {
        let lastEmitAt = 0
        let lastPhase = ''
        let lastEmittedLen = -1
        let latestAccum = { contentAccum: '', reasoningAccum: '' }
        const emitExtracted = ({ contentAccum, reasoningAccum }, { force = false } = {}) => {
          const extracted = extractPartialReplyStream(contentAccum)
          const totalChars = contentAccum.length + reasoningAccum.length
          const phaseChanged = extracted.phase !== lastPhase
          const now = Date.now()
          if (!force && !phaseChanged && now - lastEmitAt < 32) return
          if (force && totalChars === lastEmittedLen && !phaseChanged) return
          lastEmitAt = now
          lastPhase = extracted.phase
          lastEmittedLen = totalChars
          const reasoningTail = reasoningAccum
            ? reasoningAccum
                .trim()
                .split(/\r?\n/)
                .map((l) => l.trim().replace(/^#{1,6}\s+/, '').replace(/[*`~_]+/g, ''))
                .filter(Boolean)
                .at(-1)
                ?.slice(0, 96) || ''
            : ''
          onStreamDelta({
            phase: extracted.phase,
            content: extracted.content,
            reasoningTail,
            chars: totalChars,
            force: force || phaseChanged
          })
        }
        const streamed = await readOpenAiSseStream(resp, (state) => {
          latestAccum = state
          emitExtracted(state, { force: false })
        })
        // Flush final tail so short replies and final tokens never drop before completion
        if (latestAccum.contentAccum || latestAccum.reasoningAccum) {
          emitExtracted(latestAccum, { force: true })
        }
        if (streamed.content) return streamed.content
        if (streamed.toolName === 'bash' && streamed.toolArgs) {
          try {
            const parsedArgs = JSON.parse(streamed.toolArgs)
            if (parsedArgs?.command) return JSON.stringify({ action: 'bash', ...parsedArgs })
          } catch {
            // ignore
          }
        }
        lastErr = new Error('empty streamed completion')
        continue
      }

      const data = await resp.json()
      const msg = data?.choices?.[0]?.message
      const content = String(msg?.content || '').trim()
      if (content) return content
      const tc = Array.isArray(msg?.tool_calls) ? msg.tool_calls[0] : null
      if (tc?.function?.name === 'bash' && tc?.function?.arguments) {
        try {
          const parsedArgs =
            typeof tc.function.arguments === 'string' ? JSON.parse(tc.function.arguments) : tc.function.arguments
          if (parsedArgs?.command) {
            return JSON.stringify({ action: 'bash', ...parsedArgs })
          }
        } catch {
          // ignore malformed tool_calls
        }
      }
      lastErr = new Error('empty completion')
    } catch (err) {
      lastErr = err
      if (signal?.aborted) throw err
    }
  }
  throw lastErr || new Error('Supervisor brain unavailable')
}

/**
 * Preflight user chat text for Freehand orchestration modifiers (`/goal`, `/swarm`, `/audit`,
 * `/skill`), instant local runtime commands (`/stop`, `/brief`, standalone `/status` & `/compact`),
 * canonical 9 cross-vendor commands, and local markdown commands / Skill Hub templates.
 */
export function resolveChatSlashPreflight({ text = '', roster = [], cwd = '', homeDir = undefined, hubDir = undefined } = {}) {
  return resolveFreehandSlashPreflight({ text, roster, cwd, homeDir, hubDir })
}

/**
 * Build compact execution-fact records for SystemOne Gate 3 (`evaluateResponseGrounding`),
 * combining async wakeup job facts (`_wakeupFact`) with settled turn delegations and
 * retaining head+tail excerpts (up to 1,400 chars) so long digest summaries are verified accurately.
 */
export function buildReadOnlyWakeupGuardLine(thread, pill, effectiveJobStatus) {
  if (effectiveJobStatus !== 'done') return null
  const origUserPrompt =
    (thread?.messages || []).find((m) => m?.role === 'user' && String(m.content || '').trim())?.content || ''
  const isReadOnly =
    pill?.execMode === 'plan' ||
    pill?.role === 'review' ||
    /(?:只读|禁止修改任何文件|禁止.*写操作|strict(?:ly)?\s+read[- ]?only|read[- ]?only\s+review)/i.test(
      `${origUserPrompt.slice(0, 600)}\n${pill?.title || ''}`
    )
  return isReadOnly
    ? 'Read-only / review constraint: This job ran in read-only/review mode. Summarize the full findings clearly for the user via {"action":"reply",...}. Do NOT auto-dispatch code-modifying --mode build workers without asking the user first via {"action":"ask",...}.'
    : null
}

export function formatAwaitingDispatchSummary(assistantMsg, approvalItems = []) {
  const titles = (approvalItems || []).map((it) => it.title || it.agentId || 'Worker').join('、')
  const wakeupLead =
    assistantMsg?.isAsyncWakeup && assistantMsg?.wakeupJobTitle
      ? `后台任务「${assistantMsg.wakeupJobTitle}」已${assistantMsg.wakeupJobStatus === 'done' ? '完成' : '结束'}。`
      : ''
  return `${wakeupLead}已准备派发 **${titles}**，等待你确认配队后执行。`
}

function lookupRosterEntry(agentIdOrLabel) {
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

function readBestDiskEvidence(primaryText = '', { outputFilePath = '', digestPath = '', logPath = '' } = {}, maxChars = 8000) {
  let best = String(primaryText || '')
  const candidates = [outputFilePath, digestPath, logPath].filter((fp) => typeof fp === 'string' && fp.trim())
  for (const fp of candidates) {
    try {
      if (!fs.existsSync(fp)) continue
      const diskOut = fs.readFileSync(fp, 'utf8').trim()
      if (diskOut.length > best.length) {
        best = diskOut
      }
    } catch {
      // ignore unreadable scratch file
    }
  }
  return sliceReportExcerpt(best, maxChars)
}

/**
 * Product Principle #2: Build a complete `[End-of-Run Full Manifest]` block when the last active
 * background job of a thread finishes (`activeJobs.length === 0`), summarizing all batch workers
 * (title, agent, model, elapsed, status, branch/merge, changed files, review verdict, errors)
 * so the Brain outputs ONE complete structured delivery ledger.
 */
export function buildEndOfRunManifestBlock(thread, { completedJob = null } = {}) {
  const msgs = Array.isArray(thread?.messages) ? thread.messages : []
  let startIdx = 0
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    if (msgs[i]?.role === 'user') {
      startIdx = i + 1
      break
    }
  }
  const seenKeys = new Set()
  const workers = []
  const pushPill = (d, msgId = '') => {
    if (!d || (d.role !== 'worker' && d.role !== 'fleet')) return
    const k = d.jobId || `${msgId}:${d.key}`
    if (seenKeys.has(k)) return
    seenKeys.add(k)
    workers.push(d)
  }
  for (let i = startIdx; i < msgs.length; i += 1) {
    const m = msgs[i]
    if (m?.role !== 'assistant' || !Array.isArray(m.delegations)) continue
    for (const d of m.delegations) pushPill(d, m.id || '')
  }
  if (completedJob?.pill) {
    pushPill(completedJob.pill, completedJob.turnId || '')
  }
  if (workers.length === 0) return ''

  let doneCount = 0
  let failedCount = 0
  let totalElapsedSec = 0
  const allChangedFiles = new Map()
  const rows = workers.map((d, idx) => {
    const st = String(d.status || 'done').toLowerCase()
    if (st === 'done') doneCount += 1
    else if (st === 'failed' || st === 'error' || st === 'stalled') failedCount += 1
    const sec = Math.max(0, Math.round(Number(d.elapsedMs || 0) / 1000))
    totalElapsedSec += sec
    const changed = Array.isArray(d.changedFiles) ? d.changedFiles : []
    for (const f of changed) {
      if (f?.path) allChangedFiles.set(f.path, f.status || 'M')
    }
    const branchInfo = d.mergeConflictBranch
      ? `conflict:${d.mergeConflictBranch}`
      : d.isolatedBranch
        ? `merged:${d.isolatedBranch}`
        : 'main'
    const filesStr =
      changed.length > 0
        ? changed.slice(0, 8).map((f) => `${f.status || 'M'}:${f.path}`).join(', ') +
          (changed.length > 8 ? ` (+${changed.length - 8} more)` : '')
        : 'none'
    const extras = [
      d.reviewVerdict ? `verdict=${d.reviewVerdict}` : null,
      d.outputFilePath ? `output=${path.basename(d.outputFilePath)}` : null,
      d.failoverNote ? `failover="${d.failoverNote}"` : null,
      d.error ? `error="${String(d.error).slice(0, 140)}"` : null
    ]
      .filter(Boolean)
      .join(' | ')
    const agent = d.agentLabel || d.agentId || 'worker'
    const model = d.modelUsed || 'default'
    return `${idx + 1}. [${st}] ${d.title || d.key} | agent=${agent} | model=${model} | elapsed=${sec}s | branch=${branchInfo} | files=${filesStr}${extras ? ` | ${extras}` : ''}`
  })

  const uniqueFiles = Array.from(allChangedFiles.entries()).map(([p, st]) => `${st}:${p}`)
  return [
    `[End-of-Run Full Manifest — ALL background jobs finished (${workers.length} total: ${doneCount} done, ${failedCount} failed, sumElapsed=${totalElapsedSec}s)]`,
    ...rows,
    `All Changed Files (${uniqueFiles.length}): ${uniqueFiles.length > 0 ? uniqueFiles.slice(0, 40).join(', ') : 'none'}`,
    'End-of-Run Delivery Instruction: All background workers for this run have finished. Output ONE complete, structured Chinese Markdown delivery ledger via {"action":"reply","content":"...","memoryProposals":[...]} covering: (1) 子任务完成矩阵（切片/厂商模型/耗时/状态/分支与合入结果）, (2) 改动文件全清单与核心变更摘要, (3) 验证与门禁结果（命令/退出码/通过与未覆盖项）, (4) 遗留风险与待拍板高危项, (5) 如有高价值跨会话经验，必须放到 JSON 顶层字段 "memoryProposals": [{"title":"简短标题","body":"完整事实或坑点","type":"pitfall|decision|preference|fact","tags":["repo"]}] 中，才能在界面弹出实时 memfw 选择确认卡供用户勾选入库（不要只写在 Markdown 正文里）。'
  ].join('\n')
}

export function buildAsyncWakeupPromptAndFact({
  job,
  res,
  eventMeta = null,
  isStallWakeup = false,
  liveThread = null,
  liveSiblingJobsBlock = '',
  endOfRunManifestBlock = '',
  extractReadableFn = (s) => String(s || ''),
  formatModelIdentityFn = (s) => String(s || ''),
  formatCleanWakeupWorkerLabelFn = (l, id) => l || id || 'worker'
} = {}) {
  const p = job?.pill || {}
  const sec = Math.round(Number(p.elapsedMs || 0) / 1000)
  const filesTxt =
    Array.isArray(p.changedFiles) && p.changedFiles.length > 0
      ? p.changedFiles.slice(0, 12).map((f) => `${f.status}:${f.path}`).join(', ')
      : 'none'
  const baseReadable = extractReadableFn(String(p.output || '(no output)'))
  const readableExcerpt = readBestDiskEvidence(
    baseReadable,
    { outputFilePath: p.outputFilePath || '', digestPath: p.digestPath || '' },
    8000
  )
  const effectiveJobStatus = isStallWakeup ? 'stalled' : job?.status || 'done'
  const eventDirective =
    eventMeta?.kind === 'job.stalled' || eventMeta?.eventKind === 'job.empty_exit'
      ? eventMeta.escalateToHuman
        ? `[EVENT_ESCALATE kind=${eventMeta.kind || eventMeta.eventKind} retries=${eventMeta.retryCount}/${eventMeta.maxRetries}] Auto-retry limit reached. Ask the user via {"action":"ask",...} whether to retry with a specific agent or skip this stream.`
        : `[EVENT_AUTO_RECOVERY kind=${eventMeta.kind || eventMeta.eventKind} retry=${eventMeta.retryCount}/${eventMeta.maxRetries} excludeVendors=${(eventMeta.excludeVendors || []).join(',')}] Policy A: automatically re-dispatch this stream via \`sa-worker --agent auto --exclude-vendor ${p.vendor || 'stepfun'}\` (the old stalled job was already superseded). Reason: ${eventMeta.reason || eventMeta.emptyReason || 'stalled/empty exit'}`
      : null
  const readOnlyGuardLine = buildReadOnlyWakeupGuardLine(liveThread, p, effectiveJobStatus)
  const wakeupPrompt = [
    `[ASYNC_JOB_EVENT kind=${eventMeta?.kind || eventMeta?.eventKind || 'job.completed'} jobId=${job?.id} status=${effectiveJobStatus} exit=${res?.exitCode ?? '?'} elapsed=${sec}s]`,
    `Title: ${p.title || '后台任务'}`,
    `Worker: ${p.agentLabel || p.agentId || 'worker'}${p.modelUsed ? ` / ${formatModelIdentityFn(p.modelUsed)}` : ''}`,
    `Changed files: ${filesTxt}`,
    p.outputFilePath ? `Saved output file: ${p.outputFilePath}` : null,
    p.digestPath ? `Digest file: ${p.digestPath}` : null,
    p.logPath ? `Full log: ${p.logPath}` : null,
    p.failoverNote ? `Failover: ${p.failoverNote}` : null,
    p.error ? `Error: ${p.error}` : null,
    eventDirective,
    readOnlyGuardLine,
    liveSiblingJobsBlock || null,
    endOfRunManifestBlock || null,
    `Output excerpt:\n${sliceReportExcerpt(readableExcerpt, 3200)}`,
    '',
    endOfRunManifestBlock
      ? 'Instruction: The final background worker just finished and no active jobs remain. Follow the End-of-Run Delivery Instruction above to output ONE complete structured delivery ledger via {"action":"reply",...}.'
      : 'Instruction: A background worker event just woke you up. Summarize concisely in Chinese and act on the event (auto-retry with another vendor if instructed, dispatch next planned step, ask ONE concrete decision via {"action":"ask",...}, or conclude via {"action":"reply",...}).'
  ]
    .filter((x) => x !== null)
    .join('\n')

  const wakeupFact = {
    title: p.title || '后台任务',
    worker: formatCleanWakeupWorkerLabelFn(p.agentLabel, p.agentId, p.modelUsed),
    model: p.modelUsed || '',
    elapsedSec: sec,
    ...(p.isolatedBranch ? { mergeSummary: p.mergeConflictBranch ? `merge_conflict:${p.mergeConflictBranch}` : `merged:${p.isolatedBranch}` } : {}),
    ...(p.failoverNote ? { failoverNote: p.failoverNote } : {}),
    ...(p.outputFilePath ? { outputFile: p.outputFilePath, outputFilePath: p.outputFilePath } : {}),
    ...(p.digestPath ? { digestPath: p.digestPath } : {}),
    ...(p.logPath ? { logPath: p.logPath } : {}),
    status: effectiveJobStatus,
    exitCode: res?.exitCode ?? (effectiveJobStatus === 'done' ? 0 : 1),
    error: p.error || null,
    changedFiles: Array.isArray(p.changedFiles)
      ? p.changedFiles.map((f) => `${f.status || 'M'}:${f.path || ''}`)
      : [],
    outputTail: sliceReportExcerpt(readableExcerpt, 8000)
  }

  return { effectiveJobStatus, wakeupPrompt, wakeupFact }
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

export function emitWorkerProgressEvents({
  threadId,
  turnId,
  worktreeInfo,
  pill,
  prevFailoverNote,
  prevAgentId = null,
  prevVendor = null,
  excludeVendors = [],
  parsedWorkerMeta,
  metaChanged,
  recordThreadEvent
}) {
  if (!metaChanged) return
  if (pill.failoverNote && pill.failoverNote !== prevFailoverNote) {
    const noteStr = String(pill.failoverNote || '')
    const noteFromMatch = noteStr.match(/^\s*([a-zA-Z0-9._-]+)\s+failed/i)
    const noteTargetMatch = noteStr.match(/(?:→|->)\s*([^\r\n]+)$/)
    const rawFromAgent =
      parsedWorkerMeta?.failoverFromAgentId ||
      noteFromMatch?.[1]?.trim() ||
      (prevAgentId && prevAgentId !== 'sa-worker' && prevAgentId !== pill.agentId ? prevAgentId : '')
    const fromRoster = lookupRosterEntry(rawFromAgent)
    const fromAgentId = fromRoster?.id || rawFromAgent || null

    let nextAgentId = parsedWorkerMeta?.failoverToAgentId || ''
    if (!nextAgentId && pill.agentId && pill.agentId !== 'sa-worker' && pill.agentId !== fromAgentId) {
      nextAgentId = pill.agentId
    }
    if (!nextAgentId && noteTargetMatch?.[1]) {
      const byTargetLabel = lookupRosterEntry(noteTargetMatch[1].trim())
      if (byTargetLabel?.id) nextAgentId = byTargetLabel.id
    }
    const nextRoster = lookupRosterEntry(nextAgentId)
    const nextAgentLabel =
      parsedWorkerMeta?.failoverToAgentLabel ||
      nextRoster?.label ||
      (pill.agentId === nextAgentId ? pill.agentLabel : '') ||
      nextAgentId ||
      ''

    const resolvedPrevVendor =
      fromRoster?.vendor ||
      (prevVendor && prevVendor !== 'multi' && prevVendor !== nextRoster?.vendor ? prevVendor : null)
    const resolvedNextVendor =
      nextRoster?.vendor ||
      (pill.vendor && pill.vendor !== 'multi' && pill.vendor !== resolvedPrevVendor ? pill.vendor : null)

    // Keep live pill aligned with the failover target so UI/cursor never display stale failed identity
    if (nextAgentId && pill.agentId !== nextAgentId) pill.agentId = nextAgentId
    if (nextAgentLabel && pill.agentLabel !== nextAgentLabel) pill.agentLabel = nextAgentLabel
    if (resolvedNextVendor && pill.vendor !== resolvedNextVendor) pill.vendor = resolvedNextVendor

    const activeExcludes = Array.from(
      new Set(
        (Array.isArray(excludeVendors) ? excludeVendors : [])
          .flatMap((v) => String(v || '').split(/[,;\s]+/))
          .map((v) => v.trim().toLowerCase())
          .filter(Boolean)
      )
    )

    recordThreadEvent(threadId, {
      turnId,
      worktreePath: worktreeInfo?.path || null,
      worktreeName: worktreeInfo?.displayName || '',
      type: 'worker.failover',
      payload: {
        pillKey: pill.key,
        fromAgentId,
        prevVendor: resolvedPrevVendor,
        agentId: nextAgentId || '',
        agentLabel: nextAgentLabel,
        vendor: resolvedNextVendor,
        nextVendor: resolvedNextVendor,
        failoverNote: pill.failoverNote,
        ...(parsedWorkerMeta?.failoverReason ? { reason: parsedWorkerMeta.failoverReason } : {}),
        ...(activeExcludes.length > 0 ? { excludeVendors: activeExcludes } : {})
      }
    })
  }
  const sig = parsedWorkerMeta?.modelSource
    ? `${pill.agentId || ''}|${pill.modelProvider || ''}|${pill.modelUsed || ''}|${pill.modelSource || ''}`
    : ''
  if (sig && pill._lastRuntimeSig !== sig) {
    pill._lastRuntimeSig = sig
    recordThreadEvent(threadId, {
      turnId,
      worktreePath: worktreeInfo?.path || null,
      worktreeName: worktreeInfo?.displayName || '',
      type: 'worker.runtime',
      payload: {
        pillKey: pill.key,
        agentId: pill.agentId || '',
        agentLabel: pill.agentLabel || pill.agentId || '',
        modelProvider: pill.modelProvider || null,
        modelUsed: pill.modelUsed || null,
        modelSource: pill.modelSource || null
      }
    })
  }
}

export function sliceReportExcerpt(rawText, maxChars = 2600) {
  const text = String(rawText || '')
  const limit = Math.max(400, Number(maxChars || 2600))
  if (text.length <= limit) return text
  const sep = '\n...\n'
  const usable = limit - sep.length * 2
  const headLen = Math.floor(usable * 0.45)
  const midLen = Math.floor(usable * 0.25)
  const tailLen = usable - headLen - midLen
  const midStart = Math.max(headLen, Math.floor((text.length - midLen) / 2))
  return `${text.slice(0, headLen)}${sep}${text.slice(midStart, midStart + midLen)}${sep}${text.slice(-tailLen)}`
}

export function buildGroundingExecutionFacts(
  assistantMsg,
  extractReadableFn = (s) => String(s || ''),
  { thread = null, maxPriorSiblings = 4, maxOutputTailChars = 2600, maxPriorSiblingChars = 1200 } = {}
) {
  const out = []
  if (assistantMsg?._wakeupFact) {
    const wf = { ...assistantMsg._wakeupFact }
    // BUG-06: Enrich async_wakeup fact directly from on-disk outputFilePath / digestPath (up to 8,000 chars)
    // so Nemotron verifies against actual saved report evidence instead of a truncated stdout stub.
    const wfOutFile = wf.outputFilePath || wf.outputFile || ''
    const wfDigest = wf.digestPath || ''
    const wfLog = wf.logPath || ''
    if (wfOutFile || wfDigest || wfLog) {
      const wakeupBudget = Math.max(8000, Number(maxOutputTailChars || 2600))
      wf.outputTail = readBestDiskEvidence(
        wf.outputTail || '',
        { outputFilePath: wfOutFile, digestPath: wfDigest, logPath: wfLog },
        wakeupBudget
      )
    }
    out.push(wf)
  }
  for (const d of assistantMsg?.delegations || []) {
    if (!d) continue
    if (d.status === 'working') {
      if (d.async) {
        out.push({
          title: d.title || d.agentLabel || '后台任务',
          worker: d.agentLabel || d.agentId || '',
          model: d.modelUsed || '',
          status: 'dispatched_async',
          jobId: d.jobId || null,
          note: 'Async background worker launched; execution in progress.'
        })
      }
      continue
    }
    const readable = extractReadableFn(String(d.output || ''))
    const excerpt = readBestDiskEvidence(
      readable,
      { outputFilePath: d.outputFilePath || '', digestPath: d.digestPath || '' },
      maxOutputTailChars
    )
    out.push({
      title: d.title || d.agentLabel || '步骤',
      role: d.role || 'shell',
      worker: d.agentLabel || d.agentId || '',
      model: d.modelUsed || '',
      elapsedSec: d.elapsedMs ? Math.round(Number(d.elapsedMs) / 1000) : null,
      status: d.status || 'done',
      exitCode: d.exitCode ?? (d.status === 'error' ? 1 : 0),
      error: d.error || null,
      ...(d.failoverNote ? { failoverNote: d.failoverNote } : {}),
      ...(d.outputFilePath ? { outputFile: d.outputFilePath } : {}),
      ...(d.digestPath ? { digestPath: d.digestPath } : {}),
      changedFiles: Array.isArray(d.changedFiles)
        ? d.changedFiles.map((f) => `${f.status || 'M'}:${f.path || ''}`)
        : [],
      outputTail: excerpt
    })
  }
  // For multi-track async wakeup synthesis, include up to 4 prior completed sibling facts from the
  // same thread so Gate 3 does not falsely penalize cross-track progress summaries.
  if (assistantMsg?.isAsyncWakeup && Array.isArray(thread?.messages) && maxPriorSiblings > 0) {
    const currentJobId = assistantMsg.wakeupJobId || null
    const siblings = []
    for (let i = thread.messages.length - 1; i >= 0 && siblings.length < maxPriorSiblings; i -= 1) {
      const m = thread.messages[i]
      if (!m || m.id === assistantMsg.id || m.role !== 'assistant') continue
      for (const d of [...(m.delegations || [])].reverse()) {
        if (siblings.length >= maxPriorSiblings) break
        if (!d || d.status === 'working') continue
        if (currentJobId && d.jobId === currentJobId) continue
        const readable = extractReadableFn(String(d.output || '')).trim()
        const siblingExcerpt = readBestDiskEvidence(
          readable,
          { outputFilePath: d.outputFilePath || '', digestPath: d.digestPath || '' },
          maxPriorSiblingChars
        )
        siblings.push({
          title: d.title || d.agentLabel || '前置任务',
          role: d.role || 'worker',
          worker: d.agentLabel || d.agentId || '',
          model: d.modelUsed || '',
          elapsedSec: d.elapsedMs ? Math.round(Number(d.elapsedMs) / 1000) : null,
          status: d.status || 'done',
          exitCode: d.exitCode ?? (d.status === 'error' ? 1 : 0),
          error: d.error || null,
          ...(d.failoverNote ? { failoverNote: d.failoverNote } : {}),
          ...(d.outputFilePath ? { outputFile: d.outputFilePath } : {}),
          ...(d.digestPath ? { digestPath: d.digestPath } : {}),
          changedFiles: Array.isArray(d.changedFiles)
            ? d.changedFiles.slice(0, 6).map((f) => `${f.status || 'M'}:${f.path || ''}`)
            : [],
          outputTail: siblingExcerpt,
          isPriorSibling: true
        })
      }
    }
    for (const s of siblings.reverse()) out.push(s)
  }
  return out
}

export const collectGroundingFacts = buildGroundingExecutionFacts

/**
 * Sequential intra-batch worker evaluation with automatic multi-vendor spread (Conductor v10.0).
 *
 * Solves two production defects simultaneously:
 *   1. Eliminates N-way concurrent stampede timeouts against single-instance local 8B Decision Models.
 *   2. Automatically spreads multi-worker `/swarm` fan-outs across distinct vendors (`batchUsedVendors`)
 *      whenever the user did not pin an explicit agent, falling back cleanly once unique vendors exhaust.
 */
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

    const effectiveExcludeSet = buildExcludedVendorSet(excludeVendors)
    const learnedRec = recommendForRoleFn({
      role: spec.role,
      repo: repoKey,
      roster: (roster || []).filter((a) => !a?.disabledByPolicy && !isAgentInVendorSet(a, effectiveExcludeSet)),
      ledger: expEntries,
      trustedOnly: learningMode === 'auto_trusted',
      ledgerPath: experiencePath,
      playbookPath
    })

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
      stickyEnabled: utilityCfg.stickySession !== false
    })
    if (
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

    const decision = await decisionRunner({
      backend: livePolicy.decisionBackend || 'local-bandit',
      endpoint: livePolicy.decisionEndpoint || '',
      model: livePolicy.decisionModel || undefined,
      confidenceThreshold: livePolicy.decisionConfidenceThreshold,
      role: spec.role,
      repo: repoKey,
      features,
      roster,
      entries: expEntries,
      trustedRule: learnedRec?.status === 'trusted' ? learnedRec : null,
      memfwHints,
      excludeVendors,
      recentVendors: rollingRecentVendors.slice(-6),
      recentInfraFailures: activeInfraFailures,
      fetchImpl
    })

    // Conductor v10.4: Jev 4D Utility `model@effort` budget evaluation.
    // Applied as decision override whenever explicit `budgetUtility` is configured on domain/policy
    // (preserving 100% backwards-compatible baseline when omitted), and always recorded for telemetry.
    const budgetDecision = routeWithBudgetUtility({
      role: spec.role,
      repo: repoKey,
      features,
      stepPrompt: `${act.label || ''} ${spec.briefPreview || ''}`.trim(),
      roster,
      entries: expEntries,
      trustedRule: learnedRec?.status === 'trusted' ? learnedRec : null,
      memfwHints,
      excludeVendors,
      recentVendors: rollingRecentVendors.slice(-6),
      recentInfraFailures: activeInfraFailures,
      budgetUtility: effectiveUtilityRaw,
      forcedEffort: spec.effort || ''
    })

    const effectiveDecision =
      effectiveUtilityRaw && budgetDecision?.chosen && (!decision?.engine || decision.engine === 'local-bandit')
        ? {
            ...(decision || {}),
            engine: 'jev-budget-router',
            chosen: {
              agentId: budgetDecision.chosen.agentId,
              vendor: budgetDecision.chosen.vendor,
              model: budgetDecision.chosen.model,
              effort: budgetDecision.chosen.effort,
              context: decision?.chosen?.context || 'auto',
              costTier: budgetDecision.chosen.costTier,
              unitCost: budgetDecision.chosen.effectiveCost
            },
            confidence: budgetDecision.confidence,
            lowConfidence: budgetDecision.lowConfidence,
            shouldAskConfirm: Boolean(budgetDecision.lowConfidence || features?.riskLevel === 'high'),
            budgetRouting: budgetDecision
          }
        : decision
          ? { ...decision, budgetRouting: budgetDecision }
          : decision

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
      excludeVendors
    })

    // Lock resolved single-worker non-review arm onto thread for subsequent turns / async_wakeup continuity
    if (thread && !isParallelFanOut && spec.role !== 'review' && unified.agent?.id && utilityCfg.stickySession !== false) {
      let stickyModel = resolveEffectiveModelLabelFn(unified.agent, unified.profile).model || unified.profile?.model || ''
      if (unified.agent.id === 'minimax-m3' && stickyModel && !stickyModel.includes('/')) {
        stickyModel = `minimax/${stickyModel}`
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
    act._decisionScore = effectiveDecision
      ? {
          engine: effectiveDecision.engine,
          confidence: effectiveDecision.confidence,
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
  /^(?:继续|继续推进|接着做|接着推进|继续执行|调整思路继续推进|忽略提醒继续原计划|好的|好|可以|可以的|确认|没问题|按这个来|全部按默认|开始|开始吧|ok|okay|yes|go|continue|proceed|lgtm|approved?)[。！!.,，\s]*$/i

const DESTRUCTIVE_AUTOPILOT_CMD_RE =
  /(?:\bgit\s+push\b[^\n]*?(?:--force\b|--force-with-lease\b|-f\b|--delete\b|\s:[a-zA-Z0-9._/-]+)|\brm\s+-rf\s+(?:\/|~|\$HOME|\*)|\bgh\s+repo\s+delete\b|\baws\s+s3\s+(?:rm|rb)\b|\bkubectl\s+delete\b|\bdrop\s+(?:database|table)\b)/i

export function isDestructiveOrBlockingCommand(cmd = '') {
  return DESTRUCTIVE_AUTOPILOT_CMD_RE.test(String(cmd || ''))
}

export function resolveSubstantiveTaskGoal(thread) {
  const msgs = Array.isArray(thread?.messages) ? thread.messages : []
  const userTexts = msgs
    .filter((m) => m?.role === 'user' && String(m.content || '').trim())
    .map((m) => String(m.content || '').trim())
  const substantive = userTexts.filter((t) => t.length >= 16 && !SHORT_CONTROL_FOLLOWUP_RE.test(t))
  const parts = []
  const title = String(thread?.title || '').trim()
  if (title && title !== '新协作对话') parts.push(`任务标题: ${title}`)
  if (substantive.length > 0) {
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

export function extractCandidateRepoPaths(command = '', outputFilePath = '') {
  const out = new Set()
  if (outputFilePath) out.add(String(outputFilePath).trim())
  const raw = String(command || '')
  const pathRe = /\b((?:extensions|worker|editor|src|packages|apps|tests|bin|docs|scripts)\/[a-zA-Z0-9._/-]+\.[a-zA-Z0-9]{1,8})\b/g
  let m
  while ((m = pathRe.exec(raw)) !== null) {
    if (m[1]) out.add(m[1])
    if (out.size >= 12) break
  }
  return Array.from(out)
}

export function prepareWorkerBlackboardContext({
  threadId,
  threadsBaseDir,
  scratchDir,
  effectiveCwd,
  pill,
  stepRole,
  stepCmdSpec,
  command,
  beforeHead
}) {
  const claimedPaths = extractCandidateRepoPaths(command, pill?.outputFilePath || '')
  let blackboardBriefFile = ''
  try {
    const isWriteStep =
      stepCmdSpec?.mode === 'build' ||
      ['implement', 'architect', 'debug'].includes(stepRole) ||
      Boolean(pill?.outputFilePath)
    if (isWriteStep && claimedPaths.length > 0) {
      upsertBlackboardEntry(
        threadId,
        {
          kind: 'claim_lock',
          key: pill.key,
          summary: `${pill.title || pill.key} (${pill.agentId || 'worker'})`,
          detail: `role=${stepRole} mode=${stepCmdSpec?.mode || 'auto'} paths=${claimedPaths.join(', ')}`,
          author: pill.agentId || 'worker',
          commitSha: beforeHead || '',
          paths: claimedPaths,
          status: 'active'
        },
        { baseDir: threadsBaseDir }
      )
    }
    const bbCompiled = compileBlackboardBrief({
      threadId,
      baseDir: threadsBaseDir,
      role: stepRole,
      targetPaths: claimedPaths,
      currentHead: beforeHead || '',
      maxChars: 2200
    })
    let repoIntelBlock = ''
    if (effectiveCwd) {
      const caps = detectRepoIntelligenceCapabilities(effectiveCwd)
      if (caps?.hasAoci || caps?.hasCodeGraph) {
        const matched = caps.hasAoci ? lookupAociEntries(effectiveCwd, claimedPaths, { maxEntries: 10 }) : []
        repoIntelBlock = formatRepoCapabilitiesBrief(caps, matched)
      }
    }
    const combinedBrief = [bbCompiled?.text || '', repoIntelBlock].filter(Boolean).join('\n\n').trim()
    if (combinedBrief) {
      blackboardBriefFile = writeBlackboardBriefFile(threadId, combinedBrief, {
        scratchDir,
        baseDir: threadsBaseDir
      })
    }
  } catch {
    blackboardBriefFile = ''
  }
  return { blackboardBriefFile, claimedPaths }
}

export function publishWorkerBlackboardFailover({ threadId, threadsBaseDir, pill, beforeHead, claimedPaths }) {
  try {
    upsertBlackboardEntry(
      threadId,
      {
        kind: 'env_fact',
        key: `failover:${pill.key}`,
        summary: `Failover on ${pill.title || pill.key}: ${pill.failoverNote}`,
        detail: String(pill.failoverNote || '').slice(0, 260),
        author: pill.agentId || 'worker',
        commitSha: beforeHead || '',
        paths: claimedPaths || [],
        status: 'active'
      },
      { baseDir: threadsBaseDir }
    )
  } catch {
    // fail-open
  }
}

export async function publishWorkerBlackboardCompletion({
  threadId,
  threadsBaseDir,
  effectiveCwd,
  pill,
  beforeHead,
  claimedPaths
}) {
  try {
    const afterHead = effectiveCwd ? await readGitHead(effectiveCwd).catch(() => null) : null
    if (Array.isArray(claimedPaths) && claimedPaths.length > 0) {
      upsertBlackboardEntry(
        threadId,
        {
          kind: 'claim_lock',
          key: pill.key,
          summary: `${pill.title || pill.key} (${pill.status})`,
          detail: `completed status=${pill.status}`,
          author: pill.agentId || 'worker',
          commitSha: afterHead || beforeHead || '',
          paths: claimedPaths,
          status: 'resolved'
        },
        { baseDir: threadsBaseDir }
      )
    }
    const changedPaths = Array.isArray(pill.changedFiles)
      ? pill.changedFiles.map((f) => f?.path).filter(Boolean).slice(0, 12)
      : []
    const findingSummary = `${pill.title || pill.key} [${pill.status}]${changedPaths.length > 0 ? ` (${changedPaths.length} files)` : ''}${pill.reviewVerdict ? ` verdict=${pill.reviewVerdict}` : ''}`
    const findingDetail = [
      changedPaths.length > 0 ? `files: ${changedPaths.join(', ')}` : '',
      pill.outputFilePath ? `output: ${pill.outputFilePath}` : '',
      pill.error ? `error: ${pill.error}` : '',
      String(pill.output || pill.progressTail || '').replace(/\s+/g, ' ').trim().slice(0, 260)
    ]
      .filter(Boolean)
      .join(' | ')
    upsertBlackboardEntry(
      threadId,
      {
        kind: 'finding',
        key: pill.key,
        summary: findingSummary,
        detail: findingDetail,
        author: pill.agentId || 'worker',
        commitSha: afterHead || beforeHead || '',
        paths: changedPaths.length > 0 ? changedPaths : claimedPaths || [],
        status: 'active'
      },
      { baseDir: threadsBaseDir }
    )
  } catch {
    // fail-open
  }
}

export function mergeLivePillTraces(pill, textSource, maxEv = 24) {
  const freshEvents = extractStructuredTraceEvents(textSource, { maxEvents: maxEv })
  if (freshEvents.length === 0) return
  if (!Array.isArray(pill.traceEvents)) pill.traceEvents = []
  const existingKeys = new Set(pill.traceEvents.map((e) => `${e.kind}|${e.detail}`))
  for (const fe of freshEvents) {
    const k = `${fe.kind}|${fe.detail}`
    if (!existingKeys.has(k)) {
      existingKeys.add(k)
      pill.traceEvents.push(fe)
    }
  }
  if (pill.traceEvents.length > 60) pill.traceEvents = pill.traceEvents.slice(-60)
}

export function scanLiveMetaLogTraces(pill, lastScannedSize = 0) {
  if (!pill?.metaLogPath || !fs.existsSync(pill.metaLogPath)) return lastScannedSize
  try {
    const st = fs.statSync(pill.metaLogPath)
    if (st.size <= lastScannedSize) return lastScannedSize
    const MAX_SCAN = 32 * 1024
    const readFrom = Math.max(lastScannedSize, st.size - MAX_SCAN)
    const readLen = Math.min(MAX_SCAN, st.size - readFrom)
    if (readLen > 0) {
      const fd = fs.openSync(pill.metaLogPath, 'r')
      try {
        const buf = Buffer.alloc(readLen)
        const n = fs.readSync(fd, buf, 0, readLen, readFrom)
        if (n > 0) mergeLivePillTraces(pill, buf.subarray(0, n).toString('utf8'), 24)
      } finally {
        fs.closeSync(fd)
      }
    }
    return st.size
  } catch {
    return lastScannedSize
  }
}

export function persistFailedStepLogFallback({ scratchDir, turnId, stepSuffix, pill, res }) {
  if (!scratchDir || !pill || !res || res.ok || res.cancelled || pill.logPath) return null
  try {
    fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 })
    const safeTag = String(turnId || '')
      .replace(/^m_[au]_/, '')
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(-10)
    const fallbackLogPath = path.join(
      scratchDir,
      safeTag ? `step-${safeTag}-${stepSuffix}.log` : `step-${stepSuffix}.log`
    )
    const logBody = [
      `[step.failed] title=${pill.title || pill.key} agent=${pill.agentId || 'worker'} exitCode=${res.exitCode ?? -1}`,
      res.error ? `[error] ${res.error}` : '',
      res.output ? `[output]\n${res.output}` : pill.progressTail ? `[tail]\n${pill.progressTail}` : ''
    ]
      .filter(Boolean)
      .join('\n\n')
    fs.writeFileSync(fallbackLogPath, `${logBody || '(failed with empty output)'}\n`, {
      encoding: 'utf8',
      mode: 0o600
    })
    pill.logPath = fallbackLogPath
    return fallbackLogPath
  } catch {
    return null
  }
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
export async function runWakeupSupervisionCheck({
  liveThread,
  job,
  res,
  supPolicy,
  supHarnessCfg,
  wakeCount,
  fetchImpl,
  recordThreadEvent
}) {
  const p = job?.pill || {}
  const substantiveGoal = resolveSubstantiveTaskGoal(liveThread)
  const recentRounds = []
  for (const m of (liveThread.messages || []).slice(-10)) {
    if (m?.role !== 'assistant') continue
    for (const d of m.delegations || []) {
      if (d?.role !== 'worker' && d?.role !== 'fleet') continue
      recentRounds.push({
        round: recentRounds.length + 1,
        title: d.title || '后台任务',
        status: d.status || 'done',
        exitCode: d.exitCode ?? (d.status === 'done' ? 0 : 1),
        worktreeMerged: Boolean(d.isolatedBranch && !d.mergeConflictBranch),
        changedFiles: Array.isArray(d.changedFiles) ? d.changedFiles.map((f) => `${f.status || 'M'}:${f.path || ''}`) : [],
        summary: d.error || extractReadableOutput(String(d.output || '')).slice(0, 220)
      })
    }
  }
  const latestWorktreeMerged = Boolean(p.isolatedBranch && !p.mergeConflictBranch)
  const alreadyListed = recentRounds.some((r) => r.title === (p.title || '后台任务') && r.status === job.status)
  if (!alreadyListed || recentRounds.length < 2) {
    recentRounds.push({
      round: recentRounds.length + 1,
      title: p.title || '后台任务',
      status: job.status,
      exitCode: res?.exitCode ?? (job.status === 'done' ? 0 : 1),
      worktreeMerged: latestWorktreeMerged,
      changedFiles: Array.isArray(p.changedFiles) ? p.changedFiles.map((f) => `${f.status || 'M'}:${f.path || ''}`) : [],
      summary: p.error || extractReadableOutput(String(p.output || '')).slice(0, 220)
    })
  } else if (recentRounds.length > 0) {
    const lastRound = recentRounds[recentRounds.length - 1]
    lastRound.exitCode = res?.exitCode ?? lastRound.exitCode ?? (job.status === 'done' ? 0 : 1)
    lastRound.worktreeMerged = lastRound.worktreeMerged || latestWorktreeMerged
  }
  const supResult = await evaluateSupervisionProgress({
    mode: supHarnessCfg.supervision,
    policy: supPolicy,
    goal: substantiveGoal,
    recentRounds: recentRounds.slice(-5),
    fetchImpl
  }).catch((err) => ({
    status: 'ERROR',
    mode: supHarnessCfg.supervision,
    progressState: null,
    topProb: null,
    shouldEarlyBreak: false,
    advisory: '',
    error: String(err?.message || err),
    latencyMs: 0
  }))
  const isShadowSupervision = supHarnessCfg.supervision === 'shadow' || supResult?.mode === 'shadow'
  if (supResult && supResult.status !== 'SKIPPED') {
    recordThreadEvent(liveThread.id, {
      turnId: job.turnId || null,
      worktreePath: job.worktreeInfo?.path || liveThread.worktreePath || null,
      worktreeName: job.worktreeInfo?.displayName || liveThread.worktreeName || '',
      type: 'judge.supervision',
      payload: {
        status: supResult.status,
        mode: supResult.mode,
        progressState: supResult.progressState,
        topProb: supResult.topProb,
        shouldEarlyBreak: isShadowSupervision ? false : Boolean(supResult.shouldEarlyBreak),
        ...(isShadowSupervision && supResult.shouldEarlyBreak ? { suppressedShadowBlock: true } : {}),
        ...(supResult.suppressedDriftingBreaker ? { suppressedDriftingBreaker: true } : {}),
        advisory: supResult.advisory || '',
        latencyMs: supResult.latencyMs || 0,
        wakeCount
      }
    })
  }
  const latestCleanDeliverable = Boolean(
    job.status === 'done' &&
      (res?.exitCode === undefined || res?.exitCode === null || Number(res.exitCode) === 0) &&
      (latestWorktreeMerged || (Array.isArray(p.changedFiles) && p.changedFiles.length > 0))
  )
  const shouldBlock =
    !isShadowSupervision &&
    Boolean(supResult?.shouldEarlyBreak) &&
    !(supResult?.progressState === 'drifting' && latestCleanDeliverable)
  return { supResult, shouldBlock }
}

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

export function buildAutoWakeupBreakerMessage({
  now = Date.now(),
  job,
  sec,
  hitFailureCap,
  failCount,
  configuredLimit,
  defaultLimit = 5,
  workerLabel,
  excerpt,
  worktreePath,
  worktreeName
}) {
  const p = job?.pill || {}
  const statusZh = job?.status === 'done' ? '已完成' : '执行失败'
  const nextBatch = configuredLimit > 0 ? configuredLimit : defaultLimit
  const breakerQuestion = hitFailureCap
    ? `后台任务已连续失败 ${failCount} 轮，是否继续自动推进下一阶段？`
    : `连续自动推进已达 ${configuredLimit} 轮上限，是否继续自动推进下一阶段？`
  const contextLines = [
    `最新任务：${p.title || job?.id}（${workerLabel}，${sec}s，${statusZh}）`,
    p.outputFilePath ? `产物文件：${path.basename(p.outputFilePath)}` : null,
    excerpt ? `输出摘要：\n${excerpt}` : null
  ].filter(Boolean)
  const bodyLines = [
    hitFailureCap
      ? `后台任务已连续失败 ${failCount} 轮（最新：**${p.title || job?.id}**，${sec}s，${statusZh}）。为防止连环空转，已自动熔断暂停。`
      : `已连续自动唤醒推进 ${configuredLimit} 轮（最新完成：**${p.title || job?.id}**，${sec}s，${statusZh}）。为防止连环空转，已自动熔断暂停，请确认是否继续推进。`,
    p.outputFilePath ? `- 产物落盘：\`${p.outputFilePath}\`` : null,
    excerpt ? `\n> ${excerpt.replace(/\n/g, '\n> ')}` : null
  ].filter(Boolean)
  return {
    id: `m_a_${now.toString(36)}_${Math.random().toString(16).slice(2, 6)}`,
    role: 'assistant',
    status: 'awaiting_answer',
    engine: 'freehand',
    isAsyncWakeup: true,
    wakeupJobId: job?.id || null,
    wakeupJobTitle: p.title || '后台任务',
    wakeupJobStatus: job?.status || 'done',
    wakeupWorkerLabel: workerLabel,
    wakeupElapsedSec: sec,
    worktreePath: worktreePath || null,
    worktreeName: worktreeName || '',
    intro: '',
    content: bodyLines.join('\n'),
    attention: {
      question: breakerQuestion,
      options: [
        `继续推进（再放行 ${nextBatch} 轮）`,
        '本次任务改为不限轮次自动推进',
        '先停下来，我先复核当前产物'
      ],
      context: contextLines.join('\n'),
      askedAt: now,
      answeredAt: null,
      answer: null
    },
    delegations: [],
    meter: null,
    diffStat: '',
    error: null,
    createdAt: now,
    finishedAt: now
  }
}

export function markThreadInProgressMessagesCancelled(th, { reason = 'user_cancelled', cancelledJobIds = [], recordThreadEvent } = {}) {
  let patched = false
  if (!th || !Array.isArray(th.messages)) return false
  for (const msg of th.messages) {
    if (msg.role === 'assistant' && ['thinking', 'delegating', 'synthesizing'].includes(msg.status)) {
      msg.status = 'cancelled'
      msg.finishedAt = msg.finishedAt || Date.now()
      if (!msg.content && reason === 'user_cancelled') msg.content = '已停止本轮后台执行。'
      if (!msg._turnCancelledEmitted) {
        msg._turnCancelledEmitted = true
        recordThreadEvent?.(th.id, {
          turnId: msg.id,
          worktreePath: msg.worktreePath || th.worktreePath || null,
          worktreeName: msg.worktreeName || th.worktreeName || '',
          type: 'turn.cancelled',
          payload: { status: 'cancelled', reason, cancelledJobIds }
        })
      }
      patched = true
    }
  }
  return patched
}

export function createDeltaCoalescer({
  onDelta = null,
  isStopped = () => false,
  streamMinGapMs = 140,
  otherMinGapMs = 220
} = {}) {
  const lastAtByChannel = new Map()
  const pendingByChannel = new Map()

  const deliver = (channel, payload) => {
    if (isStopped() || typeof onDelta !== 'function' || !payload) return
    const now = Date.now()
    lastAtByChannel.set(channel, now)
    if (lastAtByChannel.size > 128) {
      for (const [k, ts] of lastAtByChannel.entries()) {
        if (now - ts > 60_000 && !pendingByChannel.has(k)) lastAtByChannel.delete(k)
      }
    }
    try {
      onDelta(payload)
    } catch {
      // ignore
    }
  }

  const emit = (payload, { force = false } = {}) => {
    if (isStopped() || typeof onDelta !== 'function' || !payload) return
    const channel = `${payload.type || 'delta'}:${payload.threadId || ''}:${payload.msgId || ''}:${payload.pillKey || ''}`
    const minGapMs = payload.type === 'stream' ? streamMinGapMs : otherMinGapMs
    const now = Date.now()
    const prevAt = lastAtByChannel.get(channel) || 0
    const elapsed = now - prevAt

    if (force || (elapsed >= minGapMs && !pendingByChannel.has(channel))) {
      const pending = pendingByChannel.get(channel)
      if (pending) {
        if (pending.timer) clearTimeout(pending.timer)
        pendingByChannel.delete(channel)
      }
      deliver(channel, payload)
      return
    }

    const existing = pendingByChannel.get(channel)
    if (existing) {
      existing.payload = payload
      return
    }
    const waitMs = Math.max(10, minGapMs - Math.max(0, elapsed))
    const entry = { payload, timer: null }
    entry.timer = setTimeout(() => {
      const cur = pendingByChannel.get(channel)
      if (!cur) return
      pendingByChannel.delete(channel)
      deliver(channel, cur.payload)
    }, waitMs)
    entry.timer.unref?.()
    pendingByChannel.set(channel, entry)
  }

  const stop = () => {
    for (const pending of pendingByChannel.values()) {
      if (pending?.timer) clearTimeout(pending.timer)
    }
    pendingByChannel.clear()
  }

  return { emit, stop, pendingCount: () => pendingByChannel.size }
}
