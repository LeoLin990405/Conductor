/**
 * worker/orchestrator/orca-session-reconciler.mjs — Orca Native Session Reconciliation
 * & Completed-Work Duplicate-Dispatch Guard (v14.3.1)
 *
 * Pure orchestrator leaf module (imports ONLY `node:*` and `../runtime/index.mjs`;
 * zero sibling orchestrator imports -> SPEC-v140 INV-SDD-3 acyclic DAG).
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
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi
const COMMIT_HASH_RE = /\b[0-9a-f]{7,10}\b/gi
const BRANCH_NAME_RE =
  /(?<![a-zA-Z0-9._/-])(?:fix|feat|feature|refactor|chore|hotfix|bugfix|release|codex|claude|evo|exp|work|dev|merge|perf|wip)\/[a-zA-Z0-9][a-zA-Z0-9._/-]*/gi
const SCRATCH_PATH_RE =
  /(?<![a-zA-Z0-9._/-])scratch\/([a-zA-Z0-9][a-zA-Z0-9._-]*\.[a-zA-Z0-9]+)(?![a-zA-Z0-9._/-])/gi
const OUTPUT_FLAG_RE = /(?:--output-file|-o)(?:\s+|=)["']?([^\s"']+)["']?/gi
const MD_FILE_RE = /(?<![a-zA-Z0-9._/-])([a-zA-Z0-9][a-zA-Z0-9._-]*\.md)(?![a-zA-Z0-9._/-])/gi
const CODE_EXT_RE = /\.(?:mjs|cjs|js|jsx|ts|tsx|py|json|md|yml|yaml|css|html|sh|txt|log)$/i
const GENERIC_MD_FILES = new Set(['readme.md', 'changelog.md', 'claude.md', 'agents.md', 'skill.md', 'license.md'])
const NOISE_TITLE_SUFFIX_RE =
  /\s*[（(](?:接力\s*\d+|第[一二三四五六七八九十\d]+[路任轮]|重试\s*\d*|隔离分支(?:[·•][^）)]*)?|只读|retry\s*\d*)[）)]/gi

const MUTATING_ROLES = new Set(['implement', 'debug'])
const MUTATING_INTENT_RE = /\b(?:merge|push)\b|合入|推送|合并/i
const GATE_NEGATION_RE = /(?:无|零|未触发|不触发|未命中|没有|不涉及)\s*红线|不阻塞合并|无阻塞/gi
const GATE_BLOCKED_RE =
  /(?:未合并|未合入|未推送|暂未合并|暂未推送|未执行合并|未执行推送|红线|阻塞合并|暂不合并|拒绝合并|not\s+merged|not\s+pushed|blocked\s+at\s+gate|verdict\s*:\s*(?:reject|block|changes_requested))/i

const RECONCILE_BACKWARD_MS = 60_000
const RECONCILE_FORWARD_MS = 45 * 60_000
const REUSED_ARTIFACT_LIVENESS_LABEL = '已复用已有产物'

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

function extractTaskAnchors(text = '', extraOutputFile = '') {
  const s = String(text || '')
  const commits = new Set()
  const branches = new Set()
  const scratchFiles = new Set()

  for (const m of s.replace(UUID_RE, ' ').matchAll(COMMIT_HASH_RE)) commits.add(m[0].toLowerCase())
  for (const m of s.matchAll(BRANCH_NAME_RE)) {
    const cleaned = m[0].replace(/[.,:;/-]+$/, '').toLowerCase()
    if (cleaned.includes('/') && !CODE_EXT_RE.test(cleaned)) branches.add(cleaned)
  }
  for (const m of s.matchAll(SCRATCH_PATH_RE)) scratchFiles.add(path.basename(m[1]).toLowerCase())
  for (const m of s.matchAll(OUTPUT_FLAG_RE)) {
    const base = path.basename(m[1]).toLowerCase()
    if (base) scratchFiles.add(base)
  }
  for (const m of s.matchAll(MD_FILE_RE)) {
    const base = path.basename(m[1]).toLowerCase()
    if (base && !GENERIC_MD_FILES.has(base)) scratchFiles.add(base)
  }
  if (extraOutputFile) {
    const base = path.basename(String(extraOutputFile).trim()).toLowerCase()
    if (base && !GENERIC_MD_FILES.has(base)) scratchFiles.add(base)
  }
  return { commits, branches, scratchFiles, strong: new Set([...commits, ...branches, ...scratchFiles]) }
}

