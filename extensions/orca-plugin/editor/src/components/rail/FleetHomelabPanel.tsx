import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { BrainCircuit, ChevronDown, ChevronRight, Cpu, Database, Layers, RefreshCw } from 'lucide-react'
import { supervisorApi } from '../../lib/supervisorApi'
import {
  FleetHostItem,
  HomelabNasService,
  HomelabOverviewSnapshot,
  LanceDbHealthSnapshot,
  MemoryLifecycleProcessResponse,
  MemoryLifecycleStatusResponse,
  PluginKernelBundleStatus,
  PluginKernelStatusSnapshot,
  PowerModeSnapshot,
  SupervisorSnapshot,
  TaskQueueSnapshot
} from '../../lib/types'
import { VectorPipelineCard } from './VectorPipelineCard'
import { IncidentWatchdogCard } from './IncidentWatchdogCard'

export interface FleetHomelabPanelProps {
  snap: SupervisorSnapshot
  probing: boolean
  onProbe: () => void
  onToast?: (msg: string) => void
}

const toNum = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

const pickCount = (v: unknown): number => {
  if (Array.isArray(v)) return v.length
  const n = toNum(v)
  return n !== null ? Math.max(0, Math.round(n)) : 0
}

function formatMemPair(used: number | null | undefined, total: number | null | undefined): string | null {
  const u = toNum(used)
  const t = toNum(total)
  if (t === null || t <= 0) return null
  const fmt = (n: number) => n.toFixed(n >= 10 ? 0 : 1)
  return u === null ? `${fmt(t)}G` : `${fmt(u)}/${fmt(t)}G`
}

function formatVersion(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null
  const s = String(raw).trim()
  if (!s) return null
  return s.startsWith('v') ? s : `v${s}`
}

function pickOverviewKpis(overview: HomelabOverviewSnapshot | null | undefined, fleetAlertCount?: number | null) {
  if (!overview) {
    return { wanLatencyMs: null, wanMbps: null, alerts: toNum(fleetAlertCount), tsPeers: null }
  }
  const nested = (overview as any).overview || {}
  const gw = overview.n100 || (overview as any).gateway || nested.n100 || {}
  const wanLatencyMs = toNum(
    gw.wanLatencyMs ?? gw.latencyMs ?? overview.wanLatencyMs ?? nested.wanLatencyMs ?? (overview as any).wan?.latencyMs
  )
  const wanMbps = toNum(
    gw.wanMbps ??
      gw.throughputMbps ??
      gw.wanDownMbps ??
      gw.downMbps ??
      overview.wanMbps ??
      overview.wanDownMbps ??
      nested.wanMbps ??
      (overview as any).wan?.downMbps
  )
  const alertsRaw =
    overview.alertCount ??
    overview.alertsCount ??
    (Array.isArray(overview.alerts) ? overview.alerts.length : undefined) ??
    fleetAlertCount
  const tsPeers = toNum(
    overview.tsPeers ??
      overview.tailscalePeers ??
      overview.peersOnline ??
      nested.tsPeers ??
      (overview as any).tailscale?.onlinePeers ??
      (overview as any).tailscale?.peers
  )
  return { wanLatencyMs, wanMbps, alerts: toNum(alertsRaw), tsPeers }
}

function extractPowerModePill(pm: PowerModeSnapshot | null | undefined) {
  if (!pm || typeof pm !== 'object') return null
  const modeRaw = pm.mode ?? pm.currentMode ?? (pm as any).current_mode ?? (pm as any).state ?? ''
  const mode = String(modeRaw || '').trim().toLowerCase()
  const watts = toNum(
    pm.watts ?? pm.powerWatts ?? pm.totalWatts ?? (pm as any).power_watts ?? (pm as any).total_watts ?? (pm as any).current_watts
  )
  const elasticNodes = Array.isArray(pm.elastic?.nodes) ? pm.elastic.nodes : null
  const elasticOnline = toNum(
    pm.elasticOnline ??
      (pm as any).elastic_online ??
      pm.elastic?.online ??
      (pm as any).online_count ??
      (elasticNodes ? elasticNodes.filter((n: any) => n?.online === true).length : null)
  )
  const elasticTotal = toNum(
    pm.elasticTotal ??
      (pm as any).elastic_total ??
      pm.elastic?.total ??
      (pm as any).total_count ??
      (elasticNodes ? elasticNodes.length : null)
  )
  if (!mode && watts === null && elasticOnline === null) return null
  const tone = mode === 'full' ? 'tone-ok' : mode === 'low-power' || mode === 'low_power' ? 'tone-warn' : 'tone-neutral'
  const parts: string[] = []
  if (mode) parts.push(mode === 'low_power' ? 'low-power' : mode)
  if (watts !== null) parts.push(`${watts.toFixed(1)}W`)
  if (elasticOnline !== null && elasticTotal !== null && elasticTotal > 0) {
    parts.push(`${Math.round(elasticOnline)}/${Math.round(elasticTotal)}`)
  } else if (elasticOnline !== null) {
    parts.push(`${Math.round(elasticOnline)} online`)
  }
  return { tone, text: parts.join(' · ') }
}

