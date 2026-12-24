import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { Collapsible, Dialog, Popover, Switch, Tabs, Tooltip } from 'radix-ui'
import {
  AlertTriangle,
  ArrowUpCircle,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  Globe,
  Link2,
  Maximize2,
  Mic,
  Package,
  Play,
  RefreshCw,
  Search,
  Send,
  ShieldCheck,
  SlidersHorizontal,
  Terminal,
  Trash2,
  Unlock,
  Wrench,
  X
} from 'lucide-react'

declare global {
  interface Window {
    orca?: {
      plugin?: {
        request: <T = any>(name: string, input?: any, opts?: { timeoutMs?: number }) => Promise<T>
        on?: (event: string, cb: (payload: any) => void) => (() => void) | void
      }
    }
  }
}

async function rpc<T = any>(name: string, input: any = {}, timeoutMs = 20_000): Promise<T> {
  if (!window.orca?.plugin?.request) throw new Error('Orca plugin bridge unavailable')
  return window.orca.plugin.request<T>(name, input, { timeoutMs })
}

function Tip({ label, children }: { label: string; children: React.ReactElement }) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content className="rx-tooltip" sideOffset={5}>{label}</Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  )
}

const CHANNEL_LABEL: Record<string, string> = {
  brew: 'brew',
  'brew-formula': 'brew',
  'brew-cask': 'cask',
  npm: 'npm',
  native: '原生'
}

