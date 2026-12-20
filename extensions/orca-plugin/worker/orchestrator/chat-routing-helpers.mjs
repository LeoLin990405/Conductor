import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'

import {
  assembleFuguTeam,
  getAgentCostProfile,
  normalizeBudgetUtilityConfig,
  recordStickySessionRoute,
  resolveStickySessionRoute,
  routeWithBudgetUtility
} from '../decision/index.mjs'
import {
  SLASH_COMMAND_CATALOG,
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
  parseSaWorkerCommandSpec,
  rewriteSaWorkerCommand
} from './freehand-runtime.mjs'
import {
  DEEPSEEK_FALLBACK_MODEL,
  DEEPSEEK_PLANNER_MODEL,
  formatWorktreeDisplayName,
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
  isWorkbenchArtifactPath,
  mergeChangedFileLists,
  resolveFreehandSlashPreflight
}

const execFileAsync = promisify(execFile)

const SCRATCH_ONLY_READONLY_RE =
  /(?:只读|不改仓库|不修改仓库|禁止修改仓库|不得修改[^\n]{0,12}仓库|不改[^\n]{0,10}代码|不碰[^\n]{0,10}仓库|仅写[^\n]{0,16}scratch|只写[^\n]{0,16}scratch|落盘到[^\n]{0,20}(?:scratch|\$SA_SCRATCH_DIR))/i