function countSetOverlap(a, b) {
  let hits = 0
  for (const k of a) if (b.has(k)) hits += 1
  return hits
}

function hasNewCommitOrBranchAnchor(reqAnchors, prevAnchors) {
  for (const c of reqAnchors.commits) if (!prevAnchors.commits.has(c)) return true
  for (const b of reqAnchors.branches) if (!prevAnchors.branches.has(b)) return true
  return false
}

function hasSharedCommitOrBranchAnchor(reqAnchors, prevAnchors) {
  return (
    countSetOverlap(reqAnchors.commits, prevAnchors.commits) > 0 ||
    countSetOverlap(reqAnchors.branches, prevAnchors.branches) > 0
  )
}

function isMutatingDispatch({ act = {}, spec = null } = {}) {
  const role = String(spec?.role || act?.role || '').trim().toLowerCase()
  const mode = String(spec?.mode || act?.mode || '').trim().toLowerCase()
  if (MUTATING_ROLES.has(role) || mode === 'build') return true
  return MUTATING_INTENT_RE.test(`${act?.label || ''} ${spec?.prompt || act?.brief || ''} ${act?.command || ''}`)
}

function isBlockedAtGate(text = '') {
  const s = String(text || '')
  return Boolean(s.trim()) && GATE_BLOCKED_RE.test(s.replace(GATE_NEGATION_RE, ''))
}

function readPillCompletedText(pill, scratchDir = '', fallbackOutRaw = '') {
  let diskText = ''
  try {
    const candidatePath =
      pill?.outputFilePath ||
      (scratchDir && fallbackOutRaw ? path.join(scratchDir, path.basename(fallbackOutRaw)) : '')
    if (candidatePath && fs.existsSync(candidatePath) && !fs.lstatSync(candidatePath).isSymbolicLink()) {
      const raw = fs.readFileSync(candidatePath, 'utf8').trim()
      if (raw.length >= 40) diskText = raw
    }
  } catch {
    // ignore
  }
  const pillOut = String(pill?.output || '').trim()
  return { diskText, pillOut, bestText: diskText.length >= 120 ? diskText : pillOut || diskText }
}

function isPillTrulySuccessful(pill, { diskText = '', pillOut = '' } = {}) {
  if (!pill || String(pill.status || '').toLowerCase() !== 'done' || pill.error) return false
  return !isBlockedAtGate(pillOut) && !isBlockedAtGate(diskText)
}

function resolveCanonicalOrcaAgent(agentId = '') {
  const prof = resolveProfile(agentId)
  return prof?.orcaAgent ? String(prof.orcaAgent).toLowerCase() : String(agentId || '').trim().toLowerCase()
}

function collectThreadPills(thread) {
  const out = []
  for (const msg of Array.isArray(thread?.messages) ? thread.messages : []) {
    for (const key of ['delegations', 'steps']) {
      if (!Array.isArray(msg?.[key])) continue
      for (const p of msg[key]) if (p && typeof p === 'object') out.push(p)
    }
  }
  return out
}

