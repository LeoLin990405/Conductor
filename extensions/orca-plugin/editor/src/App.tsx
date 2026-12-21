import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Tooltip } from 'radix-ui'
import { callWorker, initOrcaThemeSync, onPluginEvent } from '../../ui-shared/ipc'
import { ChatPane } from './components/ChatPane'
import { ComposerDock } from './components/ComposerDock'
import { MemorySheet } from './components/MemorySheet'
import { PromptRefinerConfirmPayload } from './components/PromptRefinerCard'
import { RailTab, RightRail } from './components/RightRail'
import { SkillHubSheet } from './components/SkillHubSheet'
import { TopBar, WorkbenchView } from './components/TopBar'
import { ExecutionView, OverviewView } from './components/Views'
import {
  ChatMessage,
  LivePillPatch,
  LiveStreamState,
  OptimisticTurn,
  PromptRefineResponse,
  PromptRefinementDraft,
  StepDetailData,
  SupervisorSnapshot,
  ThreadJob
} from './lib/types'

function normalizeSelectorForPicker(selector: string | undefined, snap: SupervisorSnapshot | null): string {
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

export default function App() {
  const [snap, setSnap] = useState<SupervisorSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [errorBanner, setErrorBanner] = useState<string | null>(null)
  const [view, setView] = useState<WorkbenchView>('chat')
  const [execFilter, setExecFilter] = useState<'all' | 'person' | 'working' | 'idle'>('all')
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [worktree, setWorktree] = useState('active')
  const [targetHost, setTargetHost] = useState('local')
  const [brainId, setBrainId] = useState('deepseek-flash')
  const [sending, setSending] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const [answering, setAnswering] = useState(false)
  const [confirmingDispatch, setConfirmingDispatch] = useState(false)
  const [memfwBusyMsgId, setMemfwBusyMsgId] = useState<string | null>(null)
  const [probingFleet, setProbingFleet] = useState(false)
  const [optimisticTurn, setOptimisticTurn] = useState<OptimisticTurn | null>(null)
  const [refinerResponse, setRefinerResponse] = useState<PromptRefineResponse | null>(null)
  const [refiningPrompt, setRefiningPrompt] = useState(false)
  const [autoRefineShort, setAutoRefineShort] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('conductor:autoRefineShort') === '1'
    } catch {
      return false
    }
  })

  const [showRail, setShowRail] = useState<boolean>(() => (typeof window !== 'undefined' ? window.innerWidth >= 1080 : true))
  const [railTab, setRailTab] = useState<RailTab>('tasks')
  const [selectedTaskKey, setSelectedTaskKey] = useState<string | null>(null)
  const [inspectorTab, setInspectorTab] = useState<'trace' | 'files' | 'raw'>('trace')
  const [stepDetails, setStepDetails] = useState<Record<string, { loading: boolean; data: StepDetailData | null; error: string | null }>>({})

  const [memoryOpen, setMemoryOpen] = useState(false)
  const [memoryTab, setMemoryTab] = useState<'thread' | 'artifacts' | 'events' | 'memfw'>('thread')
  const [skillHubOpen, setSkillHubOpen] = useState(false)
  const [liveStreams, setLiveStreams] = useState<Record<string, LiveStreamState>>({})
  const [livePills, setLivePills] = useState<Record<string, LivePillPatch>>({})
  const [toasts, setToasts] = useState<Array<{ id: number; text: string }>>([])

  const activeThreadIdRef = useRef<string | null>(null)
  const tabWorkspaceRef = useRef<{ id: string | null; path: string | null }>({ id: null, path: null })
  const lastPushAtRef = useRef<number>(0)
  const snapSyncedOnceRef = useRef<boolean>(false)
  const lastSyncedThreadRef = useRef<string | null>(null)
  const memoryOpenRef = useRef<boolean>(false)
  const skillHubOpenRef = useRef<boolean>(false)
  const stepDetailsRef = useRef(stepDetails)

  activeThreadIdRef.current = activeThreadId
  memoryOpenRef.current = memoryOpen
  skillHubOpenRef.current = skillHubOpen
  stepDetailsRef.current = stepDetails

  const toast = useCallback((text: string) => {
    const id = Date.now() + Math.random()
    setToasts((prev) => [...prev.slice(-2), { id, text }])
    setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 2600)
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
        const next = await callWorker<SupervisorSnapshot>('supervisor.snapshot', { threadId: tid, refresh: force }, 20000)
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
        const res = await callWorker<StepDetailData>(
          'supervisor.readStepDetail',
          { threadId: activeThreadIdRef.current, msgId, pillKey, jobId },
          12000
        )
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

  useEffect(() => {
    const offTheme = initOrcaThemeSync()
    // Register Orca custom-editor document session handshake for `.superagent` files
    let docSession: { dispose?: () => void } | null = null
    try {
      const docApi = (window.orca as any)?.document
      if (typeof docApi?.session === 'function') {
        docSession = docApi.session({
          decode: (input: any) => {
            try {
              return JSON.parse(input?.text || '{}')
            } catch {
              return { kind: 'conductor-super-agent', version: 7 }
            }
          },
          encode: (val: any) => ({ kind: 'text', text: `${JSON.stringify(val, null, 2)}\n` })
        })
      } else if (typeof docApi?.get === 'function') {
        Promise.resolve(docApi.get()).catch(() => {})
      }
    } catch {
      // fail-open when opened outside custom editor host
    }
    refreshSnapshot({ force: false })

    const offUpdate = onPluginEvent('supervisor:update', (next: SupervisorSnapshot) => {
      if (!next) return
      lastPushAtRef.current = Date.now()
      if (activeThreadIdRef.current && next.activeThread?.id && next.activeThread.id !== activeThreadIdRef.current) {
        if ((next.threads || []).some((t) => t.id === activeThreadIdRef.current)) {
          refreshSnapshot({ force: false, threadId: activeThreadIdRef.current })
          return
        }
      }
      applyIncomingSnapshot(next)
    })

    const pendingStreamDeltas = new Map<string, any>()
    const pendingIntroDeltas = new Map<string, any>()
    const pendingPillDeltas = new Map<string, any>()
    let deltaRafId: number | null = null

    const flushPendingDeltas = () => {
      deltaRafId = null
      if (pendingStreamDeltas.size > 0 || pendingIntroDeltas.size > 0) {
        const streamBatch = Array.from(pendingStreamDeltas.values())
        const introBatch = Array.from(pendingIntroDeltas.values())
        pendingStreamDeltas.clear()
        pendingIntroDeltas.clear()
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
            // Monotonic guard on same step: never regress streamed reply text back to empty/shorter stale frame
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
      }

      if (pendingPillDeltas.size > 0) {
        const pillBatch = Array.from(pendingPillDeltas.entries())
        pendingPillDeltas.clear()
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
      }
    }

    const scheduleDeltaFlush = () => {
      if (deltaRafId !== null) return
      if (typeof window.requestAnimationFrame === 'function') {
        deltaRafId = window.requestAnimationFrame(flushPendingDeltas)
      } else {
        flushPendingDeltas()
      }
    }

    const offDelta = onPluginEvent('supervisor:delta', (delta: any) => {
      if (!delta || typeof delta !== 'object') return
      lastPushAtRef.current = Date.now()
      if (activeThreadIdRef.current && delta.threadId && delta.threadId !== activeThreadIdRef.current) return

      if (delta.type === 'stream' && delta.msgId) {
        const prevPending = pendingStreamDeltas.get(delta.msgId)
        if (prevPending) {
          const prevStep = typeof prevPending.step === 'number' ? prevPending.step : 1
          const nextStep = typeof delta.step === 'number' ? delta.step : prevStep
          if (nextStep < prevStep) return
          pendingStreamDeltas.set(delta.msgId, {
            ...delta,
            reset: Boolean(delta.reset || (nextStep === prevStep && prevPending.reset))
          })
        } else {
          pendingStreamDeltas.set(delta.msgId, delta)
        }
        scheduleDeltaFlush()
      } else if (delta.type === 'intro' && delta.msgId) {
        pendingIntroDeltas.set(delta.msgId, delta)
        scheduleDeltaFlush()
      } else if (delta.type === 'pill' && delta.msgId && delta.pillKey) {
        pendingPillDeltas.set(`${delta.msgId}:${delta.pillKey}`, delta)
        scheduleDeltaFlush()
      }
    })

    const offSelect = onPluginEvent('supervisor:selectThread', (payload: any) => {
      const tid = payload?.threadId
      if (!tid) return
      const targetWsId = typeof payload?.targetWorkspaceId === 'string' ? payload.targetWorkspaceId.trim() : ''
      const targetWsPath = typeof payload?.targetWorktreePath === 'string' ? payload.targetWorktreePath.replace(/\/+$/, '') : ''
      const myWsId = tabWorkspaceRef.current.id || ''
      const myWsPath = tabWorkspaceRef.current.path || ''
      if ((targetWsId || targetWsPath) && (myWsId || myWsPath)) {
        const idMatch = Boolean(targetWsId && myWsId && (targetWsId === myWsId || targetWsId.endsWith(`::${myWsId}`) || myWsId.endsWith(`::${targetWsId}`)))
        const pathMatch = Boolean(targetWsPath && myWsPath && targetWsPath === myWsPath)
        if (!idMatch && !pathMatch) return
      } else if (targetWsId || targetWsPath) {
        tabWorkspaceRef.current = { id: targetWsId || null, path: targetWsPath || null }
      }
      setActiveThreadId(tid)
      setView('chat')
      refreshSnapshot({ force: false, threadId: tid })
    })

    return () => {
      if (deltaRafId !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(deltaRafId)
        deltaRafId = null
      }
      pendingStreamDeltas.clear()
      pendingIntroDeltas.clear()
      pendingPillDeltas.clear()
      try {
        docSession?.dispose?.()
      } catch {
        // ignore
      }
      offTheme()
      offUpdate()
      offDelta()
      offSelect()
    }
  }, [applyIncomingSnapshot, refreshSnapshot])

  // Dedicated keyboard shortcut effect (never tears down IPC / document session!)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (document.activeElement as HTMLElement | null)?.tagName
      const inEditable = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
      const hasOpenDialog = Boolean(
        memoryOpenRef.current || skillHubOpenRef.current || document.querySelector('[role="dialog"]')
      )
      const hasOpenOverlay = Boolean(
        hasOpenDialog ||
          document.querySelector('[data-radix-popper-content-wrapper], [data-pinned-attention-open="1"]')
      )
      if ((e.metaKey || e.ctrlKey) && (e.key === '.' || e.key === '\\')) {
        if (hasOpenDialog) return
        e.preventDefault()
        setShowRail((v) => !v)
        return
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        if (hasOpenDialog) return
        e.preventDefault()
        setShowRail(true)
        setRailTab('tasks')
        setTimeout(() => {
          const el = document.querySelector<HTMLInputElement>('[data-task-search="1"]')
          el?.focus()
          el?.select()
        }, 40)
        return
      }
      if (e.key === 'Escape' && !e.defaultPrevented && !hasOpenOverlay && !inEditable) {
        setShowRail(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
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

  const sendMessage = async (overrideText?: string, opts?: { entryConfirmed?: boolean }) => {
    const text = (overrideText ?? draft).trim()
    if (!text || sending) return
    const savedDraft = overrideText === undefined ? draft : null
    const wasBusy = Boolean(activeThreadId && (snap?.runningThreadIds || []).includes(activeThreadId))
    setSending(true)
    if (overrideText === undefined) setDraft('')
    setOptimisticTurn({ threadId: activeThreadId, text, createdAt: Date.now(), queued: wasBusy })
    try {
      const res = await callWorker(
        'supervisor.send',
        {
          threadId: activeThreadId,
          text,
          worktreeSelector: worktree,
          brainId,
          targetHost,
          entryConfirmed: Boolean(opts?.entryConfirmed)
        },
        20000
      )
      setOptimisticTurn(null)
      if (res?.threadId) setActiveThreadId(res.threadId)
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
    } catch (err: any) {
      setOptimisticTurn(null)
      if (savedDraft !== null) setDraft(savedDraft)
      toast(`发送失败：${err?.message || err}`)
    } finally {
      setSending(false)
    }
  }

  const handleToggleAutoRefineShort = (next: boolean) => {
    setAutoRefineShort(next)
    try {
      window.localStorage.setItem('conductor:autoRefineShort', next ? '1' : '0')
    } catch {
      // ignore storage errors
    }
  }

  const handleRequestRefine = async (rawText?: string) => {
    const clean = String(rawText ?? draft).trim()
    if (!clean || refiningPrompt || sending) return
    setRefiningPrompt(true)
    try {
      const res = await callWorker<PromptRefineResponse>(
        'supervisor.refinePrompt',
        {
          threadId: activeThreadId,
          worktreeSelector: worktree,
          rawText: clean
        },
        15000
      )
      if (res?.ok && res.draft) {
        setRefinerResponse(res)
      } else {
        toast(`提示词优化失败：${res?.error || '未返回补全结果'}`)
      }
    } catch (err: any) {
      toast(`提示词优化失败：${err?.message || err}`)
    } finally {
      setRefiningPrompt(false)
    }
  }

  const handleReRefine = async (tweakInstruction: string, currentDraft: PromptRefinementDraft) => {
    const cleanTweak = tweakInstruction.trim()
    if (!cleanTweak || refiningPrompt) return
    setRefiningPrompt(true)
    try {
      const res = await callWorker<PromptRefineResponse>(
        'supervisor.refinePrompt',
        {
          threadId: activeThreadId,
          worktreeSelector: worktree,
          rawText: currentDraft.originalPrompt,
          tweakInstruction: cleanTweak,
          currentDraft
        },
        15000
      )
      if (res?.ok && res.draft) {
        setRefinerResponse(res)
      } else {
        toast(`提示词重写失败：${res?.error || '未返回补全结果'}`)
      }
    } catch (err: any) {
      toast(`提示词重写失败：${err?.message || err}`)
    } finally {
      setRefiningPrompt(false)
    }
  }

  const handleConfirmRefine = async (payload: PromptRefinerConfirmPayload) => {
    setRefinerResponse(null)
    setDraft('')
    callWorker(
      'supervisor.commitPromptRefinement',
      {
        threadId: activeThreadId,
        action: 'confirm',
        selectedDimensions: payload.selectedDimensions,
        removedDimensions: payload.removedDimensions,
        addedDimensions: payload.addedDimensions,
        tweakInstruction: payload.tweakInstruction,
        originalPrompt: payload.draft.originalPrompt,
        finalPrompt: payload.finalPrompt
      },
      8000
    ).catch(() => {})
    await sendMessage(payload.finalPrompt, { entryConfirmed: true })
  }

  const handleSendOriginalFromRefine = async (refinedDraft: PromptRefinementDraft) => {
    const raw = refinedDraft.originalPrompt || draft.trim()
    setRefinerResponse(null)
    setDraft('')
    callWorker(
      'supervisor.commitPromptRefinement',
      {
        threadId: activeThreadId,
        action: 'send_original',
        originalPrompt: raw
      },
      8000
    ).catch(() => {})
    if (raw) await sendMessage(raw)
  }

  const handleCancelRefine = () => {
    setRefinerResponse(null)
  }

  const handleSelectThread = (id: string) => {
    setActiveThreadId(id)
    setSelectedTaskKey(null)
    setLiveStreams({})
    setLivePills({})
    setRefinerResponse(null)
    setView('chat')
    refreshSnapshot({ force: false, threadId: id })
  }

  const handleNewThread = async () => {
    try {
      const res = await callWorker(
        'supervisor.newThread',
        { worktreeSelector: 'active', brainId, targetHost },
        10000
      )
      if (res?.thread?.id) setActiveThreadId(res.thread.id)
      setSelectedTaskKey(null)
      setLiveStreams({})
      setLivePills({})
      setRefinerResponse(null)
      setView('chat')
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot, { forcePickers: true })
    } catch (err: any) {
      toast(`新建失败：${err?.message || err}`)
    }
  }

  const handleDeleteThread = async (id: string) => {
    try {
      const res = await callWorker('supervisor.deleteThread', { threadId: id }, 10000)
      if (res?.snapshot) {
        setActiveThreadId(res.snapshot.activeThread?.id || null)
        applyIncomingSnapshot(res.snapshot, { forcePickers: true })
      }
      toast('已删除对话')
    } catch (err: any) {
      toast(`删除失败：${err?.message || err}`)
    }
  }

  const handleFocusTask = ({
    msgId = null,
    pillKey = null,
    jobId = null,
    tab = 'trace'
  }: {
    msgId?: string | null
    pillKey?: string | null
    jobId?: string | null
    tab?: 'trace' | 'files' | 'raw'
  }) => {
    const key = msgId && pillKey ? `${msgId}:${pillKey}` : jobId || null
    if (key) setSelectedTaskKey(key)
    setInspectorTab(tab)
    setShowRail(true)
    setRailTab('tasks')
    if (key) loadStepDetail({ msgId, pillKey, jobId })
  }

  const handleCancelTurn = async () => {
    if (!activeThreadId) return
    try {
      const res = await callWorker('supervisor.cancel', { threadId: activeThreadId }, 10000)
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      toast(res?.alreadySettled ? '已同步最新状态' : '已停止主管当前轮次')
    } catch (err: any) {
      toast(`停止失败：${err?.message || err}`)
    }
  }

  const handleCancelJob = async (jobId: string) => {
    try {
      const res = await callWorker('supervisor.cancelJob', { jobId }, 10000)
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      toast(res?.ok ? '已停止该后台任务' : res?.error || '该任务已结束')
    } catch (err: any) {
      toast(`停止失败：${err?.message || err}`)
    }
  }

  const handleCancelAllJobs = async () => {
    try {
      const res = await callWorker('supervisor.cancelAllJobs', { threadId: activeThreadId }, 10000)
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      toast(res?.cancelledCount > 0 ? `已停止 ${res.cancelledCount} 个后台任务` : '当前无运行中的后台任务')
    } catch (err: any) {
      toast(`一键全停失败：${err?.message || err}`)
    }
  }

  const handleExtendJob = async (jobId: string, extraSec: number) => {
    try {
      const res = await callWorker('supervisor.extendJob', { jobId, extraSec }, 8000)
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      toast(res?.ok ? `已续时 +${Math.round(extraSec / 60)} 分钟` : res?.error || '暂不可续时')
    } catch (err: any) {
      toast(`续时失败：${err?.message || err}`)
    }
  }

  const handleSetPrefs = async (patch: { asyncWorkers?: boolean; autoContinueOnWakeup?: boolean }) => {
    try {
      const res = await callWorker('supervisor.setThreadPrefs', { threadId: activeThreadId, ...patch }, 8000)
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
    } catch (err: any) {
      toast(`切换模式失败：${err?.message || err}`)
    }
  }

  const handleSavePolicy = async (patch: Record<string, any>) => {
    try {
      const res = await callWorker('supervisor.saveRoleBindings', { threadId: activeThreadId, ...patch }, 10000)
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      toast('已更新配队与策略')
    } catch (err: any) {
      toast(`保存策略失败：${err?.message || err}`)
    }
  }

  const handleAnswerAttention = async (answer: string, saveToMemfw: boolean) => {
    setAnswering(true)
    try {
      const res = await callWorker(
        'supervisor.answerAttention',
        { threadId: activeThreadId, answer, brainId, targetHost, saveToMemfw },
        20000
      )
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
    } catch (err: any) {
      toast(`提交拍板失败：${err?.message || err}`)
    } finally {
      setAnswering(false)
    }
  }

  const handleDismissAttention = async (msgId?: string | null) => {
    setAnswering(true)
    try {
      const res = await callWorker(
        'supervisor.dismissAttention',
        { threadId: activeThreadId, msgId: msgId || null },
        10000
      )
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      toast('已跳过该拍板项')
    } catch (err: any) {
      toast(`跳过失败：${err?.message || err}`)
    } finally {
      setAnswering(false)
    }
  }

  const handleConfirmDispatch = async (items: any[], rememberRole: boolean) => {
    setConfirmingDispatch(true)
    try {
      const res = await callWorker('supervisor.confirmDispatch', { threadId: activeThreadId, items, rememberRole }, 15000)
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      toast('已按确认配置派发')
    } catch (err: any) {
      toast(`确认派发失败：${err?.message || err}`)
    } finally {
      setConfirmingDispatch(false)
    }
  }

  const handleRejectDispatch = async (reason: string) => {
    setConfirmingDispatch(true)
    try {
      const res = await callWorker('supervisor.rejectDispatch', { threadId: activeThreadId, reason }, 10000)
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      toast('已取消本步派发')
    } catch (err: any) {
      toast(`取消失败：${err?.message || err}`)
    } finally {
      setConfirmingDispatch(false)
    }
  }

  const handleSaveToMemfw = async (msg: ChatMessage) => {
    setMemfwBusyMsgId(msg.id)
    try {
      const res = await callWorker(
        'supervisor.memfwPropose',
        { threadId: activeThreadId, msgId: msg.id, source: 'user_click' },
        12000
      )
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      if (res?.ok) {
        const n = res?.proposal?.items?.length || 1
        toast(`已提炼 ${n} 条 memfw 记忆草案，请在对话卡片中勾选确认写入`)
      } else {
        toast(res?.error || '未能生成记忆确认草案')
      }
    } catch (err: any) {
      toast(`提炼 memfw 草案失败：${err?.message || err}`)
    } finally {
      setMemfwBusyMsgId(null)
    }
  }

  const handleConfirmMemfwProposal = async (msgId: string, proposalId: string, items: any[]) => {
    setMemfwBusyMsgId(msgId)
    try {
      const res = await callWorker(
        'supervisor.memfwConfirmProposal',
        { threadId: activeThreadId, msgId, proposalId, items },
        18000
      )
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      if (res?.ok) {
        const w = Number(res.writtenCount || 0)
        const s = Number(res.supersededCount || 0)
        const f = Number(res.failedCount || 0)
        toast(
          `已确认写入 memfw ${w} 条${s > 0 ? `（含替换 ${s} 条）` : ''}${f > 0 ? `，失败 ${f} 条` : ''}`
        )
      } else {
        toast(res?.error || '写入 memfw 失败')
      }
    } catch (err: any) {
      toast(`确认写入 memfw 失败：${err?.message || err}`)
    } finally {
      setMemfwBusyMsgId(null)
    }
  }

  const handleDismissMemfwProposal = async (msgId: string, proposalId: string) => {
    setMemfwBusyMsgId(msgId)
    try {
      const res = await callWorker(
        'supervisor.memfwDismissProposal',
        { threadId: activeThreadId, msgId, proposalId },
        10000
      )
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      toast('已跳过本次 memfw 记忆写入')
    } catch (err: any) {
      toast(`跳过失败：${err?.message || err}`)
    } finally {
      setMemfwBusyMsgId(null)
    }
  }

  const handleUndoMemfwItem = async (msgId: string, proposalId: string, memoryId: string) => {
    setMemfwBusyMsgId(msgId)
    try {
      const res = await callWorker(
        'supervisor.memfwUndoItem',
        { threadId: activeThreadId, msgId, proposalId, memoryId },
        12000
      )
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      toast(res?.ok ? `已撤销删除记忆 #${memoryId.slice(0, 10)}` : res?.error || '撤销失败')
    } catch (err: any) {
      toast(`撤销失败：${err?.message || err}`)
    } finally {
      setMemfwBusyMsgId(null)
    }
  }

  const handleRetry = async (mode: 'resume' | 'restart') => {
    setRetrying(true)
    try {
      const res = await callWorker('supervisor.retry', { threadId: activeThreadId, brainId, targetHost, mode }, 15000)
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      toast(mode === 'resume' ? '已从断点续跑' : '已从头重跑')
    } catch (err: any) {
      toast(`重试失败：${err?.message || err}`)
    } finally {
      setRetrying(false)
    }
  }

  const handleOpenDiff = async (wtPath?: string | null) => {
    try {
      const res = await callWorker('supervisor.openDiff', { worktreePath: wtPath || '' }, 10000)
      toast(res?.ok ? '已在 Orca 中打开变更 Diff' : `打开 Diff 失败：${res?.error || '无未提交改动'}`)
    } catch (err: any) {
      toast(`打开 Diff 失败：${err?.message || err}`)
    }
  }

  const handleMarkReviewed = async () => {
    try {
      const res = await callWorker('supervisor.markReviewed', { threadId: activeThreadId }, 8000)
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      toast('已标记为已阅')
    } catch (err: any) {
      toast(`操作失败：${err?.message || err}`)
    }
  }

  const handleProbeFleet = async () => {
    setProbingFleet(true)
    try {
      const res = await callWorker('supervisor.probeFleet', { force: true, threadId: activeThreadId }, 25000)
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      toast('机队连通性探测完成')
    } catch (err: any) {
      toast(`探测失败：${err?.message || err}`)
    } finally {
      setProbingFleet(false)
    }
  }

  const handleRenameThread = async (threadId: string, title: string) => {
    const clean = title.trim()
    if (!clean) return
    try {
      const res = await callWorker('supervisor.renameThread', { threadId, title: clean }, 8000)
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      if (res?.ok) toast('已重命名对话')
      else toast(res?.error || '重命名失败')
    } catch (err: any) {
      toast(`重命名失败：${err?.message || err}`)
    }
  }

  const handleAcknowledgeThread = async (threadId: string) => {
    try {
      const res = await callWorker('supervisor.markReviewed', { threadId }, 8000)
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      toast('已清除该条提醒')
    } catch (err: any) {
      toast(`操作失败：${err?.message || err}`)
    }
  }

  const handleJumpExecution = (nextFilter: 'all' | 'person' | 'working' | 'idle') => {
    setExecFilter(nextFilter)
    setView('execution')
  }

  if (loading && !snap) {
    return (
      <div className="fd-boot">
        <span>正在连接 Conductor Super-Agent…</span>
      </div>
    )
  }

  const s = snap || {}
  const isRunning = Boolean(activeThreadId && (s.runningThreadIds || []).includes(activeThreadId))

  return (
    <Tooltip.Provider delayDuration={320}>
      <div className="fd-shell">
        <TopBar
          snap={s}
          view={view}
          onViewChange={setView}
          activeThreadId={activeThreadId}
          currentWorkspacePath={tabWorkspaceRef.current.path || s.focusedWorkspace?.path || null}
          onSelectThread={handleSelectThread}
          onNewThread={handleNewThread}
          onDeleteThread={handleDeleteThread}
          onRenameThread={handleRenameThread}
          onOpenSkillHub={() => setSkillHubOpen(true)}
          onOpenMemory={(t = 'thread') => {
            setMemoryTab(t)
            setMemoryOpen(true)
          }}
          showRail={showRail}
          onToggleRail={() => setShowRail((v) => !v)}
          refreshing={refreshing}
          onRefresh={() => refreshSnapshot({ force: true })}
        />

        <main className={`fd-workspace${showRail ? ' has-rail' : ''}`}>
          <div className="fd-main-col">
            {view === 'overview' ? (
              <OverviewView
                snap={s}
                currentWorkspacePath={tabWorkspaceRef.current.path || s.focusedWorkspace?.path || null}
                onSelectThread={handleSelectThread}
                onJumpExecution={handleJumpExecution}
                onAcknowledgeThread={handleAcknowledgeThread}
              />
            ) : view === 'execution' ? (
              <ExecutionView
                snap={s}
                currentWorkspacePath={tabWorkspaceRef.current.path || s.focusedWorkspace?.path || null}
                initialFilter={execFilter}
                onSelectThread={handleSelectThread}
              />
            ) : (
              <>
                <ChatPane
                  snap={s}
                  liveStreams={liveStreams}
                  livePills={livePills}
                  optimisticTurn={optimisticTurn}
                  isRunning={isRunning}
                  retrying={retrying}
                  answering={answering}
                  confirmingDispatch={confirmingDispatch}
                  onQuickPrompt={(txt) => sendMessage(txt)}
                  onFocusTask={handleFocusTask}
                  onAnswerAttention={handleAnswerAttention}
                  onDismissAttention={handleDismissAttention}
                  onConfirmDispatch={handleConfirmDispatch}
                  onRejectDispatch={handleRejectDispatch}
                  onSaveToMemfw={handleSaveToMemfw}
                  onConfirmMemfwProposal={handleConfirmMemfwProposal}
                  onDismissMemfwProposal={handleDismissMemfwProposal}
                  onUndoMemfwItem={handleUndoMemfwItem}
                  memfwBusyMsgId={memfwBusyMsgId}
                  onRetry={handleRetry}
                  onOpenDiff={handleOpenDiff}
                  onMarkReviewed={handleMarkReviewed}
                  onOpenEvents={() => {
                    setMemoryTab('events')
                    setMemoryOpen(true)
                  }}
                  onToast={toast}
                />
                <ComposerDock
                  snap={s}
                  draft={draft}
                  onDraftChange={setDraft}
                  worktree={worktree}
                  onWorktreeChange={setWorktree}
                  targetHost={targetHost}
                  onTargetHostChange={setTargetHost}
                  brainId={brainId}
                  onBrainIdChange={setBrainId}
                  sending={sending}
                  isRunning={isRunning}
                  errorBanner={errorBanner}
                  onSend={() => sendMessage()}
                  onCancelTurn={handleCancelTurn}
                  onCancelAllJobs={handleCancelAllJobs}
                  onOpenTasksRail={() => {
                    setShowRail(true)
                    setRailTab('tasks')
                  }}
                  onOpenRolesRail={() => {
                    setShowRail(true)
                    setRailTab('roles')
                  }}
                  onToggleConfirmMode={(nextMode) => handleSavePolicy({ confirmBeforeDispatch: nextMode })}
                  onToggleAsync={(next) => handleSetPrefs({ asyncWorkers: next })}
                  onToggleAutoContinue={(next) => handleSetPrefs({ autoContinueOnWakeup: next })}
                  onChangeMaxAutoWakeups={(nextLimit) => handleSavePolicy({ maxConsecutiveAutoWakeups: nextLimit })}
                  onChangeDecisionHarness={(patch) => handleSavePolicy({ decisionHarness: patch })}
                  refinerResponse={refinerResponse}
                  refiningPrompt={refiningPrompt}
                  autoRefineShort={autoRefineShort}
                  onToggleAutoRefineShort={handleToggleAutoRefineShort}
                  onRequestRefine={handleRequestRefine}
                  onReRefine={handleReRefine}
                  onConfirmRefine={handleConfirmRefine}
                  onSendOriginalFromRefine={handleSendOriginalFromRefine}
                  onCancelRefine={handleCancelRefine}
                />
              </>
            )}
          </div>

          {showRail && (
            <RightRail
              snap={s}
              tab={railTab}
              onTabChange={(t) => {
                setRailTab(t)
                if (t === 'fleet' && !s.fleet?.checkedAt) handleProbeFleet()
              }}
              onClose={() => setShowRail(false)}
              selectedTaskKey={selectedTaskKey}
              onSelectTask={(key, job: ThreadJob) => {
                setSelectedTaskKey(key)
                loadStepDetail({ msgId: job.turnId || null, pillKey: job.pillKey || null, jobId: job.jobId || null })
              }}
              inspectorTab={inspectorTab}
              onInspectorTabChange={setInspectorTab}
              stepDetails={stepDetails}
              livePills={livePills}
              onLoadStepDetail={loadStepDetail}
              onExtendJob={handleExtendJob}
              onCancelJob={handleCancelJob}
              onCancelAllJobs={handleCancelAllJobs}
              onSavePolicy={handleSavePolicy}
              onProbeFleet={handleProbeFleet}
              probingFleet={probingFleet}
              onDistillExperience={async () => {
                try {
                  const res = await callWorker('supervisor.distillExperience', {}, 20000)
                  if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
                  toast(res?.ok ? '已完成编排经验提炼' : res?.error || '样本不足')
                } catch (err: any) {
                  toast(`经验提炼失败：${err?.message || err}`)
                }
              }}
              onPromoteRule={async (ruleId) => {
                try {
                  const res = await callWorker('supervisor.promoteRule', { ruleId, syncToMemfw: true }, 12000)
                  if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
                  toast(res?.ok === false ? res?.error || '晋升规则失败' : '规则已晋升并同步 memfw')
                } catch (err: any) {
                  toast(`晋升规则失败：${err?.message || err}`)
                }
              }}
              onRejectRule={async (ruleId) => {
                try {
                  const res = await callWorker('supervisor.rejectRule', { ruleId }, 10000)
                  if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
                  toast(res?.ok === false ? res?.error || '退役规则失败' : '规则已退役')
                } catch (err: any) {
                  toast(`退役规则失败：${err?.message || err}`)
                }
              }}
              onJumpToLogMatch={async (match) => {
                const key = match.msgId && match.pillKey ? `${match.msgId}:${match.pillKey}` : match.jobId || null
                const targetTab = match.source === 'trace' ? 'trace' : 'raw'
                if (match.threadId && match.threadId !== activeThreadIdRef.current) {
                  setActiveThreadId(match.threadId)
                  setLiveStreams({})
                  setLivePills({})
                  setView('chat')
                  await refreshSnapshot({ force: false, threadId: match.threadId })
                }
                if (key) setSelectedTaskKey(key)
                setInspectorTab(targetTab)
                setShowRail(true)
                setRailTab('tasks')
                if (key) {
                  loadStepDetail({
                    msgId: match.msgId || null,
                    pillKey: match.pillKey || null,
                    jobId: match.jobId || null,
                    force: true
                  })
                }
              }}
              onToast={toast}
            />
          )}
        </main>

        <MemorySheet
          open={memoryOpen}
          onOpenChange={setMemoryOpen}
          initialTab={memoryTab}
          snap={s}
          threadId={activeThreadId}
          onToast={toast}
          onSnapshotUpdated={(next) => applyIncomingSnapshot(next)}
        />

        <SkillHubSheet open={skillHubOpen} onOpenChange={setSkillHubOpen} onToast={toast} />

        {toasts.length > 0 && (
          <div className="fd-toast-stack" role="status" aria-live="polite">
            {toasts.map((t) => (
              <div key={t.id} className="fd-toast">
                {t.text}
              </div>
            ))}
          </div>
        )}
      </div>
    </Tooltip.Provider>
  )
}
