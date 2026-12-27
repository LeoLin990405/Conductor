/**
 * worker/orchestrator/midrun-handoff.mjs — Mid-Run Timeout & Quota-Exhaustion Checkpoint Handoff (v13.5.0)
 *
 * Prevents wasted work when a worker is interrupted mid-flight by quota exhaustion,
 * timeout, stall watchdog kill, or transient runtime error:
 *   1. Captures a deterministic, zero-LLM, secret-redacted checkpoint of the interrupted run:
 *      - Interruption reason (`quota_exhausted` | `timeout` | `stall` | `runtime_error`)
 *      - Git worktree state (`beforeHead -> currentHead` commits, `git status --porcelain`,
 *        `git diff --stat`)
 *      - Clean partial output excerpt & scratch artifact pointers
 *   2. Formats a structured `[MID-RUN CHECKPOINT HANDOFF]` prompt block instructing the
 *      replacement worker to inspect existing diff/progress FIRST, keep valid work, and
 *      finish the remaining items instead of blindly starting over.
 *   3. Layer A (`bin/sa-worker`): injects the checkpoint directly into cross-vendor failover hops.
 *   4. Layer B (`async-job-plane.mjs`): persists `scratch/handoff-<jobId>.md` (`0600`), records
 *      a `kind: 'handoff'` entry on the Session Blackboard, emits `worker.handoff_created`, and
 *      automatically relays to a different paid/healthy vendor (capped at `MAX_MIDRUN_HANDOFF_RELAYS = 2`).
 */

import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { upsertBlackboardEntry } from '../knowledge/index.mjs'
import { isWorkbenchArtifactPath, readBestDiskEvidence } from './git-evidence.mjs'
import { formatGoalLedgerContextBlock } from './goal-autopilot.mjs'

export const MIDRUN_HANDOFF_VERSION = 1
export const MAX_MIDRUN_HANDOFF_RELAYS = 2

