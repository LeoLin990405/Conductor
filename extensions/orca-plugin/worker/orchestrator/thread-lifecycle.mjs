/**
 * orchestrator/thread-lifecycle.mjs — Thread CRUD, Snapshot, Breakpoint Resume, Attention & Memory/Scratch APIs (v12.0)
 *
 * Extracted from supervisor-chat.mjs: encapsulates external disk sync, thread creation/workspace pinning,
 * fleet probing, transport-slimmed snapshot assembly, breakpoint resume, timeout extension, cancellation,
 * attention answering/dismissal, and per-thread memory/scratch/event-store operations.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { getRoutingExperienceSnapshot } from '../decision/index.mjs'
import { cancelWavePipeline } from './wave-pipeline.mjs'
import {
  CLI_CAPABILITIES,
  CONTEXT_PRESETS,
  getBlockedFleetHosts,
  getFleetHosts,
  getLocalHostId,
  validateFleetHostId
} from '../runtime/index.mjs'
import {
  MAX_PERSISTED_THREADS,
  backfillThreadEventsIfNeeded,
  deleteScratchArtifact,
  inspectScratchDirectory,
  isConcreteWorktreeSelector,
  listScratchArtifacts,
  loadThreadsSync,
  normalizeFsPath,
  readScratchArtifact,
  readStepDetailFromThreads,
  readThreadEvents,
  searchStepLogsInThreads,
  serializeJobSummary,
  slimSnapshotForTransport,
  syncThreadPinnedWorktree
} from './chat-store.mjs'
import {
  clearThreadMemoryFile,
  computeTicketStage,
  ensureThreadWorkspace,
  readThreadMemoryFile,
  statThreadMemoryFile,
  writeThreadMemoryFile
} from './freehand-runtime.mjs'
import {
  buildThreadsOverview,
  discoverFreehandSlashCommands,
  findUnansweredAttention,
  markThreadInProgressMessagesCancelled
} from './wakeup-supervision.mjs'

export function createThreadLifecycle({
  getThreads,
  setThreads,
  isStopped,
  storePath,
  threadsBaseDir,
  superAgent,
  getFocusedWorkspace,
  fleetProber,
  asyncWorkers,
  experiencePath,
  playbookPath,
  bridge,
  memfwVaultRoot,
  SUPERVISOR_BRAINS,
  activeAborts,
  activeJobs,
  threadTurnChains,
  activeExtenders,
  pendingDispatches,
  deletedThreadAt,
  consecutiveWakeupsByThread,
  consecutiveFailedWakeupsByThread,
  statStoreMtimeMs,
  getLastStoreMtimeMs,
  setLastStoreMtimeMs,
  getLocallyBusyThreadIds,
  isThreadAsyncEnabled,
  isThreadAutoContinueEnabled,
  enqueueThreadBrainTurn,
  getRunningJobsForThread,
  collectThreadJobsHistory,
  getActiveInfraCooldownDetails,
  resolveWorktreeInfo,
  recordThreadEvent,
  persistAndNotify,
  emitSnapshot,
  schedulePersist,
  getEventScheduler,
  getRunTurnInBackground,
  getSendMessage
}) {
  let syncingFromDisk = false

  let fleetState = {
    ok: null,
    checkedAt: null,
    elapsedSec: null,
    error: null,
    localHostId: getLocalHostId(),
    blockedHosts: [...getBlockedFleetHosts()],
    hosts: getFleetHosts().map((h) => ({
      ...h,
      online: h.isLocal ? true : null,
      ms: h.isLocal ? 0 : null,
      sshStatus: h.isLocal ? 'local' : 'unknown',
      egoStatus: h.supportsEgo ? 'unknown' : 'N/A'
    }))
  }
  let fleetProbeInFlight = null

  function syncExternalThreadsFromDisk({ notify = true } = {}) {
    if (isStopped() || syncingFromDisk || !storePath) {
      return { synced: false, added: 0, updated: 0 }
    }
    const diskMtime = statStoreMtimeMs(storePath)
    if (!diskMtime || diskMtime <= getLastStoreMtimeMs()) {
      return { synced: false, added: 0, updated: 0 }
    }
    syncingFromDisk = true
    let added = 0
    let updated = 0
    try {
      const diskThreads = loadThreadsSync(storePath)
      setLastStoreMtimeMs(diskMtime)
      if (!Array.isArray(diskThreads) || diskThreads.length === 0) {
        return { synced: false, added: 0, updated: 0 }
      }
      const busyIds = getLocallyBusyThreadIds()
      const now = Date.now()
      for (const [tid, ts] of deletedThreadAt.entries()) {
        if (now - ts > 60_000) deletedThreadAt.delete(tid)
      }
      let threads = getThreads()
      for (const dt of diskThreads) {
        if (!dt?.id || busyIds.has(dt.id)) continue
        const delTs = deletedThreadAt.get(dt.id)
        if (delTs && Number(dt.updatedAt || 0) <= delTs) continue
        const idx = threads.findIndex((t) => t.id === dt.id)
        if (idx === -1) {
          threads.push(dt)
          backfillThreadEventsIfNeeded(dt, threadsBaseDir)
          added += 1
        } else {
          const local = threads[idx]
          const diskUp = Number(dt.updatedAt || 0)
          const localUp = Number(local?.updatedAt || 0)
          const diskMsgs = Array.isArray(dt.messages) ? dt.messages.length : 0
          const localMsgs = Array.isArray(local?.messages) ? local.messages.length : 0
          if (diskUp > localUp || (diskMsgs > localMsgs && diskUp >= localUp)) {
            threads[idx] = dt
            backfillThreadEventsIfNeeded(dt, threadsBaseDir)
            updated += 1
          }
        }
      }
      if (added > 0 || updated > 0) {
        threads.sort((a, b) => Number(b?.updatedAt || b?.createdAt || 0) - Number(a?.updatedAt || a?.createdAt || 0))
        if (threads.length > MAX_PERSISTED_THREADS) {
          const kept = []
          for (const t of threads) {
            if (kept.length < MAX_PERSISTED_THREADS || busyIds.has(t.id)) {
              kept.push(t)
            }
          }
          threads = kept
          setThreads(threads)
        }
      }
    } catch {
      // fail-open on partial/concurrent external read
      return { synced: false, added: 0, updated: 0 }
    } finally {
      syncingFromDisk = false
    }
    if ((added > 0 || updated > 0) && notify) {
      emitSnapshot()
    }
    return { synced: added > 0 || updated > 0, added, updated }
  }

  function setThreadPrefs({ threadId = null, asyncWorkers: nextAsync = undefined, autoContinueOnWakeup = undefined } = {}) {
    const threads = getThreads()
    const th = (threadId ? threads.find((t) => t.id === threadId) : null) || threads[0] || ensureDefaultThread()
    if (typeof nextAsync === 'boolean') th.asyncWorkers = nextAsync
    if (typeof autoContinueOnWakeup === 'boolean') th.autoContinueOnWakeup = autoContinueOnWakeup
    th.updatedAt = Date.now()
    persistAndNotify()
    return {
      ok: true,
      threadId: th.id,
      asyncWorkers: isThreadAsyncEnabled(th),
      autoContinueOnWakeup: isThreadAutoContinueEnabled(th),
      snapshot: getSnapshot(th.id)
    }
  }

  function readStepDetail(opts = {}) {
    return readStepDetailFromThreads(getThreads(), opts)
  }

  function searchStepLogs(opts = {}) {
    return searchStepLogsInThreads(getThreads(), opts)
  }

  function makeNewThread({
    worktreeSelector = 'active',
    brainId = 'deepseek-flash',
    targetHost = null,
    title = '新协作对话'
  } = {}) {
    const safeHost = validateFleetHostId(targetHost || getLocalHostId(), { allowAuto: true })
    const now = Date.now()
    const safeSelector = String(worktreeSelector || 'active').trim() || 'active'
    const initialPath = safeSelector.startsWith('path:') ? normalizeFsPath(safeSelector.slice(5)) : null
    const th = {
      id: `st_${now.toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
      title,
      worktreeSelector: safeSelector,
      worktreePath: initialPath,
      worktreeName: '',
      brainId: SUPERVISOR_BRAINS.some((b) => b.id === brainId) ? brainId : 'deepseek-flash',
      targetHost: safeHost,
      engine: 'freehand',
      createdAt: now,
      updatedAt: now,
      messages: []
    }
    getThreads().unshift(th)
    persistAndNotify()
    return th
  }

  async function probeFleet({ force = false, threadId = null } = {}) {
    if (!force && fleetState.checkedAt && Date.now() - fleetState.checkedAt < 60_000) {
      return { ok: Boolean(fleetState.ok), fleet: fleetState, snapshot: getSnapshot(threadId) }
    }
    if (fleetProbeInFlight) {
      await fleetProbeInFlight
      return { ok: Boolean(fleetState.ok), fleet: fleetState, snapshot: getSnapshot(threadId) }
    }
    fleetProbeInFlight = (async () => {
      try {
        const res = await fleetProber()
        fleetState = {
          ...fleetState,
          ok: Boolean(res?.ok),
          checkedAt: res?.checkedAt || Date.now(),
          elapsedSec: res?.elapsedSec ?? null,
          error: res?.error || null,
          hosts: Array.isArray(res?.hosts) ? res.hosts : fleetState.hosts,
          localHostId: res?.localHostId || fleetState.localHostId,
          blockedHosts: Array.isArray(res?.blockedHosts) ? res.blockedHosts : fleetState.blockedHosts
        }
      } catch (err) {
        fleetState = {
          ...fleetState,
          ok: false,
          checkedAt: Date.now(),
          error: String(err?.message || err).slice(0, 220)
        }
      } finally {
        fleetProbeInFlight = null
        emitSnapshot()
      }
    })()
    await fleetProbeInFlight
    return { ok: Boolean(fleetState.ok), fleet: fleetState, snapshot: getSnapshot(threadId) }
  }

  function ensureDefaultThread() {
    const threads = getThreads()
    if (threads.length === 0) {
      return makeNewThread()
    }
    return threads[0]
  }

  function matchThreadToWorkspace(thread, { workspaceId = null, workspacePath = null } = {}) {
    if (!thread) return false
    const cleanId = String(workspaceId || '').trim()
    const cleanPath = normalizeFsPath(workspacePath || '')
    const sel = String(thread.worktreeSelector || '').trim()
    const tPath = normalizeFsPath(thread.worktreePath || (sel.startsWith('path:') ? sel.slice(5) : ''))
    if (cleanId && sel === `id:${cleanId}`) return true
    if (cleanPath && tPath) {
      if (tPath === cleanPath) return true
    }
    if (cleanId && sel.startsWith('id:')) {
      const selId = sel.slice(3)
      if (selId === cleanId || selId.endsWith(`::${cleanId}`) || cleanId.endsWith(`::${selId}`)) return true
      if (cleanPath && selId.endsWith(`::${cleanPath}`)) return true
    }
    return false
  }

  function findThreadForWorkspace({ workspaceId = null, workspacePath = null } = {}) {
    const cleanId = String(workspaceId || '').trim()
    const cleanPath = normalizeFsPath(workspacePath || '')
    if (!cleanId && !cleanPath) return null
    const threads = getThreads()
    const saSnap = superAgent?.getSnapshot?.() || { worktrees: [] }
    for (const t of threads) {
      syncThreadPinnedWorktree(t, saSnap)
      if (matchThreadToWorkspace(t, { workspaceId: cleanId, workspacePath: cleanPath })) {
        return t
      }
    }
    if (cleanPath) {
      const wtList = Array.isArray(saSnap?.worktrees) ? saSnap.worktrees : []
      const targetWt = wtList.find((w) => normalizeFsPath(w?.path) === cleanPath || w?.id === cleanId) || null
      const targetRepoKey = targetWt?.repoId || targetWt?.remoteRepoName || ''
      if (targetRepoKey) {
        for (const t of threads) {
          const tPath = normalizeFsPath(t.worktreePath || '')
          const tWt = wtList.find((w) => (tPath && normalizeFsPath(w?.path) === tPath) || t.worktreeSelector === `id:${w?.id}`)
          if (tWt && ((targetWt?.repoId && tWt.repoId === targetWt.repoId) || (targetWt?.remoteRepoName && tWt.remoteRepoName === targetWt.remoteRepoName))) {
            return t
          }
        }
      }
    }
    return null
  }

  function getSnapshot(activeThreadId = null, { preferredWorkspaceId = null, preferredWorktreePath = null } = {}) {
    syncExternalThreadsFromDisk({ notify: false })
    const threads = getThreads()
    const saSnap = superAgent?.getSnapshot?.() || {
      roster: [],
      worktrees: [],
      projects: [],
      policy: {},
      circuitBreaker: { tripped: false }
    }
    let anyPinMigrated = false
    for (const t of threads) {
      if (syncThreadPinnedWorktree(t, saSnap)) anyPinMigrated = true
    }
    if (anyPinMigrated) schedulePersist(400)

    let current = activeThreadId ? threads.find((t) => t.id === activeThreadId) : null
    if (!current && !activeThreadId) {
      const focused = typeof getFocusedWorkspace === 'function' ? getFocusedWorkspace() : null
      const prefId = preferredWorkspaceId || focused?.workspaceId || null
      const prefPath = preferredWorktreePath || focused?.path || null
      if (prefId || prefPath) {
        current = findThreadForWorkspace({ workspaceId: prefId, workspacePath: prefPath })
      }
    }
    if (!current) {
      current = threads[0] || ensureDefaultThread()
    }
    const memMeta = current?.id ? statThreadMemoryFile(current.id, threadsBaseDir) : { path: '', bytes: 0 }
    if (current?.id) {
      backfillThreadEventsIfNeeded(current, threadsBaseDir)
    }
    const evSnap = current?.id
      ? readThreadEvents(current.id, { baseDir: threadsBaseDir, limit: 1 })
      : { path: '', total: 0, stats: { total: 0, totalAll: 0, turns: 0, completedSteps: 0, failedSteps: 0, cancelledSteps: 0 } }
    const scratchArts = current?.id
      ? listScratchArtifacts(path.join(threadsBaseDir, String(current.id).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64), 'scratch'), { maxFiles: 12 })
      : []
    const runningJobsByThread = new Map()
    let runningJobsTotal = 0
    for (const j of activeJobs.values()) {
      if (j.status !== 'running') continue
      runningJobsTotal += 1
      runningJobsByThread.set(j.threadId, (runningJobsByThread.get(j.threadId) || 0) + 1)
    }

    const {
      threadSummaries,
      last24h,
      activeWorkers,
      attentionCount,
      needsAnswerCount,
      needsReviewCount,
      blockedCount,
      workingCount,
      idleCount
    } = buildThreadsOverview(threads, {
      activeAborts,
      runningJobsByThread,
      nowMs: Date.now(),
      localHostId: getLocalHostId()
    })
    const activeStage = current
      ? computeTicketStage(current, {
          isRunning: activeAborts.has(current.id),
          runningJobCount: runningJobsByThread.get(current.id) || 0
        })
      : null

    const currentJobs = current?.id ? getRunningJobsForThread(current.id).map(serializeJobSummary) : []
    const currentThreadJobs = current ? collectThreadJobsHistory(current, 24) : []
    const pendingAttention = current ? findUnansweredAttention(current) : null
    const activeTurnThreadIds = Array.from(new Set([...activeAborts.keys(), ...threadTurnChains.keys()]))
    const activeJobThreadIds = Array.from(
      new Set(
        Array.from(activeJobs.values())
          .filter((j) => j.status === 'running' && j.threadId)
          .map((j) => j.threadId)
      )
    )
    const busyThreadIds = Array.from(new Set([...activeTurnThreadIds, ...activeJobThreadIds]))

    const rawSnap = {
      mode: 'freehand-single-pane-supervisor',
      architecture: 'dsh-superagent',
      asyncWorkers: current ? isThreadAsyncEnabled(current) : Boolean(asyncWorkers),
      autoContinueOnWakeup: current ? isThreadAutoContinueEnabled(current) : true,
      brains: SUPERVISOR_BRAINS.map(({ id, label }) => ({ id, label })),
      threads: threadSummaries,
      activeThread: current
        ? {
            ...current,
            stage: activeStage,
            asyncWorkers: isThreadAsyncEnabled(current),
            autoContinueOnWakeup: isThreadAutoContinueEnabled(current),
            autopilotConfirmedAt: current.autopilotConfirmedAt || null,
            pendingAttention
          }
        : current,
      activeJobs: currentJobs,
      threadJobs: currentThreadJobs,
      activeMemory: {
        path: memMeta.path,
        bytes: memMeta.bytes
      },
      activeEventStore: {
        path: evSnap.path,
        stats: evSnap.stats,
        artifactCount: scratchArts.length
      },
      overview: {
        attentionCount,
        needsAnswerCount,
        needsReviewCount,
        blockedCount,
        workingCount,
        idleCount,
        runningJobsTotal,
        last24h,
        activeWorkers
      },
      fleet: fleetState,
      focusedWorkspace: typeof getFocusedWorkspace === 'function' ? getFocusedWorkspace() : null,
      runningThreadIds: activeTurnThreadIds,
      activeTurnThreadIds,
      activeJobThreadIds,
      activeJobsCount: runningJobsTotal,
      busyThreadIds,
      backgroundJobThreadIds: activeJobThreadIds,
      roster: saSnap.roster || [],
      worktrees: saSnap.worktrees || [],
      projects: saSnap.projects || [],
      policy: saSnap.policy || {},
      agentModels: saSnap.agentModels || {},
      cliCapabilities: CLI_CAPABILITIES,
      contextPresets: CONTEXT_PRESETS,
      experience: getRoutingExperienceSnapshot({ ledgerPath: experiencePath, playbookPath }),
      infraCooldowns: getActiveInfraCooldownDetails(),
      circuitBreaker: saSnap.circuitBreaker || { tripped: false }
    }
    return slimSnapshotForTransport(rawSnap)
  }

  function readMemory(threadId) {
    const threads = getThreads()
    const th = (threadId ? threads.find((t) => t.id === threadId) : null) || threads[0] || ensureDefaultThread()
    return { ok: true, threadId: th.id, ...readThreadMemoryFile(th.id, threadsBaseDir) }
  }

  function writeMemory(threadId, content) {
    const threads = getThreads()
    const th = (threadId ? threads.find((t) => t.id === threadId) : null) || threads[0] || ensureDefaultThread()
    const res = writeThreadMemoryFile(th.id, content, threadsBaseDir)
    emitSnapshot()
    return { ...res, threadId: th.id, snapshot: getSnapshot(th.id) }
  }

  function clearMemory(threadId) {
    const threads = getThreads()
    const th = (threadId ? threads.find((t) => t.id === threadId) : null) || threads[0] || ensureDefaultThread()
    const res = clearThreadMemoryFile(th.id, threadsBaseDir)
    emitSnapshot()
    return { ...res, threadId: th.id, snapshot: getSnapshot(th.id) }
  }

  function getThreadScratchDir(threadId) {
    const threads = getThreads()
    const th = (threadId ? threads.find((t) => t.id === threadId) : null) || threads[0] || ensureDefaultThread()
    const safeId = String(th?.id || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)
    return { thread: th, scratchDir: path.join(threadsBaseDir, safeId, 'scratch') }
  }

  async function listThreadScratch(threadId = null) {
    const { thread: th, scratchDir } = getThreadScratchDir(threadId)
    const res = await inspectScratchDirectory(scratchDir)
    return { ...res, threadId: th?.id || null }
  }

  function readThreadScratchFile({ threadId = null, name = '' } = {}) {
    const { thread: th, scratchDir } = getThreadScratchDir(threadId)
    const res = readScratchArtifact(scratchDir, name)
    return { ...res, threadId: th?.id || null }
  }

  async function deleteThreadScratchItem({ threadId = null, name = '' } = {}) {
    const { thread: th, scratchDir } = getThreadScratchDir(threadId)
    const res = await deleteScratchArtifact(scratchDir, name)
    if (res?.ok && th?.id) {
      persistAndNotify()
    }
    return { ...res, threadId: th?.id || null }
  }

  function readEvents(threadId, { limit = 120, worktreeOnly = false } = {}) {
    const threads = getThreads()
    const th = (threadId ? threads.find((t) => t.id === threadId) : null) || threads[0] || ensureDefaultThread()
    backfillThreadEventsIfNeeded(th, threadsBaseDir)
    const saSnap = superAgent?.getSnapshot?.() || { worktrees: [] }
    syncThreadPinnedWorktree(th, saSnap)
    const filterPath = worktreeOnly && th.worktreePath ? th.worktreePath : null
    const res = readThreadEvents(th.id, { baseDir: threadsBaseDir, limit, worktreePath: filterPath })
    const ws = ensureThreadWorkspace(th.id, threadsBaseDir)
    const artifacts = listScratchArtifacts(ws.scratchDir, { maxFiles: 20 })
    return {
      ok: true,
      threadId: th.id,
      worktreePath: th.worktreePath || null,
      worktreeName: th.worktreeName || '',
      ...res,
      artifacts
    }
  }

  async function retryLastTurn(threadId, { brainId = null, targetHost = null, mode = 'resume' } = {}) {
    const threads = getThreads()
    const th = (threadId ? threads.find((t) => t.id === threadId) : null) || threads[0]
    if (!th || !Array.isArray(th.messages) || th.messages.length === 0) {
      throw new Error('当前对话没有可重试的消息')
    }
    if (activeAborts.has(th.id)) {
      throw new Error('当前对话正在执行中，请先停止')
    }
    let lastUserIdx = -1
    for (let i = th.messages.length - 1; i >= 0; i -= 1) {
      if (th.messages[i].role === 'user') {
        lastUserIdx = i
        break
      }
    }
    if (lastUserIdx < 0) throw new Error('未找到上一条用户消息')
    const userText = th.messages[lastUserIdx].content
    const lastAsst = th.messages[lastUserIdx + 1]?.role === 'assistant' ? th.messages[lastUserIdx + 1] : null

    if (superAgent?.refreshEnvironment) {
      await superAgent.refreshEnvironment(false).catch(() => {})
    }
    const saSnap = superAgent?.getSnapshot?.() || { roster: [], worktrees: [] }
    syncThreadPinnedWorktree(th, saSnap)
    backfillThreadEventsIfNeeded(th, threadsBaseDir)

    if (mode === 'restart' || !lastAsst) {
      if (lastAsst) {
        recordThreadEvent(th.id, {
          turnId: lastAsst.id,
          worktreePath: th.worktreePath || lastAsst.worktreePath || null,
          worktreeName: th.worktreeName || lastAsst.worktreeName || '',
          type: 'turn.restarted',
          payload: {
            previousStatus: lastAsst.status || null,
            previousCompletedSteps: (lastAsst.delegations || []).filter((d) => d?.status === 'done').length
          }
        })
      }
      th.messages = th.messages.slice(0, lastUserIdx)
      persistAndNotify()
      return getSendMessage()({
        threadId: th.id,
        text: userText,
        worktreeSelector: th.worktreeSelector,
        brainId: brainId || th.brainId,
        targetHost: targetHost || th.targetHost || getLocalHostId()
      })
    }

    const effectiveBrainId =
      brainId && SUPERVISOR_BRAINS.some((b) => b.id === brainId) ? brainId : th.brainId || 'deepseek-flash'
    const effectiveHost =
      targetHost && String(targetHost).trim()
        ? validateFleetHostId(targetHost, { allowAuto: true })
        : th.targetHost || getLocalHostId()
    th.brainId = effectiveBrainId
    th.targetHost = effectiveHost

    const worktreeInfo = resolveWorktreeInfo(th.worktreeSelector, userText, saSnap, {
      fallbackPath: th.worktreePath,
      fallbackName: th.worktreeName
    })
    if (worktreeInfo.path) {
      const canonicalSel = worktreeInfo.id
        ? `id:${worktreeInfo.id}`
        : isConcreteWorktreeSelector(worktreeInfo.selector)
          ? worktreeInfo.selector
          : `path:${worktreeInfo.path}`
      th.worktreeSelector = canonicalSel
      th.worktreePath = worktreeInfo.path
      th.worktreeName = worktreeInfo.displayName || th.worktreeName || ''
    }

    const sameRepo =
      !lastAsst.worktreePath ||
      !worktreeInfo.path ||
      normalizeFsPath(lastAsst.worktreePath) === normalizeFsPath(worktreeInfo.path)
    if (!sameRepo) {
      lastAsst.delegations = []
      lastAsst.worktreePath = worktreeInfo.path
      lastAsst.worktreeName = worktreeInfo.displayName
    }
    const preservedDoneCount = (lastAsst.delegations || []).filter((d) => d?.status === 'done').length

    const brain = SUPERVISOR_BRAINS.find((b) => b.id === effectiveBrainId) || SUPERVISOR_BRAINS[0]
    const liveFleetHosts = getFleetHosts()
    const hostMeta =
      effectiveHost === 'auto'
        ? { id: 'auto', label: '机队自动选机' }
        : liveFleetHosts.find((h) => h.id === effectiveHost) || liveFleetHosts[0]

    lastAsst.resumeCount = Number(lastAsst.resumeCount || 0) + 1
    lastAsst.status = 'thinking'
    lastAsst.brainId = brain.id
    lastAsst.brainLabel = brain.label
    lastAsst.targetHost = effectiveHost
    lastAsst.targetHostLabel = hostMeta.label
    lastAsst.worktreePath = worktreeInfo.path
    lastAsst.worktreeName = worktreeInfo.displayName
    lastAsst.error = null
    lastAsst.content = ''
    lastAsst.finishedAt = null
    lastAsst.intro = !sameRepo
      ? `已切回锁定项目 ${worktreeInfo.displayName}，正从事件库断点续跑…`
      : preservedDoneCount > 0
        ? `已从断点续跑（保留 ${preservedDoneCount} 个已完成步骤，跳过重复派发）…`
        : '正从事件库断点续跑…'

    pendingDispatches.delete(th.id)
    if (lastAsst.dispatchApproval && !lastAsst.dispatchApproval.resolvedAt) {
      lastAsst.dispatchApproval.resolvedAt = Date.now()
      lastAsst.dispatchApproval.decision = 'superseded'
      lastAsst.dispatchApproval.status = 'superseded'
    }

    th.updatedAt = Date.now()
    setThreads([th, ...getThreads().filter((t) => t.id !== th.id)])

    const startResumeTurn = async () => {
      const ac = new AbortController()
      activeAborts.set(th.id, ac)
      recordThreadEvent(th.id, {
        turnId: lastAsst.id,
        worktreePath: worktreeInfo.path,
        worktreeName: worktreeInfo.displayName,
        type: 'turn.started',
        payload: {
          userText: String(userText || '').slice(0, 400),
          brainId: effectiveBrainId,
          targetHost: effectiveHost,
          mode: 'resume',
          resumeCount: lastAsst.resumeCount,
          preservedCompletedSteps: preservedDoneCount,
          reanchoredRepo: !sameRepo
        }
      })
      persistAndNotify()

      await getRunTurnInBackground()(th, userText, lastAsst, {
        worktreeInfo,
        brainId: effectiveBrainId,
        targetHost: effectiveHost,
        signal: ac.signal,
        resumeFromBreakpoint: true
      })
    }

    if (isThreadAsyncEnabled(th)) {
      persistAndNotify()
      void enqueueThreadBrainTurn(th.id, startResumeTurn)
    } else {
      void startResumeTurn()
    }

    return { ok: true, threadId: th.id, messageId: lastAsst.id, resumed: true, preservedDoneCount, snapshot: getSnapshot(th.id) }
  }

  function extendTurnTimeout(threadId, extraSec = 900) {
    const seen = new Set()
    const entries = []
    const tracked = activeExtenders.get(threadId)
    if (tracked) {
      for (const entry of tracked) {
        if (typeof entry?.extend === 'function' && !seen.has(entry.extend)) {
          seen.add(entry.extend)
          entries.push(entry)
        }
      }
    }
    for (const job of getRunningJobsForThread(threadId)) {
      if (typeof job?.extender?.extend === 'function' && !seen.has(job.extender.extend)) {
        seen.add(job.extender.extend)
        entries.push({ extend: job.extender.extend, pill: job.pill })
      }
    }
    if (entries.length === 0) {
      return { ok: false, error: '当前没有正在执行的后台步骤可续时', snapshot: getSnapshot(threadId) }
    }
    let lastRes = { ok: false }
    for (const entry of entries) {
      const res = entry.extend(extraSec)
      if (res?.ok) {
        lastRes = res
        if (entry.pill) {
          entry.pill.maxSec = res.maxSec || entry.pill.maxSec
          entry.pill.extendedSec = Number(entry.pill.extendedSec || 0) + Number(res.addedSec || extraSec)
          entry.pill.activityState = 'active'
          entry.pill.idleMs = 0
        }
      }
    }
    if (lastRes.ok) persistAndNotify()
    return { ...lastRes, snapshot: getSnapshot(threadId) }
  }

  function cancelTurn(threadId) {
    const threads = getThreads()
    const ac = activeAborts.get(threadId)
    const cancelledJobIds = getEventScheduler().handleThreadCancelled(threadId)
    if (!ac && cancelledJobIds.length === 0) {
      const th = threads.find((t) => t.id === threadId)
      const patched = markThreadInProgressMessagesCancelled(th, {
        reason: 'stale_turn_cancelled',
        cancelledJobIds: [],
        recordThreadEvent
      })
      if (patched) persistAndNotify()
      else emitSnapshot()
      return { ok: false, alreadySettled: true, error: '当前没有运行中的任务', snapshot: getSnapshot(threadId) }
    }
    if (ac) {
      ac.abort()
      activeAborts.delete(threadId)
    }
    const th = threads.find((t) => t.id === threadId)
    if (th) cancelWavePipeline(th, 'user_cancelled')
    markThreadInProgressMessagesCancelled(th, { reason: 'user_cancelled', cancelledJobIds, recordThreadEvent })
    persistAndNotify()
    return { ok: true, cancelledJobIds, snapshot: getSnapshot(threadId) }
  }

  async function answerAttention({ threadId, answer, brainId = null, targetHost = null, saveToMemfw = false } = {}) {
    const clean = String(answer || '').trim()
    if (!clean) throw new Error('请输入决策回答')
    if (threadId) {
      consecutiveWakeupsByThread.set(threadId, 0)
      consecutiveFailedWakeupsByThread.set(threadId, 0)
    }
    const threads = getThreads()
    const th = (threadId ? threads.find((t) => t.id === threadId) : null) || threads[0]
    const openAttMsg = th
      ? [...(th.messages || [])].reverse().find((m) => m?.role === 'assistant' && m.attention && !m.attention.answeredAt)
      : null
    if (th && /不限轮次自动推进/.test(clean)) {
      th.unlimitedAutoWakeups = true
    }
    if (saveToMemfw) {
      if (openAttMsg?.attention) {
        const repoLabel = openAttMsg.worktreeName || th?.worktreeName || 'workspace'
        const q = String(openAttMsg.attention.question || '').trim()
        const ctx = String(openAttMsg.attention.context || '').trim()
        const title = `[决策] ${repoLabel}: ${q.slice(0, 64)}`
        const body = [
          `归属工作区: ${repoLabel}`,
          ctx ? `背景: ${ctx}` : null,
          `待决策问题: ${q}`,
          `最终拍板: ${clean}`
        ]
          .filter(Boolean)
          .join('\n\n')
        try {
          const saved = await bridge.add({
            title,
            body,
            type: 'decision',
            epistemic: 'judgment',
            scope: repoLabel,
            source: 'attention_decision',
            vaultRoot: memfwVaultRoot,
            dryRun: false
          })
          if (saved?.ok) {
            openAttMsg.attention.savedToMemfw = { id: saved.id || null, title: saved.title, savedAt: Date.now() }
          }
        } catch {
          // strict fail-open: never block supervisor resume
        }
      }
    }
    if (th && openAttMsg?.attention && /^先停下来[，,]?\s*我先复核/.test(clean)) {
      openAttMsg.attention.answeredAt = Date.now()
      openAttMsg.attention.answer = clean
      if (openAttMsg.status === 'awaiting_answer') openAttMsg.status = 'done'
      th.updatedAt = Date.now()
      recordThreadEvent(th.id, {
        turnId: openAttMsg.id,
        worktreePath: openAttMsg.worktreePath || th.worktreePath || null,
        worktreeName: openAttMsg.worktreeName || th.worktreeName || '',
        type: 'attention.answered',
        payload: { question: String(openAttMsg.attention.question || '').slice(0, 260), answer: clean, pausedByUser: true }
      })
      persistAndNotify()
      return { ok: true, threadId: th.id, pausedByUser: true, snapshot: getSnapshot(th.id) }
    }
    return getSendMessage()({ threadId, text: clean, brainId, targetHost })
  }

  function dismissAttention({ threadId = null, msgId = null, reason = '' } = {}) {
    const threads = getThreads()
    const th = (threadId ? threads.find((t) => t.id === threadId) : null) || threads[0]
    if (!th) return { ok: false, error: '未找到对应对话线程' }
    const targetMsg =
      (msgId ? (th.messages || []).find((m) => m?.id === msgId && m.attention && !m.attention.answeredAt) : null) ||
      [...(th.messages || [])].reverse().find((m) => m?.role === 'assistant' && m.attention && !m.attention.answeredAt) ||
      null
    if (!targetMsg || !targetMsg.attention) {
      return { ok: true, alreadySettled: true, snapshot: getSnapshot(th.id) }
    }
    const label = String(reason || '').trim() || '（用户已跳过此拍板）'
    targetMsg.attention.answeredAt = Date.now()
    targetMsg.attention.answer = label
    targetMsg.attention.dismissed = true
    if (targetMsg.status === 'awaiting_answer') {
      targetMsg.status = 'done'
    }
    th.updatedAt = Date.now()
    recordThreadEvent(th.id, {
      turnId: targetMsg.id,
      worktreePath: targetMsg.worktreePath || th.worktreePath || null,
      worktreeName: targetMsg.worktreeName || th.worktreeName || '',
      type: 'attention.dismissed',
      payload: {
        question: String(targetMsg.attention.question || '').slice(0, 260),
        reason: label.slice(0, 160)
      }
    })
    persistAndNotify()
    return { ok: true, threadId: th.id, msgId: targetMsg.id, snapshot: getSnapshot(th.id) }
  }

  function markReviewed(threadId) {
    const threads = getThreads()
    const th = (threadId ? threads.find((t) => t.id === threadId) : null) || threads[0]
    if (!th) return { ok: false, error: '未找到工单' }
    for (let i = th.messages.length - 1; i >= 0; i -= 1) {
      const m = th.messages[i]
      if (m?.role === 'assistant' && ['done', 'error', 'cancelled'].includes(m.status)) {
        m.reviewedAt = Date.now()
        break
      }
    }
    th.updatedAt = Date.now()
    persistAndNotify()
    return { ok: true, threadId: th.id, snapshot: getSnapshot(th.id) }
  }

  function renameThread(threadId, nextTitle) {
    const threads = getThreads()
    const th = (threadId ? threads.find((t) => t.id === threadId) : null) || threads[0]
    if (!th) return { ok: false, error: '未找到工单' }
    const clean = String(nextTitle || '').replace(/\s+/g, ' ').trim().slice(0, 64)
    if (!clean) return { ok: false, error: '标题不能为空', threadId: th.id, snapshot: getSnapshot(th.id) }
    th.title = clean
    th.updatedAt = Date.now()
    persistAndNotify()
    return { ok: true, threadId: th.id, title: th.title, snapshot: getSnapshot(th.id) }
  }

  function deleteThread(threadId) {
    if (threadId) deletedThreadAt.set(threadId, Date.now())
    pendingDispatches.delete(threadId)
    activeExtenders.delete(threadId)
    consecutiveWakeupsByThread.delete(threadId)
    consecutiveFailedWakeupsByThread.delete(threadId)
    setThreads(getThreads().filter((t) => t.id !== threadId))
    const ac = activeAborts.get(threadId)
    activeAborts.delete(threadId)
    if (ac) ac.abort()
    for (const job of Array.from(activeJobs.values())) {
      if (job.threadId !== threadId) continue
      job.status = 'cancelled'
      try {
        job.abortController.abort()
      } catch {
        // ignore
      }
      activeJobs.delete(job.id)
    }
    const safeTid = String(threadId || '').trim()
    if (/^st_[a-zA-Z0-9_-]{4,60}$/.test(safeTid) && threadsBaseDir) {
      try {
        const baseAbs = path.resolve(threadsBaseDir)
        const targetDir = path.resolve(baseAbs, safeTid)
        if (targetDir.startsWith(`${baseAbs}${path.sep}`) && fs.existsSync(targetDir)) {
          fs.rmSync(targetDir, { recursive: true, force: true })
        }
      } catch {
        // fail-open on disk cleanup
      }
    }
    ensureDefaultThread()
    persistAndNotify()
    return { ok: true, snapshot: getSnapshot() }
  }

  function listSlashCommands({ threadId = null, worktreePath = '' } = {}) {
    const threads = getThreads()
    const saSnap = superAgent?.getSnapshot?.() || { roster: [] }
    const th = threadId ? threads.find((t) => t.id === threadId) : threads[0]
    const cwd = String(worktreePath || th?.worktreePath || '').trim()
    return {
      ok: true,
      commands: discoverFreehandSlashCommands({ cwd, roster: saSnap.roster || [] })
    }
  }

  return {
    syncExternalThreadsFromDisk,
    setThreadPrefs,
    readStepDetail,
    searchStepLogs,
    makeNewThread,
    probeFleet,
    ensureDefaultThread,
    matchThreadToWorkspace,
    findThreadForWorkspace,
    getSnapshot,
    readMemory,
    writeMemory,
    clearMemory,
    getThreadScratchDir,
    listThreadScratch,
    readThreadScratchFile,
    deleteThreadScratchItem,
    readEvents,
    retryLastTurn,
    extendTurnTimeout,
    cancelTurn,
    answerAttention,
    dismissAttention,
    markReviewed,
    renameThread,
    deleteThread,
    listSlashCommands
  }
}