function normalizeNasServiceRow(svc: HomelabNasService, memStatus: MemoryLifecycleStatusResponse | null) {
  const host = String(svc.host || '').trim()
  const name = String(svc.name || '').trim() || 'service'
  const label = host ? `${host} · ${name}` : name
  const isLance = /lancedb/i.test(`${name} ${svc.url || ''}`)
  const lanceHealth: LanceDbHealthSnapshot | null = isLance ? memStatus?.lancedb || memStatus?.lanceDb || null : null
  const online = svc.ok === true
  if (!online) {
    return {
      key: `${label}:${svc.url || ''}`,
      label,
      online: false,
      detail: svc.ok === false ? '离线' : '未探测'
    }
  }
  const d = svc.details || {}
  const ver = formatVersion(
    d.lancedb_version ?? d.lanceDbVersion ?? d.version ?? (lanceHealth?.ok ? lanceHealth.lanceDbVersion || lanceHealth.version : null)
  )
  const chunks = toNum(
    d.chunks ??
      d.chunk_count ??
      d.points ??
      d.points_count ??
      (lanceHealth?.ok ? lanceHealth.chunks ?? lanceHealth.chunkCount : null)
  )
  const ms = toNum(svc.latencyMs)
  const parts = [ver, chunks !== null ? `${Math.round(chunks)}块` : null, ms !== null ? `${Math.round(ms)}ms` : null].filter(
    Boolean
  )
  return {
    key: `${label}:${svc.url || ''}`,
    label,
    online: true,
    detail: parts.length > 0 ? parts.join(' · ') : '在线'
  }
}

function summarizeTaskQueue(tq: TaskQueueSnapshot | null | undefined, blockedSet: Set<string>) {
  if (!tq || typeof tq !== 'object') return null
  const rawNodes = Array.isArray(tq.nodes) ? tq.nodes : []
  const allowedNodes = rawNodes.filter((n) => {
    const id = String(n?.id || n?.host || n?.name || '').trim().toLowerCase()
    return !id || !blockedSet.has(id)
  })
  const onlineNodes =
    toNum(tq.onlineNodes ?? (tq as any).online_nodes ?? (tq as any).online) ??
    (allowedNodes.length > 0 ? allowedNodes.filter((n) => n.online !== false && n.status !== 'offline').length : null)
  const idleNodes =
    toNum(tq.idleNodes ?? (tq as any).idle_nodes ?? (tq as any).idle) ??
    (allowedNodes.length > 0
      ? allowedNodes.filter((n) => n.online !== false && (n.idle === true || n.status === 'idle' || toNum(n.activeLeases) === 0)).length
      : null)
  const activeLeases =
    toNum(tq.activeLeases ?? (tq as any).active_leases ?? (Array.isArray(tq.leases) ? tq.leases.length : null)) ?? 0
  const queued =
    toNum(tq.queued ?? tq.queuedTasks ?? (tq as any).queued_tasks ?? (Array.isArray(tq.queue) ? tq.queue.length : null)) ?? 0

  let recommended: string | null = null
  const directRec = String(tq.recommendedNode ?? (tq as any).recommended_node ?? (tq as any).topIdleNode ?? '').trim()
  if (directRec && !blockedSet.has(directRec.toLowerCase())) {
    recommended = directRec
  } else if (allowedNodes.length > 0) {
    const candidates = allowedNodes
      .filter((n) => {
        const id = String(n?.id || n?.host || n?.name || '').trim().toLowerCase()
        if (!id || blockedSet.has(id)) return false
        return n.online !== false && n.status !== 'offline' && (n.idle === true || n.status === 'idle' || toNum(n.activeLeases) === 0)
      })
      .sort((a, b) => {
        const aFlash = Boolean(a.isFlash || a.storage === 'flash' || String(a.id || '').toLowerCase() === 'flash') ? 0 : 1
        const bFlash = Boolean(b.isFlash || b.storage === 'flash' || String(b.id || '').toLowerCase() === 'flash') ? 0 : 1
        if (aFlash !== bFlash) return aFlash - bFlash
        return (toNum(a.load1) ?? 999) - (toNum(b.load1) ?? 999)
      })
    const top = candidates[0]
    if (top) recommended = String(top.id || top.host || top.name || '').trim() || null
  }
  return { onlineNodes, idleNodes, activeLeases, queued, recommended }
}

