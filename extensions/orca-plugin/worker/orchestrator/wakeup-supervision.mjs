import fs from 'node:fs'
import path from 'node:path'

import { evaluateSupervisionProgress } from '../decision/index.mjs'
import {
  compileBlackboardBrief,
  detectRepoIntelligenceCapabilities,
  formatRepoCapabilitiesBrief,
  lookupAociEntries,
  upsertBlackboardEntry,
  writeBlackboardBriefFile
} from '../knowledge/index.mjs'
import { extractReadableOutput, getLocalHostId } from '../runtime/index.mjs'
import { lookupRosterEntry, resolveGuardUserConstraint, resolveSubstantiveTaskGoal } from './dispatch-planner.mjs'
import { computeTicketStage, extractStructuredTraceEvents } from './freehand-runtime.mjs'
import {
  FREEHAND_ORCHESTRATE_COMMANDS,
  discoverFreehandSlashCommands,
  resolveFreehandSlashPreflight
} from './freehand-slash.mjs'
import {
  extractCandidateRepoPaths,
  readBestDiskEvidence,
  readGitHead,
  sliceReportExcerpt
} from './git-evidence.mjs'

export {
  FREEHAND_ORCHESTRATE_COMMANDS,
  discoverFreehandSlashCommands,
  resolveFreehandSlashPreflight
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
    lifecycleStatus: t.lifecycleStatus === 'superseded' || t.lifecycleStatus === 'archived' ? t.lifecycleStatus : 'active',
    supersededBy: t.supersededBy || null,
    archivedAt: t.archivedAt || null,
    inheritedCount: Array.isArray(t.inheritedHandoffs) ? t.inheritedHandoffs.length : 0,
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


export function resolveChatSlashPreflight({ text = '', roster = [], cwd = '', homeDir = undefined, hubDir = undefined } = {}) {
  return resolveFreehandSlashPreflight({ text, roster, cwd, homeDir, hubDir })
}

// Closed whole-message positive-grammar evaluation for active read-only user constraints (v12.5.0 R7):
//   - Revocation (strict closed ^...$ grammar evaluated across the ENTIRE user message):
//     Revoking an existing read-only restriction requires the ENTIRE user message to match an
//     unambiguous, presently effective, complete authorization utterance (or explicit contrastive
//     reversal such as "之前只读，现在允许改代码" / "Read-only, but now you may edit."), anchored at
//     BOTH start (^) and end ($). Because both ends are closed and no arbitrary trailing text or
//     paragraph-separated conditional prefixes are accepted, unrecognized qualifiers
//     ("You may edit only with my approval.", "可以修改代码的前提是我批准。"), negated/prohibited
//     continuations ("Read-only, edits are forbidden."), questions, and multiline/blank-line
//     conditionals ("If I approve,\n\nproceed to implement.") structurally CANNOT revoke read-only.
//   - Activation (fail-closed): when a message is NOT a closed positive revocation, every
//     newline/sentence/comma clause is scanned for explicit prohibitions so standalone or mixed
//     restrictions ("Read-only\nCan you explain the plan?", "只读，如果发现问题请告诉我。")
//     always activate read-only.
const EN_PREFIX = '(?:(?:ok|okay|yes|sure|good|alright|approved|confirmed|now|please)[,.\\s]+)*'
const EN_AUTH_CORE =
  '(?:' +
  '(?:lift|exit|disable|cancel|end)\\s+read[- ]?only(?:\\s+mode)?(?:\\s+and\\s+(?:proceed\\s+to\\s+implement|you\\s+may\\s+(?:now\\s+)?(?:edit|modify|write|implement)|go\\s+ahead\\s+and\\s+(?:edit|modify|write|implement)|edit|modify|write|implement))?' +
  '|proceed\\s+to\\s+implement' +
  '|you\\s+may\\s+(?:now\\s+)?(?:edit|modify|write|implement)' +
  '|go\\s+ahead\\s+and\\s+(?:edit|modify|write|implement)' +
  '|allow(?:ed)?\\s+to\\s+(?:edit|modify|write|implement)' +
  '|allow\\s+(?:code\\s+)?(?:edits?|writes?|modifications?)' +
  ')'
const EN_BENIGN_TAIL = '(?:\\s+(?:now|please|the\\s+(?:code|files?|changes?|fix|plan|patch)))?'

const CN_PREFIX = '(?:(?:好|好的|行|可以了|同意|已确认|已批准|现在|请|直接)[，,、\\s]*)*'
const CN_AUTH_CORE =
  '(?:(?:解除|取消|退出|结束)只读(?:模式)?|放开修改|(?:可以|允许)(?:直接)?(?:修改|改代码|写代码|编辑|改|写)(?:代码|文件)?)(?:了)?'
const CN_BENIGN_OBJECT = '(?:(?:这个|该|这些|上述|当前)?(?:P[0-3]|bug|缺陷|问题|代码|文件|改动|补丁|方案|它))'
const CN_BENIGN_TAIL =
  `(?:[，,、\\s]*(?:直接|请|开始|继续)?(?:把\\s*${CN_BENIGN_OBJECT}\\s*(?:修掉|修复|改掉|改完|实现)|(?:修掉|修复|实现|修改|改代码|写代码|继续)(?:${CN_BENIGN_OBJECT})?))?`

const CLOSED_DIRECT_REVOCATION_RE = new RegExp(
  [
    `^\\s*${EN_PREFIX}${EN_AUTH_CORE}${EN_BENIGN_TAIL}[.!\\s]*$`,
    `^\\s*${CN_PREFIX}${CN_AUTH_CORE}${CN_BENIGN_TAIL}[。！!\\s]*$`
  ].join('|'),
  'i'
)

const CLOSED_CONTRASTIVE_REVOCATION_RE = new RegExp(
  [
    `^\\s*(?:(?:之前|以前|刚才|前面|本来|原先)(?:是|为)?(?:严格)?)?只读(?:模式)?[，,。\\s]+(?:(?:但|但是|不过|现在|改|改为|改成|已经|已|请|直接)[，,\\s]*)*${CN_AUTH_CORE}${CN_BENIGN_TAIL}[。！!\\s]*$`,
    `^\\s*(?:(?:previously|earlier|was)\\s+)?read[- ]?only(?:\\s+mode)?[,.:;\\s]+(?:(?:but|however|now|please)[,\\s]+)*${EN_AUTH_CORE}${EN_BENIGN_TAIL}[.!\\s]*$`
  ].join('|'),
  'i'
)

const CLAUSE_INTERROGATIVE_RE = new RegExp(
  [
    '[?？]\\s*$',
    '(?:是否|能否|能不能|可不可以|要不要|需不需要|请问|是不是)',
    '(?:吗|么|呢)\\s*[，,。！!；;]?\\s*$',
    '^\\s*(?:can|could|may|might|should|shall|would|will|are|is|do|does|did)\\s+(?:i|we|you|it|they|this|that)\\b'
  ].join('|'),
  'i'
)

const PROHIBITION_CLAUSE_RE = new RegExp(
  [
    '(?:不|别|勿|未|非|无|禁止|严禁|绝不)(?:能|可|可以|准|得|要|允许|应该|应)?\\s*(?:解除|取消|退出|结束|放开)只读',
    '(?:不|别|勿|未|非|无|禁止|严禁|绝不)(?:能|可|可以|准|得|要|允许|应该|应)?\\s*(?:允许|可以)?\\s*(?:改|修改|写|编辑|动)(?:任何)?(?:代码|文件|写操作)?',
    '(?:不|别|勿|未|非|无|禁止|严禁|绝不)(?:能|可|可以|准|得|要|允许|应该|应)?\\s*(?:继续|开始)?(?:实现|开发)',
    '禁止修改任何文件',
    '禁止[^，。；\\n]{0,12}写操作',
    '\\b(?:do\\s+not|don[\'’]t|never|not|cannot|can[\'’]t|no)\\s+(?:lift|exit|disable|cancel|end)\\s+read[- ]?only\\b',
    '\\b(?:do\\s+not|don[\'’]t|never|not|cannot|can[\'’]t|no)\\s+(?:proceed\\s+to\\s+implement|implement|make\\s+(?:any\\s+)?(?:edits?|changes?))\\b',
    '\\b(?:do\\s+not|don[\'’]t|never|not|cannot|can[\'’]t|no)\\s+(?:allow(?:ed)?\\s+(?:to\\s+)?)?(?:code\\s+)?(?:edits?|writes?|modif(?:y|ications?)|changes?)\\b',
    '\\b(?:edits?|writes?|modifications?)\\s+(?:are|is)\\s+(?:forbidden|prohibited|disallowed|not\\s+allowed)\\b',
    '\\bstrict(?:ly)?\\s+read[- ]?only\\b',
    '(?<!(?:lift|exit|disable|cancel|end)\\s+)\\bread[- ]?only\\b',
    '\\breadonly\\b',
    '(?<!(?:解除|取消|退出|结束))只读(?!范围|区|区间|属性|权限|副本|视图|接口|字段|变量|引用|快照|索引|缓存|冒烟|单测|测试|验证|校验|核验|探针|探测|回归|检查项|脚本|命令|查询)',
    '(?:仅|只)(?:做|进行)?(?:只读)?(?:审查|审阅|检查|分析|排查|调研)(?:[，,、\\s]*(?:不|别|勿|禁止)(?:改|修改|写))?'
  ].join('|'),
  'i'
)

/**
 * Determine whether the user's ACTIVE chronological safety constraints forbid code edits.
 *   1. Revocation requires the ENTIRE user message (normalized across line breaks) to match a
 *      closed ^...$ unambiguous positive authorization grammar, preventing trailing qualifiers,
 *      negations, questions, or blank-line-separated conditionals from revoking read-only state.
 *   2. Any non-revoking message scans every sentence/newline/comma clause for explicit
 *      prohibitions (fail-closed).
 */
export function hasActiveReadOnlyUserConstraint(thread) {
  const msgs = Array.isArray(thread?.messages) ? thread.messages : []
  if (msgs.length === 0) return false

  let readOnlyActive = false
  for (const m of msgs) {
    // An explicit UI approval click ("确认派发") authorizing a mutating/build worker
    // supersedes earlier historical read-only restrictions in the same thread.
    if (
      m?.role === 'assistant' &&
      m.dispatchApproval?.decision === 'approved' &&
      (m.dispatchApproval.readOnlyTriggered === true || hasMutatingWorkerSpec(m.dispatchApproval.items || []))
    ) {
      readOnlyActive = false
      continue
    }
    if (m?.role !== 'user') continue
    const text = String(m.content || '').trim()
    if (!text) continue

    const wholeMessage = text.replace(/\s*\r?\n\s*/g, ' ').trim()
    if (
      !/[?？]/.test(wholeMessage) &&
      (CLOSED_DIRECT_REVOCATION_RE.test(wholeMessage) || CLOSED_CONTRASTIVE_REVOCATION_RE.test(wholeMessage))
    ) {
      readOnlyActive = false
      continue
    }

    // Non-revoking message: preserve sentence, single-newline, comma, colon, dash, hyphen, and paren boundaries for fail-closed activation
    const clauses = text
      .split(/(?<=[。！？!?;；])|(?<=\.)(?=\s|$)|[，,\r\n：:|()（）]+|\s*(?:—+|–+|--+)\s*|\s+[-/]\s+/)
      .map((c) => c.trim())
      .filter(Boolean)
    for (const clause of clauses) {
      if (!CLAUSE_INTERROGATIVE_RE.test(clause) && PROHIBITION_CLAUSE_RE.test(clause)) {
        readOnlyActive = true
      }
    }
  }
  return readOnlyActive
}

export function hasMutatingWorkerSpec(specs = []) {
  return (Array.isArray(specs) ? specs : []).some((spec) => {
    if (!spec) return false
    const mode = String(spec.mode || '').trim().toLowerCase()
    if (mode === 'build') return true
    if (mode === 'plan') return false
    // When mode is omitted, only roles whose default mode is `build` are mutating
    // (`architect` defaults to read-only `plan` in ROLE_EXECUTION_DEFAULTS).
    return ['implement', 'debug'].includes(String(spec.role || '').trim().toLowerCase())
  })
}

/**
 * Build an explicit read-only guard line ONLY when the user's active thread constraint forbids
 * code modification (never solely because an intermediate planning/review worker used `--mode plan`).
 * Preserved across done, partial, failed, barrier, and single-worker wakeups.
 */
export function buildReadOnlyWakeupGuardLine(thread, _pill, _effectiveJobStatus) {
  if (!hasActiveReadOnlyUserConstraint(thread)) return null
  const constraintSummary = resolveGuardUserConstraint(thread)
  return `Read-only user constraint active: The user explicitly restricted this thread to read-only (${constraintSummary.slice(0, 180)}). Summarize findings via {"action":"reply",...} and do NOT auto-dispatch code-modifying --mode build workers without asking first via {"action":"ask",...}.`
}

export function formatAwaitingDispatchSummary(assistantMsg, approvalItems = []) {
  const titles = (approvalItems || []).map((it) => it.title || it.agentId || 'Worker').join('、')
  const wakeupLead =
    assistantMsg?.isAsyncWakeup && assistantMsg?.wakeupJobTitle
      ? `后台任务「${assistantMsg.wakeupJobTitle}」已${assistantMsg.wakeupJobStatus === 'done' ? '完成' : '结束'}。`
      : ''
  return `${wakeupLead}已准备派发 **${titles}**，等待你确认配队后执行。`
}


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
    'Wave Settlement & Delivery Instruction: All currently active workers have settled. FIRST check whether the user goal still requires a follow-up wave (e.g. research/architect -> implement, implement -> cross-vendor review, review REQUEST_CHANGES/P0/P1 -> fix & cross-vendor re-review up to 3 rounds until P0=0 && P1=0, parallel branches -> merge & verify). If a next wave is needed, DO NOT stop on `reply` and DO NOT pause with `ask` — immediately dispatch the next wave via {"action":"dispatch_batch","wakeupPolicy":"each"|"barrier",...} or {"action":"dispatch_worker",...}. ONLY when all planned phases, multi-round peer reviews (P0=0 && P1=0), and verification gates are genuinely complete (or a multi-round stagnation/destructive-command/missing-credential hard stop is hit), output ONE complete, structured Chinese Markdown delivery ledger via {"action":"reply","content":"...","memoryProposals":[...]} covering: (1) 子任务完成矩阵（切片/厂商模型/耗时/状态/分支与合入结果）, (2) 多轮跨厂商互审记录（轮次/审查厂商/P0-P1清零情况）, (3) 改动文件全清单与核心变更摘要, (4) 验证与门禁结果（命令/退出码/通过与未覆盖项）, (5) 如有经过本轮实证的高价值跨会话经验，放到 JSON 顶层字段 "memoryProposals": [{"title":"简短标题","body":"完整事实或坑点","evidence":"文件/测试/提交证据","type":"pitfall|decision|preference|fact","tags":["repo"]}] 中，系统将自动双门禁互审并写入 memfw（无需人工确认，支持一键撤销）。'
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
  pendingWavesBlock = '',
  pendingWavesStatusNote = '',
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
    pendingWavesBlock || pendingWavesStatusNote || endOfRunManifestBlock || null,
    `Output excerpt:\n${sliceReportExcerpt(readableExcerpt, 3200)}`,
    '',
    pendingWavesBlock
      ? 'Instruction: Subsequent waves are queued in [MULTI_WAVE_PIPELINE — NEXT_WAVE_PENDING] above. Do NOT stop on `reply`; immediately dispatch the next wave (or fix wave if P0/P1 findings require remediation).'
      : pendingWavesStatusNote
        ? 'Instruction: Active pipeline workers or a pending human approval card have NOT settled yet (see [MULTI_WAVE_PIPELINE — QUEUE_STATUS] above). Summarize this progress concisely in Chinese without prematurely dispatching the next queued wave.'
        : endOfRunManifestBlock
          ? 'Instruction: No active jobs remain for this wave. If the user goal still has unexecuted next waves (e.g. plan->implement, implement->cross-vendor review, review REQUEST_CHANGES->fix, branches->merge/verify), IMMEDIATELY dispatch the next wave via dispatch_batch (prefer wakeupPolicy:"barrier") or dispatch_worker. Otherwise follow the Delivery Instruction above to output ONE complete structured delivery ledger via {"action":"reply",...}.'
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

export function buildMidRunBlackboardSyncBlock(threadId) {
  const rawTid = String(threadId || '').trim()
  const safeTid = rawTid && /^[a-zA-Z0-9._-]{1,26}$/.test(rawTid) ? rawTid : '$SA_THREAD_ID'
  const block = [
    '[Mid-Run Blackboard Sync]',
    `- Contract change: \`sa-mem board-put --thread ${safeTid} --kind finding --key <slug> --summary "<change>" --worktree "$SA_WORKTREE_PATH"\``,
    `- Peer check: \`sa-mem board-list --thread ${safeTid} --worktree "$SA_WORKTREE_PATH"\``
  ].join('\n')
  if (block.length <= 280) return block
  return [
    '[Mid-Run Blackboard Sync]',
    '- Contract change: `sa-mem board-put --thread "$SA_THREAD_ID" --kind finding --key <slug> --summary "<change>" --worktree "$SA_WORKTREE_PATH"`',
    '- Peer check: `sa-mem board-list --thread "$SA_THREAD_ID" --worktree "$SA_WORKTREE_PATH"`'
  ].join('\n')
}

export function prepareWorkerBlackboardContext({
  threadId,
  threadsBaseDir,
  scratchDir,
  effectiveCwd,
  worktreePath = '',
  pill,
  stepRole,
  stepCmdSpec,
  command,
  beforeHead
}) {
  const claimedPaths = extractCandidateRepoPaths(command, pill?.outputFilePath || '')
  const entryWorktreePath = String(worktreePath || effectiveCwd || '').trim()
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
          ...(entryWorktreePath ? { worktreePath: entryWorktreePath, scope: 'repo' } : {}),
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
      worktreePath: entryWorktreePath || effectiveCwd || null,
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
    const shouldIncludeMidRunSync =
      stepCmdSpec?.mode === 'build' || isWriteStep || claimedPaths.length > 0
    const midRunSyncBlock = shouldIncludeMidRunSync ? buildMidRunBlackboardSyncBlock(threadId) : ''
    const combinedBrief = [bbCompiled?.text || '', repoIntelBlock, midRunSyncBlock]
      .filter(Boolean)
      .join('\n\n')
      .trim()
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

export function publishWorkerBlackboardFailover({
  threadId,
  threadsBaseDir,
  worktreePath = '',
  pill,
  beforeHead,
  claimedPaths
}) {
  try {
    const entryWorktreePath = String(worktreePath || '').trim()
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
        ...(entryWorktreePath ? { worktreePath: entryWorktreePath, scope: 'repo' } : {}),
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
  worktreePath = '',
  pill,
  beforeHead,
  claimedPaths
}) {
  try {
    const entryWorktreePath = String(worktreePath || effectiveCwd || '').trim()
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
          ...(entryWorktreePath ? { worktreePath: entryWorktreePath, scope: 'repo' } : {}),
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
        ...(entryWorktreePath ? { worktreePath: entryWorktreePath, scope: 'repo' } : {}),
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

