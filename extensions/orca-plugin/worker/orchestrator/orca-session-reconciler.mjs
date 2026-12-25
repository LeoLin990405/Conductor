/**
 * worker/orchestrator/orca-session-reconciler.mjs — Orca Native Session Reconciliation
 * & Completed-Work Duplicate-Dispatch Guard (v14.3.0)
 *
 * Pure orchestrator leaf module (imports ONLY `node:*` and `../runtime/index.mjs`;
 * zero sibling orchestrator imports -> SPEC-v140 INV-SDD-3 acyclic DAG).
 *
 * Solves the split-brain where Conductor's `sa-worker` wrapper exits early (watchdog kill,
 * plugin restart, or cancel) while Orca Desktop's native agent session continues running to
 * completion inside Orca Desktop, causing Super-Agent on "请继续" to blindly re-dispatch
 * work that Claude/Codex/Step-5 ALREADY finished:
 *   1. `reconcileThreadOrcaSessions`: queries live Orca sessions for the thread's worktree,
 *      harvests finished outputs into matching interrupted/failed pills + scratch `--output-file`,
 *      and emits a `[Orca 原生会话实况核对]` grounding block for the Brain turn.
 *   2. `findDuplicateCompletedOrActiveDispatch`: deterministic pre-dispatch dedup check that
 *      short-circuits duplicate dispatches targeting an already-completed `outputFile`, an
 *      already-completed normalized task title, or a still-`working` Orca native session.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  listOrcaWorktreeSessions,
  readOrcaSessionFinalResult,
  resolveProfile
} from '../runtime/index.mjs'

const TRIVIAL_SESSION_RE = /^(?:ping\b|do not call any tool\b)/i
const COMMIT_HASH_RE = /\b[0-9a-f]{7,10}\b/gi
const FILE_OR_BRANCH_RE = /(?:scratch\/[a-zA-Z0-9._/-]+|(?:fix|feat|refactor|chore|codex|claude)\/[a-zA-Z0-9._/-]+|[a-zA-Z0-9_-]+\.(?:md|mjs|js|ts|py|json))/gi
const NOISE_TITLE_SUFFIX_RE = /\s*[（(](?:接力\s*\d+|第[一二三四五六七八九十\d]+[路任轮]|重试\s*\d*|隔离分支(?:[·•][^）)]*)?|只读|retry\s*\d*)[）)]/gi

function cleanOneLine(raw, maxLen = 140) {
  const s = String(raw || '').replace(/\s+/g, ' ').trim()
  return s.length > maxLen ? `${s.slice(0, Math.max(1, maxLen - 1))}…` : s
}

export function normalizeDedupTaskTitle(rawTitle = '') {
  return String(rawTitle || '')
    .replace(NOISE_TITLE_SUFFIX_RE, '')
    .replace(/[（()）[\]【】`"'·•\s_-]+/g, '')
    .trim()
    .toLowerCase()
}

function extractTaskAnchors(text = '') {
  const s = String(text || '')
  const strong = new Set()
  for (const m of s.matchAll(COMMIT_HASH_RE)) strong.add(m[0].toLowerCase())
  for (const m of s.matchAll(FILE_OR_BRANCH_RE)) strong.add(path.basename(m[0]).toLowerCase())
  const tokens = new Set()
  for (const m of s.toLowerCase().matchAll(/[a-z0-9]{3,}|[\u4e00-\u9fff]{2,4}/g)) {
    const t = m[0]
    if (!['the', 'and', 'for', 'with', '只读', '规划', '模式', '严禁', '修改', '仓库', '文件', '基于', '已完成', '隔离', '分支', '任务'].includes(t)) {
      tokens.add(t)
    }
  }
  return { strong, tokens }
}

function resolveCanonicalOrcaAgent(agentId = '') {
  const prof = resolveProfile(agentId)
  if (prof?.orcaAgent) return String(prof.orcaAgent).toLowerCase()
  return String(agentId || '').trim().toLowerCase()
}

function collectThreadPills(thread) {
  const out = []
  for (const msg of Array.isArray(thread?.messages) ? thread.messages : []) {
    for (const key of ['delegations', 'steps']) {
      if (!Array.isArray(msg?.[key])) continue
      for (const p of msg[key]) {
        if (p && typeof p === 'object') out.push(p)
      }
    }
  }
  return out
}

function safeWriteHarvestedOutput(filePath, scratchDir, content) {
  if (!filePath || !scratchDir || !content) return false
  try {
    const resolvedDir = fs.realpathSync(path.resolve(scratchDir))
    const rawTarget = path.resolve(filePath)
    const parentReal = fs.realpathSync(path.dirname(rawTarget))
    const resolvedTarget = path.join(parentReal, path.basename(rawTarget))
    if (!resolvedTarget.startsWith(`${resolvedDir}${path.sep}`)) return false
    if (fs.existsSync(resolvedTarget)) {
      const lst = fs.lstatSync(resolvedTarget)
      if (lst.isSymbolicLink() || lst.size >= 80) return false
    }
    const tmp = `${resolvedTarget}.harvest.${process.pid}.tmp`
    fs.writeFileSync(tmp, `${String(content).trim()}\n`, { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(tmp, resolvedTarget)
    return true
  } catch {
    return false
  }
}

function matchPillToSession(pill, session) {
  if (pill.orcaSessionId && session.sessionId) {
    return String(pill.orcaSessionId).trim() === String(session.sessionId).trim() ? 100 : 0
  }
  const pillAgent = resolveCanonicalOrcaAgent(pill.agentId)
  if (!pillAgent || !session.agent || pillAgent !== session.agent) return 0
  const pillStart = Number(pill.startedAt || 0)
  if (pillStart > 0 && session.updatedAt > 0 && session.updatedAt < pillStart - 60_000) return 0

  const pillText = `${pill.title || ''} ${pill.command || ''} ${pill.outputFilePath || ''}`
  const sessText = `${session.title || ''}`
  const a1 = extractTaskAnchors(pillText)
  const a2 = extractTaskAnchors(sessText)

  let strongHits = 0
  for (const k of a1.strong) {
    if (a2.strong.has(k)) strongHits += 1
  }
  let tokHits = 0
  for (const t of a1.tokens) {
    if (a2.tokens.has(t)) tokHits += 1
  }
  if (strongHits >= 1) return 20 + strongHits * 10 + tokHits
  if (tokHits >= 2) return tokHits * 4
  return 0
}

function summarizeHarvestedReply(text = '') {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  if (lines.length === 0) return ''
  const verdict = lines.find((l) => /(?:VERDICT:|结论|commit|分支|APPROVE|REJECT)/i.test(l))
  const head = lines[0]
  if (verdict && verdict !== head) {
    return cleanOneLine(`${head} | ${verdict}`, 180)
  }
  return cleanOneLine(lines.slice(0, 2).join(' | '), 180)
}

/**
 * Reconcile Conductor thread pills against live Orca Desktop native sessions for `worktreePath`.
 * - Harvests finished Orca sessions back into interrupted/failed pills (+ `--output-file`).
 * - Surfaces recently completed & still-working Orca sessions as a Brain grounding block so
 *   Super-Agent never re-dispatches already-finished or still-running work on "请继续".
 */
