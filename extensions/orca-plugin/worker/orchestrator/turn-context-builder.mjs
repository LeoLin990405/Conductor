/**
 * orchestrator/turn-context-builder.mjs — Pre-Turn Context Assembly & Prefix Telemetry (v12.2)
 *
 * Extracted from `turn-executor.mjs`:
 *   - Security audit event forwarding (`forwardSecurityAuditEvents`)
 *   - Per-thread Content-Addressed Prefix Ledger setup & telemetry (`ensureThreadPrefixLedger`,
 *     `buildTurnPrefixTelemetrySnapshot`, `createTurnPrefixTracker`)
 *   - Turn meter updater (`createTurnMeterUpdater`)
 *   - Pre-turn context assembly (`assembleTurnContext`): workspace brief, Sigma delayed memory gate
 *     & memfw recall, Skill Hub recall + security audit forwarding, Domain Harness Profile +
 *     security audit forwarding, durable event checkpoint, live jobs block, and initial meter attachment
 */

import fs from 'node:fs'
import path from 'node:path'

import {
  buildHarnessProfilePromptBlock,
  decideMemoryRecallPlan,
  entryMatchesBlackboardWorktreeScope,
  readSessionBlackboard,
  recordCompactionEvent,
  sanitizeSecurityAuditEvent
} from '../knowledge/index.mjs'
import {
  backfillThreadEventsIfNeeded,
  buildEventCheckpointContext
} from './chat-store.mjs'
import {
  compactFreehandLoopMessages,
  formatMeter,
  readThreadMemoryFile
} from './freehand-runtime.mjs'
import {
  computeMessagesPrefixSha256,
  createPrefixLedgerState,
  summarizePrefixLedgerTelemetry
} from './prefix-ledger.mjs'

const BLACKBOARD_L1_KIND_RANK = Object.freeze({
  env_fact: 0,
  claim_lock: 1,
  plan_node: 2,
  repo_fact: 3,
  finding: 4
})

function normalizeBoardFsPath(p) {
  const trimmed = String(p || '').trim()
  if (!trimmed) return ''
  const isAbs = trimmed.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(trimmed)
  const normalized = isAbs ? path.resolve(trimmed).replace(/\\/g, '/') : trimmed.replace(/\\/g, '/')
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized
}

function normalizeWorktreeScopePath(p) {
  const trimmed = String(p || '').trim()
  if (!trimmed) return ''
  const resolved = path.resolve(trimmed).replace(/\\/g, '/')
  return resolved.length > 1 ? resolved.replace(/\/+$/, '') : resolved
}

function isAbsoluteBoardPath(p) {
  return p.startsWith('/') || /^[a-zA-Z]:\//.test(p)
}

function formatBlackboardL1Line(entry, targetWt) {
  const paths = Array.isArray(entry?.paths) ? entry.paths : []
  const displayPaths = []
  for (const rawP of paths) {
    const p = normalizeBoardFsPath(rawP)
    if (!p) continue
    if (targetWt && isAbsoluteBoardPath(p)) {
      if (p === targetWt) displayPaths.push('.')
      else if (p.startsWith(`${targetWt}/`)) displayPaths.push(p.slice(targetWt.length + 1))
      continue
    }
    displayPaths.push(p)
    if (displayPaths.length >= 2) break
  }
  const pathHint = displayPaths.length > 0 ? ` [${displayPaths.slice(0, 2).join(', ')}]` : ''
  const statusTag = entry.status === 'stale' ? '[stale]' : ''
  const summary = String(entry.summary || entry.key || '').replace(/\s+/g, ' ').trim().slice(0, 180)
  return `- ${statusTag}[${entry.kind}] ${entry.key}${pathHint}: ${summary}`
}

/**
 * Compile a repo-scoped, prompt-cache-stable L1 brief from the thread's session blackboard.
 * Strictly fail-open: returns '' if blackboard is missing, corrupt, or has no in-scope entries.
 */
