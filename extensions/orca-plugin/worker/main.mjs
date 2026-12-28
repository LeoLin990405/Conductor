/**
 * worker/main.mjs — Pure Orca-Native DSH Super-Agent Worker Runtime (v12.0)
 *
 * Thin composition entrypoint (< 600 lines) importing backend domains exclusively
 * through `./<domain>/index.mjs` barrels.
 *
 * Zero legacy Python/:8000 backend, zero :8092 gateway, zero OpenCode Super-Mode.
 * Runs exclusively on Orca Desktop plugin APIs + Freehand Supervisor +
 * FuguNano × Decision Model single-authority router + memfw + Auto-Scheduler.
 */

import os from 'node:os'
import path from 'node:path'

import { addSkillPack } from './knowledge/index.mjs'
import { ensurePiNativeSubagentExtension } from './runtime/index.mjs'
import {
  DEFAULT_CONTROL_SOCKET_PATH,
  buildControlSocketHandlers,
  computeStatusBarPayload,
  createAutoScheduler,
  createInitialWorkerState,
  createModelRadarServiceForRuntime,
  createSuperAgentManager,
  createSupervisorChatManager,
  drainHandoffInbox,
  ensureLocalGitExclude,
  normalizePath,
  notifyNewSupervisorAttentions,
  openSuperWorkbenchForRuntime,
  openWorkspaceCustomEditor,
  refreshOrcaContext as refreshOrcaContextHelper,
  registerPanelHandlers,
  resolveFocusedProjectId as resolveFocusedProjectIdHelper,
  resolveWorkbenchTarget,
  sanitizeErrorText,
  slimSnapshotForTransport,
  startSupervisorControlSocket,
  syncSkillHubPacks,
  syncSuperStatusIntoState
} from './orchestrator/index.mjs'
import { startCodexBarStatusBar } from './orchestrator/codexbar-statusbar.mjs'
import { registerToolkitUtilityCommands } from './orchestrator/toolkit-commands.mjs'
import { startAutoMemoryHandoff } from './orchestrator/auto-memory-handoff.mjs'
import { startHomelabWatchdogScheduler } from './orchestrator/homelab-watchdog-service.mjs'

export {
  computeStatusBarPayload,
  ensureLocalGitExclude,
  normalizePath,
  openWorkspaceCustomEditor,
  resolveWorkbenchTarget,
  sanitizeErrorText,
  syncSkillHubPacks
}