function normalizeKernelBundles(ps: PluginKernelStatusSnapshot | null): {
  activeCount: number
  totalCount: number
  bundles: PluginKernelBundleStatus[]
} | null {
  if (!ps || ps.ok === false) return null
  let bundles: PluginKernelBundleStatus[] = []
  if (Array.isArray(ps.bundles) && ps.bundles.length > 0) {
    bundles = ps.bundles
  } else if (Array.isArray(ps.plugins) && ps.plugins.length > 0) {
    bundles = ps.plugins
  } else if (Array.isArray(ps.ordered) || Array.isArray(ps.disabled)) {
    const ordered = Array.isArray(ps.ordered) ? ps.ordered : []
    const disabled = Array.isArray(ps.disabled) ? ps.disabled : []
    const layersMap = ps.layers && !Array.isArray(ps.layers) ? ps.layers : {}
    bundles = [
      ...ordered.map((id) => ({
        id: String(id),
        state: 'active',
        enabled: true,
        sourceLayer: typeof layersMap[id] === 'string' ? layersMap[id] : layersMap[id]?.sourceLayer || 'shipped'
      })),
      ...disabled.map((id) => ({
        id: String(id),
        state: 'disabled',
        enabled: false,
        sourceLayer: typeof layersMap[id] === 'string' ? layersMap[id] : layersMap[id]?.sourceLayer || 'profile'
      }))
    ]
  }
  const activeComputed = bundles.filter((b) => (b.state || (b.enabled === false ? 'disabled' : 'active')) === 'active').length
  const totalCount = toNum(ps.totalCount) ?? bundles.length
  const activeCount = toNum(ps.activeCount) ?? activeComputed
  if (totalCount === 0 && bundles.length === 0) return null
  return { activeCount: Math.round(activeCount), totalCount: Math.round(totalCount), bundles }
}

