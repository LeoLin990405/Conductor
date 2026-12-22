/**
 * worker/orchestrator/control-handlers.mjs — Control Socket Handlers, Handoff Inbox Drainer
 * & Attention Notifications (extracted from worker/main.mjs in v12.0)
 */

import fs from 'node:fs'
import path from 'node:path'
import { withInterruptResolverSource } from './interrupt-advisor.mjs'

const MAX_HANDOFF_FILE_BYTES = 256 * 1024
const MAX_HANDOFF_PROMPT_CHARS = 64 * 1024

export function notifyNewSupervisorAttentions(
  supSnap,
  { state, safeHostCall, notifiedAttentionKeys }
) {
  if (!state?.settings?.notifyOnAttention || !supSnap || !Array.isArray(supSnap.threads)) return
  for (const t of supSnap.threads) {
    const code = t?.stage?.code
    if (code !== 'needs_answer' && code !== 'needs_review') continue
    const key = `${t.id}:${code}:${t.updatedAt || 0}`
    if (notifiedAttentionKeys.has(key)) continue
    notifiedAttentionKeys.add(key)
    if (notifiedAttentionKeys.size > 200) {
      const first = notifiedAttentionKeys.values().next().value
      notifiedAttentionKeys.delete(first)
    }
    const title = code === 'needs_answer' ? 'Super-Agent 需你拍板' : 'Super-Agent 待你审阅'
    const body =
      code === 'needs_answer'
        ? String(t.attention?.question || t.title || '有工单等待你做决策').slice(0, 140)
        : `${t.title || '工单'} 已完成改动，可打开 Diff 审阅`
    void safeHostCall('notifications.show', { title, body })
  }
}