export function createPanelPostCoalescer(postFn, options = {}) {
  const deltaMinGapMs = Math.max(0, Number(options.deltaMinGapMs ?? 120))
  const pillDeltaMinGapMs = Math.max(0, Number(options.pillDeltaMinGapMs ?? 200))
  const globalDeltaGapMs = Math.max(0, Number(options.globalDeltaGapMs ?? 50))
  const updateMinGapMs = Math.max(0, Number(options.updateMinGapMs ?? 180))
  const statusUpdateMinGapMs = Math.max(0, Number(options.statusUpdateMinGapMs ?? 250))
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now()

  const lastAtByKey = new Map()
  const pendingByKey = new Map()
  let lastGlobalDeltaAt = 0
  let disposed = false

  const getThrottleRule = (event, payload) => {
    if (event === 'supervisor:delta') {
      const p = payload && typeof payload === 'object' ? payload : {}
      const type = String(p.type || 'delta')
      const key = `delta:${type}:${p.threadId || ''}:${p.msgId || ''}:${p.pillKey || ''}`
      return {
        key,
        minGapMs: type === 'pill' ? pillDeltaMinGapMs : deltaMinGapMs,
        isDelta: true
      }
    }
    if (event === 'supervisor:update') {
      return { key: 'update:supervisor:update', minGapMs: updateMinGapMs, isDelta: false }
    }
    if (event === 'super:update' || event === 'sched:update') {
      return { key: `update:${event}`, minGapMs: statusUpdateMinGapMs, isDelta: false }
    }
    return null
  }

  const pruneLastAt = (now) => {
    if (lastAtByKey.size <= 160) return
    for (const [k, ts] of lastAtByKey.entries()) {
      if (now - ts > 60_000 && !pendingByKey.has(k)) lastAtByKey.delete(k)
    }
  }

  const deliver = (rule, event, payload, postOptions, now) => {
    if (disposed) return
    if (rule) {
      lastAtByKey.set(rule.key, now)
      if (rule.isDelta) lastGlobalDeltaAt = now
      pruneLastAt(now)
    }
    try {
      postFn(event, payload, postOptions)
    } catch {
      // ignore during shutdown
    }
  }

  const scheduleFlush = (entry, waitMs) => {
    entry.timer = setTimeout(() => {
      entry.timer = null
      const cur = pendingByKey.get(entry.rule.key)
      if (!cur || disposed) {
        pendingByKey.delete(entry.rule.key)
        return
      }
      const now = nowFn()
      if (cur.rule.isDelta && globalDeltaGapMs > 0) {
        const globalElapsed = now - lastGlobalDeltaAt
        if (globalElapsed < globalDeltaGapMs) {
          scheduleFlush(cur, Math.max(10, globalDeltaGapMs - Math.max(0, globalElapsed)))
          return
        }
      }
      pendingByKey.delete(cur.rule.key)
      deliver(cur.rule, cur.event, cur.payload, cur.postOptions, now)
    }, Math.max(10, waitMs))
    entry.timer.unref?.()
  }

  const post = (event, payload, postOptions) => {
    if (disposed) return
    const rule = getThrottleRule(event, payload)
    if (!rule || (rule.minGapMs <= 0 && (!rule.isDelta || globalDeltaGapMs <= 0))) {
      deliver(null, event, payload, postOptions, nowFn())
      return
    }
    const now = nowFn()
    const prevAt = lastAtByKey.get(rule.key) || 0
    const elapsed = now - prevAt
    const globalElapsed = rule.isDelta ? now - lastGlobalDeltaAt : Infinity
    const canSendNow =
      elapsed >= rule.minGapMs &&
      (!rule.isDelta || globalElapsed >= globalDeltaGapMs) &&
      !pendingByKey.has(rule.key)

    if (canSendNow) {
      deliver(rule, event, payload, postOptions, now)
      return
    }

    const existing = pendingByKey.get(rule.key)
    if (existing) {
      existing.event = event
      existing.payload = payload
      existing.postOptions = postOptions
      return
    }

    const channelWait = rule.minGapMs - Math.max(0, elapsed)
    const globalWait = rule.isDelta ? globalDeltaGapMs - Math.max(0, globalElapsed) : 0
    const entry = { rule, event, payload, postOptions, timer: null }
    pendingByKey.set(rule.key, entry)
    scheduleFlush(entry, Math.max(10, channelWait, globalWait))
  }

  const postImmediate = (event, payload, postOptions) => {
    if (disposed) return
    const rule = getThrottleRule(event, payload)
    if (rule) {
      const pending = pendingByKey.get(rule.key)
      if (pending) {
        if (pending.timer) clearTimeout(pending.timer)
        pendingByKey.delete(rule.key)
      }
    }
    deliver(rule, event, payload, postOptions, nowFn())
  }

  const dispose = () => {
    disposed = true
    for (const entry of pendingByKey.values()) {
      if (entry.timer) clearTimeout(entry.timer)
    }
    pendingByKey.clear()
  }

  return {
    post,
    postImmediate,
    dispose,
    pendingCount: () => pendingByKey.size
  }
}

