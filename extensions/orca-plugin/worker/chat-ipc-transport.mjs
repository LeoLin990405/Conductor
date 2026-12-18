/**
 * Compact wire-safe serializer for Orca IPC transport:
 * Orca Host caps `panels.post` pushes at 256 KiB and RPC responses at 1 MiB.
 * Keeping every snapshot <= 180 KiB (typically 35–75 KiB) eliminates silent push drops
 * and 1 MiB RPC disconnects while preserving 100% of full logs on disk via `readStepDetail`.
 */
export const MAX_TRANSPORT_SNAPSHOT_BYTES = 180 * 1024

export function toPureJson(obj) {
  return JSON.parse(JSON.stringify(obj))
}

export function slimDelegationForTransport(d, { isRecentMsg = false } = {}) {
  if (!d || typeof d !== 'object') return d
  const isWorking = d.status === 'working'
  const rawCmd = String(d.command || '')
  const rawOut = String(d.output || '')
  const traceCount = Array.isArray(d.traceEvents) ? d.traceEvents.length : Number(d.traceCount || 0)
  const changedFileCount = Array.isArray(d.changedFiles) ? d.changedFiles.length : Number(d.changedFileCount || 0)
  const out = {
    key: d.key,
    title: d.title,
    role: d.role,
    agentId: d.agentId,
    status: d.status,
    elapsedMs: Number(d.elapsedMs || 0),
    traceCount,
    changedFileCount,
    hasFullDetail: Boolean(rawCmd || rawOut || d.logPath || d.digestPath || traceCount > 0 || changedFileCount > 0)
  }
  if (d.agentLabel && d.agentLabel !== d.agentId) out.agentLabel = d.agentLabel
  if (d.vendor) out.vendor = d.vendor
  if (d.jobId) out.jobId = d.jobId
  if (d.async) out.async = true
  if (d.startedAt) out.startedAt = d.startedAt
  if (d.finishedAt) out.finishedAt = d.finishedAt
  if (d.execMode) out.execMode = d.execMode
  if (d.effort) out.effort = d.effort
  if (d.modelUsed) out.modelUsed = d.modelUsed
  if (d.modelProvider) out.modelProvider = d.modelProvider
  if (d.modelSource) out.modelSource = d.modelSource
  if (d.contextPreset && d.contextPreset !== 'auto') out.contextPreset = d.contextPreset
  if (d.reviewVerdict) out.reviewVerdict = d.reviewVerdict
  if (d.failoverNote) out.failoverNote = String(d.failoverNote).slice(0, 180)
  if (d.error) out.error = String(d.error).slice(0, 260)
  if (d.exitCode !== undefined && d.exitCode !== null) out.exitCode = d.exitCode
  if (d.isolatedBranch) out.isolatedBranch = d.isolatedBranch
  if (d.mergeConflictBranch) out.mergeConflictBranch = d.mergeConflictBranch
  if (rawOut.length > 0) out.outputLength = rawOut.length

  // Live working pills need streaming tail, watchdog timers & recent traces; settled pills load full details on-demand via `readStepDetail`
  if (isWorking) {
    if (d.progressTail) out.progressTail = String(d.progressTail).slice(-240)
    if (Array.isArray(d.traceEvents) && d.traceEvents.length > 0) out.traceEvents = d.traceEvents.slice(-12)
    if (d.timeoutSec != null) out.timeoutSec = d.timeoutSec
    if (d.maxSec != null) out.maxSec = d.maxSec
    if (d.idleSec != null) out.idleSec = d.idleSec
    if (d.extendedSec) out.extendedSec = Number(d.extendedSec)
    if (d.activityState) out.activityState = d.activityState
    if (d.idleMs) out.idleMs = Number(d.idleMs)
    if (d.procCount && Number(d.procCount) > 1) out.procCount = Number(d.procCount)
  } else if (isRecentMsg && rawOut.length > 0 && !d.logPath) {
    out.output = rawOut.length > 320 ? `${rawOut.slice(0, 320)}…` : rawOut
  }
  return out
}