export function buildControlSocketHandlers({
  state,
  resolvedControlSocketPath,
  getControlSocketServer,
  superAgent,
  supervisorChat,
  refreshOrcaContext,
  safePanelPost,
  postPanelImmediate
}) {
  const pushUpdate = (snap) => {
    if (typeof postPanelImmediate === 'function') {
      postPanelImmediate('supervisor:update', snap)
    } else {
      safePanelPost('supervisor:update', snap)
    }
  }

  const extractActivityFromSnapshot = (snap) => {
    const activeTurnThreadIds = Array.isArray(snap?.activeTurnThreadIds)
      ? Array.from(new Set(snap.activeTurnThreadIds.filter(Boolean)))
      : Array.isArray(snap?.runningThreadIds)
        ? Array.from(new Set(snap.runningThreadIds.filter(Boolean)))
        : []
    const activeJobThreadIds = Array.isArray(snap?.activeJobThreadIds)
      ? Array.from(new Set(snap.activeJobThreadIds.filter(Boolean)))
      : Array.isArray(snap?.backgroundJobThreadIds)
        ? Array.from(new Set(snap.backgroundJobThreadIds.filter(Boolean)))
        : Array.isArray(snap?.activeJobs)
          ? Array.from(
              new Set(
                snap.activeJobs
                  .filter((j) => j && j.status === 'running' && j.threadId)
                  .map((j) => j.threadId)
              )
            )
          : []
    const busyThreadIds = Array.isArray(snap?.busyThreadIds)
      ? Array.from(new Set(snap.busyThreadIds.filter(Boolean)))
      : Array.from(new Set([...activeTurnThreadIds, ...activeJobThreadIds]))
    const activeJobsCount =
      typeof snap?.activeJobsCount === 'number' && Number.isFinite(snap.activeJobsCount)
        ? Math.max(0, snap.activeJobsCount)
        : typeof snap?.overview?.runningJobsTotal === 'number' && Number.isFinite(snap.overview.runningJobsTotal)
          ? Math.max(0, snap.overview.runningJobsTotal)
          : Array.isArray(snap?.activeJobs)
            ? snap.activeJobs.filter((j) => j && j.status === 'running').length
            : activeJobThreadIds.length
    return {
      activeTurnThreadIds,
      activeJobThreadIds,
      activeJobsCount,
      busyThreadIds,
      busy: busyThreadIds.length > 0 || activeJobsCount > 0
    }
  }

  return {
    ping: async () => {
      const snap = supervisorChat.getSnapshot()
      const srv = typeof getControlSocketServer === 'function' ? getControlSocketServer() : null
      const activity = extractActivityFromSnapshot(snap)
      return {
        ok: true,
        pid: process.pid,
        version: state.version,
        socketPath: resolvedControlSocketPath,
        startedAt: srv?.startedAt || null,
        threadsCount: Array.isArray(snap?.threads) ? snap.threads.length : 0,
        runningThreadIds: activity.busyThreadIds,
        activeTurnThreadIds: activity.activeTurnThreadIds,
        activeJobThreadIds: activity.activeJobThreadIds,
        activeJobsCount: activity.activeJobsCount,
        busy: activity.busy
      }
    },
    listThreads: async () => {
      const snap = supervisorChat.getSnapshot()
      const activity = extractActivityFromSnapshot(snap)
      return {
        ok: true,
        activeThreadId: snap?.activeThread?.id || snap?.activeThreadId || null,
        runningThreadIds: activity.busyThreadIds,
        activeTurnThreadIds: activity.activeTurnThreadIds,
        activeJobThreadIds: activity.activeJobThreadIds,
        activeJobsCount: activity.activeJobsCount,
        busy: activity.busy,
        overview: snap?.overview || {},
        threads: Array.isArray(snap?.threads) ? snap.threads : []
      }
    },
    snapshot: async (params) => {
      if (params?.refresh) {
        await refreshOrcaContext().catch(() => {})
        await superAgent.refreshEnvironment(true).catch(() => {})
      }
      return supervisorChat.getSnapshot(params?.threadId || null)
    },
    newThread: async (params) => {
      await refreshOrcaContext().catch(() => {})
      const thread = supervisorChat.makeNewThread({
        worktreeSelector: params?.worktreeSelector || 'active',
        brainId: params?.brainId || 'deepseek-flash',
        targetHost: params?.targetHost || null
      })
      if (typeof params?.asyncWorkers === 'boolean' || typeof params?.autoContinueOnWakeup === 'boolean') {
        supervisorChat.setThreadPrefs({
          threadId: thread.id,
          asyncWorkers: typeof params?.asyncWorkers === 'boolean' ? params.asyncWorkers : undefined,
          autoContinueOnWakeup:
            typeof params?.autoContinueOnWakeup === 'boolean' ? params.autoContinueOnWakeup : undefined
        })
      }
      const snap = supervisorChat.getSnapshot(thread.id)
      pushUpdate(snap)
      return { ok: true, threadId: thread.id, thread, snapshot: snap }
    },
    send: async (params) => {
      await refreshOrcaContext().catch(() => {})
      let targetThreadId = params?.threadId || null
      const wantsNew = Boolean(params?.newThread)
      if ((typeof params?.asyncWorkers === 'boolean' || typeof params?.autoContinueOnWakeup === 'boolean') && wantsNew) {
        const created = supervisorChat.makeNewThread({
          worktreeSelector: params?.worktreeSelector || 'active',
          brainId: params?.brainId || 'deepseek-flash',
          targetHost: params?.targetHost || null
        })
        supervisorChat.setThreadPrefs({
          threadId: created.id,
          asyncWorkers: typeof params?.asyncWorkers === 'boolean' ? params.asyncWorkers : undefined,
          autoContinueOnWakeup:
            typeof params?.autoContinueOnWakeup === 'boolean' ? params.autoContinueOnWakeup : undefined
        })
        targetThreadId = created.id
      }
      const res = await supervisorChat.sendMessage({
        threadId: targetThreadId,
        text: params?.text || '',
        title: typeof params?.title === 'string' ? params.title : null,
        worktreeSelector: params?.worktreeSelector || null,
        brainId: params?.brainId || null,
        targetHost: params?.targetHost || null,
        newThread: wantsNew && !targetThreadId,
        entryConfirmed: Boolean(params?.entryConfirmed)
      })
      if (res?.threadId && (typeof params?.asyncWorkers === 'boolean' || typeof params?.autoContinueOnWakeup === 'boolean') && !wantsNew) {
        supervisorChat.setThreadPrefs({
          threadId: res.threadId,
          asyncWorkers: typeof params?.asyncWorkers === 'boolean' ? params.asyncWorkers : undefined,
          autoContinueOnWakeup:
            typeof params?.autoContinueOnWakeup === 'boolean' ? params.autoContinueOnWakeup : undefined
        })
      }
      const snap = res?.snapshot || supervisorChat.getSnapshot(res?.threadId || targetThreadId)
      pushUpdate(snap)
      return res
    },
    confirmDispatch: async (params) => {
      const res = await supervisorChat.confirmDispatch({
        threadId: params?.threadId || null,
        items: Array.isArray(params?.items) ? params.items : [],
        rememberRole: Boolean(params?.rememberRole)
      })
      pushUpdate(res?.snapshot || supervisorChat.getSnapshot(params?.threadId || null))
      return res
    },
    rejectDispatch: async (params) => {
      const res = await supervisorChat.rejectDispatch({
        threadId: params?.threadId || null,
        reason: params?.reason || ''
      })
      pushUpdate(res?.snapshot || supervisorChat.getSnapshot(params?.threadId || null))
      return res
    },
    answerAttention: async (params) => {
      const res = await supervisorChat.answerAttention({
        threadId: params?.threadId || null,
        answer: params?.answer || '',
        brainId: params?.brainId || null,
        targetHost: params?.targetHost || null,
        saveToMemfw: Boolean(params?.saveToMemfw)
      })
      pushUpdate(res?.snapshot || supervisorChat.getSnapshot(params?.threadId || null))
      return res
    },
    cancel: async (params) => {
      const res = supervisorChat.cancelTurn(params?.threadId || '')
      pushUpdate(res?.snapshot || supervisorChat.getSnapshot(params?.threadId || null))
      return res
    },
    cancelAllJobs: async (params) => {
      const res =
        typeof supervisorChat.cancelAllJobs === 'function'
          ? await supervisorChat.cancelAllJobs(params?.threadId || null)
          : { ok: false, error: 'cancelAllJobs unavailable' }
      pushUpdate(res?.snapshot || supervisorChat.getSnapshot(params?.threadId || null))
      return res
    },
    confirmMemfwProposal: async (params) => {
      if (typeof supervisorChat.confirmMemfwProposal !== 'function') {
        return { ok: false, error: 'confirmMemfwProposal unavailable' }
      }
      const res = await supervisorChat.confirmMemfwProposal({
        threadId: params?.threadId || null,
        msgId: params?.msgId || null,
        proposalId: params?.proposalId || null,
        items: Array.isArray(params?.items) ? params.items : null,
        allowTaintedConfirm: params?.allowTaintedConfirm === true
      })
      pushUpdate(res?.snapshot || supervisorChat.getSnapshot(params?.threadId || null))
      return res
    },
    dismissMemfwProposal: async (params) => {
      if (typeof supervisorChat.dismissMemfwProposal !== 'function') {
        return { ok: false, error: 'dismissMemfwProposal unavailable' }
      }
      const res = await supervisorChat.dismissMemfwProposal({
        threadId: params?.threadId || null,
        msgId: params?.msgId || null,
        proposalId: params?.proposalId || null
      })
      pushUpdate(res?.snapshot || supervisorChat.getSnapshot(params?.threadId || null))
      return res
    },
    listInterrupts: async (params) => {
      if (typeof supervisorChat.listInterrupts !== 'function') {
        return { ok: false, interrupts: [], error: 'listInterrupts unavailable' }
      }
      return supervisorChat.listInterrupts({
        threadId: params?.threadId || null,
        status: typeof params?.status === 'string' && params.status.trim() ? params.status.trim() : null
      })
    },
    resolveInterrupt: async (params) => {
      if (typeof supervisorChat.resolveInterrupt !== 'function') {
        return { ok: false, error: 'resolveInterrupt unavailable' }
      }
      const res = await withInterruptResolverSource('rpc_caller', () =>
        supervisorChat.resolveInterrupt({
          threadId: params?.threadId || null,
          interruptId: typeof params?.interruptId === 'string' ? params.interruptId : '',
          answer: typeof params?.answer === 'string' ? params.answer : '',
          resolvedBy: 'human',
          resolvedBySource: 'rpc_caller',
          note: typeof params?.note === 'string' ? params.note : ''
        })
      )
      pushUpdate(res?.snapshot || supervisorChat.getSnapshot(params?.threadId || null))
      return res
    },
    setThreadPrefs: async (params) => {
      const res = supervisorChat.setThreadPrefs({
        threadId: params?.threadId || null,
        asyncWorkers: typeof params?.asyncWorkers === 'boolean' ? params.asyncWorkers : undefined,
        autoContinueOnWakeup:
          typeof params?.autoContinueOnWakeup === 'boolean' ? params.autoContinueOnWakeup : undefined
      })
      pushUpdate(res?.snapshot || supervisorChat.getSnapshot(params?.threadId || null))
      return res
    },
    renameThread: async (params) => {
      const res = supervisorChat.renameThread(params?.threadId || null, params?.title || '')
      if (res?.ok) {
        pushUpdate(res.snapshot || supervisorChat.getSnapshot(res.threadId))
      }
      return res
    }
  }
}

