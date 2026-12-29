import React, { useCallback, useEffect, useState } from 'react'
import { Tooltip } from 'radix-ui'
import { initOrcaThemeSync, onPluginEvent } from '../../ui-shared/ipc'
import { ChatPane } from './components/ChatPane'
import { ComposerDock } from './components/ComposerDock'
import { MemorySheet } from './components/MemorySheet'
import { RailTab, RightRail } from './components/RightRail'
import { SkillHubSheet } from './components/SkillHubSheet'
import { TopBar, WorkbenchView } from './components/TopBar'
import { ExecutionView, OverviewView } from './components/Views'
import { useDispatchActions } from './hooks/useDispatchActions'
import { useSupervisorSession } from './hooks/useSupervisorSession'
import { useWorkbenchShortcuts } from './hooks/useWorkbenchShortcuts'
import { supervisorApi } from './lib/supervisorApi'
import { SupervisorSnapshot, ThreadJob } from './lib/types'

export default function App() {
  const [view, setView] = useState<WorkbenchView>('execution')
  const [execFilter, setExecFilter] = useState<'all' | 'person' | 'working' | 'idle'>('all')
  const [showRail, setShowRail] = useState<boolean>(() => (typeof window !== 'undefined' ? window.innerWidth >= 1080 : true))
  const [railTab, setRailTab] = useState<RailTab>('tasks')
  const [selectedTaskKey, setSelectedTaskKey] = useState<string | null>(null)
  const [inspectorTab, setInspectorTab] = useState<'trace' | 'files' | 'raw'>('trace')
  const [memoryOpen, setMemoryOpen] = useState(false)
  const [memoryTab, setMemoryTab] = useState<'thread' | 'artifacts' | 'events' | 'memfw'>('thread')
  const [skillHubOpen, setSkillHubOpen] = useState(false)
  const [toasts, setToasts] = useState<Array<{ id: number; text: string }>>([])

  const toast = useCallback((text: string) => {
    const id = Date.now() + Math.random()
    setToasts((prev) => [...prev.slice(-2), { id, text }])
    setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 2600)
  }, [])

  const session = useSupervisorSession()
  const actions = useDispatchActions({
    activeThreadId: session.activeThreadId,
    setActiveThreadId: session.setActiveThreadId,
    snap: session.snap,
    worktree: session.worktree,
    brainId: session.brainId,
    targetHost: session.targetHost,
    applyIncomingSnapshot: session.applyIncomingSnapshot,
    resetThreadLiveState: session.resetThreadLiveState,
    setSelectedTaskKey,
    setView,
    toast
  })

  useWorkbenchShortcuts({ memoryOpen, skillHubOpen, setShowRail, setRailTab })

  const {
    applyIncomingSnapshot,
    refreshSnapshot,
    applyStreamAndIntroDeltas,
    applyPillDeltas,
    activeThreadIdRef,
    tabWorkspaceRef,
    lastPushAtRef,
    setActiveThreadId
  } = session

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
        applyStreamAndIntroDeltas(streamBatch, introBatch)
      }
      if (pendingPillDeltas.size > 0) {
        const pillBatch = Array.from(pendingPillDeltas.entries())
        pendingPillDeltas.clear()
        applyPillDeltas(pillBatch)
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
        const idMatch = Boolean(
          targetWsId && myWsId && (targetWsId === myWsId || targetWsId.endsWith(`::${myWsId}`) || myWsId.endsWith(`::${targetWsId}`))
        )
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
  }, [applyIncomingSnapshot, refreshSnapshot, applyStreamAndIntroDeltas, applyPillDeltas, activeThreadIdRef, tabWorkspaceRef, lastPushAtRef, setActiveThreadId])

  const handleSelectThread = (id: string) => {
    setActiveThreadId(id)
    setSelectedTaskKey(null)
    session.resetThreadLiveState()
    actions.setRefinerResponse(null)
    setView('chat')
    refreshSnapshot({ force: false, threadId: id })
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
    if (key) session.loadStepDetail({ msgId, pillKey, jobId })
  }

  const handleJumpExecution = (nextFilter: 'all' | 'person' | 'working' | 'idle') => {
    setExecFilter(nextFilter)
    setView('execution')
  }

  if (session.loading && !session.snap) {
    return (
      <div className="fd-boot">
        <span>正在连接 Conductor Super-Agent…</span>
      </div>
    )
  }

  const s = session.snap || {}
  const activeThreadId = session.activeThreadId
  const isRunning = Boolean(activeThreadId && (s.runningThreadIds || []).includes(activeThreadId))
  const currentWorkspacePath = tabWorkspaceRef.current.path || s.focusedWorkspace?.path || null

  return (
    <Tooltip.Provider delayDuration={320}>
      <div className="fd-shell">
        <TopBar
          snap={s}
          view={view}
          onViewChange={setView}
          activeThreadId={activeThreadId}
          currentWorkspacePath={currentWorkspacePath}
          onSelectThread={handleSelectThread}
          onNewThread={actions.handleNewThread}
          onDeleteThread={actions.handleDeleteThread}
          onRenameThread={actions.handleRenameThread}
          onOpenSkillHub={() => setSkillHubOpen(true)}
          onOpenMemory={(t = 'thread') => {
            setMemoryTab(t)
            setMemoryOpen(true)
          }}
          onSavePolicy={(patch) => actions.handleSavePolicy(patch)}
          showRail={showRail}
          onToggleRail={() => setShowRail((v) => !v)}
          refreshing={session.refreshing}
          onRefresh={() => refreshSnapshot({ force: true })}
        />

        <main className={`fd-workspace${showRail ? ' has-rail' : ''}`}>
          <div className="fd-main-col">
            {view === 'overview' ? (
              <OverviewView
                snap={s}
                currentWorkspacePath={currentWorkspacePath}
                onSelectThread={handleSelectThread}
                onJumpExecution={handleJumpExecution}
                onAcknowledgeThread={actions.handleAcknowledgeThread}
              />
            ) : view === 'execution' ? (
              <ExecutionView
                snap={s}
                currentWorkspacePath={currentWorkspacePath}
                initialFilter={execFilter}
                onSelectThread={handleSelectThread}
                onAcknowledgeThread={actions.handleAcknowledgeThread}
                onSnapshotUpdate={session.applyIncomingSnapshot}
                onToast={toast}
                onQuickDispatch={async (text) => {
                  const created = await supervisorApi.send({
                    threadId: null,
                    newThread: true,
                    text,
                    worktreeSelector: session.worktree,
                    brainId: session.brainId,
                    targetHost: session.targetHost
                  })
                  if (created?.threadId) session.setActiveThreadId(created.threadId)
                  if (created?.snapshot) session.applyIncomingSnapshot(created.snapshot)
                  setView('chat')
                  setShowRail(true)
                  setRailTab('tasks')
                }}
              />
            ) : (
              <>
                <ChatPane
                  snap={s}
                  liveStreams={session.liveStreams}
                  livePills={session.livePills}
                  optimisticTurn={actions.optimisticTurn}
                  isRunning={isRunning}
                  retrying={actions.retrying}
                  answering={actions.answering}
                  confirmingDispatch={actions.confirmingDispatch}
                  onQuickPrompt={(txt) => actions.sendMessage(txt)}
                  onFocusTask={handleFocusTask}
                  onAnswerAttention={actions.handleAnswerAttention}
                  onDismissAttention={actions.handleDismissAttention}
                  onConfirmDispatch={actions.handleConfirmDispatch}
                  onRejectDispatch={actions.handleRejectDispatch}
                  onConfirmSwarmPlan={actions.handleConfirmSwarmPlan}
                  onSaveToMemfw={actions.handleSaveToMemfw}
                  onConfirmMemfwProposal={actions.handleConfirmMemfwProposal}
                  onDismissMemfwProposal={actions.handleDismissMemfwProposal}
                  onUndoMemfwItem={actions.handleUndoMemfwItem}
                  memfwBusyMsgId={actions.memfwBusyMsgId}
                  onRetry={actions.handleRetry}
                  onOpenDiff={actions.handleOpenDiff}
                  onMarkReviewed={actions.handleMarkReviewed}
                  onOpenEvents={() => {
                    setMemoryTab('events')
                    setMemoryOpen(true)
                  }}
                  onToast={toast}
                />
                <ComposerDock
                  snap={s}
                  draft={actions.draft}
                  onDraftChange={actions.setDraft}
                  worktree={session.worktree}
                  onWorktreeChange={session.setWorktree}
                  targetHost={session.targetHost}
                  onTargetHostChange={session.setTargetHost}
                  brainId={session.brainId}
                  onBrainIdChange={session.setBrainId}
                  sending={actions.sending}
                  isRunning={isRunning}
                  errorBanner={session.errorBanner}
                  onSend={() => actions.sendMessage()}
                  onCancelTurn={actions.handleCancelTurn}
                  onCancelAllJobs={actions.handleCancelAllJobs}
                  onOpenTasksRail={() => { setShowRail(true); setRailTab('tasks') }}
                  onOpenRolesRail={() => { setShowRail(true); setRailTab('roles') }}
                  onToggleConfirmMode={(nextMode) => actions.handleSavePolicy({ confirmBeforeDispatch: nextMode })}
                  onToggleAsync={(next) => actions.handleSetPrefs({ asyncWorkers: next })}
                  onToggleAutoContinue={(next) => actions.handleSetPrefs({ autoContinueOnWakeup: next })}
                  onChangeMaxAutoWakeups={(nextLimit) => actions.handleSavePolicy({ maxConsecutiveAutoWakeups: nextLimit })}
                  onChangeDecisionHarness={(patch) => actions.handleSavePolicy({ decisionHarness: patch })}
                  onSavePolicy={(patch) => actions.handleSavePolicy(patch)}
                  refinerResponse={actions.refinerResponse}
                  refiningPrompt={actions.refiningPrompt}
                  autoRefineShort={actions.autoRefineShort}
                  onToggleAutoRefineShort={actions.handleToggleAutoRefineShort}
                  onRequestRefine={actions.handleRequestRefine}
                  onReRefine={actions.handleReRefine}
                  onConfirmRefine={actions.handleConfirmRefine}
                  onSendOriginalFromRefine={actions.handleSendOriginalFromRefine}
                  onCancelRefine={actions.handleCancelRefine}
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
                if (t === 'fleet' && !s.fleet?.checkedAt) actions.handleProbeFleet()
              }}
              onClose={() => setShowRail(false)}
              selectedTaskKey={selectedTaskKey}
              onSelectTask={(key, job: ThreadJob) => {
                setSelectedTaskKey(key)
                session.loadStepDetail({ msgId: job.turnId || null, pillKey: job.pillKey || null, jobId: job.jobId || null })
              }}
              inspectorTab={inspectorTab}
              onInspectorTabChange={setInspectorTab}
              stepDetails={session.stepDetails}
              livePills={session.livePills}
              onLoadStepDetail={session.loadStepDetail}
              onExtendJob={actions.handleExtendJob}
              onCancelJob={actions.handleCancelJob}
              onCancelAllJobs={actions.handleCancelAllJobs}
              onSavePolicy={actions.handleSavePolicy}
              onProbeFleet={actions.handleProbeFleet}
              probingFleet={actions.probingFleet}
              onDistillExperience={actions.handleDistillExperience}
              onPromoteRule={actions.handlePromoteRule}
              onRejectRule={actions.handleRejectRule}
              onJumpToLogMatch={async (match) => {
                const key = match.msgId && match.pillKey ? `${match.msgId}:${match.pillKey}` : match.jobId || null
                const targetTab = match.source === 'trace' ? 'trace' : 'raw'
                if (match.threadId && match.threadId !== activeThreadIdRef.current) {
                  setActiveThreadId(match.threadId)
                  session.resetThreadLiveState()
                  setView('chat')
                  await refreshSnapshot({ force: false, threadId: match.threadId })
                }
                if (key) setSelectedTaskKey(key)
                setInspectorTab(targetTab)
                setShowRail(true)
                setRailTab('tasks')
                if (key) {
                  session.loadStepDetail({ msgId: match.msgId || null, pillKey: match.pillKey || null, jobId: match.jobId || null, force: true })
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