export async function reconcileThreadOrcaSessions({
  thread,
  worktreePath = '',
  scratchDir = '',
  activeJobs = null,
  listSessionsFn = listOrcaWorktreeSessions,
  readSessionFn = readOrcaSessionFinalResult,
  recordThreadEvent = null,
  nowMs = Date.now(),
  maxAgeMs = 6 * 3600_000
} = {}) {
  const empty = {
    reconciled: [],
    doneSessions: [],
    workingSessions: [],
    sessions: [],
    block: ''
  }
  if (!thread || !worktreePath) return empty

  // Keep unit tests running against temporary dirs or forced direct-CLI mode zero-network & fast
  if (listSessionsFn === listOrcaWorktreeSessions) {
    if (String(process.env.SA_EXECUTION_BACKEND || '').trim().toLowerCase() === 'direct') return empty
    const resolvedWt = path.resolve(String(worktreePath))
    const tmpBase = path.resolve(os.tmpdir())
    if (resolvedWt.startsWith(`${tmpBase}${path.sep}`) || resolvedWt.startsWith('/tmp/') || resolvedWt.startsWith('/private/tmp/')) {
      return empty
    }
  }

  let sessions = []
  try {
    sessions = await listSessionsFn(worktreePath, { timeoutMs: 3500 })
  } catch {
    return empty
  }
  if (!Array.isArray(sessions) || sessions.length === 0) return empty

  const recentSessions = sessions
    .filter((s) => {
      if (!s || !s.sessionId) return false
      if (TRIVIAL_SESSION_RE.test(s.title || '')) return false
      if (s.updatedAt > 0 && nowMs - s.updatedAt > maxAgeMs) return false
      return s.state === 'done' || s.state === 'working'
    })
    .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0))
    .slice(0, 12)

  if (recentSessions.length === 0) return empty

  const activeSessionIds = new Set()
  const activePillKeys = new Set()
  if (activeJobs instanceof Map) {
    for (const j of activeJobs.values()) {
      if (j && j.status === 'running') {
        if (j.orcaSessionId) activeSessionIds.add(j.orcaSessionId)
        if (j.pill?.orcaSessionId) activeSessionIds.add(j.pill.orcaSessionId)
        if (j.pillKey) activePillKeys.add(j.pillKey)
      }
    }
  }

  const pills = collectThreadPills(thread)
  const candidatePills = pills.filter(
    (p) =>
      p &&
      !p.reconciledFromOrca &&
      !activePillKeys.has(p.key) &&
      ['failed', 'error', 'cancelled', 'working'].includes(String(p.status || '').toLowerCase())
  )

  const reconciled = []
  const doneSessions = []
  const workingSessions = []
  const matchedSessionIds = new Set()

  // Pass 1: Match unfinished/failed Conductor pills to Orca sessions & harvest completed outputs
  for (const pill of candidatePills) {
    let bestSess = null
    let bestScore = 0
    for (const s of recentSessions) {
      if (matchedSessionIds.has(s.sessionId)) continue
      const score = matchPillToSession(pill, s)
      if (score > bestScore) {
        bestScore = score
        bestSess = s
      }
    }
    if (!bestSess || bestScore <= 0) continue
    matchedSessionIds.add(bestSess.sessionId)

    if (bestSess.state === 'done') {
      let readRes = null
      try {
        readRes = await readSessionFn(bestSess.sessionId, { limit: 12, timeoutMs: 4500 })
      } catch {
        readRes = null
      }
      if (readRes?.ok && !readRes.isTransientDisconnect && String(readRes.lastAssistantText || '').trim().length >= 40) {
        const harvested = String(readRes.lastAssistantText).trim()
        pill.status = 'done'
        pill.error = null
        pill.reconciledFromOrca = true
        pill.orcaSessionId = bestSess.sessionId
        pill.output = harvested
        pill.finishedAt = bestSess.updatedAt || nowMs
        const wroteDisk = pill.outputFilePath
          ? safeWriteHarvestedOutput(pill.outputFilePath, scratchDir, harvested)
          : false
        const summary = summarizeHarvestedReply(harvested)
        reconciled.push({
          pillKey: pill.key || '',
          title: pill.title || bestSess.title,
          agentId: pill.agentId || bestSess.agent,
          sessionId: bestSess.sessionId,
          outputFilePath: pill.outputFilePath || null,
          wroteDisk,
          summary
        })
        doneSessions.push({
          ...bestSess,
          linkedTitle: pill.title || bestSess.title,
          outputFilePath: pill.outputFilePath || null,
          summary
        })
        recordThreadEvent?.(thread.id, {
          turnId: null,
          worktreePath,
          worktreeName: thread.worktreeName || '',
          type: 'job.reconciled_from_orca',
          payload: {
            pillKey: pill.key || '',
            title: pill.title || bestSess.title,
            agentId: pill.agentId || bestSess.agent,
            orcaSessionId: bestSess.sessionId,
            outputFilePath: pill.outputFilePath || null,
            wroteDisk,
            summary
          }
        })
      }
    } else if (bestSess.state === 'working') {
      pill.orcaSessionId = bestSess.sessionId
      workingSessions.push({ ...bestSess, linkedTitle: pill.title || bestSess.title })
    }
  }

  // Pass 2: Also surface unlinked recent `done` (read brief summary) and `working` Orca sessions
  for (const s of recentSessions) {
    if (matchedSessionIds.has(s.sessionId) || activeSessionIds.has(s.sessionId)) continue
    if (s.state === 'working') {
      workingSessions.push(s)
    } else if (s.state === 'done' && doneSessions.length < 6) {
      let summary = ''
      try {
        const rr = await readSessionFn(s.sessionId, { limit: 6, timeoutMs: 3500 })
        if (rr?.ok && !rr.isTransientDisconnect && rr.lastAssistantText) {
          summary = summarizeHarvestedReply(rr.lastAssistantText)
        }
      } catch {
        // non-fatal
      }
      doneSessions.push({ ...s, summary })
    }
  }

  const block = buildOrcaSessionsReconcileBlock({ reconciled, doneSessions, workingSessions })
  return {
    reconciled,
    doneSessions,
    workingSessions,
    sessions: recentSessions,
    block
  }
}

