import { useCallback, useEffect, useRef, useState } from 'react'
import { supervisorApi } from '../lib/supervisorApi'
import { LivePillPatch, LiveStreamState, StepDetailData, SupervisorSnapshot } from '../lib/types'

export function normalizeSelectorForPicker(selector: string | undefined, snap: SupervisorSnapshot | null): string {
  const clean = String(selector || '').trim()
  if (!clean || clean === 'active' || clean === 'current') return 'active'
  const list = snap?.worktrees || []
  if (clean.startsWith('path:')) {
    const target = clean.slice(5).replace(/\/+$/, '')
    const hit = list.find((w: any) => String(w?.path || '').replace(/\/+$/, '') === target)
    if (hit?.id) return `id:${hit.id}`
  }
  return clean
}

export function useSupervisorSession() {
  const [snap, setSnap] = useState<SupervisorSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [errorBanner, setErrorBanner] = useState<string | null>(null)
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null)
  const [worktree, setWorktree] = useState('active')
  const [targetHost, setTargetHost] = useState('local')
  const [brainId, setBrainId] = useState('deepseek-flash')
  const [liveStreams, setLiveStreams] = useState<Record<string, LiveStreamState>>({})
  const [livePills, setLivePills] = useState<Record<string, LivePillPatch>>({})
  const [stepDetails, setStepDetails] = useState<
    Record<string, { loading: boolean; data: StepDetailData | null; error: string | null }>
  >({})

  const activeThreadIdRef = useRef<string | null>(null)
  const tabWorkspaceRef = useRef<{ id: string | null; path: string | null }>({ id: null, path: null })
  const lastPushAtRef = useRef<number>(0)
  const snapSyncedOnceRef = useRef<boolean>(false)
  const lastSyncedThreadRef = useRef<string | null>(null)
  const stepDetailsRef = useRef(stepDetails)

  activeThreadIdRef.current = activeThreadId
  stepDetailsRef.current = stepDetails

  const resetThreadLiveState = useCallback(() => {
    setLiveStreams({})
    setLivePills({})
  }, [])

  const applyIncomingSnapshot = useCallback((next: SupervisorSnapshot, { forcePickers = false } = {}) => {
    if (!next) return
    setSnap(next)
    setErrorBanner(null)
    setLoading(false)

    // Clear settled streaming states & settled livePills so stale deltas can never mask finished state
    const settledMsgs = (next.activeThread?.messages || []).filter(
      (m) => !['thinking', 'delegating', 'synthesizing'].includes(String(m.status || ''))
    )
    const settledIds = settledMsgs.map((m) => m.id)
    if (settledIds.length > 0) {
      setLiveStreams((prev) => {
        let changed = false
        const copy = { ...prev }
        for (const id of settledIds) {
          if (id in copy) {
            delete copy[id]
            changed = true
          }
        }
        return changed ? copy : prev
      })
    }

    const settledPillKeys: string[] = []
    for (const m of next.activeThread?.messages || []) {
      for (const d of m.delegations || []) {
        if (d.status && d.status !== 'working') {
          settledPillKeys.push(`${m.id}:${d.key}`)
        }
      }
    }
    if (settledPillKeys.length > 0) {
      setLivePills((prev) => {
        let changed = false
        const copy = { ...prev }
        for (const k of settledPillKeys) {
          if (k in copy) {
            delete copy[k]
            changed = true
          }
        }
        return changed ? copy : prev
      })
    }

    const active = next.activeThread
    if (!tabWorkspaceRef.current.id && !tabWorkspaceRef.current.path && next.focusedWorkspace) {
      tabWorkspaceRef.current = {
        id: next.focusedWorkspace.workspaceId || null,
        path: next.focusedWorkspace.path ? String(next.focusedWorkspace.path).replace(/\/+$/, '') : null
      }
    }
    if (active?.id) {
      if (!activeThreadIdRef.current || !(next.threads || []).some((t) => t.id === activeThreadIdRef.current)) {
        setActiveThreadId(active.id)
      }
      const switched = active.id !== lastSyncedThreadRef.current
      const sel = normalizeSelectorForPicker(active.worktreeSelector, next)
      if (forcePickers || switched || !snapSyncedOnceRef.current) {
        setWorktree(sel)
        setBrainId(active.brainId || 'deepseek-flash')
        setTargetHost(active.targetHost || next.fleet?.localHostId || 'local')
        snapSyncedOnceRef.current = true
        lastSyncedThreadRef.current = active.id
      } else if (sel !== 'active') {
        setWorktree(sel)
      }
    }
  }, [])

  const refreshSnapshot = useCallback(
    async ({ force = false, threadId = null }: { force?: boolean; threadId?: string | null } = {}) => {
      setRefreshing(true)
      try {
        const tid = threadId ?? activeThreadIdRef.current
        const next = await supervisorApi.getSnapshot({ threadId: tid, refresh: force })
        if (threadId) setActiveThreadId(threadId)
        applyIncomingSnapshot(next, { forcePickers: Boolean(threadId) })
      } catch (err: any) {
        setErrorBanner(err?.message || String(err))
        setLoading(false)
      } finally {
        setRefreshing(false)
      }
    },
    [applyIncomingSnapshot]
  )

  const loadStepDetail = useCallback(
    async ({
      msgId = null,
      pillKey = null,
      jobId = null,
      force = false
    }: {
      msgId?: string | null
      pillKey?: string | null
      jobId?: string | null
      force?: boolean
    }) => {
      const key = msgId && pillKey ? `${msgId}:${pillKey}` : jobId || ''
      if (!key) return
      const cur = stepDetailsRef.current[key]
      if (cur?.loading || (cur?.data && !force)) return
      setStepDetails((prev) => ({
        ...prev,
        [key]: { loading: true, data: prev[key]?.data || null, error: null }
      }))
      try {
        const res = await supervisorApi.readStepDetail({
          threadId: activeThreadIdRef.current,
          msgId,
          pillKey,
          jobId
        })
        if (res?.ok) {
          setStepDetails((prev) => ({ ...prev, [key]: { loading: false, data: res, error: null } }))
        } else {
          setStepDetails((prev) => ({
            ...prev,
            [key]: { loading: false, data: prev[key]?.data || null, error: (res as any)?.error || '加载失败' }
          }))
        }
      } catch (err: any) {
        setStepDetails((prev) => ({
          ...prev,
          [key]: { loading: false, data: prev[key]?.data || null, error: err?.message || String(err) }
        }))
      }
    },
    []
  )

  const applyStreamAndIntroDeltas = useCallback((streamBatch: any[], introBatch: any[]) => {
    setLiveStreams((prev) => {
      let next = prev
      let changed = false
      for (const delta of streamBatch) {
        const cur = next[delta.msgId]
        const nextStep = typeof delta.step === 'number' ? delta.step : cur?.step || 1
        const curStep = cur?.step || 1
        if (delta.reset || nextStep > curStep) {
          if (!changed) {
            next = { ...prev }
            changed = true
          }
          next[delta.msgId] = {
            step: nextStep,
            phase: delta.phase || 'thinking',
            content: delta.content || '',
            reasoningTail: delta.reasoningTail || '',
            chars: Number(delta.chars || 0)
          }
          continue
        }
        if (nextStep < curStep) continue
        const nextPhase = delta.phase || 'thinking'
        const nextContent = String(delta.content || '')
        if (
          cur?.phase === 'reply' &&
          cur.content &&
          (nextPhase === 'thinking' || (nextPhase === 'reply' && nextContent.length < cur.content.length))
        ) {
          continue
        }
        if (!changed) {
          next = { ...prev }
          changed = true
        }
        next[delta.msgId] = {
          ...(cur || {}),
          step: nextStep,
          phase: nextPhase,
          content: nextContent,
          reasoningTail: delta.reasoningTail || (nextPhase === 'reply' ? '' : cur?.reasoningTail || ''),
          intro: nextPhase === 'reply' && nextContent ? '' : cur?.intro,
          chars: Math.max(Number(delta.chars || 0), cur?.chars || 0)
        }
      }
      for (const delta of introBatch) {
        const cur = next[delta.msgId]
        if (!changed) {
          next = { ...prev }
          changed = true
        }
        next[delta.msgId] = {
          phase: cur?.phase || 'thinking',
          content: cur?.content || '',
          reasoningTail: cur?.reasoningTail || '',
          chars: cur?.chars || 0,
          intro: String(delta.intro || '')
        }
      }
      return changed ? next : prev
    })
  }, [])

  const applyPillDeltas = useCallback((pillBatch: Array<[string, any]>) => {
    setLivePills((prev) => {
      const next = { ...prev }
      for (const [key, delta] of pillBatch) {
        next[key] = {
          ...(next[key] || {}),
          status: delta.status,
          agentId: delta.agentId,
          agentLabel: delta.agentLabel,
          vendor: delta.vendor,
          execMode: delta.execMode,
          effort: delta.effort,
          modelUsed: delta.modelUsed,
          modelProvider: delta.modelProvider,
          modelSource: delta.modelSource,
          failoverNote: delta.failoverNote,
          progressTail: delta.progressTail,
          traceEvents: delta.traceEvents,
          elapsedMs: delta.elapsedMs,
          idleMs: delta.idleMs,
          activityState: delta.activityState,
          procCount: delta.procCount
        }
      }
      return next
    })
  }, [])

  // Active safety-net polling: includes BOTH running Brain turns AND running async background jobs
  useEffect(() => {
    const activeTimer = setInterval(() => {
      const running =
        (snap?.runningThreadIds?.length || 0) > 0 ||
        (snap?.activeJobs?.length || 0) > 0 ||
        (snap?.backgroundJobThreadIds?.length || 0) > 0
      if (running && !document.hidden && Date.now() - lastPushAtRef.current >= 4500) {
        refreshSnapshot({ force: false })
      }
    }, 2000)

    const idleTimer = setInterval(() => {
      const running =
        (snap?.runningThreadIds?.length || 0) > 0 ||
        (snap?.activeJobs?.length || 0) > 0 ||
        (snap?.backgroundJobThreadIds?.length || 0) > 0
      if (!running && !document.hidden) {
        refreshSnapshot({ force: false })
      }
    }, 30_000)

    return () => {
      clearInterval(activeTimer)
      clearInterval(idleTimer)
    }
  }, [snap?.runningThreadIds?.length, snap?.activeJobs?.length, snap?.backgroundJobThreadIds?.length, refreshSnapshot])

  return {
    snap,
    loading,
    refreshing,
    errorBanner,
    activeThreadId,
    setActiveThreadId,
    worktree,
    setWorktree,
    targetHost,
    setTargetHost,
    brainId,
    setBrainId,
    liveStreams,
    livePills,
    stepDetails,
    activeThreadIdRef,
    tabWorkspaceRef,
    lastPushAtRef,
    applyIncomingSnapshot,
    refreshSnapshot,
    loadStepDetail,
    resetThreadLiveState,
    applyStreamAndIntroDeltas,
    applyPillDeltas
  }
}
