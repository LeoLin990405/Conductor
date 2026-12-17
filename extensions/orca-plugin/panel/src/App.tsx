import React, { useCallback, useEffect, useState } from 'react'
import { Dialog, Switch, Tabs, Tooltip } from 'radix-ui'
import {
  AlertCircle,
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
  Send,
  Server,
  Sparkles,
  Trash2,
  X
} from 'lucide-react'

declare global {
  interface Window {
    orca?: {
      plugin?: {
        request: <T = any>(name: string, input?: any, opts?: { timeoutMs?: number }) => Promise<T>
        on?: (event: string, cb: (payload: any) => void) => (() => void) | void
      }
      host?: {
        call: (method: string, params?: any) => Promise<any>
      }
      on?: (event: string, cb: (payload: any) => void) => void
    }
  }
}

async function callWorker<T = any>(name: string, input: any = {}, timeoutMs = 15000): Promise<T> {
  const api = window.orca
  if (api?.plugin?.request) {
    const res: any = await api.plugin.request(name, input, { timeoutMs })
    return res && typeof res === 'object' && 'output' in res ? res.output : res
  }
  if (api?.host?.call) {
    const res: any = await api.host.call('plugin.request', { name, input, timeoutMs })
    return res && typeof res === 'object' && 'output' in res ? res.output : res
  }
  throw new Error('缺少 Orca plugin.request 接口')
}