export function buildOrcaSessionsReconcileBlock({
  reconciled = [],
  doneSessions = [],
  workingSessions = []
} = {}) {
  if (reconciled.length === 0 && doneSessions.length === 0 && workingSessions.length === 0) return ''
  const lines = ['[Orca 原生会话实况核对 · 严禁重复派发已完成/运行中任务]']
  if (reconciled.length > 0) {
    lines.push('已自动回捞完成的原生会话（原失败/中断状态已更正为 done）：')
    for (const r of reconciled.slice(0, 6)) {
      lines.push(
        `- [done/已回捞] ${cleanOneLine(r.title, 70)} (${r.agentId}, ${r.sessionId})${r.outputFilePath ? ` · 文件=${path.basename(r.outputFilePath)}` : ''}${r.summary ? ` · 摘要: ${r.summary}` : ''}`
      )
    }
  }
  const extraDone = doneSessions.filter((d) => !reconciled.some((r) => r.sessionId === d.sessionId))
  if (extraDone.length > 0) {
    lines.push('Orca 本工作区近期已完成会话：')
    for (const d of extraDone.slice(0, 5)) {
      lines.push(
        `- [done] ${cleanOneLine(d.linkedTitle || d.title, 70)} (${d.agent}, ${d.sessionId})${d.summary ? ` · 摘要: ${d.summary}` : ''}`
      )
    }
  }
  if (workingSessions.length > 0) {
    lines.push('Orca 本工作区仍在运行中的原生会话（勿重复派发同类副本）：')
    for (const w of workingSessions.slice(0, 6)) {
      lines.push(`- [working] ${cleanOneLine(w.linkedTitle || w.title, 70)} (${w.agent}, ${w.sessionId})`)
    }
  }
  lines.push(
    '硬性规则：上述已完成任务严禁重新派发，直接基于其产出/分支/结论推进下一步（审阅、合并或下一波）；仍在运行的会话严禁重复派发。'
  )
  return lines.join('\n')
}

