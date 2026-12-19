import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Dialog, Switch, Tabs, Tooltip } from 'radix-ui'
import {
  AlertCircle,
  ArrowUp,
  ArrowUpRight,
  Clock,
  Cpu,
  Gauge,
  Layers,
  Maximize2,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Server,
  Sparkles,
  Trash2,
  X
} from 'lucide-react'
import { callWorker, formatResetShort, initOrcaThemeSync, onPluginEvent } from '../../ui-shared/ipc'
import { SuperAgentLogo } from '../../ui-shared/SuperAgentLogo'
import { VendorIcon } from '../../ui-shared/VendorIcon'

function Tip({ label, children }: { label: string; children: React.ReactElement }) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content className="fd-tooltip" sideOffset={5}>
          {label}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  )
}

const isGenericBranch = (n: any) => /^(main|master|head|dev|develop|default)$/i.test(String(n || '').trim())

function resolveWorkspaceLabel(sup: any): string {
  const focused = sup?.focusedWorkspace || null
  const repoFromPath = (p: any) => {
    const parts = String(p || '').replace(/\/+$/, '').split('/').filter(Boolean)
    const last = parts.at(-1) || ''
    return isGenericBranch(last) && parts.length >= 2 ? parts.at(-2) || last : last
  }
  const matchedWt = (sup?.worktrees || []).find(
    (w: any) => (focused?.path && w.path === focused.path) || (focused?.workspaceId && w.id === focused.workspaceId)
  )
  const raw =
    (matchedWt?.remoteRepoName &&
    matchedWt?.folderName &&
    matchedWt.remoteRepoName.toLowerCase() !== matchedWt.folderName.toLowerCase() &&
    !isGenericBranch(matchedWt.folderName)
      ? `${matchedWt.remoteRepoName} · ${matchedWt.folderName}`
      : matchedWt?.remoteRepoName || (!isGenericBranch(matchedWt?.displayName) ? matchedWt?.displayName : '')) ||
    (!isGenericBranch(focused?.project) ? focused?.project : '') ||
    repoFromPath(focused?.path || matchedWt?.path) ||
    (!isGenericBranch(focused?.displayName) ? focused?.displayName : '')
  return raw || '当前活跃工作区'
}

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
  const [schedGoal, setSchedGoal] = useState('')
  const [schedKind, setSchedKind] = useState<'interval' | 'daily'>('interval')
  const [schedValue, setSchedValue] = useState('60')
  const [confirmSchedDel, setConfirmSchedDel] = useState<string | null>(null)
  const schedDelTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [toasts, setToasts] = useState<{ id: number; text: string; err?: boolean }[]>([])

  useEffect(() => {
    return () => {
      if (schedDelTimerRef.current) clearTimeout(schedDelTimerRef.current)
    }
  }, [])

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
    const payload =
      typeof opts === 'string'
        ? { threadId: opts }
        : opts && typeof opts === 'object'
          ? opts
          : {}
    try {
      const res = await callWorker('conductor.workbench.open', payload, 12000)
      if (!res?.opened) {
        toast(res?.error || '打开工作台失败，请确认 Orca 已打开至少一个本地工作区', true)
      }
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

  const submitSchedule = async (e: React.FormEvent) => {
    e.preventDefault()
    const goal = schedGoal.trim()
    if (!goal) return
    try {
      const payload =
        schedKind === 'daily'
          ? { goal, kind: 'daily', timeOfDay: schedValue || '09:00' }
          : { goal, kind: 'interval', intervalMinutes: Math.max(5, Number(schedValue) || 60) }
      const res = await callWorker('sched.add', payload, 10000)
      if (res?.ok) {
        setSchedGoal('')
        setAddSchedOpen(false)
        await refreshAll(false)
        toast('已添加定时任务')
      } else {
        toast(`添加失败：${res?.error || '未知错误'}`, true)
      }
    } catch (err: any) {
      toast(`添加失败：${err?.message || err}`, true)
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
  const activeJobsCount = Number(ov.runningJobsTotal || (s.activeJobs || []).length)
  const runningCount = Math.max((s.runningThreadIds || []).length, activeJobsCount)
  const threads = s.threads || []
  const attentionThreads = threads.filter((t: any) => t.stage?.group === 'person')
  const runningThreads = threads.filter((t: any) => t.running || t.stage?.group === 'working')
  const policy = s.policy || {}
  const wsName = resolveWorkspaceLabel(s)

  const confirmLabels: Record<string, string> = { off: '直跑', smart: '智能确认', writes: '改码确认', always: '每次确认' }
  const modeLabels: Record<string, string> = { shadow: '影子对比', prefill: '确认预填', auto_trusted: 'Trusted 自动' }

  const paused = Boolean(policy.autoPaused)
  const schedules = sched?.schedules || []
  const blurt = sched?.blurtAuto || { enabled: false }
  const failedBlurt = sched?.failedBlurtItems || []
  const exp = s.experience || {}
  const hosts = s.fleet?.hosts || []
  const onlineHosts = hosts.filter((h: any) => h.online === true).length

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
            <div className="sp-scroll">
              {attentionThreads.length > 0 && (
                <section className="sp-sec sp-alert-sec">
                  <div className="sp-sec-head">
                    <span className="sp-sec-title tone-danger">
                      <AlertCircle size={12} /> 需你处理 ({attentionThreads.length})
                    </span>
                    <button
                      type="button"
                      className="sp-link"
                      onClick={() =>
                        openWorkbench({
                          threadId: attentionThreads[0]?.id || null,
                          worktreePath: attentionThreads[0]?.worktreePath || null
                        })
                      }
                    >
                      大屏处理 <ArrowUpRight size={11} />
                    </button>
                  </div>
                  <div className="sp-list">
                    {attentionThreads.slice(0, 4).map((t: any) => (
                      <button
                        key={t.id}
                        type="button"
                        className="sp-row is-danger"
                        onClick={() => openWorkbench({ threadId: t.id, worktreePath: t.worktreePath || null })}
                      >
                        <div className="sp-row-top">
                          <span className="sp-row-title">{t.title || '待决工单'}</span>
                          <span className="sp-chip tone-danger">{t.stage?.label || '待处理'}</span>
                        </div>
                        {t.attention?.question && (
                          <div className="sp-row-sub sp-clamp-2" title={t.attention.question}>
                            {t.attention.question}
                          </div>
                        )}
                      </button>
                    ))}
                  </div>
                </section>
              )}

              <section className="sp-sec">
                <div className="sp-sec-head">
                  <span className="sp-sec-title">快捷发单</span>
                  <span className="sp-ws-tag" title={wsName}>{wsName}</span>
                </div>
                <div className="sp-composer">
                  <textarea
                    className="sp-textarea"
                    rows={3}
                    placeholder="描述目标（⌘↵ 立即新建工单并派发）…"
                    value={draft}
                    disabled={sending}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing) return
                      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                        e.preventDefault()
                        sendQuickTask()
                      }
                    }}
                  />
                  <div className="sp-composer-foot">
                    <span className="sp-meta-txt">
                      {confirmLabels[policy.confirmBeforeDispatch] || '改码确认'} · {modeLabels[policy.learningMode] || '确认预填'}
                    </span>
                    <button
                      type="button"
                      className="sp-send-btn"
                      disabled={sending || !draft.trim()}
                      onClick={sendQuickTask}
                      title={sending ? '派发中…' : '立即新建工单并派发 (⌘↵)'}
                      aria-label={sending ? '派发中' : '发单'}
                    >
                      <ArrowUp size={14} strokeWidth={2.25} />
                    </button>
                  </div>
                </div>
              </section>

              <section className="sp-sec sp-sec--div">
                <div className="sp-sec-head">
                  <span className="sp-sec-title">工单动态 ({runningThreads.length} 运行中)</span>
                  <button type="button" className="sp-link" onClick={() => openWorkbench()}>
                    全部 <ArrowUpRight size={11} />
                  </button>
                </div>
                {threads.length === 0 ? (
                  <div className="sp-inline-empty">暂无工单，在上方输入目标即可开始。</div>
                ) : (
                  <div className="sp-list">
                    {threads.slice(0, 8).map((t: any) => (
                      <button
                        key={t.id}
                        type="button"
                        className="sp-row"
                        onClick={() => openWorkbench({ threadId: t.id, worktreePath: t.worktreePath || null })}
                      >
                        <div className="sp-row-top">
                          <span
                            className={`fd-live-dot ${t.stage?.group === 'person' ? 'tone-danger' : t.running || t.stage?.group === 'working' ? 'tone-accent is-pulse' : t.stage?.tone === 'neutral' ? 'tone-neutral' : 'tone-ok'}`}
                          />
                          <span className="sp-row-title">{t.title || '新协作对话'}</span>
                          <span className={`sp-chip ${t.running ? 'tone-accent' : t.stage?.group === 'person' ? 'tone-danger' : ''}`}>
                            {t.stage?.label || (t.running ? '运行中' : '就绪')}
                          </span>
                        </div>
                        <div className="sp-row-meta tnum">
                          {[t.worktreeName || wsName, `${Math.ceil((t.messageCount || 0) / 2)} 轮`].filter(Boolean).join(' · ')}
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </section>
            </div>
          </Tabs.Content>

          <Tabs.Content className="sp-panel" value="auto">
            <div className="sp-scroll">
              <section className="sp-sec">
                <div className="sp-switch-row">
                  <div>
                    <div className="sp-row-title">自动调度总开关</div>
                    <div className="sp-row-sub">受 CodexBar 红线熔断保护</div>
                  </div>
                  <Switch.Root
                    className="sp-switch"
                    checked={!paused}
                    onCheckedChange={async () => {
                      try {
                        const res = await callWorker('super.togglePause', {}, 10000)
                        await refreshAll(false)
                        toast(res?.autoPaused ? '已暂停自动调度' : '已恢复自动调度')
                      } catch (err: any) {
                        toast(`切换自动调度失败：${err?.message || err}`, true)
                      }
                    }}
                  >
                    <Switch.Thumb className="sp-switch-thumb" />
                  </Switch.Root>
                </div>

                <div className="sp-switch-row">
                  <div>
                    <div className="sp-row-title">Blurt #auto 自动接单</div>
                    <div className="sp-row-sub">带 #auto 标签的语音待办自动入队</div>
                  </div>
                  <Switch.Root
                    className="sp-switch"
                    checked={Boolean(blurt.enabled)}
                    onCheckedChange={async (checked) => {
                      try {
                        await callWorker('sched.blurtConfig', { enabled: checked })
                        await refreshAll(false)
                        toast(checked ? '已开启 Blurt 自动接单' : '已关闭 Blurt 自动接单')
                      } catch (err: any) {
                        toast(`更新 Blurt 配置失败：${err?.message || err}`, true)
                      }
                    }}
                  >
                    <Switch.Thumb className="sp-switch-thumb" />
                  </Switch.Root>
                </div>
              </section>

              <section className="sp-sec sp-sec--div">
                <div className="sp-sec-head">
                  <span className="sp-sec-title">定时任务 ({schedules.length})</span>
                  <button type="button" className="sp-link" onClick={() => setAddSchedOpen(true)}>
                    <Plus size={12} /> 新建
                  </button>
                </div>
                {schedules.length === 0 ? (
                  <div className="sp-inline-empty">暂无定时任务</div>
                ) : (
                  <div className="sp-list">
                    {schedules.map((sc: any) => {
                      const isConfirmDel = confirmSchedDel === sc.id
                      return (
                        <div key={sc.id} className="sp-row is-static">
                          <div className="sp-row-top">
                            <span className="sp-row-title">{sc.goal || sc.id}</span>
                            <div className="sp-inline-acts">
                              <button
                                type="button"
                                className="sp-ibtn sm"
                                title="立即执行"
                                onClick={async () => {
                                  try {
                                    await callWorker('sched.runNow', { id: sc.id })
                                    toast('已触发定时任务')
                                    refreshAll(false)
                                  } catch (err: any) {
                                    toast(`触发失败：${err?.message || err}`, true)
                                  }
                                }}
                              >
                                <Play size={11} />
                              </button>
                              <Switch.Root
                                className="sp-switch sm"
                                checked={Boolean(sc.enabled)}
                                onCheckedChange={async (checked) => {
                                  try {
                                    await callWorker('sched.toggle', { id: sc.id, enabled: checked })
                                    refreshAll(false)
                                  } catch (err: any) {
                                    toast(`切换任务失败：${err?.message || err}`, true)
                                  }
                                }}
                              >
                                <Switch.Thumb className="sp-switch-thumb" />
                              </Switch.Root>
                              <button
                                type="button"
                                className={`sp-ibtn sm is-danger${isConfirmDel ? ' is-confirm' : ''}`}
                                title={isConfirmDel ? '再点一次确认删除定时任务' : '删除定时任务'}
                                onClick={async () => {
                                  if (confirmSchedDel !== sc.id) {
                                    setConfirmSchedDel(sc.id)
                                    if (schedDelTimerRef.current) clearTimeout(schedDelTimerRef.current)
                                    schedDelTimerRef.current = setTimeout(() => {
                                      setConfirmSchedDel((cur) => (cur === sc.id ? null : cur))
                                      schedDelTimerRef.current = null
                                    }, 3200)
                                    return
                                  }
                                  if (schedDelTimerRef.current) {
                                    clearTimeout(schedDelTimerRef.current)
                                    schedDelTimerRef.current = null
                                  }
                                  setConfirmSchedDel(null)
                                  try {
                                    await callWorker('sched.delete', { id: sc.id })
                                    toast('已删除定时任务')
                                    refreshAll(false)
                                  } catch (err: any) {
                                    toast(`删除失败：${err?.message || err}`, true)
                                  }
                                }}
                              >
                                <Trash2 size={11} />
                                {isConfirmDel && <span>删？</span>}
                              </button>
                            </div>
                          </div>
                          <div className="sp-row-meta mono">
                            {sc.kind === 'daily' ? `每日 ${sc.timeOfDay}` : `每 ${sc.intervalMinutes} 分钟`}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
              </section>

              {failedBlurt.length > 0 && (
                <section className="sp-sec sp-sec--div">
                  <div className="sp-sec-head">
                    <span className="sp-sec-title tone-danger">Blurt 失败队列 ({failedBlurt.length})</span>
                  </div>
                  <div className="sp-list">
                    {failedBlurt.map((it: any) => (
                      <div key={it.uid} className="sp-row is-static">
                        <div className="sp-row-top">
                          <span className="sp-row-title">{it.text || it.uid}</span>
                          <div className="sp-inline-acts">
                            <button
                              type="button"
                              className="sp-ibtn sm"
                              title="重试"
                              onClick={async () => {
                                try {
                                  await callWorker('sched.retryBlurt', { uid: it.uid })
                                  toast('已重新入队')
                                  refreshAll(false)
                                } catch (err: any) {
                                  toast(`重试失败：${err?.message || err}`, true)
                                }
                              }}
                            >
                              <RotateCcw size={11} />
                            </button>
                            <button
                              type="button"
                              className="sp-ibtn sm"
                              title="忽略"
                              onClick={async () => {
                                try {
                                  await callWorker('sched.dismissBlurt', { uid: it.uid })
                                  refreshAll(false)
                                } catch (err: any) {
                                  toast(`忽略失败：${err?.message || err}`, true)
                                }
                              }}
                            >
                              <X size={11} />
                            </button>
                          </div>
                        </div>
                        <div className="sp-row-sub sp-clamp-2" title={it.error || '派发失败'}>
                          {it.error || '派发失败'}
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </div>
          </Tabs.Content>

          <Tabs.Content className="sp-panel" value="pool">
            <div className="sp-scroll">
              <section className="sp-sec">
                <div className="sp-sec-head">
                  <span className="sp-sec-title">
                    <Sparkles size={12} /> FuguNano × 决策模型
                  </span>
                  <span className="sp-ws-tag mono">
                    {policy.decisionBackend === 'local-http' && /systemone/i.test(String(policy.decisionEndpoint || ''))
                      ? 'Nemotron-3.5 (SystemOne)'
                      : policy.decisionBackend || 'local-bandit'}
                  </span>
                </div>
                <div className="sp-row-meta mono tnum">
                  {exp.sampleCount || 0} Evidence · {exp.trustedCount || 0} Trusted · {exp.candidateCount || 0} 候选
                </div>
              </section>

              <section className="sp-sec sp-sec--div">
                <div className="sp-sec-head">
                  <span className="sp-sec-title">
                    <Cpu size={12} /> 额度池 ({readyCount}/{roster.length})
                  </span>
                  <span className="sp-meta-txt mono">已用≥{policy.quotaHardStopPct ?? 95}%熔断</span>
                </div>
                <div className="sp-list">
                  {[...roster]
                    .sort((a: any, b: any) => Number(b.remainingPct ?? 65) - Number(a.remainingPct ?? 65))
                    .map((a: any) => {
                      const rem = a.remainingPct !== null && a.remainingPct !== undefined ? Number(a.remainingPct) : null
                      const wins: any[] = Array.isArray(a.quotaWindows) ? a.quotaWindows : []
                      const cd = s.infraCooldowns?.[String(a.id || '').toLowerCase()]
                      const cdMins = cd ? Math.max(1, Math.ceil(Number(cd.remainingSec || 60) / 60)) : 0
                      const tone = a.depleted ? 'danger' : cd || (rem !== null && rem <= 20) ? 'warn' : 'ok'
                      return (
                        <div key={a.id} className="sp-quota-card">
                          <div className="sp-row-top">
                            <VendorIcon agentId={a.id} vendor={a.vendor} size={13} />
                            <span className="sp-row-title">{a.label}</span>
                            {cd && (
                              <span
                                className="sp-chip tone-warn"
                                title={`近 10 分钟基础故障 ${cd.count} 次（剩余冷却约 ${cdMins} 分钟，派发自动降权）${cd.reason ? `：${cd.reason}` : ''}`}
                              >
                                冷却 {cdMins}m
                              </span>
                            )}
                            <span className={`sp-qpct tone-${tone} mono tnum`}>
                              {rem !== null ? `${rem}%` : '可用'}
                            </span>
                          </div>
                          {cd && (
                            <div className="sp-quota-cd-note" title={cd.reason || undefined}>
                              近10分故障 {cd.count} 次 · 派发降权{cd.reason ? ` · ${cd.reason}` : ''}
                            </div>
                          )}
                          {wins.length > 0 ? (
                            <div className="sp-qwins">
                              {wins.slice(0, 4).map((w: any, i: number) => {
                                const p = Math.max(0, Math.min(100, Number(w.remainingPct ?? 0)))
                                const wt = p <= 10 ? 'danger' : p <= 25 ? 'warn' : 'ok'
                                return (
                                  <div key={i} className="sp-qwin-row">
                                    <span className="sp-qwin-lbl">{w.label}</span>
                                    <div className="sp-bar">
                                      <div className={`sp-bar-fill tone-${wt}`} style={{ width: `${p}%` }} />
                                    </div>
                                    <span className="sp-qwin-val mono tnum">{p}%</span>
                                    <span className="sp-qwin-rst">{formatResetShort(w.resetsAt)}</span>
                                  </div>
                                )
                              })}
                            </div>
                          ) : (
                            rem !== null && (
                              <div className="sp-bar">
                                <div className={`sp-bar-fill tone-${tone}`} style={{ width: `${Math.max(0, Math.min(100, rem))}%` }} />
                              </div>
                            )
                          )}
                        </div>
                      )
                    })}
                </div>
              </section>

              <section className="sp-sec sp-sec--div">
                <div className="sp-sec-head">
                  <span className="sp-sec-title">
                    <Server size={12} /> 机队节点 ({onlineHosts}/{hosts.length})
                  </span>
                  <button
                    type="button"
                    className="sp-link"
                    disabled={probingFleet}
                    onClick={async () => {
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
                    }}
                  >
                    <RefreshCw size={11} className={probingFleet ? 'fd-spin' : ''} />
                    {probingFleet ? '巡检中…' : '巡检'}
                  </button>
                </div>
                <div className="sp-host-grid">
                  {hosts.map((h: any) => (
                    <div key={h.id} className="sp-host-chip" title={h.role || h.label}>
                      <span className={`fd-live-dot ${h.online === true ? 'tone-ok' : h.online === false ? 'tone-danger' : 'tone-neutral'}`} />
                      <span className="mono">{h.id}</span>
                    </div>
                  ))}
                </div>
              </section>
            </div>
          </Tabs.Content>
        </Tabs.Root>

        <Dialog.Root open={addSchedOpen} onOpenChange={setAddSchedOpen}>
          <Dialog.Portal>
            <Dialog.Overlay className="sp-overlay" />
            <Dialog.Content className="sp-dialog" aria-describedby={undefined}>
              <div className="sp-dialog-head">
                <Dialog.Title className="sp-dialog-title">新建定时任务</Dialog.Title>
                <Dialog.Close asChild>
                  <button type="button" className="sp-ibtn">
                    <X size={14} />
                  </button>
                </Dialog.Close>
              </div>
              <form className="sp-form" onSubmit={submitSchedule}>
                <label className="sp-field">
                  <span>任务目标</span>
                  <input
                    className="sp-input"
                    autoFocus
                    placeholder="例如：每日检查单测并汇报失败原因"
                    value={schedGoal}
                    onChange={(e) => setSchedGoal(e.target.value)}
                  />
                </label>
                <div className="sp-form-row">
                  <label className="sp-field" style={{ flex: 1 }}>
                    <span>周期类型</span>
                    <select
                      className="sp-input"
                      value={schedKind}
                      onChange={(e) => {
                        const k = e.target.value as 'interval' | 'daily'
                        setSchedKind(k)
                        setSchedValue(k === 'daily' ? '09:00' : '60')
                      }}
                    >
                      <option value="interval">间隔（分钟）</option>
                      <option value="daily">每日（HH:MM）</option>
                    </select>
                  </label>
                  <label className="sp-field" style={{ width: 92 }}>
                    <span>数值</span>
                    <input className="sp-input mono" value={schedValue} onChange={(e) => setSchedValue(e.target.value)} />
                  </label>
                </div>
                <div className="sp-dialog-foot">
                  <button type="button" className="sp-btn-ghost" onClick={() => setAddSchedOpen(false)}>取消</button>
                  <button type="submit" className="sp-btn-primary" disabled={!schedGoal.trim()}>添加任务</button>
                </div>
              </form>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>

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