export function buildScopedBlackboardL1Brief({
  threadId,
  baseDir,
  worktreePath = '',
  level = 'L1',
  maxChars = 900
} = {}) {
  try {
    void level
    if (!threadId) return ''
    const board = readSessionBlackboard(threadId, { baseDir })
    const rawEntries = Array.isArray(board?.entries) ? board.entries : []
    if (rawEntries.length === 0) return ''

    const targetWt = normalizeWorktreeScopePath(worktreePath)
    const scoped = rawEntries.filter(
      (e) => e && e.status !== 'resolved' && entryMatchesBlackboardWorktreeScope(e, targetWt)
    )
    if (scoped.length === 0) return ''

    // Canonical deterministic ordering: active before stale, kind rank asc, key asc
    scoped.sort((a, b) => {
      const sa = a.status === 'active' ? 0 : 1
      const sb = b.status === 'active' ? 0 : 1
      if (sa !== sb) return sa - sb
      const ka = BLACKBOARD_L1_KIND_RANK[a.kind] ?? 9
      const kb = BLACKBOARD_L1_KIND_RANK[b.kind] ?? 9
      if (ka !== kb) return ka - kb
      return String(a.key || '').localeCompare(String(b.key || ''))
    })

    const budget = Math.max(80, Number.isFinite(Number(maxChars)) ? Math.floor(Number(maxChars)) : 900)
    const outLines = []
    let len = 0
    for (const entry of scoped) {
      const line = formatBlackboardL1Line(entry, targetWt)
      const cost = (outLines.length > 0 ? 1 : 0) + line.length
      if (len + cost > budget) {
        if (outLines.length === 0 && budget >= 24) {
          outLines.push(`${line.slice(0, budget - 1).trimEnd()}…`)
        }
        break
      }
      outLines.push(line)
      len += cost
    }
    return outLines.join('\n').slice(0, budget)
  } catch {
    return ''
  }
}

export function forwardSecurityAuditEvents({
  events,
  fallbackType,
  threadId,
  turnId,
  worktreeInfo,
  recordThreadEvent
}) {
  if (!Array.isArray(events) || events.length === 0) return
  for (const rawEv of events) {
    const sanitized = sanitizeSecurityAuditEvent(rawEv)
    if (!sanitized) continue
    recordThreadEvent(threadId, {
      turnId,
      worktreePath: worktreeInfo.path,
      worktreeName: worktreeInfo.displayName,
      type: sanitized.type || fallbackType,
      payload: sanitized
    })
  }
}

export function ensureThreadPrefixLedger(thread, { resetForFreshTurn = false } = {}) {
  let prefixLedger = thread._prefixLedger
  if (!prefixLedger || typeof prefixLedger !== 'object') {
    prefixLedger = createPrefixLedgerState()
    Object.defineProperty(thread, '_prefixLedger', {
      value: prefixLedger,
      writable: true,
      enumerable: false,
      configurable: true
    })
  }
  if (resetForFreshTurn) {
    prefixLedger.frozenIndices = []
    prefixLedger.lastPrefixLength = 0
    prefixLedger.prefixSha256 = null
    prefixLedger.lastTurnPrefixMutated = false
    prefixLedger.lastTurnPrefixPreserved = true
  }
  return prefixLedger
}

export function buildTurnPrefixTelemetrySnapshot(
  prefixLedger,
  { loopMessages = null, turnToolTurns = 0, turnMutatedTurns = 0, turnPreservedTurns = 0, turnCompactedChars = 0 } = {}
) {
  const snap = summarizePrefixLedgerTelemetry(prefixLedger)
  const effectiveSha =
    snap.prefixSha256 || (Array.isArray(loopMessages) ? computeMessagesPrefixSha256(loopMessages) : null)
  const turnCacheHitEst =
    turnToolTurns > 0
      ? Number((turnPreservedTurns / turnToolTurns).toFixed(4))
      : snap.prefixCacheHitsEstimate
  return {
    prefixEpoch: snap.prefixEpoch,
    prefixCacheHitsEstimate: turnCacheHitEst,
    prefixMutated: turnMutatedTurns > 0,
    prefixMutatedTurns: turnMutatedTurns,
    prefixPreservedTurns: turnPreservedTurns,
    totalToolTurns: turnToolTurns,
    compactedChars: turnCompactedChars,
    totalCompactedChars: snap.totalCompactedChars,
    prefixSha256: effectiveSha
  }
}