/**
 * Deterministic pre-dispatch duplicate guard:
 * prevents re-dispatching a worker whose exact `outputFile`, normalized `(role, title)`,
 * or live Orca native session is ALREADY completed or actively running (unless `force` / `retry`).
 */
export function findDuplicateCompletedOrActiveDispatch({
  thread,
  act = {},
  spec = null,
  scratchDir = '',
  liveOrcaSessions = []
} = {}) {
  if (!thread || act?.force === true || act?.retry === true) return { duplicate: false }
  const label = String(act?.label || '').trim()
  if (/\[(?:force|retry|强制重跑)\]/i.test(label)) return { duplicate: false }

  const pills = collectThreadPills(thread)
  const donePills = pills.filter((p) => p && String(p.status || '').toLowerCase() === 'done')

  // 1. Exact completed `outputFile` on disk owned by an already-done pill
  const reqOutRaw = String(spec?.outputFile || act?.outputFile || '').trim()
  const reqOutBase = reqOutRaw ? path.basename(reqOutRaw).toLowerCase() : ''
  if (reqOutBase) {
    const matchedOutPill = donePills.find(
      (p) => p.outputFilePath && path.basename(String(p.outputFilePath)).toLowerCase() === reqOutBase
    )
    if (matchedOutPill) {
      let diskText = ''
      try {
        const candidatePath = matchedOutPill.outputFilePath || (scratchDir ? path.join(scratchDir, path.basename(reqOutRaw)) : '')
        if (candidatePath && fs.existsSync(candidatePath) && !fs.lstatSync(candidatePath).isSymbolicLink()) {
          const raw = fs.readFileSync(candidatePath, 'utf8').trim()
          if (raw.length >= 120) diskText = raw
        }
      } catch {
        // ignore
      }
      const existingText = diskText || String(matchedOutPill.output || '').trim()
      if (existingText.length >= 40) {
        return {
          duplicate: true,
          kind: 'completed_output_file',
          existingPill: matchedOutPill,
          outputFilePath: matchedOutPill.outputFilePath || null,
          summary: summarizeHarvestedReply(existingText),
          output: existingText
        }
      }
    }
  }

  // 2. Normalized `(role, title)` match against an already-done / reconciled pill
  const normReqTitle = normalizeDedupTaskTitle(label)
  const reqRole = String(spec?.role || act?.role || '').trim().toLowerCase()
  if (normReqTitle && normReqTitle.length >= 6) {
    const matchedTitlePill = donePills.find((p) => {
      const pNorm = normalizeDedupTaskTitle(p.title || '')
      if (!pNorm || pNorm !== normReqTitle) return false
      const pRole = String(p.workerRole || '').trim().toLowerCase()
      return !reqRole || !pRole || reqRole === pRole
    })
    if (matchedTitlePill) {
      const existingText = String(matchedTitlePill.output || '').trim()
      return {
        duplicate: true,
        kind: 'completed_pill',
        existingPill: matchedTitlePill,
        outputFilePath: matchedTitlePill.outputFilePath || null,
        summary: summarizeHarvestedReply(existingText),
        output: existingText
      }
    }
  }

  // 3. Still-working Orca Desktop native session matching strong anchors of this dispatch
  const workingOrca = (Array.isArray(liveOrcaSessions) ? liveOrcaSessions : []).filter(
    (s) => s && s.state === 'working' && !TRIVIAL_SESSION_RE.test(s.title || '')
  )
  if (workingOrca.length > 0) {
    const reqAnchors = extractTaskAnchors(`${label} ${spec?.prompt || act?.brief || ''} ${reqOutRaw}`)
    for (const s of workingOrca) {
      const sAnchors = extractTaskAnchors(s.title || '')
      let strongHits = 0
      for (const k of reqAnchors.strong) {
        if (sAnchors.strong.has(k)) strongHits += 1
      }
      if (strongHits >= 1) {
        return {
          duplicate: true,
          kind: 'active_orca_session',
          session: s,
          summary: cleanOneLine(`Orca 原生会话 ${s.sessionId} (${s.agent}) 仍在运行中: ${s.title}`, 180)
        }
      }
    }
  }

  return { duplicate: false }
}