export function slimDispatchApprovalForTransport(ap) {
  if (!ap || typeof ap !== 'object') return ap
  const settled = Boolean(ap.resolvedAt || ap.decision || (ap.status && ap.status !== 'pending'))
  if (!settled) return ap
  return {
    id: ap.id,
    status: ap.status || ap.decision || 'resolved',
    decision: ap.decision || null,
    ...(ap.guardTriggered ? { guardTriggered: true } : {}),
    resolvedAt: ap.resolvedAt || null,
    items: (ap.items || []).map((it) => ({
      index: it.index,
      isWorker: Boolean(it.isWorker),
      label: it.label,
      role: it.role,
      agentId: it.chosen?.agentId || it.agentId,
      model: it.chosen?.model ?? it.model,
      mode: it.chosen?.mode || it.mode,
      effort: it.chosen?.effort || it.effort,
      context: it.chosen?.context || it.context,
      ...(it.guardVerdict ? { guardVerdict: it.guardVerdict } : {})
    }))
  }
}

export function slimMessageForTransport(m, { isRecentMsg = false, contentCap = 6000 } = {}) {
  if (!m || typeof m !== 'object') return m
  const rawContent = String(m.content || '')
  const recalled =
    Array.isArray(m.recalledMemories) && m.recalledMemories.length > 0
      ? m.recalledMemories.slice(0, 4).map((r) => ({
          id: r?.id || '',
          title: String(r?.title || r?.id || '').slice(0, 96),
          layer: r?.layer || 'current',
          ...(isRecentMsg && r?.excerpt ? { excerpt: String(r.excerpt).slice(0, 140) } : {})
        }))
      : undefined
  const out = {
    id: m.id,
    role: m.role,
    content: rawContent.length > contentCap ? `${rawContent.slice(0, contentCap)}\n…[已截断，完整内容见本地记录]` : rawContent,
    createdAt: m.createdAt
  }
  if (m.status) out.status = m.status
  if (m.engine) out.engine = m.engine
  if (m.brainId) out.brainId = m.brainId
  if (m.brainLabel) out.brainLabel = m.brainLabel
  if (m.targetHost) out.targetHost = m.targetHost
  if (m.worktreePath) out.worktreePath = m.worktreePath
  if (m.worktreeName) out.worktreeName = m.worktreeName
  if (m.role === 'assistant') {
    out.intro = m.intro ? String(m.intro).slice(0, 240) : ''
    out.delegations = Array.isArray(m.delegations)
      ? m.delegations.map((d) => slimDelegationForTransport(d, { isRecentMsg }))
      : []
  } else if (Array.isArray(m.delegations) && m.delegations.length > 0) {
    out.delegations = m.delegations.map((d) => slimDelegationForTransport(d, { isRecentMsg }))
  }
  if (m.meter) out.meter = m.meter
  if (m.diffStat) out.diffStat = String(m.diffStat).slice(0, 400)
  if (m.reviewedAt) out.reviewedAt = m.reviewedAt
  if (m.error) out.error = String(m.error).slice(0, 320)
  if (m.finishedAt) out.finishedAt = m.finishedAt
  if (recalled) out.recalledMemories = recalled
  if (m.savedToMemfw) out.savedToMemfw = m.savedToMemfw
  if (m.attention) out.attention = m.attention
  if (m.dispatchApproval) out.dispatchApproval = slimDispatchApprovalForTransport(m.dispatchApproval)
  if (m.groundingCheck) out.groundingCheck = m.groundingCheck
  if (m.resumeCount) out.resumeCount = m.resumeCount
  if (m.isAsyncWakeup) out.isAsyncWakeup = true
  if (m.wakeupJobId) out.wakeupJobId = m.wakeupJobId
  if (m.wakeupJobTitle) out.wakeupJobTitle = m.wakeupJobTitle
  if (m.wakeupJobStatus) out.wakeupJobStatus = m.wakeupJobStatus
  if (m.wakeupWorkerLabel) out.wakeupWorkerLabel = m.wakeupWorkerLabel
  if (m.wakeupElapsedSec !== undefined) out.wakeupElapsedSec = m.wakeupElapsedSec
  return out
}