export function createTurnPrefixTracker({ thread, resumeState = null, getLoopMessages }) {
  const prefixLedger = ensureThreadPrefixLedger(thread, { resetForFreshTurn: !resumeState })
  let turnToolTurns = resumeState?.prefixTurnStats?.turnToolTurns || 0
  let turnMutatedTurns = resumeState?.prefixTurnStats?.turnMutatedTurns || 0
  let turnPreservedTurns = resumeState?.prefixTurnStats?.turnPreservedTurns || 0
  let turnCompactedChars = resumeState?.prefixTurnStats?.turnCompactedChars || 0

  const buildTurnPrefixTelemetry = () =>
    buildTurnPrefixTelemetrySnapshot(prefixLedger, {
      loopMessages: typeof getLoopMessages === 'function' ? getLoopMessages() : null,
      turnToolTurns,
      turnMutatedTurns,
      turnPreservedTurns,
      turnCompactedChars
    })

  const compactLoopAndTrackPrefix = () => {
    const loopMessages = typeof getLoopMessages === 'function' ? getLoopMessages() : []
    const cRes = compactFreehandLoopMessages(loopMessages, {
      keepRecentResults: 4,
      strategy: 'epoch_ledger',
      ledgerState: prefixLedger
    })
    if (cRes) {
      turnToolTurns += 1
      if (cRes.prefixMutated) turnMutatedTurns += 1
      else turnPreservedTurns += 1
      if (cRes.compactedChars > 0) turnCompactedChars += cRes.compactedChars
      if (cRes.compacted) {
        recordCompactionEvent(thread, {
          droppedMessages: cRes.compactedCount || 1,
          compactedChars: cRes.compactedChars || 0
        })
      }
    }
    return cRes
  }

  const getTurnStats = () => ({
    turnToolTurns,
    turnMutatedTurns,
    turnPreservedTurns,
    turnCompactedChars
  })

  return {
    prefixLedger,
    buildTurnPrefixTelemetry,
    compactLoopAndTrackPrefix,
    getTurnStats
  }
}

export function createTurnMeterUpdater({
  thread,
  threadsBaseDir,
  assistantMsg,
  startedAt,
  maxSteps,
  roster,
  systemPrompt,
  getLoopMessages,
  getRecalledMemoriesCount,
  turnState,
  buildTurnPrefixTelemetry
}) {
  const totalCtxChars = () => {
    const msgs = typeof getLoopMessages === 'function' ? getLoopMessages() : []
    return systemPrompt.length + (msgs || []).reduce((acc, m) => acc + String(m.content || '').length, 0)
  }

  const updateMeter = (step) => {
    const memNow = readThreadMemoryFile(thread.id, threadsBaseDir)
    const ctxChars = totalCtxChars()
    const elapsedMs = Date.now() - startedAt
    const prefixTelemetry = buildTurnPrefixTelemetry()
    assistantMsg.meter = {
      engine: 'freehand',
      step,
      maxSteps,
      elapsedMs,
      ctxChars,
      memoryBytes: memNow.bytes,
      memoryLines: memNow.lines,
      recalledMemories: typeof getRecalledMemoriesCount === 'function' ? getRecalledMemoriesCount() : 0,
      bashCalls: turnState.bashCalls,
      workerCalls: turnState.workerCalls,
      fleetCalls: turnState.fleetCalls,
      prefixEpoch: prefixTelemetry.prefixEpoch,
      prefixCacheHitsEstimate: prefixTelemetry.prefixCacheHitsEstimate,
      prefixMutated: prefixTelemetry.prefixMutated,
      prefixMutatedTurns: prefixTelemetry.prefixMutatedTurns,
      totalToolTurns: prefixTelemetry.totalToolTurns,
      compactedChars: prefixTelemetry.compactedChars,
      prefixSha256: prefixTelemetry.prefixSha256
    }
    return formatMeter({
      step,
      maxSteps,
      elapsedMs,
      ctxChars,
      memoryBytes: memNow.bytes,
      memoryLines: memNow.lines,
      roster
    })
  }

  return { totalCtxChars, updateMeter }
}