const REPO_WRITE_INTENT_RE = /(?:修改[^\n]{0,10}源码|改动[^\n]{0,10}代码|git\s+commit|提交代码|实现[^\n]{0,14}并跑测试)/i
const SCRATCH_FILE_TARGET_RE =
  /(?:\$SA_SCRATCH_DIR|\$\{SA_SCRATCH_DIR\}|\/\.conductor\/threads\/[^/\s"']+\/scratch|\bscratch)\/([a-zA-Z0-9._-]+\.(?:md|markdown|txt|json|ya?ml|patch|diff|py|js|mjs|ts|tsx|sh))/gi

/**
 * Analyze a parallel dispatch batch to:
 *   1. Identify true repo-modifying `build` workers (skipping wasteful git worktree clones for
 *      scratch-only writers that explicitly declare the repo read-only).
 *   2. Detect same-scratch-file write collisions across concurrent workers (e.g. two parallel
 *      workers targeting `$SA_SCRATCH_DIR/step4-plan.md`) so colliding writers are serialized in
 *      order while disjoint workers remain fully parallel.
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
    const isReadOnlyRole = ['research', 'review'].includes(sp.role) || sp.mode === 'plan'

    // Extract explicit scratch file targets (`--output-file` or scratch/<file> references in command)
    const targetFiles = new Set()
    if (sp.outputFile) {
      const base = path.basename(String(sp.outputFile).trim())
      if (base && !base.startsWith('.')) targetFiles.add(base.toLowerCase())
    }
    let m
    SCRATCH_FILE_TARGET_RE.lastIndex = 0
    while ((m = SCRATCH_FILE_TARGET_RE.exec(cmd)) !== null) {
      if (m[1]) targetFiles.add(m[1].toLowerCase())
    }

    const isScratchOnlyWriter =
      !isReadOnlyRole &&
      targetFiles.size > 0 &&
      SCRATCH_ONLY_READONLY_RE.test(cmd) &&
      !REPO_WRITE_INTENT_RE.test(cmd)

    const usesExternalWorktree =
      /\/tmp\/[^\s"'`]+|git\s+(?:-C\s+\S+\s+)?worktree\s+add\b/i.test(cmd)
    if (!isReadOnlyRole) {
      if (isScratchOnlyWriter || usesExternalWorktree) {
        scratchOnlyEntries.push(entry)
      } else {
        repoBuildEntries.push(entry)
      }
    }

    // Track scratch writers (either build mode or explicit --output-file) for same-file collision detection
    const isScratchWriter = (!isReadOnlyRole || Boolean(sp.outputFile)) && targetFiles.size > 0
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
  claude: /\bclaude\b|anthropic/i,
  codex: /\bcodex\b|\bopenai\b|\bgpt[-\s]?[56]/i,
  grok: /\bgrok\b|\bxai\b/i,
  'glm-53': /\bglm\b|\bzcode\b|智谱/i,
  'kimi-k31': /\bkimi\b|月之暗面|moonshot/i,
  'step-5': /\bstep[-\s]?5\b|\bstepfun\b|阶跃/i,
  'doubao-21': /\bdoubao\b|\bomp\b|豆包/i,
  'minimax-m3': /\bminimax\b/i,
  'mimo-code': /\bmimo\b|小米/i,
  'qwen-code': /\bqwen\b|千问|通义/i,
  dsh: /\bdeepseek\b|\bdsh\b/i,
  cursor: /\bcursor\b/i,
  'manus-research': /\bmanus\b/i,
  antigravity: /\bantigravity\b|\bagy\b|\bgemini\b/i
})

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
  roster = [],
  livePolicy = {},
  learnedRec = null,
  decision = null,
  learningMode = 'prefill',
  pairedReviewer = null,
  stickySession = null,
  excludeVendors = []
} = {}) {
  const excludedSet = new Set(
    [...(excludeVendors || []), spec?.excludeVendor]
      .map((v) => String(v || '').trim().toLowerCase())
      .filter(Boolean)
  )
  const isEligible = (a) => {
    if (!a || !a.available || a.depleted) return false
    if (a.cloudOnly && spec?.role !== 'research') return false
    if (excludedSet.has(String(a.vendor || '').trim().toLowerCase())) return false
    return true
  }
  const byId = new Map((roster || []).map((a) => [a.id, a]))

  let agent = null
  let authority = 'codexbar-fallback'
  let suggestedModel = null
  let suggestedEffort = null
  let suggestedContext = null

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

  // 3.5. Session-level Sticky Routing (Conductor v10.4 — preserves prompt cache & tool protocol across turns)
  if (!agent && learningMode !== 'shadow' && stickySession?.hit && stickySession.lock?.agentId) {
    const stickyAgent = byId.get(stickySession.lock.agentId)
    if (isEligible(stickyAgent)) {
      agent = stickyAgent
      authority = 'session-sticky'
      suggestedModel = stickySession.lock.model || null
      suggestedEffort =
        stickySession.lock.effort && stickySession.lock.effort !== 'auto' ? stickySession.lock.effort : null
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

  return { agent, authority, profile, costProfile: getAgentCostProfile(agent?.id) }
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

export function emitWorkerProgressEvents({
  threadId,
  turnId,
  worktreeInfo,
  pill,
  prevFailoverNote,
  parsedWorkerMeta,
  metaChanged,
  recordThreadEvent
}) {
  if (!metaChanged) return
  if (pill.failoverNote && pill.failoverNote !== prevFailoverNote) {
    recordThreadEvent(threadId, {
      turnId,
      worktreePath: worktreeInfo?.path || null,
      worktreeName: worktreeInfo?.displayName || '',
      type: 'worker.failover',
      payload: {
        pillKey: pill.key,
        agentId: pill.agentId || '',
        agentLabel: pill.agentLabel || pill.agentId || '',
        vendor: pill.vendor || null,
        failoverNote: pill.failoverNote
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

export function buildGroundingExecutionFacts(
  assistantMsg,
  extractReadableFn = (s) => String(s || ''),
  { thread = null, maxPriorSiblings = 4 } = {}
) {
  const out = []
  if (assistantMsg?._wakeupFact) out.push(assistantMsg._wakeupFact)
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
    const excerpt =
      readable.length > 2600 ? `${readable.slice(0, 1700)}\n...\n${readable.slice(-880)}` : readable
    out.push({
      title: d.title || d.agentLabel || '步骤',
      worker: d.agentLabel || d.agentId || '',
      model: d.modelUsed || '',
      elapsedSec: d.elapsedMs ? Math.round(Number(d.elapsedMs) / 1000) : null,
      status: d.status || 'done',
      exitCode: d.exitCode ?? (d.status === 'error' ? 1 : 0),
      error: d.error || null,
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
        siblings.push({
          title: d.title || d.agentLabel || '前置任务',
          worker: d.agentLabel || d.agentId || '',
          model: d.modelUsed || '',
          elapsedSec: d.elapsedMs ? Math.round(Number(d.elapsedMs) / 1000) : null,
          status: d.status || 'done',
          exitCode: d.exitCode ?? (d.status === 'error' ? 1 : 0),
          error: d.error || null,
          changedFiles: Array.isArray(d.changedFiles)
            ? d.changedFiles.slice(0, 6).map((f) => `${f.status || 'M'}:${f.path || ''}`)
            : [],
          outputTail: readable.slice(0, 600),
          isPriorSibling: true
        })
      }
    }
    for (const s of siblings.reverse()) out.push(s)
  }
  return out
}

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

    const baseExcludeVendors = [
      ...(spec.excludeVendor ? [spec.excludeVendor] : []),
      ...(spec.role === 'review' && assistantMsg?._lastImplementVendor ? [assistantMsg._lastImplementVendor] : [])
    ]

    // Auto-spread parallel fan-out across distinct vendors when agent is `auto` and remaining distinct vendors exist
    let excludeVendors = [...baseExcludeVendors]
    const isAutoAgent = !spec.agent || spec.agent === 'auto'
    if (isParallelFanOut && isAutoAgent && batchUsedVendors.length > 0) {
      const candidateExclude = Array.from(new Set([...baseExcludeVendors, ...batchUsedVendors]))
      const remainingDistinct = (roster || []).filter((a) => {
        if (!a?.available || a.id === 'manus-research') return false
        const v = String(a.vendor || '').trim().toLowerCase()
        if (!v) return false
        const rem = a.remainingPct !== null && a.remainingPct !== undefined ? Number(a.remainingPct) : 65
        if (rem <= 5) return false
        return !candidateExclude.some((ex) => String(ex || '').trim().toLowerCase() === v)
      })
      if (remainingDistinct.length > 0) {
        excludeVendors = candidateExclude
      }
    }

    const learnedRec = recommendForRoleFn({
      role: spec.role,
      repo: repoKey,
      roster: (roster || []).filter(
        (a) => !excludeVendors.some((v) => String(v).toLowerCase() === String(a?.vendor || '').toLowerCase())
      ),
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
      recordStickySessionRoute(thread, {
        role: spec.role,
        agentId: unified.agent.id,
        model: resolveEffectiveModelLabelFn(unified.agent, unified.profile).model || unified.profile?.model || '',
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
          stickyBreakReason: stickySession.breakReason || null,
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