export function slimSnapshotForTransport(snap, { maxBytes = MAX_TRANSPORT_SNAPSHOT_BYTES } = {}) {
  if (!snap || typeof snap !== 'object') return snap
  const clone = { ...snap }
  if (clone.activeThread && Array.isArray(clone.activeThread.messages)) {
    const allMsgs = clone.activeThread.messages
    const MAX_WIRE_MSGS = 48
    const omitted = Math.max(0, allMsgs.length - MAX_WIRE_MSGS)
    const kept = omitted > 0 ? allMsgs.slice(-MAX_WIRE_MSGS) : allMsgs
    clone.activeThread = {
      ...clone.activeThread,
      omittedMessageCount: omitted,
      messages: kept.map((m, i) => slimMessageForTransport(m, { isRecentMsg: i >= kept.length - 3 }))
    }
  }
  if (clone.overview && Array.isArray(clone.overview.activeWorkers)) {
    clone.overview = {
      ...clone.overview,
      activeWorkers: clone.overview.activeWorkers.slice(0, 20).map((w) => ({
        ...w,
        progressTail: String(w.progressTail || '').slice(-160)
      }))
    }
  }
  if (clone.experience && Array.isArray(clone.experience.recent)) {
    clone.experience = {
      ...clone.experience,
      recent: clone.experience.recent.slice(-15)
    }
  }

  const measure = (obj) => Buffer.byteLength(JSON.stringify(obj), 'utf8')
  if (measure(clone) <= maxBytes) return toPureJson(clone)

  // Progressive safety-net trim if a huge thread still exceeds budget
  if (clone.activeThread && Array.isArray(clone.activeThread.messages)) {
    const msgs = clone.activeThread.messages
    for (let i = 0; i < Math.max(0, msgs.length - 4); i += 1) {
      const m = msgs[i]
      if (m.content && m.content.length > 600) m.content = `${m.content.slice(0, 600)}…`
      if (Array.isArray(m.delegations)) {
        for (const d of m.delegations) {
          d.output = ''
          d.progressTail = ''
          d.command = String(d.command || '').slice(0, 120)
          d.traceEvents = []
        }
      }
      if (m.recalledMemories) m.recalledMemories = []
    }
    if (measure(clone) <= maxBytes) return toPureJson(clone)

    // Last resort: keep latest 14 messages + always preserve any unanswered attention
    const keepCount = Math.min(14, msgs.length)
    const droppedPrefix = msgs.slice(0, msgs.length - keepCount)
    let keptTail = msgs.slice(-keepCount)
    const hasTailAttention = keptTail.some((m) => m?.role === 'assistant' && m.attention && !m.attention.answeredAt)
    let preservedAttention = null
    if (!hasTailAttention) {
      for (let i = droppedPrefix.length - 1; i >= 0; i -= 1) {
        const m = droppedPrefix[i]
        if (m?.role === 'assistant' && m.attention && !m.attention.answeredAt) {
          preservedAttention = m
          break
        }
      }
    }
    if (preservedAttention) {
      keptTail = [preservedAttention, ...keptTail]
    }
    const dropped = msgs.length - keptTail.length
    clone.activeThread = {
      ...clone.activeThread,
      omittedMessageCount: Number(clone.activeThread.omittedMessageCount || 0) + dropped,
      messages: keptTail
    }
    if (measure(clone) <= maxBytes) return toPureJson(clone)
  }

  if (clone.experience && Array.isArray(clone.experience.recent)) {
    clone.experience = { ...clone.experience, recent: [] }
  }
  return toPureJson(clone)
}