const QUOTA_ERR_RE =
  /(?:you['’]ve\s+reached\s+your\s+(?:free\s+)?[^\n]{0,50}(?:usage\s+)?limit|usage\s+limit\s+(?:reached|exceeded)|quota\s+(?:exceeded|exhausted|depleted)|insufficient[_\s]+quota|rate\s+limit[^\n]{0,30}(?:exhausted|exceeded|daily|monthly)|credits?\s+(?:exhausted|depleted)|billing\s+hard\s+limit|out\s+of\s+(?:quota|credits)|余额不足|额度(?:已用尽|已耗尽|不足|触红线))/i
const TIMEOUT_ERR_RE = /(?:timed?\s*out|timeout|etimedout|deadline\s+exceeded|超时|超过上限|总上限)/i
const STALL_ERR_RE = /(?:stall|watchdog|idle\s+timeout|无进展|卡死|无响应)/i

const REDACT_PATTERNS = [
  /\b(?:sk|pk|rk|ghp|gho|ghu|ghs|glpat|xox[baprs])-[A-Za-z0-9_-]{12,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /(?:api[_-]?key|token|secret|password|passwd|authorization)\s*[:=]\s*["']?[^\s"'`]{8,}["']?/gi
]

function redactText(raw = '', maxLen = 2400) {
  let txt = String(raw || '')
    .replace(/^[ \t]*\[sa-worker(?::[a-z_-]+)?\][^\n]*$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  for (const re of REDACT_PATTERNS) {
    txt = txt.replace(re, '[REDACTED]')
  }
  return txt.length > maxLen ? `${txt.slice(0, Math.floor(maxLen * 0.45))}\n...\n${txt.slice(-Math.floor(maxLen * 0.5))}` : txt
}

/**
 * Classify why a worker stopped mid-run into a canonical handoff reason.
 */
export function classifyInterruptionReason(errorText = '', { timedOut = false, isStall = false } = {}) {
  const txt = String(errorText || '')
  if (QUOTA_ERR_RE.test(txt)) return 'quota_exhausted'
  if (isStall) return 'stall'
  if (timedOut || TIMEOUT_ERR_RE.test(txt)) return 'timeout'
  if (STALL_ERR_RE.test(txt)) return 'stall'
  return 'runtime_error'
}

/**
 * Fast, synchronous, read-only Git worktree checkpoint inspection (fail-open on non-git dirs).
 */
export function captureWorktreeCheckpointSync(cwd, { beforeHead = null } = {}) {
  const empty = {
    isGitRepo: false,
    beforeHead: beforeHead || null,
    currentHead: null,
    newCommits: [],
    dirtyFiles: [],
    diffStat: ''
  }
  if (!cwd || !fs.existsSync(cwd)) return empty
  const git = (args, { trimStart = true } = {}) => {
    try {
      const raw = String(
        execFileSync('git', ['-C', cwd, ...args], {
          encoding: 'utf8',
          timeout: 2200,
          stdio: ['ignore', 'pipe', 'ignore']
        }) || ''
      )
      return trimStart ? raw.trim() : raw.trimEnd()
    } catch {
      return ''
    }
  }
  const currentHead = git(['rev-parse', 'HEAD'])
  if (!/^[0-9a-f]{7,40}$/i.test(currentHead)) return empty

  const newCommits = []
  if (beforeHead && /^[0-9a-f]{7,40}$/i.test(beforeHead) && beforeHead !== currentHead) {
    const logOut = git(['log', '--oneline', '-n', '8', `${beforeHead}..${currentHead}`])
    for (const line of logOut.split(/\r?\n/)) {
      const clean = line.trim()
      if (clean) newCommits.push(clean.slice(0, 140))
    }
  }

  const dirtyFiles = []
  const statusOut = git(['status', '--porcelain'], { trimStart: false })
  for (const line of statusOut.split(/\r?\n/)) {
    if (line.length < 4) continue
    const st = line.slice(0, 2).trim() || 'M'
    let rel = line.slice(3).trim()
    if (rel.includes(' -> ')) rel = rel.split(' -> ').at(-1).trim()
    rel = rel.replace(/^"(.*)"$/, '$1')
    if (!rel || isWorkbenchArtifactPath(rel)) continue
    dirtyFiles.push(`${st} ${rel}`)
    if (dirtyFiles.length >= 40) break
  }

  const diffStat = git(['diff', '--stat']).slice(0, 1200)
  return {
    isGitRepo: true,
    beforeHead: beforeHead || null,
    currentHead,
    newCommits,
    dirtyFiles,
    diffStat
  }
}

/**
 * Build a deterministic, zero-secret Mid-Run Checkpoint Handoff packet and ready-to-inject
 * replacement prompt block for either Layer A (`sa-worker` failover) or Layer B (`async-job-plane` relay).
 */
export function buildMidRunHandoffPacket({
  jobId = '',
  title = '',
  role = 'implement',
  mode = 'build',
  prevAgentId = '',
  prevAgentLabel = '',
  prevVendor = '',
  prevModel = '',
  reason = 'runtime_error',
  error = '',
  elapsedSec = 0,
  cwd = '',
  beforeHead = null,
  worktreeState = null,
  partialOutput = '',
  outputFilePath = '',
  logPath = '',
  relayAttempt = 1,
  maxRelays = MAX_MIDRUN_HANDOFF_RELAYS,
  now = Date.now()
} = {}) {
  const handoffId = `ho_${now.toString(36)}_${crypto.randomBytes(2).toString('hex')}`
  const wt = worktreeState || (cwd ? captureWorktreeCheckpointSync(cwd, { beforeHead }) : null)
  const cleanReason = String(reason || 'runtime_error').trim().toLowerCase()
  const cleanError = redactText(error, 320)
  const cleanPartial = redactText(partialOutput, 2200)
  const isBuild = String(mode || '').toLowerCase() === 'build'

  const lines = [
    `[MID-RUN CHECKPOINT HANDOFF · relay=${relayAttempt}/${maxRelays} · reason=${cleanReason}]`,
    `前任执行者：${prevAgentLabel || prevAgentId || 'unknown'}${prevVendor ? ` (${prevVendor})` : ''}${prevModel ? ` / ${prevModel}` : ''}`,
    title ? `任务标题：${title}` : '',
    `中断原因：${cleanReason}${cleanError ? ` — ${cleanError}` : ''}${elapsedSec > 0 ? `（已运行 ${Math.round(elapsedSec)}s）` : ''}`,
    outputFilePath ? `目标输出文件：${outputFilePath}` : '',
    logPath ? `前任执行日志：${logPath}` : ''
  ].filter(Boolean)

  if (wt?.isGitRepo) {
    lines.push('', '### Worktree 断点现场（自动采集）')
    lines.push(`- HEAD: \`${wt.currentHead.slice(0, 12)}\`${wt.beforeHead && wt.beforeHead !== wt.currentHead ? `（基线 \`${wt.beforeHead.slice(0, 12)}\` → 新增 ${wt.newCommits.length} 提交）` : ''}`)
    if (wt.newCommits.length > 0) {
      lines.push('- 前任新增提交：', ...wt.newCommits.map((c) => `  - ${c}`))
    }
    if (wt.dirtyFiles.length > 0) {
      lines.push(`- 未提交改动（${wt.dirtyFiles.length} 个文件）：`, ...wt.dirtyFiles.slice(0, 20).map((f) => `  - ${f}`))
    } else {
      lines.push('- 未提交改动：无（工作树干净）')
    }
    if (wt.diffStat) {
      lines.push('```text', wt.diffStat, '```')
    }
  }

  if (cleanPartial) {
    lines.push('', '### 前任已产出的部分进展/发现', cleanPartial)
  }

  lines.push('', '### 接棒纪律（必须遵守）')
  if (isBuild) {
    lines.push(
      '1. **先核验再续做（不要盲目推倒重来）**：请先运行 `git status` 与 `git diff` 检查前任在当前工作树留下的半成品改动；',
      '2. 保留正确且有价值的进展并继续补完剩余需求与测试；若发现某处半成品语法破坏或偏离约束，仅局部回退/修复问题 hunk 后再继续；',
      '3. 最终跑完验证并按原始任务要求输出完整验收结果。'
    )
  } else {
    lines.push(
      '1. 充分复用前任已核实的证据与部分结论，不要重复做已经确认完毕的扫描；',
      '2. 补齐剩余未完成的核查维度，并在规定时间内收敛输出完整最终结论。'
    )
  }

  const promptBlock = lines.join('\n')
  const packet = {
    version: MIDRUN_HANDOFF_VERSION,
    handoffId,
    jobId: String(jobId || ''),
    title: String(title || ''),
    role: String(role || 'implement'),
    mode: String(mode || 'build'),
    reason: cleanReason,
    error: cleanError,
    elapsedSec: Math.max(0, Math.round(Number(elapsedSec) || 0)),
    relayAttempt,
    maxRelays,
    prevAgent: {
      agentId: String(prevAgentId || ''),
      label: String(prevAgentLabel || prevAgentId || ''),
      vendor: String(prevVendor || '').toLowerCase(),
      model: String(prevModel || '')
    },
    worktreeState: wt,
    partialOutputTail: cleanPartial,
    outputFilePath: outputFilePath || null,
    logPath: logPath || null,
    createdAt: now,
    promptBlock
  }
  return packet
}

/**
 * Strip any previously prepended `[MID-RUN CHECKPOINT HANDOFF ...]` wrapper so multi-hop
 * relays (hop 1 -> hop 2) never stack duplicate handoff headers endlessly.
 */
export function stripPriorMidRunHandoffHeader(promptText = '') {
  const txt = String(promptText || '')
  const marker = '\n\n---\n### 原始任务要求\n'
  const idx = txt.indexOf(marker)
  if (idx >= 0 && txt.startsWith('[MID-RUN CHECKPOINT HANDOFF')) {
    return txt.slice(idx + marker.length).trim()
  }
  const enMarker = '\n\n---\n### Original Task\n'
  const enIdx = txt.indexOf(enMarker)
  if (enIdx >= 0 && txt.startsWith('[MID-RUN CHECKPOINT HANDOFF')) {
    return txt.slice(enIdx + enMarker.length).trim()
  }
  return txt.trim()
}

/**
 * Persist handoff artifact atomically (`0600`) to `scratch/handoff-<jobId>.md` and
 * publish a concise `kind: 'handoff'` entry onto the thread's Session Blackboard.
 */
export function persistMidRunHandoffArtifact(
  packet,
  { scratchDir = '', threadId = '', threadsBaseDir = undefined, worktreePath = '' } = {}
) {
  let handoffPath = null
  if (scratchDir && packet?.promptBlock) {
    try {
      fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 })
      const safeTag = String(packet.jobId || packet.handoffId || 'job').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48)
      handoffPath = path.join(scratchDir, `handoff-${safeTag}.md`)
      const tmp = `${handoffPath}.${process.pid}.${crypto.randomBytes(2).toString('hex')}.tmp`
      fs.writeFileSync(tmp, `${packet.promptBlock}\n`, { mode: 0o600 })
      fs.renameSync(tmp, handoffPath)
    } catch {
      handoffPath = null
    }
  }
  if (threadId && packet) {
    try {
      const dirtyCount = packet.worktreeState?.dirtyFiles?.length || 0
      const commitCount = packet.worktreeState?.newCommits?.length || 0
      upsertBlackboardEntry(
        threadId,
        {
          kind: 'handoff',
          key: `handoff-${packet.jobId || packet.handoffId}`,
          summary: `${packet.title || packet.jobId} interrupted (${packet.reason}) by ${packet.prevAgent?.agentId || 'worker'}; dirty=${dirtyCount}, commits=${commitCount}`,
          detail: [
            handoffPath ? `handoff: ${handoffPath}` : '',
            packet.error ? `error: ${packet.error.slice(0, 160)}` : '',
            packet.partialOutputTail ? packet.partialOutputTail.slice(0, 260) : ''
          ]
            .filter(Boolean)
            .join(' | '),
          author: packet.prevAgent?.agentId || 'worker',
          commitSha: packet.worktreeState?.currentHead || '',
          paths: (packet.worktreeState?.dirtyFiles || []).map((f) => f.replace(/^[A-Z?]{1,2}\s+/, '')).slice(0, 12),
          ...(worktreePath ? { worktreePath, scope: 'repo' } : {}),
          status: 'active'
        },
        { baseDir: threadsBaseDir }
      )
    } catch {
      // fail-open on blackboard sync
    }
  }
  return { handoffPath }
}

/**
 * Layer B (`async-job-plane.mjs`) autonomous mid-run checkpoint handoff relay:
 * When an individual worker fails due to timeout, stall watchdog kill, or quota exhaustion
 * under `autonomousDelivery !== false`, captures & persists the checkpoint and automatically
 * dispatches a different-vendor replacement worker (up to `MAX_MIDRUN_HANDOFF_RELAYS = 2`).
 */
export async function handleMidRunHandoffRelay({
  liveThread,
  job,
  res,
  isStallWakeup = false,
  worktreeInfo,
  brain,
  hostId,
  policy = {},
  scratchDir = '',
  threadsBaseDir = undefined,
  parseCommandSpecFn = null,
  dispatchAutoWaveFn = null,
  activeAborts = null,
  setThreads = null,
  getThreads = null,
  recordThreadEvent = null,
  persistAndNotify = null,
  now = Date.now()
} = {}) {
  if (!liveThread || !job || job.cancelled || res?.ok || res?.cancelled) {
    return { handled: false, action: 'not_eligible' }
  }
  const p = job.pill || {}
  const errText = String(res?.error || p.error || '').trim()
  const partialRaw = readBestDiskEvidence(
    String(res?.output || p.output || p.progressTail || ''),
    { outputFilePath: p.outputFilePath || '', digestPath: p.digestPath || '', logPath: p.logPath || '' },
    4000
  )
  const reason = classifyInterruptionReason(`${errText}\n${partialRaw.slice(-400)}`, {
    timedOut: Boolean(res?.timedOut),
    isStall: Boolean(isStallWakeup)
  })
  // Only auto-relay on mid-run timeout, stall, or quota exhaustion (regular code/test failures go to Brain)
  if (!['quota_exhausted', 'timeout', 'stall'].includes(reason)) {
    return { handled: false, action: 'non_interruption_failure', reason }
  }

  const parsedSpec = typeof parseCommandSpecFn === 'function' ? parseCommandSpecFn(job.command || p.command || '') : null
  const prevRelayMeta = job.handoffRelay || {}
  const prevRelayCount = Math.max(0, Number(prevRelayMeta.relayAttempt || 0))
  const nextRelayAttempt = prevRelayCount + 1
  const elapsedSec = job.startedAt ? Math.max(1, Math.round((now - job.startedAt) / 1000)) : 0
  const effectiveCwd = job.isolatedWorktreePath || worktreeInfo?.path || ''
  const beforeHead = prevRelayMeta.beforeHead || job.beforeHead || null

  const packet = buildMidRunHandoffPacket({
    jobId: job.id,
    title: p.title || job.title || '后台任务',
    role: parsedSpec?.role || p.workerRole || 'implement',
    mode: parsedSpec?.mode || p.execMode || 'build',
    prevAgentId: p.agentId || job.agentId || '',
    prevAgentLabel: p.agentLabel || p.agentId || '',
    prevVendor: p.vendor || job.vendor || '',
    prevModel: p.modelUsed || '',
    reason,
    error: errText,
    elapsedSec,
    cwd: effectiveCwd,
    beforeHead,
    partialOutput: partialRaw,
    outputFilePath: p.outputFilePath || '',
    logPath: p.logPath || '',
    relayAttempt: nextRelayAttempt,
    maxRelays: MAX_MIDRUN_HANDOFF_RELAYS,
    now
  })

  const { handoffPath } = persistMidRunHandoffArtifact(packet, {
    scratchDir,
    threadId: liveThread.id,
    threadsBaseDir,
    worktreePath: effectiveCwd
  })

  recordThreadEvent?.(liveThread.id, {
    turnId: job.turnId || null,
    worktreePath: effectiveCwd || worktreeInfo?.path || null,
    worktreeName: worktreeInfo?.displayName || '',
    type: 'worker.handoff_created',
    payload: {
      handoffId: packet.handoffId,
      fromJobId: job.id,
      fromAgentId: packet.prevAgent.agentId || null,
      fromVendor: packet.prevAgent.vendor || null,
      reason,
      relayAttempt: nextRelayAttempt,
      dirtyFilesCount: packet.worktreeState?.dirtyFiles?.length || 0,
      newCommitsCount: packet.worktreeState?.newCommits?.length || 0,
      handoffPath
    }
  })

  if (
    policy?.autonomousDelivery !== true ||
    nextRelayAttempt > MAX_MIDRUN_HANDOFF_RELAYS ||
    typeof dispatchAutoWaveFn !== 'function' ||
    !parsedSpec?.prompt
  ) {
    return {
      handled: false,
      action: nextRelayAttempt > MAX_MIDRUN_HANDOFF_RELAYS ? 'relay_cap_reached' : 'handoff_persisted_only',
      handoffPath,
      packet
    }
  }

  const origPrompt = stripPriorMidRunHandoffHeader(parsedSpec.prompt)
  const relayBrief = `${packet.promptBlock}\n\n---\n### 原始任务要求\n${origPrompt}`
  const excludeSet = new Set(
    [
      ...(Array.isArray(parsedSpec.excludeVendors) ? parsedSpec.excludeVendors : []),
      ...(Array.isArray(prevRelayMeta.triedVendors) ? prevRelayMeta.triedVendors : []),
      packet.prevAgent.vendor,
      packet.prevAgent.agentId
    ]
      .map((v) => String(v || '').trim().toLowerCase())
      .filter(Boolean)
  )
  const relayLabel = `${String(p.title || '后台任务').replace(/\s*\(接力\d+\)$/, '')} (接力${nextRelayAttempt})`.slice(0, 64)
  const workerSpec = {
    action: 'dispatch_worker',
    role: parsedSpec.role || 'implement',
    mode: parsedSpec.mode || (['research', 'architect', 'review'].includes(parsedSpec.role) ? 'plan' : 'build'),
    effort: parsedSpec.effort || 'medium',
    label: relayLabel,
    brief: relayBrief,
    agent: 'auto',
    subagents: 'auto',
    excludeVendors: Array.from(excludeSet),
    ...(p.outputFilePath ? { outputFile: path.basename(p.outputFilePath) } : {}),
    _handoffRelay: {
      relayAttempt: nextRelayAttempt,
      originJobId: prevRelayMeta.originJobId || job.id,
      triedVendors: Array.from(excludeSet),
      beforeHead: beforeHead || packet.worktreeState?.currentHead || null,
      handoffPath
    }
  }

  const autoMsg = {
    id: `m_a_${now.toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
    role: 'assistant',
    status: 'thinking',
    engine: 'freehand',
    isAsyncWakeup: true,
    wakeupJobId: job.id,
    wakeupJobTitle: relayLabel,
    wakeupJobStatus: 'done',
    wakeupWorkerLabel: relayLabel,
    worktreePath: effectiveCwd || worktreeInfo?.path || null,
    worktreeName: worktreeInfo?.displayName || '',
    intro: `前任 Worker（${packet.prevAgent.label || packet.prevAgent.agentId}）因 ${reason} 中断，已生成断点交接包并自动交由备用厂商续跑（第 ${nextRelayAttempt}/${MAX_MIDRUN_HANDOFF_RELAYS} 棒）…`,
    content: '',
    delegations: [],
    meter: null,
    diffStat: '',
    error: null,
    createdAt: now,
    finishedAt: null
  }
  liveThread.messages.push(autoMsg)
  liveThread.updatedAt = now
  if (typeof setThreads === 'function' && typeof getThreads === 'function') {
    setThreads([liveThread, ...getThreads().filter((t) => t.id !== liveThread.id)])
  }
  const ac = new AbortController()
  activeAborts?.set?.(liveThread.id, ac)
  persistAndNotify?.()
  try {
    const autoRes = await dispatchAutoWaveFn({
      thread: liveThread,
      wave: { index: 0, label: relayLabel, wakeupPolicy: 'each', workers: [workerSpec] },
      settledWave: null,
      pipelineOwnership: job.pipelineOwnership || null,
      assistantMsg: autoMsg,
      worktreeInfo: effectiveCwd && worktreeInfo ? { ...worktreeInfo, path: effectiveCwd } : worktreeInfo,
      brain,
      hostId,
      signal: ac.signal
    })
    const relayJobId = Array.isArray(autoRes?.spawnedJobIds) ? autoRes.spawnedJobIds[0] || null : null
    if (autoRes?.ok && autoRes?.dispatched && relayJobId) {
      recordThreadEvent?.(liveThread.id, {
        turnId: autoMsg.id,
        worktreePath: effectiveCwd || worktreeInfo?.path || null,
        worktreeName: worktreeInfo?.displayName || '',
        type: 'worker.handoff_dispatched',
        payload: {
          handoffId: packet.handoffId,
          fromJobId: job.id,
          relayJobId,
          reason,
          relayAttempt: nextRelayAttempt,
          excludedVendors: Array.from(excludeSet),
          handoffPath
        }
      })
      persistAndNotify?.()
      return { handled: true, action: 'handoff_relay_dispatched', relayJobId, handoffPath, packet }
    }
    liveThread.messages = liveThread.messages.filter((m) => m.id !== autoMsg.id)
    return { handled: false, action: 'handoff_relay_dispatch_failed', handoffPath, packet }
  } catch {
    liveThread.messages = liveThread.messages.filter((m) => m.id !== autoMsg.id)
    return { handled: false, action: 'handoff_relay_dispatch_failed', handoffPath, packet }
  } finally {
    if (activeAborts?.get?.(liveThread.id) === ac) activeAborts.delete(liveThread.id)
  }
}

const POST_RESTART_RECOVERY_WINDOW_MS = 6 * 60 * 60 * 1000

/**
 * Settle stale `working` pills for jobs interrupted by an Orca/plugin restart, capture & persist
 * deterministic Mid-Run Checkpoint Handoffs for each interrupted task, and (when autonomous
 * delivery is active on a recently active thread) schedule ONE consolidated post-restart
 * recovery wakeup so the pipeline resumes cleanly instead of freezing silently.
 */
export function schedulePostRestartRecovery({
  recoveredByThread = {},
  threads = [],
  threadsBaseDir = '',
  superAgent = null,
  resolvePolicyForWorktree = null,
  resolveWorktreeInfo = null,
  findUnansweredAttentionFn = null,
  isStopped = () => false,
  enqueueThreadBrainTurn = null,
  getRunTurnInBackground = null,
  activeAborts = null,
  setThreads = null,
  getThreads = null,
  recordThreadEvent = null,
  persistAndNotify = null,
  SUPERVISOR_BRAINS = [],
  getLocalHostIdFn = null,
  delayMs = 3500,
  now = Date.now()
} = {}) {
  const entries = Object.entries(recoveredByThread || {}).filter(([, list]) => Array.isArray(list) && list.length > 0)
  if (entries.length === 0) return { scheduledThreads: [], handoffCount: 0, timers: [] }

  const scheduledThreads = []
  const timers = []
  let handoffCount = 0
  let mutatedDisk = false

  for (const [threadId, orphans] of entries) {
    const th = (threads || []).find((t) => t?.id === threadId)
    if (!th) continue

    const orphanJobIds = new Set(orphans.map((o) => o?.jobId).filter(Boolean))
    const orphanTurnPills = new Set(orphans.map((o) => (o?.turnId && o?.pillKey ? `${o.turnId}:${o.pillKey}` : '')).filter(Boolean))
    const pillByOrphan = new Map()

    for (const m of th.messages || []) {
      if (m?.role !== 'assistant' || !Array.isArray(m.delegations)) continue
      for (const d of m.delegations) {
        if (!d) continue
        const keyHit = m.id && d.key && orphanTurnPills.has(`${m.id}:${d.key}`)
        const idHit = d.jobId && orphanJobIds.has(d.jobId)
        if (!idHit && !keyHit) continue
        if (d.status === 'working') {
          d.status = 'cancelled'
          d.error = '插件重启中断'
          d.finishedAt = d.finishedAt || now
          mutatedDisk = true
        }
        pillByOrphan.set(d.jobId || `${m.id}:${d.key}`, d)
      }
    }

    const scratchDir = threadsBaseDir ? path.join(threadsBaseDir, threadId, 'scratch') : ''
    const wtPath = th.worktreePath || ''
    const handoffSummaries = []

    for (const orph of orphans) {
      const pill = pillByOrphan.get(orph.jobId) || pillByOrphan.get(`${orph.turnId}:${orph.pillKey}`) || null
      const partialRaw = readBestDiskEvidence(
        String(pill?.output || pill?.progressTail || ''),
        { outputFilePath: pill?.outputFilePath || '', digestPath: pill?.digestPath || '', logPath: pill?.logPath || '' },
        2400
      )
      const packet = buildMidRunHandoffPacket({
        jobId: orph.jobId || `restart_${handoffCount + 1}`,
        title: orph.title || pill?.title || '中断任务',
        role: pill?.workerRole || 'implement',
        mode: pill?.execMode || 'build',
        prevAgentId: orph.agentId || pill?.agentId || '',
        prevAgentLabel: pill?.agentLabel || orph.agentId || '',
        prevVendor: pill?.vendor || '',
        prevModel: pill?.modelUsed || '',
        reason: 'plugin_restart',
        error: 'Orca 或插件重启导致前任后台任务中断',
        elapsedSec: pill?.startedAt ? Math.max(1, Math.round((now - pill.startedAt) / 1000)) : 0,
        cwd: wtPath,
        partialOutput: partialRaw,
        outputFilePath: pill?.outputFilePath || '',
        logPath: pill?.logPath || '',
        relayAttempt: 1,
        maxRelays: MAX_MIDRUN_HANDOFF_RELAYS,
        now
      })
      const { handoffPath } = persistMidRunHandoffArtifact(packet, {
        scratchDir,
        threadId,
        threadsBaseDir: threadsBaseDir || undefined,
        worktreePath: wtPath
      })
      handoffCount += 1
      recordThreadEvent?.(threadId, {
        turnId: orph.turnId || null,
        worktreePath: wtPath || null,
        worktreeName: th.worktreeName || '',
        type: 'worker.handoff_created',
        payload: {
          handoffId: packet.handoffId,
          fromJobId: orph.jobId || null,
          fromAgentId: packet.prevAgent.agentId || null,
          reason: 'plugin_restart',
          dirtyFilesCount: packet.worktreeState?.dirtyFiles?.length || 0,
          newCommitsCount: packet.worktreeState?.newCommits?.length || 0,
          handoffPath
        }
      })
      handoffSummaries.push({
        jobId: orph.jobId || null,
        title: packet.title,
        agentId: packet.prevAgent.agentId || 'unknown',
        handoffPath,
        dirtyFiles: packet.worktreeState?.dirtyFiles || [],
        newCommits: packet.worktreeState?.newCommits || [],
        outputFilePath: pill?.outputFilePath || null
      })
    }

    const updatedAgeMs = Math.max(0, now - Number(th.updatedAt || now))
    if (
      updatedAgeMs > POST_RESTART_RECOVERY_WINDOW_MS ||
      typeof enqueueThreadBrainTurn !== 'function' ||
      typeof getRunTurnInBackground !== 'function'
    ) {
      continue
    }

    scheduledThreads.push(threadId)
    const timer = setTimeout(() => {
      if (isStopped()) return
      enqueueThreadBrainTurn(threadId, async () => {
        if (isStopped()) return
        const liveThreads = typeof getThreads === 'function' ? getThreads() : threads
        const liveThread = liveThreads.find((t) => t?.id === threadId)
        if (!liveThread) return
        if (typeof findUnansweredAttentionFn === 'function' && findUnansweredAttentionFn(liveThread)) return
        if (activeAborts?.has?.(threadId)) return

        const saSnap = superAgent?.getSnapshot?.() || { roster: [], worktrees: [], policy: {} }
        const wtInfo =
          typeof resolveWorktreeInfo === 'function'
            ? resolveWorktreeInfo(liveThread.worktreeSelector, '', saSnap, {
                fallbackPath: liveThread.worktreePath,
                fallbackName: liveThread.worktreeName
              })
            : { path: liveThread.worktreePath || '', displayName: liveThread.worktreeName || '' }
        const effPolicy =
          typeof resolvePolicyForWorktree === 'function'
            ? resolvePolicyForWorktree(saSnap.policy || {}, wtInfo)
            : saSnap.policy || {}
        if (effPolicy?.autoPaused === true || effPolicy?.autonomousDelivery === false) return

        const brain = SUPERVISOR_BRAINS.find((b) => b.id === liveThread.brainId) || SUPERVISOR_BRAINS[0] || { id: 'deepseek-flash', label: 'DeepSeek' }
        const hostId = liveThread.targetHost || (typeof getLocalHostIdFn === 'function' ? getLocalHostIdFn() : 'local')
        const ts = Date.now()
        const lines = [
          `[POST-RESTART AUTONOMOUS RECOVERY · ${handoffSummaries.length} interrupted worker(s)]`,
          'Orca 或插件刚刚重启，以下上次未收口的后台任务已被自动采集断点交接包：',
          ...handoffSummaries.map(
            (h, idx) =>
              `${idx + 1}. **${h.title}**（前任：${h.agentId}${h.outputFilePath ? `，输出目标：${h.outputFilePath}` : ''}）` +
              (h.handoffPath ? ` — 断点交接包：\`${h.handoffPath}\`` : '') +
              (h.dirtyFiles.length > 0 ? `（worktree 留有 ${h.dirtyFiles.length} 处未提交改动）` : '')
          ),
          '',
          '请立即根据断点交接包与当前仓库状态判断每项是否已完成：未完成的切片请直接并行续派（在 brief 中明确要求接任者先检查已有 worktree diff/交接包、保留有效进度再补完，禁止向用户弹窗确认）。',
          formatGoalLedgerContextBlock(liveThread) || null
        ].filter((x) => x !== null)
        const wakeupPrompt = lines.join('\n')
        const wakeupMsg = {
          id: `m_a_${ts.toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
          role: 'assistant',
          status: 'thinking',
          engine: 'freehand',
          isAsyncWakeup: true,
          wakeupJobTitle: `重启恢复 (${handoffSummaries.length} 项中断任务)`,
          wakeupJobStatus: 'done',
          wakeupWorkerLabel: '重启自愈',
          worktreePath: wtInfo?.path || null,
          worktreeName: wtInfo?.displayName || '',
          intro: `检测到插件重启中断了 ${handoffSummaries.length} 个后台任务，已打包断点交接并自动唤醒主管续跑…`,
          content: '',
          delegations: [],
          meter: null,
          diffStat: '',
          error: null,
          createdAt: ts,
          finishedAt: null
        }
        liveThread.messages.push(wakeupMsg)
        liveThread.updatedAt = ts
        if (typeof setThreads === 'function') {
          setThreads([liveThread, ...liveThreads.filter((t) => t.id !== liveThread.id)])
        }
        const ac = new AbortController()
        activeAborts?.set?.(liveThread.id, ac)
        recordThreadEvent?.(liveThread.id, {
          turnId: wakeupMsg.id,
          worktreePath: wtInfo?.path || null,
          worktreeName: wtInfo?.displayName || '',
          type: 'job.restart_recovery_triggered',
          payload: {
            interruptedCount: handoffSummaries.length,
            jobIds: handoffSummaries.map((h) => h.jobId).filter(Boolean),
            handoffPaths: handoffSummaries.map((h) => h.handoffPath).filter(Boolean)
          }
        })
        persistAndNotify?.()
        const runTurn = getRunTurnInBackground()
        if (typeof runTurn === 'function') {
          await runTurn(liveThread, wakeupPrompt, wakeupMsg, {
            worktreeInfo: wtInfo,
            brainId: brain.id,
            targetHost: hostId,
            signal: ac.signal
          })
        }
      })
    }, Math.max(0, Number(delayMs) || 0))
    timer.unref?.()
    timers.push(timer)
  }

  if (mutatedDisk) persistAndNotify?.()
  return { scheduledThreads, handoffCount, timers }
}