export async function assembleTurnContext({
  thread,
  userText,
  assistantMsg,
  worktreeInfo,
  ws,
  saSnap,
  initialEffectivePolicy,
  threadsBaseDir,
  resolvedHarnessProfilesDir,
  workspaceBriefReader,
  effectiveMemfwRecaller,
  effectiveSkillHubRecaller,
  memfwVaultRoot,
  buildLiveJobsContextBlock,
  recordThreadEvent,
  signal,
  resumeState = null,
  resumeFromBreakpoint = false
}) {
  let recalledMemoriesCount = resumeState?.recalledMemoriesCount || 0
  let recalledMemoryBlock = resumeState?.recalledMemoryBlock || ''
  const recalledMemFile = path.join(ws.dir, 'recalled-memfw.md')
  let loopMessages = resumeState?.loopMessages || null
  let domainHarnessEffective = null

  const forwardAudit = (events, fallbackType) =>
    forwardSecurityAuditEvents({
      events,
      fallbackType,
      threadId: thread.id,
      turnId: assistantMsg.id,
      worktreeInfo,
      recordThreadEvent
    })

  if (!loopMessages) {
    const initialMem = readThreadMemoryFile(thread.id, threadsBaseDir)
    let workspaceBrief = ''
    try {
      if (typeof workspaceBriefReader === 'function' && worktreeInfo.path) {
        workspaceBrief = String(workspaceBriefReader(worktreeInfo.path) || '').trim().slice(0, 1800)
      }
    } catch {
      workspaceBrief = ''
    }

    let recalledMemoryItems = []
    const rawUserPrefix = String(userText || '')
    const isAsyncWakeupTurn =
      Boolean(assistantMsg?.isAsyncWakeup) ||
      rawUserPrefix.startsWith('[异步完成唤醒]') ||
      rawUserPrefix.startsWith('[ASYNC_JOB_EVENT') ||
      rawUserPrefix.startsWith('[停滞自愈唤醒]') ||
      rawUserPrefix.startsWith('[MULTI_WAVE_PIPELINE')
    const memRecallPlan = decideMemoryRecallPlan({
      thread,
      userText,
      isAsyncWakeup: isAsyncWakeupTurn,
      memoryGate: initialEffectivePolicy?.memoryGate || saSnap?.policy?.memoryGate || null
    })
    assistantMsg._memoryGatePlan = memRecallPlan
    if (memRecallPlan.shouldRecall && typeof effectiveMemfwRecaller === 'function' && !signal?.aborted) {
      try {
        const queryStr = `${worktreeInfo.displayName || ''} ${String(userText || '').slice(0, 140)}`.trim()
        const recallPromise = effectiveMemfwRecaller({
          query: queryStr,
          vaultRoot: memfwVaultRoot,
          limit: memRecallPlan.limit || 4,
          hydrateTop: memRecallPlan.hydrateTop || 3
        })
        const recalled = await Promise.race([
          recallPromise,
          new Promise((resolve) => {
            const onAb = () => resolve({ count: 0, items: [], block: '' })
            if (signal) signal.addEventListener('abort', onAb, { once: true })
            const t = setTimeout(() => {
              if (signal) signal.removeEventListener('abort', onAb)
              resolve({ count: 0, items: [], block: '' })
            }, 3200)
            t.unref?.()
          })
        ])
        if (recalled?.count > 0 && recalled?.block) {
          recalledMemoriesCount = recalled.count
          recalledMemoryBlock = String(recalled.block).trim().slice(0, 2200)
          recalledMemoryItems = Array.isArray(recalled.items)
            ? recalled.items.slice(0, 4).map((it) => ({
                id: String(it.id || ''),
                title: String(it.title || it.id || 'memory'),
                layer: String(it.layer || 'current'),
                updatedAt: it.updatedAt || null,
                excerpt: String(it.excerpt || '').slice(0, 280),
                body: String(it.body || '').slice(0, 2200)
              }))
            : []
          assistantMsg.recalledMemories = recalledMemoryItems
          try {
            fs.writeFileSync(recalledMemFile, `${recalledMemoryBlock}\n`, { encoding: 'utf8', mode: 0o600 })
          } catch {
            // ignore
          }
        }
      } catch {
        // strict fail-open
      }
    }
    if (signal?.aborted) throw new Error('已取消')

    let recalledSkillBlock = ''
    if (typeof effectiveSkillHubRecaller === 'function' && !signal?.aborted) {
      try {
        const skillPromise = effectiveSkillHubRecaller({
          goal: String(userText || '').slice(0, 300),
          title: thread.title || '',
          limit: 2,
          maxCharsPerSkill: 2200
        })
        const skillRes = await Promise.race([
          skillPromise,
          new Promise((resolve) => {
            const onAb = () => resolve({ matched: [], promptBlock: '' })
            if (signal) signal.addEventListener('abort', onAb, { once: true })
            const t = setTimeout(() => {
              if (signal) signal.removeEventListener('abort', onAb)
              resolve({ matched: [], promptBlock: '' })
            }, 2500)
            t.unref?.()
          })
        ])
        forwardAudit(skillRes?.securityAuditEvents, 'security.skill_blocked')
        if (skillRes?.matched?.length > 0 && skillRes?.promptBlock) {
          recalledSkillBlock = String(skillRes.promptBlock).trim().slice(0, 4800)
          assistantMsg.recalledSkills = skillRes.matched.map((s) => ({
            skillId: s.skillId,
            name: s.name,
            repo: s.repo,
            score: s.score,
            skillPath: s.skillPath
          }))
          recordThreadEvent(thread.id, {
            turnId: assistantMsg.id,
            worktreePath: worktreeInfo.path,
            worktreeName: worktreeInfo.displayName,
            type: 'knowledge.skill_hub',
            payload: {
              engine: skillRes.engine || 'memfw-notes',
              latencyMs: Number(skillRes.latencyMs || 0),
              skills: skillRes.matched.map((s) => s.skillId)
            }
          })
        }
      } catch {
        // strict fail-open
      }
    }
    if (signal?.aborted) throw new Error('已取消')

    let domainHarnessBlock = ''
    try {
      const hp = buildHarnessProfilePromptBlock({
        worktreeName: worktreeInfo.displayName,
        worktreePath: worktreeInfo.path,
        globalPolicy: saSnap?.policy || {},
        profilesDir: resolvedHarnessProfilesDir
      })
      forwardAudit(hp?.securityAuditEvents, 'security.harness_untrusted_blocked')
      if (hp?.matched) {
        domainHarnessEffective = hp.effective || null
        if (hp.promptBlock) {
          domainHarnessBlock = hp.promptBlock
          recordThreadEvent(thread.id, {
            turnId: assistantMsg.id,
            worktreePath: worktreeInfo.path,
            worktreeName: worktreeInfo.displayName,
            type: 'knowledge.harness_profile',
            payload: {
              domain: hp.domain,
              version: Number(hp.profile?.version || 1),
              appliedKeys: hp.effective?.appliedKeys || []
            }
          })
        }
      }
    } catch {
      // strict fail-open
    }

    const historyMsgs = thread.messages
      .filter((m) => m.id !== assistantMsg.id && (m.role === 'user' || (m.role === 'assistant' && m.content)))
      .slice(-6)
      .map((m) => ({
        role: m.role,
        content: String(m.content || '').slice(0, 1200)
      }))

    loopMessages = []
    const groundingParts = []
    if (workspaceBrief) {
      const repoNote =
        worktreeInfo.remoteRepoName &&
        worktreeInfo.folderName &&
        worktreeInfo.remoteRepoName.toLowerCase() !== worktreeInfo.folderName.toLowerCase()
          ? ` | Git origin repo: ${worktreeInfo.remoteRepoName} (folder name differs: ${worktreeInfo.folderName})`
          : worktreeInfo.remoteRepoName
            ? ` | Git origin repo: ${worktreeInfo.remoteRepoName}`
            : ''
      groundingParts.push(`[Workspace Grounding: ${worktreeInfo.displayName} (${worktreeInfo.path})${repoNote}]\n${workspaceBrief}`)
    }
    if (recalledMemoryBlock) {
      groundingParts.push(`[Recalled Long-Term Memories (${recalledMemoriesCount})]\n${recalledMemoryBlock}`)
    }
    if (recalledSkillBlock) {
      groundingParts.push(recalledSkillBlock)
    }
    if (domainHarnessBlock) {
      groundingParts.push(domainHarnessBlock)
    }
    if (initialMem.content.trim()) {
      groundingParts.push(`[Editable Memory File: ${ws.memoryFile}]\n${initialMem.content.trim()}`)
    }
    backfillThreadEventsIfNeeded(thread, threadsBaseDir)
    let blackboardBrief = ''
    try {
      blackboardBrief = buildScopedBlackboardL1Brief({
        threadId: thread.id,
        baseDir: threadsBaseDir,
        worktreePath: worktreeInfo.path,
        level: 'L1',
        maxChars: 900
      })
    } catch {
      blackboardBrief = ''
    }
    const checkpoint = buildEventCheckpointContext({
      threadId: thread.id,
      worktreePath: worktreeInfo.path,
      scratchDir: ws.scratchDir,
      baseDir: threadsBaseDir,
      resumeTurnId: resumeFromBreakpoint ? assistantMsg.id : null,
      blackboardBrief
    })
    if (checkpoint.block) {
      groundingParts.push(checkpoint.block)
    }
    const liveJobsBlock = buildLiveJobsContextBlock(thread.id, {
      excludeJobId: assistantMsg?.isAsyncWakeup ? assistantMsg.wakeupJobId || null : null
    })
    if (liveJobsBlock) {
      groundingParts.push(liveJobsBlock)
    }
    if (groundingParts.length > 0) {
      loopMessages.push({
        role: 'user',
        content: groundingParts.join('\n\n'),
        _isGrounding: true
      })
    }
    for (const hm of historyMsgs) {
      loopMessages.push({ ...hm })
    }
    if (userText && loopMessages.length > 0) {
      const lastMsg = loopMessages[loopMessages.length - 1]
      if (lastMsg?.role === 'user' && !lastMsg._isGrounding && lastMsg.content !== userText) {
        lastMsg.content = userText
      }
    }
  } else {
    try {
      const hp = buildHarnessProfilePromptBlock({
        worktreeName: worktreeInfo.displayName,
        worktreePath: worktreeInfo.path,
        globalPolicy: saSnap?.policy || {},
        profilesDir: resolvedHarnessProfilesDir
      })
      forwardAudit(hp?.securityAuditEvents, 'security.harness_untrusted_blocked')
      if (hp?.matched) domainHarnessEffective = hp.effective || null
    } catch {
      // strict fail-open
    }
  }

  return {
    loopMessages,
    recalledMemoriesCount,
    recalledMemoryBlock,
    recalledMemFile,
    domainHarnessEffective
  }
}

export function appendInitialMeterToLoopMessages({
  loopMessages,
  userText,
  threadId,
  assistantMsg,
  firstMeter,
  buildLiveJobsContextBlock
}) {
  const turnLiveJobsBlock = buildLiveJobsContextBlock(threadId, {
    excludeJobId: assistantMsg?.isAsyncWakeup ? assistantMsg.wakeupJobId || null : null
  })
  const appendLiveAndMeter = (baseText) => {
    const body = String(baseText || '')
    const parts = [body]
    if (turnLiveJobsBlock && !body.includes('[Active Background Jobs')) {
      parts.push(turnLiveJobsBlock)
    }
    parts.push(firstMeter)
    return parts.filter(Boolean).join('\n\n')
  }
  if (
    loopMessages.length > 0 &&
    loopMessages[loopMessages.length - 1].role === 'user' &&
    !loopMessages[loopMessages.length - 1]._isGrounding
  ) {
    loopMessages[loopMessages.length - 1].content = appendLiveAndMeter(loopMessages[loopMessages.length - 1].content)
  } else {
    loopMessages.push({ role: 'user', content: appendLiveAndMeter(userText) })
  }
}