function safeWriteHarvestedOutput(filePath, scratchDir, content) {
  if (!filePath || !scratchDir || !content) return false
  try {
    const resolvedDir = fs.realpathSync(path.resolve(scratchDir))
    const rawTarget = path.resolve(filePath)
    const resolvedTarget = path.join(fs.realpathSync(path.dirname(rawTarget)), path.basename(rawTarget))
    if (!resolvedTarget.startsWith(`${resolvedDir}${path.sep}`)) return false
    if (fs.existsSync(resolvedTarget)) {
      const lst = fs.lstatSync(resolvedTarget)
      if (lst.isSymbolicLink() || lst.size >= 80) return false
    }
    const tmp = `${resolvedTarget}.harvest.${process.pid}.tmp`
    fs.writeFileSync(tmp, `${String(content).trim()}\n`, { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(tmp, resolvedTarget)
    return true
  } catch { return false }
}

function matchPillToSession(pill, session) {
  if (pill.orcaSessionId) {
    return session.sessionId && String(pill.orcaSessionId).trim() === String(session.sessionId).trim() ? 100 : 0
  }
  const pillAgent = resolveCanonicalOrcaAgent(pill.agentId)
  const sessAgent = String(session.agent || '').trim().toLowerCase()
  if (!pillAgent || !sessAgent || pillAgent !== sessAgent) return 0

  // Strict time-window guard: [pill.startedAt - 60s, (pill.finishedAt || pill.startedAt) + 45m]
  const pillStart = Number(pill.startedAt || 0)
  const pillEnd = Number(pill.finishedAt || pillStart || 0)
  const sessUpdated = Number(session.updatedAt || 0)
  if (pillStart <= 0 || sessUpdated <= 0) return 0
  if (sessUpdated < pillStart - RECONCILE_BACKWARD_MS || sessUpdated > pillEnd + RECONCILE_FORWARD_MS) return 0

  // Legacy pills without orcaSessionId require >= 1 exact strong anchor (commit, branch, or scratch filename).
  const a1 = extractTaskAnchors(`${pill.title || ''} ${pill.command || ''}`, pill.outputFilePath || '')
  const a2 = extractTaskAnchors(`${session.title || ''}`)
  const commitHits = countSetOverlap(a1.commits, a2.commits)
  const branchHits = countSetOverlap(a1.branches, a2.branches)
  const fileHits = countSetOverlap(a1.scratchFiles, a2.scratchFiles)

  if (a1.commits.size > 0 && a2.commits.size > 0 && commitHits === 0) return 0
  if (a1.branches.size > 0 && a2.branches.size > 0 && branchHits === 0) return 0
  const strongHits = commitHits + branchHits + fileHits
  return strongHits >= 1 ? 20 + commitHits * 15 + branchHits * 12 + fileHits * 10 : 0
}

function summarizeHarvestedReply(text = '') {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  if (lines.length === 0) return ''
  const verdict = lines.find((l) => /(?:VERDICT:|结论|commit|分支|APPROVE|REJECT)/i.test(l))
  return verdict && verdict !== lines[0]
    ? cleanOneLine(`${lines[0]} | ${verdict}`, 180)
    : cleanOneLine(lines.slice(0, 2).join(' | '), 180)
}

/**
 * Reconcile Conductor thread pills against live Orca Desktop native sessions for `worktreePath`.
 * Enforces strict 1-to-1 lifetime ownership (`claimedSessionIds`), harvests finished outputs into
 * interrupted/failed pills, and emits `[Orca 原生会话实况核对]` for the Brain turn.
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
  const empty = { reconciled: [], doneSessions: [], workingSessions: [], sessions: [], block: '' }
  if (!thread || !worktreePath) return empty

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
      if (!s || !s.sessionId || TRIVIAL_SESSION_RE.test(s.title || '')) return false
      if (s.updatedAt > 0 && nowMs - s.updatedAt > maxAgeMs) return false
      return s.state === 'done' || s.state === 'working'
    })
    .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0))
    .slice(0, 12)
  if (recentSessions.length === 0) return empty

  const activeSessionIds = new Set()
  const activePillKeys = new Set()
  const claimedSessionIds = new Set()
  const jobIter = activeJobs instanceof Map ? activeJobs.values() : Array.isArray(activeJobs) ? activeJobs : []
  for (const j of jobIter) {
    if (!j || typeof j !== 'object') continue
    const jSid = j.orcaSessionId ? String(j.orcaSessionId).trim() : ''
    const pSid = j.pill?.orcaSessionId ? String(j.pill.orcaSessionId).trim() : ''
    if (jSid) claimedSessionIds.add(jSid)
    if (pSid) claimedSessionIds.add(pSid)
    const jStatus = String(j.status || '').toLowerCase()
    if (!jStatus || jStatus === 'running' || jStatus === 'queued') {
      if (jSid) activeSessionIds.add(jSid)
      if (pSid) activeSessionIds.add(pSid)
      if (j.pillKey) activePillKeys.add(j.pillKey)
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
  const candidateSet = new Set(candidatePills)
  const candidateSessionOwner = new Map()
  for (const p of pills) {
    const sid = p?.orcaSessionId ? String(p.orcaSessionId).trim() : ''
    if (!sid) continue
    if (!candidateSet.has(p)) claimedSessionIds.add(sid)
    else if (!claimedSessionIds.has(sid) && !candidateSessionOwner.has(sid)) candidateSessionOwner.set(sid, p)
  }

  const orderedCandidates = [
    ...candidatePills.filter((p) => Boolean(p.orcaSessionId)),
    ...candidatePills.filter((p) => !p.orcaSessionId)
  ]
  const reconciled = []
  const doneSessions = []
  const workingSessions = []
  const matchedSessionIds = new Set()

  // Pass 1: Match unfinished/failed Conductor pills to unclaimed Orca sessions & harvest outputs
  for (const pill of orderedCandidates) {
    let bestSess = null
    let bestScore = 0
    for (const s of recentSessions) {
      const sid = String(s.sessionId || '').trim()
      if (!sid || matchedSessionIds.has(sid) || claimedSessionIds.has(sid)) continue
      const owner = candidateSessionOwner.get(sid)
      if (owner && owner !== pill) continue
      const score = matchPillToSession(pill, s)
      if (score > bestScore) {
        bestScore = score
        bestSess = s
      }
    }
    if (!bestSess || bestScore <= 0) continue
    const bestSid = String(bestSess.sessionId).trim()
    matchedSessionIds.add(bestSid)
    claimedSessionIds.add(bestSid)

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
        const wroteDisk = pill.outputFilePath ? safeWriteHarvestedOutput(pill.outputFilePath, scratchDir, harvested) : false
        const summary = summarizeHarvestedReply(harvested)
        const linkedTitle = pill.title || bestSess.title
        reconciled.push({
          pillKey: pill.key || '',
          title: linkedTitle,
          agentId: pill.agentId || bestSess.agent,
          sessionId: bestSess.sessionId,
          outputFilePath: pill.outputFilePath || null,
          wroteDisk,
          summary
        })
        doneSessions.push({ ...bestSess, linkedTitle, outputFilePath: pill.outputFilePath || null, summary })
        recordThreadEvent?.(thread.id, {
          turnId: null,
          worktreePath,
          worktreeName: thread.worktreeName || '',
          type: 'job.reconciled_from_orca',
          payload: {
            pillKey: pill.key || '',
            title: linkedTitle,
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

  // Pass 2: Surface unlinked recent `done` and `working` Orca sessions
  for (const s of recentSessions) {
    const sid = String(s.sessionId || '').trim()
    if (!sid || matchedSessionIds.has(sid) || claimedSessionIds.has(sid) || activeSessionIds.has(sid)) continue
    if (s.state === 'working') {
      workingSessions.push(s)
    } else if (s.state === 'done' && doneSessions.length < 6) {
      let summary = ''
      try {
        const rr = await readSessionFn(s.sessionId, { limit: 6, timeoutMs: 3500 })
        if (rr?.ok && !rr.isTransientDisconnect && rr.lastAssistantText) summary = summarizeHarvestedReply(rr.lastAssistantText)
      } catch {
        // non-fatal
      }
      doneSessions.push({ ...s, summary })
    }
  }

  const block = buildOrcaSessionsReconcileBlock({ reconciled, doneSessions, workingSessions })
  return { reconciled, doneSessions, workingSessions, sessions: recentSessions, block }
}

export function buildOrcaSessionsReconcileBlock({ reconciled = [], doneSessions = [], workingSessions = [] } = {}) {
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
      lines.push(`- [done] ${cleanOneLine(d.linkedTitle || d.title, 70)} (${d.agent}, ${d.sessionId})${d.summary ? ` · 摘要: ${d.summary}` : ''}`)
    }
  }
  if (workingSessions.length > 0) {
    lines.push('Orca 本工作区仍在运行中的原生会话（勿重复派发同类副本）：')
    for (const w of workingSessions.slice(0, 6)) {
      lines.push(`- [working] ${cleanOneLine(w.linkedTitle || w.title, 70)} (${w.agent}, ${w.sessionId})`)
    }
  }
  lines.push('硬性规则：上述已完成任务严禁重新派发，直接基于其产出/分支/结论推进下一步（审阅、合并或下一波）；仍在运行的会话严禁重复派发。')
  return lines.join('\n')
}

/**
 * Append `-r2`/`-r3` when `outputFile` basename already belongs to a completed (`done`)
 * pill in `thread`, so new tasks run normally without overwriting prior reports on disk.
 */
export function resolveNonCollidingOutputFile({ thread = null, outputFile = '', scratchDir = '', pillKey = '' } = {}) {
  const raw = String(outputFile || '').trim()
  if (!raw) return { outputFile: '', outputFilePath: '', collided: false, revision: 1 }

  const origBase = path.basename(raw)
  const origDir = path.dirname(raw)
  const hasDir = Boolean(origDir && origDir !== '.')
  const doneBasenames = new Set()
  for (const p of collectThreadPills(thread)) {
    if (!p || String(p.status || '').toLowerCase() !== 'done') continue
    if (pillKey && p.key && p.key === pillKey) continue
    if (p.outputFilePath) doneBasenames.add(path.basename(String(p.outputFilePath)).toLowerCase())
  }

  const formatOutput = (baseName) => (hasDir ? path.join(origDir, baseName) : baseName)
  const resolveFullPath = (baseName) => {
    if (path.isAbsolute(raw)) return path.join(origDir, baseName)
    return scratchDir ? path.join(scratchDir, baseName) : formatOutput(baseName)
  }

  if (!doneBasenames.has(origBase.toLowerCase())) {
    return { outputFile: raw, outputFilePath: resolveFullPath(origBase), collided: false, revision: 1 }
  }

  const ext = path.extname(origBase)
  const rawStem = ext ? origBase.slice(0, -ext.length) : origBase
  const baseStem = rawStem.replace(/-r\d+$/i, '') || rawStem
  const canCheckDisk = Boolean(scratchDir || path.isAbsolute(raw))

  for (let rev = 2; rev <= 99; rev += 1) {
    const candBase = `${baseStem}-r${rev}${ext}`
    if (doneBasenames.has(candBase.toLowerCase())) continue
    const candFull = resolveFullPath(candBase)
    let existsOnDisk = false
    if (canCheckDisk) {
      try { fs.lstatSync(candFull); existsOnDisk = true } catch { existsOnDisk = false }
    }
    if (existsOnDisk) continue
    return { outputFile: formatOutput(candBase), outputFilePath: candFull, collided: true, revision: rev }
  }

  const fallbackBase = `${baseStem}-r${Date.now()}${ext}`
  return { outputFile: formatOutput(fallbackBase), outputFilePath: resolveFullPath(fallbackBase), collided: true, revision: 100 }
}

/**
 * Deterministic pre-dispatch duplicate guard:
 * Short-circuits ONLY when:
 *   (a) normalized title matches AND no new commit/branch anchor differs AND prior pill was
 *       truly successful (not stopped/blocked at a gate like `未合并`/`未推送`/`红线`), OR
 *   (b) read-only/plan task targeting exact same `outputFile` + anchors (mutating/write tasks
 *       NEVER short-circuit solely on `outputFile` basename), OR
 *   (c) matching live `working` Orca native session.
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

  const donePills = collectThreadPills(thread).filter((p) => p && String(p.status || '').toLowerCase() === 'done').reverse()
  const reqOutRaw = String(spec?.outputFile || act?.outputFile || '').trim()
  const reqOutBase = reqOutRaw ? path.basename(reqOutRaw).toLowerCase() : ''
  const reqRole = String(spec?.role || act?.role || '').trim().toLowerCase()
  const mutating = isMutatingDispatch({ act, spec })
  const reqAnchors = extractTaskAnchors(`${label} ${spec?.prompt || act?.brief || ''} ${act?.command || ''}`, reqOutRaw)
  const normReqTitle = normalizeDedupTaskTitle(label)

  // (b) Read-only/plan task targeting exact same `outputFile` + anchors
  if (!mutating && reqOutBase) {
    for (const p of donePills) {
      if (!p.outputFilePath || path.basename(String(p.outputFilePath)).toLowerCase() !== reqOutBase) continue
      const textInfo = readPillCompletedText(p, scratchDir, reqOutRaw)
      if (!isPillTrulySuccessful(p, textInfo) || textInfo.bestText.length < 40) continue
      const prevAnchors = extractTaskAnchors(`${p.title || ''} ${p.command || ''} ${textInfo.bestText.slice(0, 2000)}`, p.outputFilePath)
      if (hasNewCommitOrBranchAnchor(reqAnchors, prevAnchors)) continue
      const pNorm = normalizeDedupTaskTitle(p.title || '')
      const sameTitle = Boolean(normReqTitle && normReqTitle.length >= 6 && pNorm && pNorm === normReqTitle)
      const sharedAnchor = hasSharedCommitOrBranchAnchor(reqAnchors, prevAnchors)
      const neitherHasRef =
        reqAnchors.commits.size === 0 && reqAnchors.branches.size === 0 &&
        prevAnchors.commits.size === 0 && prevAnchors.branches.size === 0
      if (!sharedAnchor && !sameTitle && !(neitherHasRef && (!normReqTitle || !pNorm))) continue
      return {
        duplicate: true,
        kind: 'completed_output_file',
        existingPill: p,
        outputFilePath: p.outputFilePath || null,
        summary: summarizeHarvestedReply(textInfo.bestText),
        output: textInfo.bestText
      }
    }
  }

  // (a) Normalized title match + no new commit/branch anchor differs + truly successful prior pill
  if (normReqTitle && normReqTitle.length >= 6) {
    for (const p of donePills) {
      const pNorm = normalizeDedupTaskTitle(p.title || '')
      if (!pNorm || pNorm !== normReqTitle) continue
      const pRole = String(p.workerRole || '').trim().toLowerCase()
      if (reqRole && pRole && reqRole !== pRole) continue
      if (mutating && String(p.execMode || '').trim().toLowerCase() === 'plan') continue
      const textInfo = readPillCompletedText(p, scratchDir)
      if (!isPillTrulySuccessful(p, textInfo)) continue
      const prevAnchors = extractTaskAnchors(`${p.title || ''} ${p.command || ''} ${textInfo.bestText.slice(0, 2000)}`, p.outputFilePath)
      if (hasNewCommitOrBranchAnchor(reqAnchors, prevAnchors)) continue
      return {
        duplicate: true,
        kind: 'completed_pill',
        existingPill: p,
        outputFilePath: p.outputFilePath || null,
        summary: summarizeHarvestedReply(textInfo.bestText),
        output: textInfo.bestText
      }
    }
  }

  // (c) Still-working Orca Desktop native session matching strong anchors of this dispatch
  const workingOrca = (Array.isArray(liveOrcaSessions) ? liveOrcaSessions : []).filter(
    (s) => s && s.state === 'working' && !TRIVIAL_SESSION_RE.test(s.title || '')
  )
  for (const s of workingOrca) {
    const sAnchors = extractTaskAnchors(s.title || '')
    if ((sAnchors.commits.size > 0 || sAnchors.branches.size > 0) && hasNewCommitOrBranchAnchor(reqAnchors, sAnchors)) continue
    if (countSetOverlap(reqAnchors.strong, sAnchors.strong) >= 1) {
      return {
        duplicate: true,
        kind: 'active_orca_session',
        session: s,
        summary: cleanOneLine(`Orca 原生会话 ${s.sessionId} (${s.agent}) 仍在运行中: ${s.title}`, 180)
      }
    }
  }

  return { duplicate: false }
}

/**
 * Dispatcher hook: short-circuits genuine duplicates, stamps `pill.livenessLabel = '已复用已有产物'`,
 * records the dedup event, and returns a settled result so the caller skips launching a duplicate session.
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
    pill.livenessLabel = REUSED_ARTIFACT_LIVENESS_LABEL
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
  pill.livenessLabel = REUSED_ARTIFACT_LIVENESS_LABEL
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