/**
 * Compact dispatcher hook: checks whether a worker dispatch duplicates already-completed
 * (or reconciled-from-Orca) work or a still-working Orca native session. When matched,
 * updates `pill` in place, records `step.deduped_already_completed`, and returns a settled
 * `res` object so the caller skips launching a redundant CLI/Orca session.
 */
export function resolveDuplicateDispatchShortCircuit({
  thread,
  act,
  pill,
  spec,
  scratchDir = '',
  worktreeInfo = null,
  turnId = null,
  recordThreadEvent = null,
  persistAndNotify = null
} = {}) {
  const hit = findDuplicateCompletedOrActiveDispatch({
    thread,
    act,
    spec,
    scratchDir,
    liveOrcaSessions: Array.isArray(thread?._lastOrcaWorktreeSessions) ? thread._lastOrcaWorktreeSessions : []
  })
  if (!hit.duplicate) return null
  const now = Date.now()
  if (hit.kind === 'active_orca_session') {
    const msg = `[去重保护 · 跳过重复派发] ${hit.summary}。请等待该原生会话完成或读取其输出，切勿重复派发副本。`
    pill.status = 'done'
    pill.reusedCompletedArtifact = true
    pill.orcaSessionId = hit.session?.sessionId || pill.orcaSessionId || null
    pill.output = msg
    pill.finishedAt = now
    recordThreadEvent?.(thread.id, {
      turnId,
      worktreePath: worktreeInfo?.path || thread.worktreePath || null,
      worktreeName: worktreeInfo?.displayName || thread.worktreeName || '',
      type: 'step.deduped_active_orca_session',
      payload: { pillKey: pill.key || '', title: pill.title || '', orcaSessionId: hit.session?.sessionId || '' }
    })
    persistAndNotify?.()
    return { ok: true, exitCode: 0, output: msg, deduped: true, dedupKind: hit.kind }
  }

  const reusedOut = [
    `[去重保护 · 已复用完成产物，未重复派发] 原任务「${hit.existingPill?.title || pill.title || ''}」已完成${hit.existingPill?.reconciledFromOrca ? '（从 Orca 原生会话自动回捞）' : ''}。`,
    hit.outputFilePath ? `产物文件: ${hit.outputFilePath}` : null,
    hit.output ? `\n${String(hit.output).slice(0, 4000)}` : hit.summary ? `摘要: ${hit.summary}` : null
  ]
    .filter(Boolean)
    .join('\n')
  pill.status = 'done'
  pill.error = null
  pill.reusedCompletedArtifact = true
  pill.outputFilePath = hit.outputFilePath || pill.outputFilePath || null
  pill.orcaSessionId = hit.existingPill?.orcaSessionId || pill.orcaSessionId || null
  pill.output = reusedOut
  pill.finishedAt = now
  recordThreadEvent?.(thread.id, {
    turnId,
    worktreePath: worktreeInfo?.path || thread.worktreePath || null,
    worktreeName: worktreeInfo?.displayName || thread.worktreeName || '',
    type: 'step.deduped_already_completed',
    payload: {
      pillKey: pill.key || '',
      title: pill.title || '',
      kind: hit.kind,
      sourcePillKey: hit.existingPill?.key || '',
      outputFilePath: hit.outputFilePath || null,
      orcaSessionId: hit.existingPill?.orcaSessionId || null
    }
  })
  persistAndNotify?.()
  return { ok: true, exitCode: 0, output: reusedOut, deduped: true, dedupKind: hit.kind }
}