export function createWorkerRuntime(orca, options = {}) {
  let disposed = false
  const disposables = []
  const state = createInitialWorkerState()
  const notifiedAttentionKeys = new Set()
  const cachedOrcaWorkspaces = new Map()

  const skillHubDir =
    typeof options.skillHubDir === 'string' && options.skillHubDir.trim() ? options.skillHubDir.trim() : undefined
  const skillHubAddPackFn = typeof options.skillHubAddPackFn === 'function' ? options.skillHubAddPackFn : addSkillPack
  const skillHubOpt = () => (skillHubDir ? { hubDir: skillHubDir } : {})
  const harnessProfilesDir =
    typeof options.harnessProfilesDir === 'string' && options.harnessProfilesDir.trim()
      ? options.harnessProfilesDir.trim()
      : undefined
  const harnessProfileOpt = () => (harnessProfilesDir ? { profilesDir: harnessProfilesDir } : {})

  const trackDisposable = (d) => {
    if (d && typeof d.dispose === 'function') disposables.push(d)
  }

  const safeHostCall = async (method, params, callOptions) => {
    if (disposed) return null
    try {
      if (typeof orca.host?.has === 'function' && !orca.host.has(method)) return null
      return await orca.host.call(method, params, callOptions)
    } catch {
      return null
    }
  }

  const panelPostCoalescer = createPanelPostCoalescer(
    (event, payload, postOptions) => {
      if (disposed) return
      const wirePayload =
        event === 'supervisor:update' && payload && typeof payload === 'object'
          ? slimSnapshotForTransport(payload)
          : payload
      orca.panels?.post?.(event, wirePayload, postOptions)
    },
    options.panelPostThrottleOptions || {}
  )

  const safePanelPost = (event, payload, postOptions) => {
    if (disposed) return
    panelPostCoalescer.post(event, payload, postOptions)
  }

  const postPanelImmediate = (event, payload, postOptions) => {
    if (disposed) return
    panelPostCoalescer.postImmediate(event, payload, postOptions)
  }

  const updateStatusBar = async () => {
    if (disposed) return
    try {
      const payload = computeStatusBarPayload(state)
      if (orca.statusBar?.setItem) {
        await orca.statusBar.setItem(payload)
      }
    } catch {
      // ignore
    }
  }

  const syncSettings = async () => {
    try {
      const notify = await orca.settings?.get?.('notifyOnAttention')
      if (typeof notify === 'boolean') state.settings.notifyOnAttention = notify
    } catch {
      // ignore
    }
  }

  const refreshOrcaContext = (eventCtx = null) =>
    refreshOrcaContextHelper({ eventCtx, safeHostCall, cachedOrcaWorkspaces, state })

  let supervisorChat = null
  let autoScheduler = null

  const syncSuperStatus = (superSnap, schedSnap, supChatSnap = null) =>
    syncSuperStatusIntoState({
      state,
      superAgent,
      autoScheduler,
      supervisorChat,
      superSnap,
      schedSnap,
      supChatSnap
    })

  const superAgent = createSuperAgentManager({
    ...(options.superAgentStorePath ? { storePath: options.superAgentStorePath } : {}),
    ...(options.projectStorePath ? { projectStorePath: options.projectStorePath } : {}),
    ...(options.briefsDir ? { briefsDir: options.briefsDir } : {}),
    ...(options.memfwVaultRoot ? { memfwVaultRoot: options.memfwVaultRoot } : {}),
    getFocusedWorkspace: () => state.orcaContext?.focusedWorkspace || null,
    onChange: (snap) => {
      syncSuperStatus(snap, autoScheduler?.getSnapshot?.())
      void updateStatusBar()
      safePanelPost('super:update', snap)
    },
    onCircuitBreaker: (breaker) => {
      void safeHostCall('notifications.show', {
        title: 'Super-Agent 自动调度已熔断暂停',
        body: breaker.reason || '可用模型额度触发硬红线，已暂停自动派发'
      })
    }
  })

  supervisorChat = createSupervisorChatManager({
    ...(options.supervisorThreadsPath ? { storePath: options.supervisorThreadsPath } : {}),
    ...(options.skillHubDir ? { skillHubDir: options.skillHubDir } : {}),
    ...(options.harnessProfilesDir ? { harnessProfilesDir: options.harnessProfilesDir } : {}),
    ...(options.supervisorChatOptions || {}),
    asyncWorkers: options.asyncWorkers !== undefined ? Boolean(options.asyncWorkers) : true,
    superAgent,
    getFocusedWorkspace: () => state.orcaContext?.focusedWorkspace || null,
    onDelta: (delta) => {
      safePanelPost('supervisor:delta', delta)
    },
    onChange: (snap) => {
      syncSuperStatus(superAgent.getSnapshot(), autoScheduler?.getSnapshot?.(), snap)
      notifyNewSupervisorAttentions(snap, { state, safeHostCall, notifiedAttentionKeys })
      void updateStatusBar()
      safePanelPost('supervisor:update', snap)
    }
  })

  const modelRadar = createModelRadarServiceForRuntime({
    options,
    superAgent,
    getSupervisorChat: () => supervisorChat,
    safeHostCall,
    safePanelPost
  })

  autoScheduler = createAutoScheduler({
    superAgent,
    onIdleTick: ({ now }) => modelRadar.tickIdleArena({ now }),
    onNotify: (title, body) => {
      void safeHostCall('notifications.show', { title, body })
    },
    onChange: (snap) => {
      syncSuperStatus(superAgent.getSnapshot(), snap)
      void updateStatusBar()
      safePanelPost('sched:update', snap)
    }
  })

  const openSuperWorkbench = (params = {}) =>
    openSuperWorkbenchForRuntime({
      orca,
      state,
      cachedOrcaWorkspaces,
      supervisorChat,
      refreshOrcaContextFn: refreshOrcaContext,
      safeHostCall,
      safePanelPost,
      ...params
    })

  const refresh = async ({ force = false } = {}) => {
    await refreshOrcaContext()
    await superAgent.refreshEnvironment(Boolean(force)).catch(() => {})
    syncSuperStatus(superAgent.getSnapshot(), autoScheduler.getSnapshot())
    await updateStatusBar()
    const supSnap = supervisorChat.getSnapshot()
    safePanelPost('supervisor:update', supSnap)
    return supSnap
  }

  const resolveFocusedProjectId = (explicitId = null) =>
    resolveFocusedProjectIdHelper({ explicitId, superAgent, state })

  const handoffInboxDir =
    options.handoffInboxDir ||
    (options.supervisorThreadsPath
      ? path.join(path.dirname(options.supervisorThreadsPath), 'handoff-inbox')
      : path.join(os.homedir(), '.conductor', 'handoff-inbox'))
  const staleHandoffProcessingMs = Number(options.staleHandoffProcessingMs) || 5 * 60 * 1000
  const handoffDrainingRef = { active: false }
  let handoffInboxTimer = null
  let controlSocketServer = null
  const resolvedControlSocketPath =
    options.controlSocketPath === false
      ? null
      : typeof options.controlSocketPath === 'string' && options.controlSocketPath.trim()
        ? options.controlSocketPath.trim()
        : options.disablePoller
          ? null
          : DEFAULT_CONTROL_SOCKET_PATH

  const runDrainHandoffInbox = () =>
    drainHandoffInbox({
      handoffInboxDir,
      staleHandoffProcessingMs,
      isDisposed: () => disposed,
      drainingRef: handoffDrainingRef,
      supervisorChat,
      openSuperWorkbench
    })

  const registerCommands = () => {
    trackDisposable(orca.commands.register('conductor.workbench.open', async () => openSuperWorkbench()))
    trackDisposable(
      orca.commands.register('conductor.refresh', async () => {
        await refresh({ force: true })
        return 'DSH Super-Agent 状态已刷新'
      })
    )
    trackDisposable(
      orca.commands.register('conductor.auto.togglePause', async () => {
        const cur = Boolean(superAgent.getSnapshot().policy?.autoPaused)
        await superAgent.updateRoutingPolicy({ autoPaused: !cur })
        syncSuperStatus(superAgent.getSnapshot(), autoScheduler.getSnapshot())
        await updateStatusBar()
        return !cur ? '定时与 Blurt 自动调度已暂停' : '定时与 Blurt 自动调度已恢复'
      })
    )
    trackDisposable(
      orca.commands.register('conductor.brief.refresh', async () => {
        await refreshOrcaContext().catch(() => {})
        const targetId = resolveFocusedProjectId(null)
        const res = await superAgent.refreshBrief(targetId, { force: true })
        if (!res?.ok) return res?.error || '刷新项目简报失败'
        return '已刷新当前项目简报'
      })
    )
  }

  const registerEvents = () => {
    trackDisposable(
      orca.events.on('workspace.changed', async (payload) => {
        try {
          const ctx = payload && typeof payload === 'object' && 'context' in payload ? payload.context : null
          await refreshOrcaContext(ctx)
          safePanelPost('supervisor:update', supervisorChat.getSnapshot())
        } catch {
          // fail-open
        }
      })
    )
    trackDisposable(
      orca.events.on('workspace.created', async () => {
        try {
          await refreshOrcaContext()
          safePanelPost('supervisor:update', supervisorChat.getSnapshot())
        } catch {
          // fail-open
        }
      })
    )
    trackDisposable(
      orca.events.on('agent.status.changed', async () => {
        try {
          await refreshOrcaContext()
        } catch {
          // fail-open
        }
      })
    )
    if (orca.settings?.onDidChange) {
      trackDisposable(orca.settings.onDidChange(() => void syncSettings()))
    }
  }

  const registerHooks = () => {
    trackDisposable(
      orca.hooks.on('workspace.create.after', () => {
        try {
          void refreshOrcaContext().catch(() => {})
        } catch {
          // strict fail-open
        }
        return undefined
      })
    )
  }

  const start = async () => {
    registerPanelHandlers({
      orca,
      options,
      state,
      trackDisposable,
      openSuperWorkbench,
      refreshOrcaContext,
      superAgent,
      supervisorChat,
      autoScheduler,
      modelRadar,
      syncSuperStatus,
      updateStatusBar,
      resolveFocusedProjectId,
      safePanelPost,
      skillHubDir,
      skillHubAddPackFn,
      skillHubOpt,
      harnessProfileOpt
    })
    registerCommands()
    registerToolkitUtilityCommands(orca, { trackDisposable })
    startCodexBarStatusBar(orca, { trackDisposable, disablePoller: Boolean(options.disablePoller) })
    startAutoMemoryHandoff({ trackDisposable, disablePoller: Boolean(options.disablePoller), getPolicy: () => superAgent.getSnapshot()?.policy || {}, isPaused: () => Boolean(autoScheduler.getSnapshot()?.paused), threadsBaseDir: options.supervisorChatOptions?.threadsBaseDir, vaultRoot: options.memfwVaultRoot })
    startHomelabWatchdogScheduler({ trackDisposable, disablePoller: Boolean(options.disablePoller), getPolicy: () => superAgent.getSnapshot()?.policy || {}, getRoster: () => superAgent.getSnapshot()?.roster || [], isPaused: () => Boolean(autoScheduler.getSnapshot()?.paused) })
    registerEvents()
    registerHooks()

    // Keep StepFun (`pi`) managed subagent extension synced for native jsonl-rpc sessions.
    try { ensurePiNativeSubagentExtension() } catch { /* non-fatal */ }

    await syncSettings()
    const warmEnv = async () => {
      await refreshOrcaContext().catch(() => {})
      if (disposed) return
      await superAgent.refreshEnvironment(true).catch(() => {})
      if (!disposed) { syncSuperStatus(superAgent.getSnapshot(), autoScheduler.getSnapshot()); await updateStatusBar().catch(() => {}) }
    }
    if (options.disablePoller) { await warmEnv() } else {
      void warmEnv(); superAgent.startAsyncBriefScheduler(); autoScheduler.start(30_000)
      void runDrainHandoffInbox(); handoffInboxTimer = setInterval(() => void runDrainHandoffInbox(), 3000); handoffInboxTimer.unref?.()
    }
    if (resolvedControlSocketPath) {
      try {
        controlSocketServer = await startSupervisorControlSocket({
          socketPath: resolvedControlSocketPath,
          handlers: buildControlSocketHandlers({
            state,
            resolvedControlSocketPath,
            getControlSocketServer: () => controlSocketServer,
            superAgent,
            supervisorChat,
            refreshOrcaContext,
            safePanelPost,
            postPanelImmediate
          })
        })
      } catch {
        // fail-open: never block Orca worker activation if socket bind fails
        controlSocketServer = null
      }
    }
    syncSuperStatus(superAgent.getSnapshot(), autoScheduler.getSnapshot())
  }

  const stop = async () => {
    disposed = true
    panelPostCoalescer.dispose()
    if (controlSocketServer) {
      const srv = controlSocketServer
      controlSocketServer = null
      await srv.close().catch(() => {})
    }
    if (handoffInboxTimer) {
      clearInterval(handoffInboxTimer)
      handoffInboxTimer = null
    }
    autoScheduler.stop()
    modelRadar.stop()
    supervisorChat.stop()
    superAgent.stop()
    for (const d of disposables) {
      try {
        d.dispose()
      } catch {
        // ignore
      }
    }
    disposables.length = 0
  }

  return {
    start,
    stop,
    refresh,
    drainHandoffInbox: runDrainHandoffInbox,
    getState: () => structuredClone(state)
  }
}

let activeRuntime = null

export default async function activate(orca) {
  if (activeRuntime) {
    await activeRuntime.stop()
    activeRuntime = null
  }
  const runtime = createWorkerRuntime(orca)
  activeRuntime = runtime
  await runtime.start()
}

export async function deactivate() {
  if (activeRuntime) {
    const rt = activeRuntime
    activeRuntime = null
    await rt.stop()
  }
}