function fmtDate(iso?: string) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10)
  return `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function formatLogEntry(entry: any): string {
  if (typeof entry === 'string') return entry
  if (entry && typeof entry === 'object') {
    if (typeof entry.line === 'string') return entry.line
    if (typeof entry.text === 'string') return entry.text
    if (typeof entry.message === 'string') return entry.message
    try {
      return JSON.stringify(entry)
    } catch {
      return String(entry)
    }
  }
  return entry == null ? '' : String(entry)
}

export default function App() {
  const [tab, setTab] = useState<'cli' | 'memory' | 'blurt' | 'homelab'>('cli')
  const [toasts, setToasts] = useState<{ id: number; text: string; err?: boolean }[]>([])

  // CLI & Bridge state
  const [cliDiscovery, setCliDiscovery] = useState<any>(null)
  const [cliRun, setCliRun] = useState<any>(null)
  const [cliLogs, setCliLogs] = useState<any[]>([])
  const [cliChecking, setCliChecking] = useState(false)
  const [cliFilter, setCliFilter] = useState<'all' | 'outdated' | 'brew' | 'npm' | 'native'>('all')
  const [skipBusy, setSkipBusy] = useState(true)
  const [showLogs, setShowLogs] = useState(false)
  const [bridgeOpen, setBridgeOpen] = useState(false)
  const [bridge, setBridge] = useState<any>(null)
  const [bridgeLoading, setBridgeLoading] = useState(false)
  const [cliFilterOpen, setCliFilterOpen] = useState(false)

  // Memory & Candidates state
  const [memTab, setMemTab] = useState<'candidates' | 'search' | 'sessions'>('candidates')
  const [overview, setOverview] = useState<any>(null)
  const [candData, setCandData] = useState<any>(null)
  const [candLoading, setCandLoading] = useState(false)
  const [candQuery, setCandQuery] = useState('')
  const [activeCand, setActiveCand] = useState<any>(null)
  const [candBody, setCandBody] = useState<any>(null)
  const [candBodyLoading, setCandBodyLoading] = useState(false)
  const [candReason, setCandReason] = useState('')
  const [candDeciding, setCandDeciding] = useState(false)
  const [selectedCandIds, setSelectedCandIds] = useState<string[]>([])
  const [candBatchDeciding, setCandBatchDeciding] = useState(false)

  const [searchQ, setSearchQ] = useState('')
  const [searching, setSearching] = useState(false)
  const [searchRes, setSearchRes] = useState<any>(null)
  const [sessions, setSessions] = useState<any[]>([])
  const [loadingSessions, setLoadingSessions] = useState(false)

  // Blurt state
  const [blurtData, setBlurtData] = useState<any>(null)
  const [blurtState, setBlurtState] = useState<'open' | 'to_verify' | 'all'>('open')
  const [blurtLoading, setBlurtLoading] = useState(false)
  const [blurtDispatching, setBlurtDispatching] = useState<string | null>(null)

  // Homelab / Ego-lite fleet state
  const [homelab, setHomelab] = useState<any>(null)
  const [homelabLoading, setHomelabLoading] = useState(false)
  const [checkingNode, setCheckingNode] = useState<string | null>(null)
  const [unlockingNode, setUnlockingNode] = useState<string | null>(null)
  const [egoChecks, setEgoChecks] = useState<Record<string, any>>({})

  const toast = useCallback((text: string, err = false) => {
    const id = Date.now() + Math.random()
    setToasts((prev) => [...prev.slice(-2), { id, text, err }])
    setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 2600)
  }, [])

  const copyText = useCallback(async (text: string, msg = '已复制到剪贴板') => {
    try {
      await navigator.clipboard.writeText(text)
      toast(msg)
    } catch {
      toast('复制失败', true)
    }
  }, [toast])

  const openMemoryHub = useCallback(async (tabName?: string) => {
    try {
      const res = await rpc('memory.openHub', tabName ? { tab: tabName } : {}, 12_000)
      if (!res?.opened) {
        toast(res?.error || '打开记忆全景大屏失败', true)
      } else if (res.fallbackToHome) {
        toast('已在本机 ~ 工作区打开记忆全景大屏')
      }
    } catch (e: any) {
      toast(`打开记忆全景大屏失败：${e?.message || e}`, true)
    }
  }, [toast])

  const loadCliState = useCallback(async () => {
    try {
      const snap = await rpc('cli.state', {}, 15_000)
      if (snap?.discovery) setCliDiscovery(snap.discovery)
      if ('run' in (snap || {})) setCliRun(snap.run)
      if (Array.isArray(snap?.logs)) setCliLogs(snap.logs)
    } catch {
      // ignore initial race
    }
  }, [])

  const loadBridge = useCallback(async (refreshAuth = false) => {
    setBridgeLoading(true)
    try {
      const res = await rpc('bridge.status', { refreshAuth }, 12_000)
      setBridge(res)
    } catch (err: any) {
      setBridge({ ok: false, running: false, error: err?.message || String(err) })
    } finally {
      setBridgeLoading(false)
    }
  }, [])

  const loadOverview = useCallback(async () => {
    try {
      const ov = await rpc('memory.overview', {}, 15_000)
      if (ov) setOverview(ov)
    } catch {
      // ignore
    }
  }, [])

  const loadCandidates = useCallback(async () => {
    setCandLoading(true)
    try {
      const res = await rpc('candidates.list', { limit: 120 }, 20_000)
      setCandData(res)
    } catch (err: any) {
      setCandData({ ok: false, error: err?.message || String(err), items: [] })
    } finally {
      setCandLoading(false)
    }
  }, [])

  const loadSessions = useCallback(async () => {
    setLoadingSessions(true)
    try {
      const res = await rpc('memory.sessions', { limit: 25 }, 12_000)
      setSessions(Array.isArray(res?.sessions) ? res.sessions : (Array.isArray(res) ? res : []))
    } catch {
      setSessions([])
    } finally {
      setLoadingSessions(false)
    }
  }, [])

  const loadBlurt = useCallback(async (st = blurtState) => {
    setBlurtLoading(true)
    try {
      const res = await rpc('blurt.list', { state: st, limit: 30 }, 12_000)
      setBlurtData(res)
    } catch (err: any) {
      toast(`读取 Blurt 失败：${err?.message || err}`, true)
    } finally {
      setBlurtLoading(false)
    }
  }, [blurtState, toast])

  const loadHomelab = useCallback(async (force = false) => {
    setHomelabLoading(true)
    try {
      const res = await rpc('homelab.status', { scope: 'browser', force }, 25_000)
      setHomelab(res)
    } catch (err: any) {
      toast(`探测分身失败：${err?.message || err}`, true)
    } finally {
      setHomelabLoading(false)
    }
  }, [toast])

  useEffect(() => {
    loadCliState()
    loadBridge(false)
    loadOverview()
    loadCandidates()

    const on = window.orca?.plugin?.on
    if (!on) return
    const offs = [
      on('cli:state', (snap: any) => {
        if (snap?.discovery) setCliDiscovery(snap.discovery)
        if ('run' in (snap || {})) setCliRun(snap.run)
        if (Array.isArray(snap?.logs)) setCliLogs(snap.logs)
      }),
      on('cli:logs', (batch: any[]) => {
        if (Array.isArray(batch)) setCliLogs((prev) => [...prev, ...batch].slice(-120))
      }),
      on('memory:overview', (ov: any) => {
        if (ov) setOverview(ov)
      }),
      on('toolkit:navigate', (nav: any) => {
        if (nav?.module === 'memory') setTab('memory')
        else if (nav?.module === 'cli') setTab('cli')
        else if (nav?.module === 'blurt') setTab('blurt')
        else if (nav?.module === 'homelab') setTab('homelab')
      })
    ]
    return () => {
      for (const off of offs) if (typeof off === 'function') off()
    }
  }, [loadCliState, loadBridge, loadOverview, loadCandidates])

  const handleTabChange = (next: string) => {
    const t = next as 'cli' | 'memory' | 'blurt' | 'homelab'
    setTab(t)
    if (t === 'memory' && !candData) loadCandidates()
    if (t === 'blurt' && !blurtData) loadBlurt(blurtState)
    if (t === 'homelab' && !homelab) loadHomelab(false)
  }

  const checkClis = async (refreshBrew = false) => {
    setCliChecking(true)
    try {
      const res = await rpc('cli.check', { refreshBrew }, 55_000)
      if (res) setCliDiscovery(res)
      toast(refreshBrew ? '已同步 Brew 并刷新全部 CLI' : 'CLI 版本检查完成')
    } catch (err: any) {
      toast(`检查失败：${err?.message || err}`, true)
    } finally {
      setCliChecking(false)
    }
  }

  const triggerUpgrade = async (opts: { ids?: string[] | null; forceBusy?: boolean } = {}) => {
    setShowLogs(true)
    try {
      const res = await rpc('cli.upgradeAll', {
        ids: opts.ids || null,
        forceBusy: Boolean(opts.forceBusy),
        skipBusy
      }, 20_000)
      if (res?.run) setCliRun(res.run)
    } catch (err: any) {
      toast(`启动升级失败：${err?.message || err}`, true)
    }
  }

  const openCandidateDetail = async (item: any) => {
    setActiveCand(item)
    setCandBody(null)
    setCandReason('')
    setCandBodyLoading(true)
    try {
      const res = await rpc('candidates.show', { id: item.id }, 20_000)
      setCandBody(res)
    } catch (err: any) {
      setCandBody({ ok: false, error: err?.message || String(err) })
    } finally {
      setCandBodyLoading(false)
    }
  }

  const submitCandidateDecision = async (decision: 'approve' | 'reject', overrideTombstone = false) => {
    if (!activeCand || candDeciding) return
    setCandDeciding(true)
    try {
      const res = await rpc('candidates.decide', {
        id: activeCand.id,
        decision,
        reason: candReason.trim(),
        overrideTombstone
      }, 25_000)
      if (res?.ok) {
        if (res.list) setCandData(res.list)
        else loadCandidates()
        setActiveCand(null)
        toast(decision === 'approve' ? '已批准入库并触发同步' : '已拒绝该候选')
      } else {
        if (res?.tombstoned && candBody) {
          setCandBody({ ...candBody, tombstoned: true })
        }
        toast(res?.error || '提交失败', true)
      }
    } catch (err: any) {
      toast(String(err?.message || err), true)
    } finally {
      setCandDeciding(false)
    }
  }

  const submitCandidateBatchDecision = async (decision: 'approve' | 'reject') => {
    if (candBatchDeciding || candDeciding) return
    const visibleSet = new Set(filteredCands.slice(0, 30).map((c: any) => c.id))
    const ids = selectedCandIds.filter((id) => visibleSet.has(id))
    if (ids.length === 0) {
      toast('请先勾选至少 1 条候选', true)
      return
    }
    setCandBatchDeciding(true)
    try {
      const res = await rpc('candidates.decideBatch', { ids, decision }, 90_000)
      const okIds = new Set((res?.results || []).filter((r: any) => r?.ok).map((r: any) => r.id))
      if (okIds.size > 0) {
        setSelectedCandIds((prev) => prev.filter((id) => !okIds.has(id)))
      }
      if (res?.list) setCandData(res.list)
      else loadCandidates()
      if (res?.succeeded > 0) {
        const label = decision === 'approve' ? '批量同意' : '批量拒绝'
        const suffix = res.tombstonedCount > 0 ? ` · 墓碑拦截 ${res.tombstonedCount}` : res.failed > 0 ? ` · 失败 ${res.failed}` : ''
        toast(`${label} ${res.succeeded}/${res.total}${suffix}`)
      } else {
        toast(res?.error || '批量提交失败', true)
      }
    } catch (err: any) {
      toast(String(err?.message || err), true)
    } finally {
      setCandBatchDeciding(false)
    }
  }

  const runSearch = async (e?: React.FormEvent) => {
    if (e) e.preventDefault()
    const q = searchQ.trim()
    if (!q) return
    setSearching(true)
    try {
      const res = await rpc('memory.search', { query: q, scope: 'all' }, 15_000)
      setSearchRes(res)
    } catch (err: any) {
      toast(`检索失败：${err?.message || err}`, true)
    } finally {
      setSearching(false)
    }
  }

  // Computed CLI data
  const cliItems: any[] = cliDiscovery?.items || []
  const cliRunResultsList = useMemo(() => {
    const raw = cliRun?.results
    if (Array.isArray(raw)) return raw
    if (raw && typeof raw === 'object') {
      return Object.entries(raw).map(([id, val]: [string, any]) => ({ id, ...(val && typeof val === 'object' ? val : {}) }))
    }
    return []
  }, [cliRun])

  const runMap = useMemo(() => {
    const m = new Map<string, any>()
    for (const r of cliRunResultsList) {
      if (r && r.id) m.set(r.id, r)
    }
    return m
  }, [cliRunResultsList])

  const outdatedItems = useMemo(() => cliItems.filter((x) => x.outdated), [cliItems])
  const filteredClis = useMemo(() => {
    return cliItems.filter((x) => {
      if (cliFilter === 'outdated') return Boolean(x.outdated)
      if (cliFilter === 'brew') return x.channel === 'brew' || x.channel === 'brew-formula' || x.channel === 'brew-cask'
      if (cliFilter === 'npm') return x.channel === 'npm'
      if (cliFilter === 'native') return x.channel === 'native'
      return true
    })
  }, [cliItems, cliFilter])

  const bridgeProviders = useMemo(() => {
    if (!bridge?.running) return []
    return [
      { label: 'DeepSeek-1214', auth: bridge.deepseek?.auth },
      { label: '阶跃', auth: bridge.stepfun?.auth },
      { label: 'MiniMax', auth: bridge.minimax?.auth, autoOk: true },
      { label: 'Kimi', auth: bridge.kimi?.auth, autoOk: true },
      { label: 'Manus', auth: bridge.manus?.auth }
    ]
  }, [bridge])
  const bridgeReadyCount = bridgeProviders.filter((p) => p.auth?.ready || (p.autoOk && p.auth?.status === 'expired_auto_refresh')).length

  const pendingCandCount = candData?.stats?.pendingTotal ?? overview?.pendingCounts?.total ?? 0
  const filteredCands = useMemo(() => {
    const q = candQuery.trim().toLowerCase()
    const items = candData?.items || []
    if (!q) return items
    return items.filter((c: any) =>
      (c.title || '').toLowerCase().includes(q)
      || (c.source || '').toLowerCase().includes(q)
      || (c.type || '').toLowerCase().includes(q)
    )
  }, [candData, candQuery])

  const cliRunning = Boolean(cliRun?.running)
  const cliDoneCount = cliRunResultsList.filter((r: any) => r.status === 'done' || r.status === 'failed' || r.status === 'skipped').length
  const cliTotalRun = cliRun?.total || cliRunResultsList.length || 0

  const filterLabels: Record<string, string> = {
    all: `全部 (${cliItems.length})`,
    outdated: `可更新 (${outdatedItems.length})`,
    brew: 'Homebrew',
    npm: 'npm',
    native: '原生'
  }

  return (
    <Tooltip.Provider delayDuration={380}>
      <div className="shell">
        {/* 36px Native Topbar */}
        <header className="topbar">
          <div className="topbar-left">
            <span className="brand-title">工具箱</span>
            {cliRunning ? (
              <span className="status-chip warn">升级中 {cliDoneCount}/{cliTotalRun}</span>
            ) : outdatedItems.length > 0 ? (
              <span className="status-chip warn">{outdatedItems.length} 可更新</span>
            ) : (
              <span className="status-chip ok">{cliItems.length || '…'} 就绪</span>
            )}
          </div>
          <div className="topbar-right">
            <Tip label="打开记忆全景大屏 (.memhub)">
              <button className="ibtn" onClick={() => openMemoryHub()}>
                <Maximize2 size={13.5} strokeWidth={1.7} />
              </button>
            </Tip>
            <Tip label="同步 Homebrew 并重检全部 CLI">
              <button className="ibtn" disabled={cliChecking || cliRunning} onClick={() => checkClis(true)}>
                <Package size={13.5} strokeWidth={1.7} />
              </button>
            </Tip>
            <Tip label="快速检查 CLI 版本">
              <button className="ibtn" disabled={cliChecking || cliRunning} onClick={() => checkClis(false)}>
                <RefreshCw size={13.5} strokeWidth={1.75} className={cliChecking ? 'spin' : ''} />
              </button>
            </Tip>
          </div>
        </header>

        {/* 32px Hairline Radix Tabs */}
        <Tabs.Root className="tabs-root" value={tab} onValueChange={handleTabChange}>
          <Tabs.List className="tabs-list">
            <Tabs.Trigger className="tab-trigger" value="cli">
              <Wrench size={12} strokeWidth={1.7} />
              <span>CLI</span>
              {outdatedItems.length > 0 && <span className="tab-badge warn">{outdatedItems.length}</span>}
            </Tabs.Trigger>
            <Tabs.Trigger className="tab-trigger" value="memory">
              <Brain size={12} strokeWidth={1.7} />
              <span>记忆</span>
              {pendingCandCount > 0 && <span className="tab-num">{pendingCandCount}</span>}
            </Tabs.Trigger>
            <Tabs.Trigger className="tab-trigger" value="blurt">
              <Mic size={12} strokeWidth={1.7} />
              <span>口喷</span>
              {(blurtData?.counts?.open || 0) > 0 && <span className="tab-num">{blurtData.counts.open}</span>}
            </Tabs.Trigger>
            <Tabs.Trigger className="tab-trigger" value="homelab">
              <Globe size={12} strokeWidth={1.7} />
              <span>分身</span>
            </Tabs.Trigger>
          </Tabs.List>

          {/* 1. CLI Tab */}
          <Tabs.Content className="tab-panel" value="cli">
            <div className="scroll-body">
              {/* Quiet 1-line Collapsible Local Model Bridge */}
              <Collapsible.Root open={bridgeOpen} onOpenChange={setBridgeOpen} className="bridge-strip">
                <div className="bridge-trigger-row">
                  <Collapsible.Trigger asChild>
                    <button className="bridge-toggle">
                      {bridgeOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                      <span className={`ws-dot ${bridge?.running ? 'working' : 'permission'}`} />
                      <span className="bridge-label">模型桥接</span>
                      <span className="mono meta-muted">:{bridge?.port || 8093}</span>
                      {bridge?.running && (
                        <span className="meta-muted">· {bridgeReadyCount}/{bridgeProviders.length} 就绪</span>
                      )}
                    </button>
                  </Collapsible.Trigger>
                  <div className="row-inline-actions">
                    <Tip label="重新检测 OAuth / 密钥状态">
                      <button className="ibtn sm" disabled={bridgeLoading} onClick={() => loadBridge(true)}>
                        <RefreshCw size={11.5} className={bridgeLoading ? 'spin' : ''} />
                      </button>
                    </Tip>
                    <Tip label="打开或初始化自定义 CLI 配置模板">
                      <button
                        className="ibtn sm"
                        onClick={async () => {
                          try {
                            const res = await rpc('bridge.initTemplate', {}, 10_000)
                            if (res?.ok) {
                              if (res.status) setBridge(res.status)
                              copyText(res.path, `已复制配置路径：${res.path}`)
                            } else {
                              toast(res?.error || '初始化配置模板失败', true)
                            }
                          } catch (err: any) {
                            toast(`初始化配置模板失败：${err?.message || err}`, true)
                          }
                        }}
                      >
                        <Link2 size={11.5} />
                      </button>
                    </Tip>
                  </div>
                </div>
                <Collapsible.Content className="bridge-detail">
                  <div className="bridge-providers">
                    {bridgeProviders.map((p) => {
                      const ready = Boolean(p.auth?.ready)
                      const auto = p.autoOk && p.auth?.status === 'expired_auto_refresh'
                      return (
                        <span key={p.label} className={`status-chip ${ready ? 'ok' : auto ? '' : 'warn'}`}>
                          {p.label} {ready ? '就绪' : auto ? '自动续期' : '待配'}
                        </span>
                      )
                    })}
                  </div>
                </Collapsible.Content>
              </Collapsible.Root>

              {/* Compact CLI Action & Filter Row */}
              <div className="toolbar-row">
                <label className="inline-switch">
                  <Switch.Root className="rx-switch sm" checked={skipBusy} onCheckedChange={setSkipBusy}>
                    <Switch.Thumb className="rx-switch-thumb" />
                  </Switch.Root>
                  <span>跳过运行中</span>
                </label>

                <div className="row-inline-actions">
                  <Popover.Root open={cliFilterOpen} onOpenChange={setCliFilterOpen}>
                    <Tip label={`渠道筛选：${filterLabels[cliFilter]}`}>
                      <Popover.Trigger asChild>
                        <button className={`ibtn sm${cliFilter !== 'all' ? ' is-accent' : ''}`}>
                          <SlidersHorizontal size={12.5} />
                        </button>
                      </Popover.Trigger>
                    </Tip>
                    <Popover.Portal>
                      <Popover.Content className="rx-popover sm" align="end" sideOffset={4}>
                        <div className="pop-section-label">渠道筛选</div>
                        {(['all', 'outdated', 'brew', 'npm', 'native'] as const).map((k) => (
                          <button
                            key={k}
                            className={`pop-item${cliFilter === k ? ' is-selected' : ''}`}
                            onClick={() => { setCliFilter(k); setCliFilterOpen(false) }}
                          >
                            <span className="truncate">{filterLabels[k]}</span>
                            {cliFilter === k && <Check size={12} />}
                          </button>
                        ))}
                      </Popover.Content>
                    </Popover.Portal>
                  </Popover.Root>

                  <Tip label={showLogs ? '隐藏升级日志' : `查看升级日志 (${cliLogs.length})`}>
                    <button
                      className={`ibtn sm${showLogs ? ' is-accent' : ''}`}
                      onClick={() => setShowLogs((v) => !v)}
                    >
                      <Terminal size={12.5} />
                    </button>
                  </Tip>

                  {cliRunning ? (
                    <button
                      className="btn-compact danger"
                      onClick={async () => {
                        try {
                          await rpc('cli.cancel', {}, 5000)
                          toast('已取消 CLI 升级')
                        } catch (err: any) {
                          toast(`取消失败：${err?.message || err}`, true)
                        }
                      }}
                    >
                      <X size={11.5} /> 取消
                    </button>
                  ) : outdatedItems.length > 0 ? (
                    <button className="btn-compact primary" onClick={() => triggerUpgrade()}>
                      <ArrowUpCircle size={12} /> 升级 ({outdatedItems.length})
                    </button>
                  ) : null}
                </div>
              </div>

              {/* Progress bar only when running */}
              {cliRunning && (
                <div className="progress-wrap">
                  <div className="quota-bar">
                    <div
                      className="quota-fill ok"
                      style={{ width: `${cliTotalRun > 0 ? Math.round((cliDoneCount / cliTotalRun) * 100) : 10}%` }}
                    />
                  </div>
                </div>
              )}

              {/* Collapsible Log Console */}
              {showLogs && (
                <div className="log-drawer">
                  <div className="sec-head">
                    <span className="sec-title">实时日志 ({cliLogs.length})</span>
                    <div className="row-inline-actions">
                      <button
                        className="ibtn sm"
                        title="复制日志"
                        onClick={() => copyText(cliLogs.map(formatLogEntry).join('\n'), '已复制日志')}
                      >
                        <Copy size={11} />
                      </button>
                      <button
                        className="ibtn sm"
                        title="清空日志"
                        onClick={async () => {
                          try {
                            await rpc('cli.clearLogs', {}, 5000)
                            setCliLogs([])
                          } catch (err: any) {
                            toast(`清空日志失败：${err?.message || err}`, true)
                          }
                        }}
                      >
                        <Trash2 size={11} />
                      </button>
                    </div>
                  </div>
                  <pre className="log-box mono">
                    {cliLogs.length === 0
                      ? '暂无日志'
                      : cliLogs.slice(-30).map((l, i) => (
                          <div key={i} className={l?.stream === 'stderr' ? 'err-txt' : ''}>
                            {formatLogEntry(l)}
                          </div>
                        ))}
                  </pre>
                </div>
              )}

              {/* Borderless CLI Rows */}
              <div className="flat-list">
                {filteredClis.length === 0 ? (
                  <div className="empty-inline">{cliChecking ? '正在扫描本机 CLI…' : '当前筛选无匹配 CLI'}</div>
                ) : (
                  [...filteredClis]
                    .sort((a, b) => Number(Boolean(b.outdated)) - Number(Boolean(a.outdated)))
                    .map((item) => {
                      const runInfo = runMap.get(item.id)
                      const verLabel = item.outdated && item.latestVersion
                        ? `${item.installedVersion} → ${item.latestVersion}`
                        : item.installedVersion
                      return (
                        <div key={item.id} className={`cli-row${item.outdated ? ' is-outdated' : ''}`}>
                          <div className="cli-left">
                            <span className="cli-name" title={item.label}>{item.label}</span>
                            <span className="mono ch-tag">{CHANNEL_LABEL[item.channel] || item.channel}</span>
                            {item.busy && (
                              <span
                                className="busy-dot"
                                title={item.busyDetail ? `活跃 PID ${item.busyDetail.pid}` : '运行中'}
                              />
                            )}
                            {runInfo?.status === 'done' && !item.outdated && (
                              <span className="status-chip ok" title={runInfo.detail || '升级完成'}>已升</span>
                            )}
                            {(runInfo?.status === 'warn' || (runInfo?.status === 'done' && item.outdated)) && (
                              <span className="status-chip warn" title={runInfo.detail || '升级后仍检测到新版'}>未变</span>
                            )}
                            {runInfo?.status === 'failed' && (
                              <span className="status-chip err" title={runInfo.detail || '升级失败'}>失败</span>
                            )}
                            {runInfo?.status === 'skipped' && (
                              <span className="status-chip" title={runInfo.detail || '已跳过'}>跳过</span>
                            )}
                            {runInfo?.status === 'running' && (
                              <span className="status-chip warn" title={runInfo.detail || '升级中'}>升级中</span>
                            )}
                          </div>
                          <div className="cli-right">
                            <span className="mono cli-ver" title={verLabel}>{verLabel}</span>
                            <button
                              className={item.outdated ? 'btn-compact primary' : 'ibtn sm row-hover-only'}
                              disabled={cliRunning}
                              title={item.displayCmd}
                              onClick={() => triggerUpgrade({ ids: [item.id], forceBusy: true })}
                            >
                              {item.outdated ? '升级' : <RefreshCw size={11.5} />}
                            </button>
                          </div>
                        </div>
                      )
                    })
                )}
              </div>
            </div>
          </Tabs.Content>

          {/* 2. Memory Tab */}
          <Tabs.Content className="tab-panel" value="memory">
            <div className="scroll-body">
              <div className="hub-banner" onClick={() => openMemoryHub()}>
                <div className="hub-banner-left">
                  <div className="row-label">
                    记忆全景大屏
                    {overview?.memfwVersion && <span className="mono meta-chip">{overview.memfwVersion}</span>}
                  </div>
                  <div className="row-desc">
                    {overview?.privacyAudit?.supported
                      ? overview.privacyAudit.affectedCount === 0
                        ? '0.8.3 隐私审计 0 影响 · 项目归因 / 知识地图 / 快审'
                        : `隐私待核 ${overview.privacyAudit.affectedCount} · 点此打开大屏`
                      : '打开全屏项目归因、知识地图与候选快审'}
                  </div>
                </div>
                <ExternalLink size={14} className="muted-ic" />
              </div>

              <div className="sub-pills">
                <button
                  className={`sub-pill${memTab === 'candidates' ? ' is-active' : ''}`}
                  onClick={() => { setMemTab('candidates'); loadCandidates() }}
                >
                  快审 ({pendingCandCount})
                </button>
                <button
                  className={`sub-pill${memTab === 'search' ? ' is-active' : ''}`}
                  onClick={() => setMemTab('search')}
                >
                  双源检索
                </button>
                <button
                  className={`sub-pill${memTab === 'sessions' ? ' is-active' : ''}`}
                  onClick={() => { setMemTab('sessions'); loadSessions() }}
                >
                  最近会话
                </button>
              </div>

              {memTab === 'candidates' && (
                <>
                  <div className="search-box">
                    <Search size={12.5} className="muted-ic" />
                    <input
                      className="search-field"
                      placeholder="筛选待审候选…"
                      value={candQuery}
                      onChange={(e) => setCandQuery(e.target.value)}
                    />
                    <button className="ibtn xs" onClick={loadCandidates} title="刷新候选">
                      <RefreshCw size={11} className={candLoading ? 'spin' : ''} />
                    </button>
                  </div>
                  {candLoading ? (
                    <div className="empty-inline">读取权威库待审候选…</div>
                  ) : filteredCands.length === 0 ? (
                    <div className="empty-inline">{candData?.error || '暂无待审候选'}</div>
                  ) : (
                    <>
                      {(() => {
                        const visible = filteredCands.slice(0, 30)
                        const visibleIds = visible.map((c: any) => c.id)
                        const selectedCount = visibleIds.filter((id: string) => selectedCandIds.includes(id)).length
                        const allChecked = visibleIds.length > 0 && selectedCount === visibleIds.length
                        return (
                          <>
                            <div className="cand-batch-strip">
                              <label className="cand-batch-toggle">
                                <input
                                  type="checkbox"
                                  checked={allChecked}
                                  disabled={candBatchDeciding}
                                  onChange={() => {
                                    if (allChecked) {
                                      setSelectedCandIds((prev) => prev.filter((id) => !visibleIds.includes(id)))
                                    } else {
                                      setSelectedCandIds((prev) => Array.from(new Set([...prev, ...visibleIds])))
                                    }
                                  }}
                                />
                                <span>{selectedCount > 0 ? `已选 ${selectedCount}` : '全选'}</span>
                              </label>
                              <div className="cand-batch-actions">
                                <button
                                  type="button"
                                  className="btn-link danger"
                                  disabled={candBatchDeciding || selectedCount === 0}
                                  onClick={() => submitCandidateBatchDecision('reject')}
                                >
                                  批量拒绝
                                </button>
                                <button
                                  type="button"
                                  className="btn-link accent"
                                  disabled={candBatchDeciding || selectedCount === 0}
                                  onClick={() => submitCandidateBatchDecision('approve')}
                                >
                                  {candBatchDeciding ? '提交中…' : `批量同意 (${selectedCount})`}
                                </button>
                              </div>
                            </div>
                            <div className="flat-list">
                              {visible.map((c: any) => {
                                const checked = selectedCandIds.includes(c.id)
                                return (
                                  <div key={c.id} className={`flat-row cand-check-row${checked ? ' is-checked' : ''}`}>
                                    <input
                                      type="checkbox"
                                      className="cand-row-cb"
                                      checked={checked}
                                      disabled={candBatchDeciding}
                                      onChange={(e) => {
                                        if (e.target.checked) {
                                          setSelectedCandIds((prev) => (prev.includes(c.id) ? prev : [...prev, c.id]))
                                        } else {
                                          setSelectedCandIds((prev) => prev.filter((id) => id !== c.id))
                                        }
                                      }}
                                    />
                                    <button type="button" className="cand-row-main" onClick={() => openCandidateDetail(c)}>
                                      <div className="flat-row-top">
                                        <span className="flat-row-title">{c.title}</span>
                                        {c.tombstoned && <span className="status-chip warn">墓碑</span>}
                                        <span className="mono ch-tag">{c.source}</span>
                                      </div>
                                      <div className="flat-row-meta mono">
                                        {[c.type || 'candidate', fmtDate(c.created)].filter(Boolean).join(' · ')}
                                      </div>
                                    </button>
                                  </div>
                                )
                              })}
                            </div>
                          </>
                        )
                      })()}
                    </>
                  )}
                </>
              )}

              {memTab === 'search' && (
                <>
                  <form className="search-box" onSubmit={runSearch}>
                    <Search size={12.5} className="muted-ic" />
                    <input
                      className="search-field"
                      placeholder="检索 memfw + Orca（回车）…"
                      value={searchQ}
                      onChange={(e) => setSearchQ(e.target.value)}
                    />
                  </form>
                  {searching ? (
                    <div className="empty-inline">正在检索并脱敏…</div>
                  ) : searchRes ? (
                    (() => {
                      const allHits = [
                        ...(searchRes.memoryHits || []),
                        ...(searchRes.convHits || []),
                        ...(searchRes.orcaHits || [])
                      ]
                      if (allHits.length === 0) {
                        return <div className="empty-inline">未找到匹配结果，可尝试更短的关键词</div>
                      }
                      return (
                        <div className="flat-list">
                          {allHits.slice(0, 20).map((h: any, idx: number) => (
                            <div key={idx} className="flat-row static">
                              <div className="flat-row-top">
                                <span className="flat-row-title">{h.title || h.project || h.session_id || '命中'}</span>
                                <span className="mono ch-tag">{h.source || h.app || 'memfw'}</span>
                              </div>
                              <div className="flat-row-sub">{h.snippet || h.summary || h.text || ''}</div>
                            </div>
                          ))}
                        </div>
                      )
                    })()
                  ) : (
                    <div className="empty-inline">输入关键词回车即可双源检索</div>
                  )}
                </>
              )}

              {memTab === 'sessions' && (
                loadingSessions ? (
                  <div className="empty-inline">读取跨 App 会话…</div>
                ) : sessions.length === 0 ? (
                  <div className="empty-inline">暂无最近会话</div>
                ) : (
                  <div className="flat-list">
                    {sessions.map((s: any) => (
                      <div key={s.session_id || s.id} className="flat-row static">
                        <div className="flat-row-top">
                          <span className="flat-row-title">{s.project || s.title || s.session_id}</span>
                          <div className="row-inline-actions">
                            <button
                              className="ibtn sm"
                              title="复制交接包"
                              onClick={async () => {
                                try {
                                  const res = await rpc('memory.handoff', { sessionId: s.session_id || s.id }, 15_000)
                                  if (res?.markdown || res?.text) copyText(res.markdown || res.text, '已复制脱敏交接包')
                                  else toast(res?.error || '未获取到交接包内容', true)
                                } catch (err: any) {
                                  toast(`复制交接包失败：${err?.message || err}`, true)
                                }
                              }}
                            >
                              <Copy size={11.5} />
                            </button>
                          </div>
                        </div>
                        <div className="flat-row-meta mono">
                          {[s.app, s.turns ? `${s.turns} 轮` : '', fmtDate(s.updated_at)].filter(Boolean).join(' · ')}
                        </div>
                      </div>
                    ))}
                  </div>
                )
              )}
            </div>
          </Tabs.Content>

          {/* 3. Blurt Tab */}
          <Tabs.Content className="tab-panel" value="blurt">
            <div className="scroll-body">
              <div className="toolbar-row">
                <div className="sub-pills">
                  {(['open', 'to_verify', 'all'] as const).map((st) => (
                    <button
                      key={st}
                      className={`sub-pill${blurtState === st ? ' is-active' : ''}`}
                      onClick={() => { setBlurtState(st); loadBlurt(st) }}
                    >
                      {st === 'open' ? `未结单 (${blurtData?.counts?.open || 0})` : st === 'to_verify' ? `待验收 (${blurtData?.counts?.to_verify || 0})` : '全部'}
                    </button>
                  ))}
                </div>
                <div className="row-inline-actions">
                  <Tip label="开始录屏口喷 (⌥R)">
                    <button
                      className="btn-compact primary"
                      onClick={async () => {
                        try {
                          await rpc('blurt.launch', { action: 'record' }, 8000)
                        } catch (err: any) {
                          toast(`启动 Blurt 录屏失败：${err?.message || err}`, true)
                        }
                      }}
                    >
                      <Mic size={11.5} /> 录屏
                    </button>
                  </Tip>
                  <Tip label="打开 Blurt 应用">
                    <button
                      className="ibtn sm"
                      onClick={async () => {
                        try {
                          await rpc('blurt.launch', { action: 'app' }, 8000)
                        } catch (err: any) {
                          toast(`打开 Blurt 应用失败：${err?.message || err}`, true)
                        }
                      }}
                    >
                      <ExternalLink size={12} />
                    </button>
                  </Tip>
                </div>
              </div>

              {blurtLoading ? (
                <div className="empty-inline">读取 Blurt 待办…</div>
              ) : (blurtData?.items || []).length === 0 ? (
                <div className="empty-inline">当前筛选下没有口喷待办</div>
              ) : (
                <div className="flat-list">
                  {(blurtData?.items || []).map((it: any) => (
                    <div key={it.uid || it.id} className="flat-row static">
                      <div className="flat-row-top">
                        <span className="flat-row-title">{it.title || it.summary || it.text || it.uid}</span>
                        <div className="row-inline-actions">
                          <Tip label="复制提示词">
                            <button className="ibtn sm" onClick={() => copyText(it.agentPrompt || it.text || '', '已复制')}>
                              <Copy size={11.5} />
                            </button>
                          </Tip>
                          <Tip label="派给 Super-Agent 处理">
                            <button
                              className="ibtn sm"
                              disabled={blurtDispatching === (it.uid || it.id)}
                              onClick={async () => {
                                setBlurtDispatching(it.uid || it.id)
                                try {
                                  const res = await rpc('blurt.dispatchConductor', { item: it }, 20_000)
                                  toast(res?.ok ? '已派发给 Super-Agent' : (res?.error || '派发失败'), !res?.ok)
                                } finally {
                                  setBlurtDispatching(null)
                                }
                              }}
                            >
                              <Send size={11.5} />
                            </button>
                          </Tip>
                        </div>
                      </div>
                      <div className="flat-row-meta mono">
                        {[it.projectName || it.projectId, it.state, fmtDate(it.createdAt)].filter(Boolean).join(' · ')}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </Tabs.Content>

          {/* 4. Homelab / Ego-lite Browser Fleet Tab */}
          <Tabs.Content className="tab-panel" value="homelab">
            <div className="scroll-body">
              <div className="toolbar-row">
                <span className="sec-title">
                  Ego-lite 浏览器分身
                  {homelab?.hosts ? ` (${homelab.hosts.filter((h: any) => h.ok && !h.locked).length}/${homelab.hosts.length})` : ''}
                </span>
                <button className="btn-link" disabled={homelabLoading} onClick={() => loadHomelab(true)}>
                  <RefreshCw size={11.5} className={homelabLoading ? 'spin' : ''} />
                  {homelabLoading ? '探测中…' : '刷新'}
                </button>
              </div>

              {(homelab?.hosts || []).length === 0 ? (
                <div className="empty-inline">{homelabLoading ? '正在探测浏览器节点…' : '点击右上角刷新探测节点状态'}</div>
              ) : (
                <div className="flat-list">
                  {(homelab?.hosts || []).map((h: any) => {
                    const chk = egoChecks[h.name]
                    const locked = h.locked || chk?.locked
                    const healthy = !locked && h.ok
                    return (
                      <div key={h.name} className="flat-row static">
                        <div className="flat-row-top">
                          <span className={`ws-dot ${healthy ? 'working' : 'permission'}`} />
                          <span className="flat-row-title mono">{h.name}</span>
                          <span className="mono ch-tag">{h.os}</span>
                          <span className={`status-chip ${healthy ? 'ok' : 'warn'}`}>
                            {locked ? '锁屏' : healthy ? '就绪' : '待检'}
                          </span>
                        </div>
                        <div className="flat-row-meta">
                          Ego {h.ego || '—'} · {h.crossdeskLabel || `CD ${h.crossdesk || '—'}`}
                        </div>
                        <div className="node-actions">
                          <button
                            className="btn-link"
                            disabled={Boolean(checkingNode)}
                            onClick={async () => {
                              setCheckingNode(h.name)
                              try {
                                const res = await rpc('homelab.checkEgo', { node: h.name }, 25_000)
                                setEgoChecks((p) => ({ ...p, [h.name]: res }))
                                toast(res?.ok ? `${h.name} Ego 验证通过` : `${h.name} 异常`, !res?.ok)
                              } finally {
                                setCheckingNode(null)
                              }
                            }}
                          >
                            <Play size={10.5} /> {checkingNode === h.name ? '验证中…' : '验证 Ego'}
                          </button>
                          <button
                            className="btn-link"
                            onClick={() => copyText(`~/bin/fleet-ego run ${h.name} -e "console.log(await page.title())"`, `已复制 ${h.name} 命令`)}
                          >
                            <Copy size={10.5} /> 复制命令
                          </button>
                          {locked && h.crossdeskId && (
                            <button
                              className="btn-link accent"
                              disabled={Boolean(unlockingNode)}
                              onClick={async () => {
                                setUnlockingNode(h.name)
                                try {
                                  const res = await rpc('homelab.dispatch', {
                                    prompt: `使用 crossdesk MCP 连接 ${h.name}（${h.crossdeskId}），截屏确认并解锁，验证 ~/bin/fleet-ego check ${h.name} 通过后立刻 crossdesk_disconnect。`
                                  }, 25_000)
                                  toast(res?.ok === false ? (res?.error || `派发 ${h.name} 解锁失败`) : `已派发 ${h.name} 解锁`, res?.ok === false)
                                } catch (err: any) {
                                  toast(`派发 ${h.name} 解锁失败：${err?.message || err}`, true)
                                } finally {
                                  setUnlockingNode(null)
                                }
                              }}
                            >
                              <Unlock size={10.5} /> {unlockingNode === h.name ? '派发中…' : '解锁'}
                            </button>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </Tabs.Content>
        </Tabs.Root>

        {/* Candidate Detail & 0.8.3 Tombstone-Aware Review Radix Dialog */}
        <Dialog.Root open={Boolean(activeCand)} onOpenChange={(v) => { if (!v) setActiveCand(null) }}>
          <Dialog.Portal>
            <Dialog.Overlay className="rx-overlay" />
            <Dialog.Content className="rx-dialog wide">
              <div className="rx-dialog-head">
                <div style={{ minWidth: 0 }}>
                  <Dialog.Title className="rx-dialog-title truncate">{activeCand?.title}</Dialog.Title>
                  <Dialog.Description className="rx-dialog-desc mono">
                    {activeCand?.source} · {activeCand?.type || 'candidate'}
                  </Dialog.Description>
                </div>
                <Dialog.Close asChild>
                  <button className="ibtn"><X size={14} /></button>
                </Dialog.Close>
              </div>
              {(activeCand?.tombstoned || candBody?.tombstoned) && (
                <div className="tomb-banner">
                  <AlertTriangle size={13} />
                  <span>memfw 0.8.3 检测到正文命中已删除记忆墓碑；如需恢复请显式覆盖。</span>
                </div>
              )}
              <pre className="cand-body">
                {candBodyLoading ? '正在经 memfw 脱敏读取正文…' : (candBody?.body || candBody?.error || '(空)')}
              </pre>
              <input
                className="rx-input"
                placeholder="可选：填写审阅理由…"
                value={candReason}
                onChange={(e) => setCandReason(e.target.value)}
              />
              <div className="rx-dialog-foot">
                <button className="btn danger-ghost" disabled={candDeciding} onClick={() => submitCandidateDecision('reject')}>
                  拒绝
                </button>
                <button
                  className="btn primary"
                  disabled={candDeciding}
                  onClick={() => submitCandidateDecision('approve', Boolean(activeCand?.tombstoned || candBody?.tombstoned))}
                >
                  <ShieldCheck size={13} />
                  {candDeciding ? '提交中…' : (activeCand?.tombstoned || candBody?.tombstoned) ? '覆盖墓碑并通过' : '通过入库'}
                </button>
              </div>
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