export function FleetHomelabPanel({ snap, probing, onProbe, onToast }: FleetHomelabPanelProps) {
  const [overview, setOverview] = useState<HomelabOverviewSnapshot | null>(snap.fleet?.overview ?? null)
  const [memStatus, setMemStatus] = useState<MemoryLifecycleStatusResponse | null>(null)
  const [memOffline, setMemOffline] = useState(false)
  const [pluginStatus, setPluginStatus] = useState<PluginKernelStatusSnapshot | null>(null)
  const [showKernel, setShowKernel] = useState(false)
  const [dryRunLoading, setDryRunLoading] = useState(false)
  const [dryRunResult, setDryRunResult] = useState<MemoryLifecycleProcessResponse | null>(null)
  const [dryRunError, setDryRunError] = useState<string | null>(null)
  const [vecAction, setVecAction] = useState<string | null>(null)
  const [vecError, setVecError] = useState<string | null>(null)
  const [vecNote, setVecNote] = useState<string | null>(null)
  const [showAllHosts, setShowAllHosts] = useState(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (snap.fleet?.overview) setOverview(snap.fleet.overview)
  }, [snap.fleet?.overview])

  const loadAuxStatus = useCallback(async (force = false) => {
    const [ovRes, stRes, pkRes] = await Promise.allSettled([
      supervisorApi.getHomelabOverview(force ? { force: true } : {}),
      supervisorApi.getMemoryLifecycleStatus(),
      supervisorApi.getPluginKernelStatus()
    ])
    if (!mountedRef.current) return
    if (ovRes.status === 'fulfilled' && ovRes.value) {
      setOverview(ovRes.value.ok !== false ? ovRes.value : null)
    }
    if (stRes.status === 'fulfilled' && stRes.value && stRes.value.ok !== false) {
      setMemStatus(stRes.value)
      setMemOffline(false)
    } else {
      setMemOffline(true)
    }
    if (pkRes.status === 'fulfilled' && pkRes.value && pkRes.value.ok !== false) {
      setPluginStatus(pkRes.value)
    }
  }, [])

  useEffect(() => {
    void loadAuxStatus(false)
  }, [loadAuxStatus])

  const handleProbeClick = () => {
    onProbe()
    void loadAuxStatus(true)
  }

  const handleDryRun = async () => {
    if (dryRunLoading) return
    setDryRunLoading(true)
    setDryRunError(null)
    try {
      const res = await supervisorApi.processMemoryLifecycle({ dryRun: true })
      if (!mountedRef.current) return
      if (res && res.ok !== false) {
        setDryRunResult(res)
        onToast?.(`记忆干跑完成：处理 ${res.processed ?? 0} 条`)
      } else {
        setDryRunError(res?.error || '干跑暂不可用')
      }
    } catch (err: any) {
      if (mountedRef.current) setDryRunError(err?.message || '干跑 RPC 未就绪')
    } finally {
      if (mountedRef.current) setDryRunLoading(false)
    }
  }

  const handleVectorAction = async (
    key: string,
    label: string,
    pipeline: 'lancedb' | 'memfw' | 'tunnel_reconnect',
    scope?: 'all' | 'memory' | 'knowledge'
  ) => {
    if (vecAction) return
    setVecAction(key)
    setVecError(null)
    setVecNote(null)
    try {
      const res = await supervisorApi.runKnowledgeVectorWorkflow({ pipeline, ...(scope ? { scope } : {}) })
      if (!mountedRef.current) return
      if (res?.ok && res?.skipped) {
        const msg = `${label}：流水线已在运行，已安全跳过`
        setVecNote(msg)
        onToast?.(msg)
      } else if (res?.ok) {
        const msg = `${label}：已触发`
        setVecNote(msg)
        onToast?.(msg)
        void loadAuxStatus(true)
      } else {
        setVecError(res?.error || `${label}失败`)
      }
    } catch (err: any) {
      if (mountedRef.current) setVecError(err?.message || `${label} RPC 异常`)
    } finally {
      if (mountedRef.current) setVecAction(null)
    }
  }

  const blockedSet = useMemo(() => {
    const blocked = new Set((snap.fleet?.blockedHosts || []).map((id) => String(id).toLowerCase()))
    blocked.add('m2')
    return blocked
  }, [snap.fleet?.blockedHosts])

  const hosts = useMemo<FleetHostItem[]>(() => {
    return (snap.fleet?.hosts || []).filter((h) => !blockedSet.has(String(h.id || '').toLowerCase()))
  }, [blockedSet, snap.fleet?.hosts])

  const onlineCount = hosts.filter((h) => h.online === true).length
  const hasAnyOnline = onlineCount > 0 || hosts.some((h) => h.isLocal === true)
  const primaryHosts = hasAnyOnline ? hosts.filter((h) => h.online === true || h.isLocal === true) : hosts
  const secondaryHosts = hasAnyOnline ? hosts.filter((h) => h.online !== true && h.isLocal !== true) : []
  const visibleHosts = showAllHosts ? [...primaryHosts, ...secondaryHosts] : primaryHosts

  const rawSource = overview?.source || snap.fleet?.source || ''
  const sourceBadge =
    rawSource === 'homelab-os'
      ? { text: 'OS', tone: 'tone-ok' }
      : rawSource === 'local-cli'
        ? { text: 'SSH', tone: 'tone-accent' }
        : { text: '本地', tone: 'tone-neutral' }

  const nasServices = useMemo<HomelabNasService[]>(() => {
    const fromOv = Array.isArray(overview?.nasServices) ? overview!.nasServices! : []
    const fromFleet = Array.isArray(snap.fleet?.nasServices) ? snap.fleet!.nasServices! : []
    return fromOv.length > 0 ? fromOv : fromFleet
  }, [overview?.nasServices, snap.fleet?.nasServices])

  const nasRows = useMemo(
    () => nasServices.map((svc) => normalizeNasServiceRow(svc, memStatus)),
    [nasServices, memStatus]
  )
  const nasOnlineCount = nasRows.filter((s) => s.online).length
  const nasBadge =
    nasRows.length === 0
      ? { text: '待连接', tone: 'tone-neutral' }
      : nasOnlineCount === nasRows.length
        ? { text: '健康', tone: 'tone-ok' }
        : nasOnlineCount > 0
          ? { text: '部分在线', tone: 'tone-neutral' }
          : { text: '离线', tone: 'tone-neutral' }

  const kpis = pickOverviewKpis(overview, snap.fleet?.alertCount)
  const powerMode = overview?.powerMode ?? (overview as any)?.overview?.powerMode ?? null
  const powerPill = extractPowerModePill(powerMode)
  const hasKpis =
    kpis.wanLatencyMs !== null || kpis.wanMbps !== null || kpis.alerts !== null || kpis.tsPeers !== null || powerPill !== null

  const taskQueue = overview?.taskQueue ?? (overview as any)?.overview?.taskQueue ?? null
  const queueSummary = useMemo(() => summarizeTaskQueue(taskQueue, blockedSet), [taskQueue, blockedSet])

  const ks = overview?.knowledgeStack ?? (overview as any)?.overview?.knowledgeStack ?? null
  const semanticNode =
    (typeof ks?.vectorWorkflow?.nodeId === 'string' && ks.vectorWorkflow.nodeId.trim()) ||
    nasServices.find((s) => s.ok === true && /lancedb/i.test(`${s.name || ''} ${s.url || ''}`))?.host ||
    'LanceDB'

  const kernelSummary = useMemo(() => normalizeKernelBundles(pluginStatus), [pluginStatus])

  const queuePending = pickCount(
    memStatus?.queue?.pending ?? memStatus?.queue?.count ?? memStatus?.pendingCount ?? memStatus?.queueCount
  )
  const decayCounts = {
    keep: pickCount(memStatus?.decay?.counts?.keep ?? memStatus?.decay?.keep),
    demote: pickCount(memStatus?.decay?.counts?.demote ?? memStatus?.decay?.demote),
    archive: pickCount(memStatus?.decay?.counts?.archive ?? memStatus?.decay?.archive)
  }

  return (
    <div className="fd-rail-scroll">
      <div className="fd-rail-section-head">
        <div className="fd-row-gap" style={{ minWidth: 0 }}>
          <span className="fd-rail-section-title">Homelab OS ({onlineCount}/{hosts.length})</span>
          <span className={`fd-hl-src-pill ${sourceBadge.tone}`}>{sourceBadge.text}</span>
        </div>
        <button type="button" className="fd-btn-ghost fd-btn-xs" disabled={probing} onClick={handleProbeClick}>
          <RefreshCw size={11} className={probing ? 'fd-spin' : ''} />
          <span>{probing ? '探测中…' : '探测'}</span>
        </button>
      </div>

      {hasKpis && (
        <div className="fd-hl-kpi-strip">
          {powerPill && (
            <span className={`fd-hl-kpi mono tnum ${powerPill.tone}`}>
              <span>power</span>
              <strong>{powerPill.text}</strong>
            </span>
          )}
          {(kpis.wanLatencyMs !== null || kpis.wanMbps !== null) && (
            <span className="fd-hl-kpi mono tnum">
              <span>N100</span>
              <strong>
                {kpis.wanLatencyMs !== null ? `${Math.round(kpis.wanLatencyMs)}ms` : ''}
                {kpis.wanLatencyMs !== null && kpis.wanMbps !== null ? ' · ' : ''}
                {kpis.wanMbps !== null ? `${kpis.wanMbps.toFixed(kpis.wanMbps >= 100 ? 0 : 1)}Mbps` : ''}
              </strong>
            </span>
          )}
          {kpis.alerts !== null && (
            <span className={`fd-hl-kpi mono tnum ${kpis.alerts > 0 ? 'tone-warn' : 'tone-ok'}`}>
              <span>alerts</span>
              <strong>{kpis.alerts}</strong>
            </span>
          )}
          {kpis.tsPeers !== null && (
            <span className="fd-hl-kpi mono tnum">
              <span>TS peers</span>
              <strong>{kpis.tsPeers}</strong>
            </span>
          )}
        </div>
      )}

      {queueSummary && (
        <div className="fd-hl-card fd-hl-queue-card">
          <div className="fd-hl-card-head">
            <span className="fd-hl-card-title">
              <Cpu size={11} />
              <span>算力队列</span>
            </span>
            {queueSummary.recommended && (
              <span className="fd-hl-src-pill tone-ok mono" title={`推荐空闲节点: ${queueSummary.recommended}`}>
                推荐 {queueSummary.recommended}
              </span>
            )}
          </div>
          <div className="fd-hl-mem-grid">
            <div className="fd-hl-mem-cell">
              <span className="fd-subtle-meta">在线 / 空闲节点</span>
              <strong className="fd-hl-mem-val mono tnum">
                {queueSummary.onlineNodes ?? '—'} / {queueSummary.idleNodes ?? '—'}
              </strong>
            </div>
            <div className="fd-hl-mem-cell">
              <span className="fd-subtle-meta">租约 / 排队</span>
              <strong className="fd-hl-mem-val mono tnum">
                {queueSummary.activeLeases} / {queueSummary.queued}
              </strong>
            </div>
          </div>
        </div>
      )}

      <IncidentWatchdogCard onToast={onToast} />

      <div className="fd-hl-card">
        <div className="fd-hl-card-head">
          <span className="fd-hl-card-title">
            <Database size={11} />
            <span>NAS 与向量存储</span>
          </span>
          <span className={`fd-hl-src-pill ${nasBadge.tone}`}>{nasBadge.text}</span>
        </div>
        <div className="fd-hl-svc-list">
          {nasRows.length > 0 ? (
            nasRows.map((svc) => (
              <div key={svc.key} className="fd-hl-svc-row">
                <span className="fd-hl-svc-name">
                  <span className={`fd-live-dot ${svc.online ? 'tone-ok' : 'tone-neutral'}`} />
                  <span className="mono">{svc.label}</span>
                </span>
                <span className={`fd-hl-svc-meta mono tnum ${svc.online ? 'tone-ok' : 'tone-neutral'}`} title={svc.detail}>
                  {svc.detail}
                </span>
              </div>
            ))
          ) : (
            <div className="fd-hl-svc-row">
              <span className="fd-hl-svc-name fd-subtle-meta">暂无已注册 NAS 服务</span>
            </div>
          )}
        </div>
        {ks && (
          <VectorPipelineCard
            knowledgeStack={ks}
            vecAction={vecAction}
            vecError={vecError}
            vecNote={vecNote}
            onRunAction={handleVectorAction}
          />
        )}
      </div>

      <div className="fd-hl-card">
        <div className="fd-hl-card-head">
          <span className="fd-hl-card-title">
            <BrainCircuit size={11} />
            <span>异步记忆生命周期</span>
          </span>
          <button type="button" className="fd-btn-ghost fd-btn-xs" disabled={dryRunLoading} onClick={handleDryRun}>
            {dryRunLoading ? '整理中…' : '干跑整理'}
          </button>
        </div>
        <div className="fd-hl-mem-grid">
          <div className="fd-hl-mem-cell">
            <span className="fd-subtle-meta">待整理队列</span>
            <strong className="fd-hl-mem-val mono tnum">{memOffline && !memStatus ? '—' : `${queuePending} 条`}</strong>
          </div>
          <div className="fd-hl-mem-cell">
            <span className="fd-subtle-meta">保留 / 降权 / 归档</span>
            <strong className="fd-hl-mem-val mono tnum">
              {memOffline && !memStatus ? '—' : `${decayCounts.keep} / ${decayCounts.demote} / ${decayCounts.archive}`}
            </strong>
          </div>
        </div>
        {dryRunError && <div className="fd-hl-dryrun-box is-err">{dryRunError}</div>}
        {dryRunResult && (
          <div className="fd-hl-dryrun-box">
            <div className="fd-hl-dryrun-head">
              <span className="mono tnum">
                SKIP {dryRunResult.counts?.skip ?? 0} · MERGE {dryRunResult.counts?.merge ?? 0} · SUPERSEDE{' '}
                {dryRunResult.counts?.supersede ?? 0} · ADD {dryRunResult.counts?.add ?? 0}
              </span>
            </div>
            <span className="fd-subtle-meta">语义召回: {dryRunResult.semanticUsed ? semanticNode : '本地3-gram'}</span>
          </div>
        )}
      </div>

      <div className="fd-fleet-list">
        {visibleHosts.map((h) => {
          const load1 = toNum(h.load1)
          const memText = formatMemPair(h.memUsedGb, h.memTotalGb)
          const tempC = toNum(h.tempC)
          const tempTone = tempC === null ? '' : tempC >= 85 ? 'tone-danger' : tempC >= 75 ? 'tone-warn' : ''
          return (
            <div key={h.id} className={`fd-fleet-card${h.online === false ? ' is-offline' : ''}`}>
              <div className="fd-quota-head">
                <div className="fd-row-gap">
                  <span
                    className={`fd-live-dot ${h.online === true ? 'tone-ok' : h.online === false ? 'tone-danger' : 'tone-neutral'}`}
                  />
                  <span className="fd-quota-name">{h.id}</span>
                  {h.supportsEgo && <span className="fd-chip-meta tone-accent">Ego</span>}
                </div>
                <span className={`fd-subtle-meta mono tnum${h.online === false ? ' tone-danger' : ''}`}>
                  {h.isLocal ? '本机' : h.online === true ? `${h.ms ?? 0}ms` : h.online === false ? '离线' : '未测'}
                </span>
              </div>
              <div className="fd-fleet-sub">
                {h.label} · {h.os || 'host'}
                {h.group ? ` · ${h.group}` : ''}
              </div>
              {(load1 !== null || memText !== null || tempC !== null) && (
                <div className="fd-hl-host-metrics">
                  {load1 !== null && <span className="fd-hl-metric mono">load {load1.toFixed(2)}</span>}
                  {memText !== null && <span className="fd-hl-metric mono">{memText}</span>}
                  {tempC !== null && <span className={`fd-hl-metric mono ${tempTone}`}>{Math.round(tempC)}°C</span>}
                </div>
              )}
            </div>
          )
        })}
        {visibleHosts.length === 0 && (
          <div className="fd-fleet-card">
            <div className="fd-fleet-sub">暂无可用主机数据，点击「探测」刷新。</div>
          </div>
        )}
      </div>

      {secondaryHosts.length > 0 && (
        <button
          type="button"
          className="fd-btn-ghost fd-btn-xs fd-hl-toggle-btn"
          onClick={() => setShowAllHosts((prev) => !prev)}
        >
          {showAllHosts ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
          <span>{showAllHosts ? `收起其余/离线 (${secondaryHosts.length})` : `显示其余/离线 (${secondaryHosts.length})`}</span>
        </button>
      )}

      {kernelSummary && (
        <div className="fd-hl-card fd-hl-plugin-card">
          <button
            type="button"
            className="fd-hl-plugin-head"
            onClick={() => setShowKernel((prev) => !prev)}
            aria-expanded={showKernel}
          >
            <span className="fd-hl-card-title">
              {showKernel ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
              <Layers size={11} />
              <span>
                插件内核 ({kernelSummary.activeCount}/{kernelSummary.totalCount})
              </span>
            </span>
            {pluginStatus?.profile && (
              <span className="fd-hl-src-pill tone-neutral mono">{pluginStatus.profile}</span>
            )}
          </button>
          {showKernel && (
            <div className="fd-hl-svc-list">
              {kernelSummary.bundles.map((bundle) => {
                const state = String(bundle.state || (bundle.enabled === false ? 'disabled' : 'active')).toLowerCase()
                const dotTone = state === 'active' ? 'tone-ok' : state === 'failed' ? 'tone-danger' : 'tone-neutral'
                const layer = String(bundle.sourceLayer || 'shipped').toLowerCase()
                const layerTone = layer === 'patch' ? 'tone-warn' : layer === 'profile' ? 'tone-accent' : 'tone-neutral'
                return (
                  <div key={bundle.id} className="fd-hl-svc-row" title={bundle.error || `${bundle.id} (${state})`}>
                    <span className="fd-hl-svc-name">
                      <span className={`fd-live-dot ${dotTone}`} />
                      <span className="mono">{bundle.id}</span>
                    </span>
                    <span className={`fd-hl-src-pill ${layerTone}`}>{layer}</span>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