function Tip({ label, children }: { label: string; children: React.ReactElement }) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content className="rx-tooltip" sideOffset={5}>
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
    (matchedWt?.remoteRepoName
      && matchedWt?.folderName
      && matchedWt.remoteRepoName.toLowerCase() !== matchedWt.folderName.toLowerCase()
      && !isGenericBranch(matchedWt.folderName)
      ? `${matchedWt.remoteRepoName} · ${matchedWt.folderName}`
      : matchedWt?.remoteRepoName || (!isGenericBranch(matchedWt?.displayName) ? matchedWt?.displayName : ''))
    || (!isGenericBranch(focused?.project) ? focused?.project : '')
    || repoFromPath(focused?.path || matchedWt?.path)
    || (!isGenericBranch(focused?.displayName) ? focused?.displayName : '')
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
    refreshAll(false)
    const onEv = window.orca?.plugin?.on
      ? (ev: string, cb: (p: any) => void) => window.orca!.plugin!.on!(ev, cb)
      : null
    const off1 = onEv?.('supervisor:update', (p) => {
      if (p) {
        setSup(p)
        setLoading(false)
      }
    })
    const off2 = onEv?.('sched:update', (p) => {
      if (p) setSched(p)
    })
    return () => {
      if (typeof off1 === 'function') off1()
      if (typeof off2 === 'function') off2()
    }
  }, [refreshAll])

  const openWorkbench = async (opts: { threadId?: string | null; newThread?: boolean } | string | null = null) => {
    const payload = typeof opts === 'string'
      ? { threadId: opts }
      : opts && typeof opts === 'object'
        ? opts
        : {}
    try {
      const res = await callWorker('conductor.workbench.open', payload, 12000)
      if (!res?.opened) {
        toast(res?.error || '打开工作台失败，请确认 Orca 已打开至少一个本地工作区', true)
      } else if (res.fallbackToHome) {
        toast('已在本机 ~ 工作区打开 Super-Agent 工作台（可在工作台内切远端节点）')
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
      <div className="shell">
        <div className="empty-page">正在连接 Super-Agent…</div>
      </div>
    )
  }

  const s = sup || {}
  const ov = s.overview || {}
  const roster = (s.roster || []).filter((a: any) => a.available)
  const readyCount = roster.filter((a: any) => !a.depleted).length
  const attCount = Number(ov.attentionCount || 0)
  const runningCount = (s.runningThreadIds || []).length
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
    <Tooltip.Provider delayDuration={380}>
      <div className="shell">
        {/* 36px Native Topbar */}
        <header className="topbar">
          <div className="topbar-left">
            <span className="brand-title">Super-Agent</span>
            {attCount > 0 ? (
              <span className="status-chip err">{attCount} 待决</span>
            ) : runningCount > 0 ? (
              <span className="status-chip ok">
                <span className="pulse-dot" /> {runningCount} 运行
              </span>
            ) : (
              <span className="status-chip ok">{readyCount}/{roster.length}</span>
            )}
          </div>

          <div className="topbar-right">
            <Tip label="直接打开大屏工作台（无需先开终端）">
              <button className="btn-compact primary" onClick={() => openWorkbench()}>
                <Maximize2 size={12} strokeWidth={1.8} />
                <span>工作台</span>
              </button>
            </Tip>
            <Tip label="新建 Super-Agent 对话并打开工作台">
              <button className="ibtn" onClick={() => openWorkbench({ newThread: true })}>
                <Plus size={14} strokeWidth={1.8} />
              </button>
            </Tip>
            <Tip label="刷新工作区与额度">
              <button className="ibtn" disabled={refreshing} onClick={() => refreshAll(true)}>
                <RefreshCw size={13.5} strokeWidth={1.75} className={refreshing ? 'spin' : ''} />
              </button>
            </Tip>
          </div>
        </header>

        {/* 32px Hairline Radix Tabs */}
        <Tabs.Root className="tabs-root" value={tab} onValueChange={(v) => setTab(v as any)}>
          <Tabs.List className="tabs-list">
            <Tabs.Trigger className="tab-trigger" value="overview">
              <Layers size={12.5} strokeWidth={1.7} />
              <span>总览</span>
              {attCount > 0 && <span className="tab-badge err">{attCount}</span>}
            </Tabs.Trigger>
            <Tabs.Trigger className="tab-trigger" value="auto">
              <Clock size={12.5} strokeWidth={1.7} />
              <span>调度</span>
              {schedules.length > 0 && <span className="tab-num">{schedules.length}</span>}
            </Tabs.Trigger>
            <Tabs.Trigger className="tab-trigger" value="pool">
              <Gauge size={12.5} strokeWidth={1.7} />
              <span>额度 · 机队</span>
            </Tabs.Trigger>
          </Tabs.List>

          {/* Overview Tab */}
          <Tabs.Content className="tab-panel" value="overview">
            <div className="scroll-body">
              {attentionThreads.length > 0 && (
                <section className="section alert-box">
                  <div className="sec-head">
                    <span className="sec-title err-txt">
                      <AlertCircle size={12.5} /> 需你处理 ({attentionThreads.length})
                    </span>
                    <button className="btn-link" onClick={() => openWorkbench(attentionThreads[0]?.id || null)}>
                      大屏处理 <ArrowUpRight size={11} />
                    </button>
                  </div>
                  <div className="flat-list">
                    {attentionThreads.slice(0, 4).map((t: any) => (
                      <button
                        key={t.id}
                        className="flat-row"
                        onClick={() => openWorkbench(t.id)}
                      >
                        <div className="flat-row-top">
                          <span className="flat-row-title">{t.title || '待决工单'}</span>
                          <span className="status-chip warn">{t.stage?.label || '待处理'}</span>
                        </div>
                        {t.attention?.question && (
                          <div className="flat-row-sub">{t.attention.question.slice(0, 90)}</div>
                        )}
                      </button>
                    ))}
                  </div>
                </section>
              )}

              {/* Borderless Composer */}
              <section className="section">
                <div className="sec-head">
                  <span className="sec-title">快捷发单</span>
                  <span className="mono meta-chip" title={wsName}>{wsName}</span>
                </div>
                <div className="composer">
                  <textarea
                    className="composer-input"
                    rows={3}
                    placeholder="描述目标（⌘↵ 立即派发）…"
                    value={draft}
                    disabled={sending}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                        e.preventDefault()
                        sendQuickTask()
                      }
                    }}
                  />
                  <div className="composer-foot">
                    <span className="meta-muted mono">
                      {confirmLabels[policy.confirmBeforeDispatch] || '改码确认'} · {modeLabels[policy.learningMode] || '确认预填'}
                    </span>
                    <button
                      className="btn-compact primary"
                      disabled={sending || !draft.trim()}
                      onClick={sendQuickTask}
                    >
                      <Send size={11.5} strokeWidth={1.8} />
                      <span>{sending ? '派发中…' : '发单'}</span>
                    </button>
                  </div>
                </div>
              </section>

              {/* Thread Stream */}
              <section className="section with-divider">
                <div className="sec-head">
                  <span className="sec-title">工单动态 ({runningThreads.length} 运行中)</span>
                  <button className="btn-link" onClick={() => openWorkbench()}>
                    全部 <ArrowUpRight size={11} />
                  </button>
                </div>
                {threads.length === 0 ? (
                  <div className="empty-inline">暂无工单，在上方输入目标即可开始。</div>
                ) : (
                  <div className="flat-list">
                    {threads.slice(0, 8).map((t: any) => (
                      <button key={t.id} className="flat-row" onClick={() => openWorkbench(t.id)}>
                        <div className="flat-row-top">
                          <span className={`ws-dot ${t.running ? 'working' : t.stage?.group === 'person' ? 'permission' : 'idle'}`} />
                          <span className="flat-row-title">{t.title || '新协作对话'}</span>
                          <span className={`status-chip ${t.running ? 'ok' : t.stage?.group === 'person' ? 'err' : ''}`}>
                            {t.stage?.label || (t.running ? '运行中' : '就绪')}
                          </span>
                        </div>
                        <div className="flat-row-meta mono">
                          {[t.worktreeName || wsName, `${Math.ceil((t.messageCount || 0) / 2)} 轮`].filter(Boolean).join(' · ')}
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </section>
            </div>
          </Tabs.Content>

          {/* Auto-Scheduler Tab */}
          <Tabs.Content className="tab-panel" value="auto">
            <div className="scroll-body">
              <section className="section">
                <div className="switch-row">
                  <div>
                    <div className="row-label">自动调度总开关</div>
                    <div className="row-desc">受 CodexBar 红线熔断保护</div>
                  </div>
                  <Switch.Root
                    className="rx-switch"
                    checked={!paused}
                    onCheckedChange={async () => {
                      try {
                        const res = await callWorker('super.togglePause', {}, 10000)
                        await refreshAll(false)
                        toast(res?.autoPaused ? '已暂停自动调度' : '已恢复自动调度')
                      } catch (err: any) {
                        toast(String(err?.message || err), true)
                      }
                    }}
                  >
                    <Switch.Thumb className="rx-switch-thumb" />
                  </Switch.Root>
                </div>

                <div className="switch-row">
                  <div>
                    <div className="row-label">Blurt #auto 自动接单</div>
                    <div className="row-desc">带 #auto 标签的语音待办自动入队</div>
                  </div>
                  <Switch.Root
                    className="rx-switch"
                    checked={Boolean(blurt.enabled)}
                    onCheckedChange={async (checked) => {
                      await callWorker('sched.blurtConfig', { enabled: checked })
                      refreshAll(false)
                    }}
                  >
                    <Switch.Thumb className="rx-switch-thumb" />
                  </Switch.Root>
                </div>
              </section>

              <section className="section with-divider">
                <div className="sec-head">
                  <span className="sec-title">定时任务 ({schedules.length})</span>
                  <button className="btn-link" onClick={() => setAddSchedOpen(true)}>
                    <Plus size={12} /> 新建
                  </button>
                </div>
                {schedules.length === 0 ? (
                  <div className="empty-inline">暂无定时任务</div>
                ) : (
                  <div className="flat-list">
                    {schedules.map((sc: any) => (
                      <div key={sc.id} className="flat-row static">
                        <div className="flat-row-top">
                          <span className="flat-row-title">{sc.goal || sc.id}</span>
                          <div className="row-inline-actions">
                            <Tip label="立即执行">
                              <button
                                className="ibtn sm"
                                onClick={async () => {
                                  await callWorker('sched.runNow', { id: sc.id })
                                  toast('已触发定时任务')
                                  refreshAll(false)
                                }}
                              >
                                <Play size={11.5} />
                              </button>
                            </Tip>
                            <Switch.Root
                              className="rx-switch sm"
                              checked={Boolean(sc.enabled)}
                              onCheckedChange={async (checked) => {
                                await callWorker('sched.toggle', { id: sc.id, enabled: checked })
                                refreshAll(false)
                              }}
                            >
                              <Switch.Thumb className="rx-switch-thumb" />
                            </Switch.Root>
                            <Tip label="删除">
                              <button
                                className="ibtn sm danger"
                                onClick={async () => {
                                  await callWorker('sched.delete', { id: sc.id })
                                  refreshAll(false)
                                }}
                              >
                                <Trash2 size={11.5} />
                              </button>
                            </Tip>
                          </div>
                        </div>
                        <div className="flat-row-meta mono">
                          {sc.kind === 'daily' ? `每日 ${sc.timeOfDay}` : `每 ${sc.intervalMinutes} 分钟`}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {failedBlurt.length > 0 && (
                <section className="section with-divider">
                  <div className="sec-head">
                    <span className="sec-title err-txt">Blurt 失败队列 ({failedBlurt.length})</span>
                  </div>
                  <div className="flat-list">
                    {failedBlurt.map((it: any) => (
                      <div key={it.uid} className="flat-row static">
                        <div className="flat-row-top">
                          <span className="flat-row-title">{it.text || it.uid}</span>
                          <div className="row-inline-actions">
                            <Tip label="重试">
                              <button
                                className="ibtn sm"
                                onClick={async () => {
                                  await callWorker('sched.retryBlurt', { uid: it.uid })
                                  refreshAll(false)
                                }}
                              >
                                <RotateCcw size={11.5} />
                              </button>
                            </Tip>
                            <Tip label="忽略">
                              <button
                                className="ibtn sm"
                                onClick={async () => {
                                  await callWorker('sched.dismissBlurt', { uid: it.uid })
                                  refreshAll(false)
                                }}
                              >
                                <X size={11.5} />
                              </button>
                            </Tip>
                          </div>
                        </div>
                        <div className="flat-row-meta">{(it.error || '派发失败').slice(0, 60)}</div>
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </div>
          </Tabs.Content>

          {/* Pool & Fleet Tab */}
          <Tabs.Content className="tab-panel" value="pool">
            <div className="scroll-body">
              <section className="section">
                <div className="sec-head">
                  <span className="sec-title">
                    <Sparkles size={12} /> FuguNano × 决策模型
                  </span>
                  <span className="mono meta-chip">{policy.decisionBackend || 'local-bandit'}</span>
                </div>
                <div className="flat-row-meta mono">
                  {exp.sampleCount || 0} Evidence · {exp.trustedCount || 0} Trusted ({exp.memfwSyncedCount || 0} memfw) · {exp.candidateCount || 0} 候选
                </div>
              </section>

              <section className="section with-divider">
                <div className="sec-head">
                  <span className="sec-title">
                    <Cpu size={12} /> 额度池 ({readyCount}/{roster.length})
                  </span>
                  <span className="meta-muted mono">红线 ≤{policy.quotaHardStopPct ?? 95}%</span>
                </div>
                <div className="quota-list">
                  {[...roster]
                    .sort((a: any, b: any) => Number(b.remainingPct ?? 65) - Number(a.remainingPct ?? 65))
                    .map((a: any) => {
                      const rem = a.remainingPct !== null && a.remainingPct !== undefined ? Number(a.remainingPct) : null
                      const bal = a.balance && typeof a.balance.amount === 'number' ? a.balance : null
                      const balLabel = bal ? `${bal.currency === 'USD' ? '$' : 'CN¥'}${bal.amount.toFixed(2)}` : null
                      const wins: any[] = Array.isArray(a.quotaWindows) ? a.quotaWindows : []
                      const fmtReset = (iso: any) => {
                        if (!iso) return ''
                        const ms = Date.parse(iso) - Date.now()
                        if (!Number.isFinite(ms)) return ''
                        if (ms <= 0) return '即将重置'
                        const mins = Math.round(ms / 60000)
                        if (mins < 60) return `${Math.max(1, mins)}m后`
                        const hrs = Math.round(mins / 60)
                        if (hrs < 36) return `${hrs}h后`
                        const days = Math.round(hrs / 24)
                        return days <= 30 ? `${days}天后` : String(iso).slice(5, 10)
                      }
                      const tone = a.depleted
                        ? 'err'
                        : (rem !== null && rem <= 20) || (bal !== null && bal.amount <= 10)
                          ? 'warn'
                          : 'ok'
                      const widthPct = a.depleted ? 0 : rem !== null ? rem : bal !== null ? (bal.amount <= 10 ? 25 : 100) : 100
                      const singleWin = wins.length === 1 ? wins[0] : null
                      const singleMeta = singleWin
                        ? [singleWin.label, fmtReset(singleWin.resetsAt)].filter(Boolean).join(' · ')
                        : bal
                          ? '账户余额'
                          : ''
                      return (
                        <div key={a.id || a.label} className="quota-row">
                          <div className="quota-top">
                            <span className="quota-name">{a.label}</span>
                            <span className="quota-val mono">{rem !== null ? `${rem}%` : balLabel || '可用'}</span>
                          </div>
                          {wins.length >= 2 ? (
                            <div className="quota-wins">
                              {wins.map((w: any, idx: number) => {
                                const wt = w.remainingPct <= 0 ? 'err' : w.remainingPct <= 20 ? 'warn' : 'ok'
                                const wr = fmtReset(w.resetsAt)
                                return (
                                  <div key={`${w.label}-${idx}`} className="quota-win-row">
                                    <span className="quota-win-lbl">{w.label}</span>
                                    <div className="quota-win-bar">
                                      <div
                                        className={`quota-fill ${wt}`}
                                        style={{ width: `${w.remainingPct <= 0 ? 0 : Math.max(4, w.remainingPct)}%` }}
                                      />
                                    </div>
                                    <span className={`quota-win-pct mono ${wt}`}>{w.remainingPct}%</span>
                                    <span className="quota-win-rst mono">{wr || ''}</span>
                                  </div>
                                )
                              })}
                            </div>
                          ) : (
                            <>
                              <div className="quota-bar">
                                <div className={`quota-fill ${tone}`} style={{ width: `${widthPct}%` }} />
                              </div>
                              {singleMeta && <div className="quota-sub mono">{singleMeta}</div>}
                            </>
                          )}
                        </div>
                      )
                    })}
                </div>
              </section>

              <section className="section with-divider">
                <div className="sec-head">
                  <span className="sec-title">
                    <Server size={12} /> 机队节点 ({onlineHosts}/{hosts.length})
                  </span>
                  <button
                    className="btn-link"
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
                    <RefreshCw size={11} className={probingFleet ? 'spin' : ''} />
                    {probingFleet ? '巡检中…' : '巡检'}
                  </button>
                </div>
                <div className="flat-row-meta">
                  已配置 {hosts.length} 节点
                  {(s.fleet?.blockedHosts || []).length > 0 ? ` · 已隔离 ${(s.fleet.blockedHosts || []).join('/')}` : ''}
                </div>
                {hosts.length > 0 && (
                  <div className="host-grid">
                    {hosts.map((h: any) => (
                      <div key={h.id} className="host-chip" title={h.role || h.label}>
                        <span className={`ws-dot ${h.online === true ? 'working' : h.online === false ? 'permission' : 'idle'}`} />
                        <span className="mono truncate">{h.id}</span>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>
          </Tabs.Content>
        </Tabs.Root>

        {/* Add Schedule Radix Dialog */}
        <Dialog.Root open={addSchedOpen} onOpenChange={setAddSchedOpen}>
          <Dialog.Portal>
            <Dialog.Overlay className="rx-overlay" />
            <Dialog.Content className="rx-dialog">
              <div className="rx-dialog-head">
                <Dialog.Title className="rx-dialog-title">新建定时任务</Dialog.Title>
                <Dialog.Close asChild>
                  <button className="ibtn"><X size={14} /></button>
                </Dialog.Close>
              </div>
              <form className="rx-form" onSubmit={submitSchedule}>
                <label className="rx-field">
                  <span className="rx-label">任务目标</span>
                  <input
                    className="rx-input"
                    autoFocus
                    placeholder="例如：每日检查单测并汇报失败原因"
                    value={schedGoal}
                    onChange={(e) => setSchedGoal(e.target.value)}
                  />
                </label>
                <div className="rx-form-row">
                  <label className="rx-field" style={{ flex: 1 }}>
                    <span className="rx-label">周期类型</span>
                    <select
                      className="rx-select"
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
                  <label className="rx-field" style={{ width: 96 }}>
                    <span className="rx-label">数值</span>
                    <input
                      className="rx-input mono"
                      value={schedValue}
                      onChange={(e) => setSchedValue(e.target.value)}
                    />
                  </label>
                </div>
                <div className="rx-dialog-foot">
                  <button type="button" className="btn ghost" onClick={() => setAddSchedOpen(false)}>取消</button>
                  <button type="submit" className="btn primary" disabled={!schedGoal.trim()}>添加任务</button>
                </div>
              </form>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>

        <div className="toast-stack" aria-live="polite">
          {toasts.map((t) => (
            <div key={t.id} className={`toast-pill${t.err ? ' is-err' : ''}`}>{t.text}</div>
          ))}
        </div>
      </div>
    </Tooltip.Provider>
  )
}
