import React, { useCallback, useEffect, useState } from 'react'
import { Tabs, Tooltip } from 'radix-ui'
import { Clock, Gauge, Layers, Maximize2, Plus, RefreshCw } from 'lucide-react'
import { callWorker, initOrcaThemeSync, onPluginEvent } from '../../ui-shared/ipc'
import { SuperAgentLogo } from '../../ui-shared/SuperAgentLogo'
import { AddScheduleDialog } from './AddScheduleDialog'
import { AutoTab } from './AutoTab'
import { OverviewTab } from './OverviewTab'
import { resolveWorkspaceLabel, Tip } from './panelHelpers'
import { PoolTab } from './PoolTab'

export default function App() {
  const [tab, setTab] = useState<'overview' | 'auto' | 'pool'>('overview')
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [sending, setSending] = useState(false)
  const [probingFleet, setProbingFleet] = useState(false)
  const [sup, setSup] = useState<any>(null)
  const [sched, setSched] = useState<any>(null)
  const [draft, setDraft] = useState('')
  const [addSchedOpen, setAddSchedOpen] = useState(false)
  const [toasts, setToasts] = useState<{ id: number; text: string; err?: boolean }[]>([])

  const toast = useCallback((text: string, err = false) => {
    const id = Date.now() + Math.random()
    setToasts((prev) => [...prev.slice(-2), { id, text, err }])
    setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 2600)
  }, [])

  const refreshAll = useCallback(async (force = false) => {
    setRefreshing(true)
    try {
      const [s, sc] = await Promise.all([
        callWorker('supervisor.snapshot', { refresh: force }, 15000).catch(() => null),
        callWorker('sched.snapshot', {}, 10000).catch(() => null)
      ])
      if (s) setSup(s)
      if (sc) setSched(sc)
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }, [])

  useEffect(() => {
    const offTheme = initOrcaThemeSync()
    refreshAll(false)
    const off1 = onPluginEvent('supervisor:update', (p) => {
      if (p) {
        setSup(p)
        setLoading(false)
      }
    })
    const off2 = onPluginEvent('sched:update', (p) => {
      if (p) setSched(p)
    })
    return () => {
      offTheme()
      off1()
      off2()
    }
  }, [refreshAll])

  const openWorkbench = async (
    opts: { threadId?: string | null; worktreePath?: string | null; newThread?: boolean } | string | null = null
  ) => {
    const payload = typeof opts === 'string' ? { threadId: opts } : opts && typeof opts === 'object' ? opts : {}
    try {
      const res = await callWorker('conductor.workbench.open', payload, 12000)
      if (!res?.opened) toast(res?.error || '打开工作台失败，请确认 Orca 已打开至少一个本地工作区', true)
    } catch (err: any) {
      toast(`打开工作台失败：${err?.message || err}`, true)
    }
  }

  const sendQuickTask = async () => {
    const text = draft.trim()
    if (!text || sending) return
    setSending(true)
    try {
      const res = await callWorker('supervisor.send', { text, worktreeSelector: 'active', newThread: true }, 20000)
      if (res?.snapshot) setSup(res.snapshot)
      setDraft('')
      toast('已派发给 Super-Agent')
    } catch (err: any) {
      toast(`派发失败：${err?.message || err}`, true)
    } finally {
      setSending(false)
    }
  }

  const submitSchedule = async (payload: {
    goal: string
    kind: 'interval' | 'daily'
    timeOfDay?: string
    intervalMinutes?: number
  }) => {
    try {
      const res = await callWorker('sched.add', payload, 10000)
      if (res?.ok) {
        await refreshAll(false)
        toast('已添加定时任务')
        return true
      }
      toast(`添加失败：${res?.error || '未知错误'}`, true)
      return false
    } catch (err: any) {
      toast(`添加失败：${err?.message || err}`, true)
      return false
    }
  }

  const probeFleet = async () => {
    setProbingFleet(true)
    try {
      const res = await callWorker('supervisor.probeFleet', { force: true }, 20000)
      if (res?.snapshot) setSup(res.snapshot)
      toast('机队巡检完成')
    } catch (err: any) {
      toast(`巡检失败：${err?.message || err}`, true)
    } finally {
      setProbingFleet(false)
    }
  }

  if (loading && !sup) {
    return (
      <div className="sp-shell">
        <div className="sp-empty">正在连接 Super-Agent…</div>
      </div>
    )
  }

  const s = sup || {}
  const ov = s.overview || {}
  const roster = (s.roster || []).filter((a: any) => a.available)
  const readyCount = roster.filter((a: any) => !a.depleted).length
  const attCount = Number(ov.attentionCount || 0)
  const runningCount = Math.max((s.runningThreadIds || []).length, Number(ov.runningJobsTotal || (s.activeJobs || []).length))
  const threads = s.threads || []
  const attentionThreads = threads.filter((t: any) => t.stage?.group === 'person')
  const runningThreads = threads.filter((t: any) => t.running || t.stage?.group === 'working')
  const policy = s.policy || {}
  const wsName = resolveWorkspaceLabel(s)
  const schedules = sched?.schedules || []
  const hosts = s.fleet?.hosts || []

  return (
    <Tooltip.Provider delayDuration={340}>
      <div className="sp-shell">
        <header className="sp-topbar">
          <div className="sp-top-left">
            <SuperAgentLogo size={16} className="sp-brand-icon" />
            <span className="sp-brand-title">Super-Agent</span>
            {attCount > 0 ? (
              <span className="sp-chip tone-danger tnum">{attCount} 待决</span>
            ) : runningCount > 0 ? (
              <span className="sp-chip tone-accent tnum">
                <span className="fd-live-dot tone-accent is-pulse" />
                {runningCount} 运行
              </span>
            ) : (
              <span className="sp-chip tone-ok tnum">{readyCount}/{roster.length}</span>
            )}
          </div>

          <div className="sp-top-right">
            <Tip label="直接打开大屏工作台">
              <button type="button" className="sp-btn-primary" onClick={() => openWorkbench()}>
                <Maximize2 size={12} />
                <span>工作台</span>
              </button>
            </Tip>
            <Tip label="新建 Super-Agent 协作对话">
              <button type="button" className="sp-ibtn" onClick={() => openWorkbench({ newThread: true })}>
                <Plus size={14} />
              </button>
            </Tip>
            <Tip label="刷新工作区与额度">
              <button type="button" className="sp-ibtn" disabled={refreshing} onClick={() => refreshAll(true)}>
                <RefreshCw size={13} className={refreshing ? 'fd-spin' : ''} />
              </button>
            </Tip>
          </div>
        </header>

        <Tabs.Root className="sp-tabs" value={tab} onValueChange={(v) => setTab(v as any)}>
          <Tabs.List className="sp-tablist">
            <Tabs.Trigger className="sp-tab" value="overview">
              <Layers size={12} />
              <span>总览</span>
              {attCount > 0 && <span className="sp-badge tone-danger tnum">{attCount}</span>}
            </Tabs.Trigger>
            <Tabs.Trigger className="sp-tab" value="auto">
              <Clock size={12} />
              <span>调度</span>
              {schedules.length > 0 && <span className="sp-badge tnum">{schedules.length}</span>}
            </Tabs.Trigger>
            <Tabs.Trigger className="sp-tab" value="pool">
              <Gauge size={12} />
              <span>额度 · 机队</span>
            </Tabs.Trigger>
          </Tabs.List>

          <Tabs.Content className="sp-panel" value="overview">
            <OverviewTab
              attentionThreads={attentionThreads}
              runningThreads={runningThreads}
              threads={threads}
              wsName={wsName}
              policy={policy}
              metaBacklog={s.metaBacklog || null}
              draft={draft}
              sending={sending}
              onDraftChange={setDraft}
              onSendQuickTask={sendQuickTask}
              onOpenWorkbench={openWorkbench}
            />
          </Tabs.Content>

          <Tabs.Content className="sp-panel" value="auto">
            <AutoTab
              paused={Boolean(policy.autoPaused)}
              blurt={sched?.blurtAuto || { enabled: false }}
              schedules={schedules}
              failedBlurt={sched?.failedBlurtItems || []}
              onOpenAddSchedule={() => setAddSchedOpen(true)}
              onRefresh={() => refreshAll(false)}
              onToast={toast}
            />
          </Tabs.Content>

          <Tabs.Content className="sp-panel" value="pool">
            <PoolTab
              policy={policy}
              exp={s.experience || {}}
              craqContext={s.craqContext || null}
              roster={roster}
              readyCount={readyCount}
              infraCooldowns={s.infraCooldowns || {}}
              hosts={hosts}
              onlineHosts={hosts.filter((h: any) => h.online === true).length}
              probingFleet={probingFleet}
              onProbeFleet={probeFleet}
            />
          </Tabs.Content>
        </Tabs.Root>

        <AddScheduleDialog open={addSchedOpen} onOpenChange={setAddSchedOpen} onSubmit={submitSchedule} />

        {toasts.length > 0 && (
          <div className="sp-toast-stack" aria-live="polite">
            {toasts.map((t) => (
              <div key={t.id} className={`sp-toast${t.err ? ' is-err' : ''}`}>{t.text}</div>
            ))}
          </div>
        )}
      </div>
    </Tooltip.Provider>
  )
}