function quarantineHandoffFile(handoffInboxDir, filePath, suffix = 'failed') {
  try {
    const failedDir = path.join(handoffInboxDir, 'failed')
    fs.mkdirSync(failedDir, { recursive: true, mode: 0o700 })
    const base = path.basename(filePath).replace(/\.processing\.\d+$/, '')
    const dest = path.join(failedDir, `${Date.now().toString(36)}-${suffix}-${base}`)
    fs.renameSync(filePath, dest)
  } catch {
    try {
      fs.unlinkSync(filePath)
    } catch {
      // ignore
    }
  }
}

export async function drainHandoffInbox({
  handoffInboxDir,
  staleHandoffProcessingMs = 5 * 60 * 1000,
  isDisposed = () => false,
  drainingRef = { active: false },
  supervisorChat,
  openSuperWorkbench
}) {
  if (isDisposed() || drainingRef.active) return 0
  if (!handoffInboxDir || !fs.existsSync(handoffInboxDir)) return 0
  drainingRef.active = true
  let handled = 0
  try {
    const now = Date.now()
    const entries = fs.readdirSync(handoffInboxDir).sort()

    // 1. Recover or quarantine stale *.json.processing.<pid> files left after a mid-drain crash
    for (const name of entries) {
      if (isDisposed()) break
      if (!/\.json\.processing\.\d+$/.test(name)) continue
      const full = path.join(handoffInboxDir, name)
      let st
      try {
        st = fs.lstatSync(full)
      } catch {
        continue
      }
      if (st.isSymbolicLink() || !st.isFile()) {
        try { fs.unlinkSync(full) } catch {}
        continue
      }
      if (now - st.mtimeMs < staleHandoffProcessingMs) continue
      if (st.size === 0) {
        try { fs.unlinkSync(full) } catch {}
      } else if (st.size > MAX_HANDOFF_FILE_BYTES) {
        quarantineHandoffFile(handoffInboxDir, full, 'oversized')
      } else {
        const recoveredName = name.replace(/\.processing\.\d+$/, '')
        try {
          fs.renameSync(full, path.join(handoffInboxDir, recoveredName))
        } catch {
          quarantineHandoffFile(handoffInboxDir, full, 'stale')
        }
      }
    }

    // 2. Process queued regular *.json files safely (never follow symlinks, bound file size, keep until send succeeds)
    const files = fs
      .readdirSync(handoffInboxDir)
      .filter((f) => f.endsWith('.json'))
      .sort()
    for (const name of files) {
      if (isDisposed()) break
      const full = path.join(handoffInboxDir, name)
      let st
      try {
        st = fs.lstatSync(full)
      } catch {
        continue
      }
      if (st.isSymbolicLink() || !st.isFile()) {
        try { fs.unlinkSync(full) } catch {}
        continue
      }
      if (st.size === 0) {
        try { fs.unlinkSync(full) } catch {}
        continue
      }
      if (st.size > MAX_HANDOFF_FILE_BYTES) {
        quarantineHandoffFile(handoffInboxDir, full, 'oversized')
        continue
      }

      const claimed = `${full}.processing.${process.pid}`
      try {
        fs.renameSync(full, claimed)
      } catch {
        continue
      }

      let payload = null
      try {
        const cst = fs.lstatSync(claimed)
        if (cst.isSymbolicLink() || !cst.isFile()) {
          try { fs.unlinkSync(claimed) } catch {}
          continue
        }
        if (cst.size > MAX_HANDOFF_FILE_BYTES) {
          quarantineHandoffFile(handoffInboxDir, claimed, 'oversized')
          continue
        }
        payload = JSON.parse(fs.readFileSync(claimed, 'utf8'))
      } catch {
        try { fs.unlinkSync(claimed) } catch {}
        continue
      }

      const prompt = typeof payload?.prompt === 'string' ? payload.prompt.trim().slice(0, MAX_HANDOFF_PROMPT_CHARS) : ''
      if (!prompt) {
        try { fs.unlinkSync(claimed) } catch {}
        continue
      }
      const wtPath = typeof payload?.worktreePath === 'string' && payload.worktreePath.trim() ? payload.worktreePath.trim() : ''
      const wtSel = wtPath ? `path:${wtPath}` : 'active'
      const rawTitle = typeof payload?.title === 'string' ? payload.title.trim().slice(0, 64) : ''
      try {
        const sent = await supervisorChat.sendMessage({
          text: prompt,
          worktreeSelector: wtSel,
          newThread: true,
          ...(rawTitle ? { title: rawTitle } : {})
        })
        try { fs.unlinkSync(claimed) } catch {}
        handled += 1
        if (sent?.threadId && typeof openSuperWorkbench === 'function') {
          void openSuperWorkbench({ threadId: sent.threadId }).catch(() => {})
        }
      } catch {
        quarantineHandoffFile(handoffInboxDir, claimed, 'send-error')
      }
    }
  } catch {
    // fail-open
  } finally {
    drainingRef.active = false
  }
  return handled
}
