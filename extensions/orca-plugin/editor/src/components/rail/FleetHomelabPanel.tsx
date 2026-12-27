import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { BrainCircuit, ChevronDown, ChevronRight, Database, RefreshCw } from 'lucide-react'
import { supervisorApi } from '../../lib/supervisorApi'
import {
  FleetHostItem,
  HomelabNasService,
  HomelabOverviewSnapshot,
  LanceDbHealthSnapshot,
  MemoryLifecycleProcessResponse,
  MemoryLifecycleStatusResponse,
  SupervisorSnapshot
} from '../../lib/types'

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

function pickOverviewKpis(overview: HomelabOverviewSnapshot | null | undefined, fleetAlertCount?: number | null) {
  if (!overview) {
    return { wanLatencyMs: null, wanMbps: null, alerts: toNum(fleetAlertCount), tsPeers: null }
  }
  const gw = overview.n100 || (overview as any).gateway || {}
  const wanLatencyMs = toNum(gw.wanLatencyMs ?? gw.latencyMs ?? overview.wanLatencyMs ?? (overview as any).wan?.latencyMs)
  const wanMbps = toNum(
    gw.wanMbps ?? gw.throughputMbps ?? gw.wanDownMbps ?? gw.downMbps ?? overview.wanMbps ?? overview.wanDownMbps ?? (overview as any).wan?.downMbps
  )
  const alertsRaw =
    overview.alertCount ?? overview.alertsCount ?? (Array.isArray(overview.alerts) ? overview.alerts.length : undefined) ?? fleetAlertCount
  const tsPeers = toNum(
    overview.tsPeers ?? overview.tailscalePeers ?? overview.peersOnline ?? (overview as any).tailscale?.onlinePeers ?? (overview as any).tailscale?.peers
  )
  return { wanLatencyMs, wanMbps, alerts: toNum(alertsRaw), tsPeers }
}

function extractLanceDbPill(memStatus: MemoryLifecycleStatusResponse | null, nasServices: HomelabNasService[]) {
  const health: LanceDbHealthSnapshot | null = memStatus?.lancedb || memStatus?.lanceDb || null
  const nasMatch = nasServices.find((s) => /lancedb/i.test(`${s.name || ''} ${s.url || ''}`) || s.host === 'ha500')
  const ok = Boolean(health?.ok === true || (health === null && nasMatch?.ok === true))
  if (!ok) {
    return { online: false, label: 'ha500 · LanceDB', detail: health?.error ? '未连接' : '离线' }
  }
  const d = nasMatch?.details || {}
  const verRaw = health?.lanceDbVersion || health?.version || d.lancedb_version || d.lanceDbVersion || d.version
  const ver = verRaw ? (String(verRaw).startsWith('v') ? String(verRaw) : `v${verRaw}`) : null
  const model = health?.embeddingModel || health?.model || d.embedding_model || d.embeddingModel || d.model || null
  const chunks = toNum(health?.chunks ?? health?.chunkCount ?? d.chunks ?? d.chunk_count)
  const parts = [ver, model, chunks !== null ? `chunks ${chunks}` : null].filter(Boolean)
  return { online: true, label: 'ha500 · LanceDB', detail: parts.length > 0 ? parts.join(' · ') : '在线' }
}

function extractMinioPill(nasServices: HomelabNasService[]) {
  const match = nasServices.find((s) => /minio/i.test(`${s.name || ''} ${s.url || ''}`) || s.host === 'gen8')
  if (!match || match.ok !== true) {
    return { online: false, label: 'gen8 · MinIO', detail: match?.ok === false ? '离线' : '未探测' }
  }
  const ms = toNum(match.latencyMs)
  return { online: true, label: 'gen8 · MinIO', detail: ms !== null ? `在线 · ${Math.round(ms)}ms` : '在线' }
}

export function FleetHomelabPanel({ snap, probing, onProbe, onToast }: FleetHomelabPanelProps) {
  const [overview, setOverview] = useState<HomelabOverviewSnapshot | null>(snap.fleet?.overview ?? null)
  const [memStatus, setMemStatus] = useState<MemoryLifecycleStatusResponse | null>(null)
  const [memOffline, setMemOffline] = useState(false)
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
    try {
      const ov = await supervisorApi.getHomelabOverview(force ? { force: true } : {})
      if (mountedRef.current && ov) {
        setOverview(ov.ok !== false ? ov : null)
      }
    } catch {
      // Fail-open quietly when HomeLab OS RPC is offline or not yet loaded.
    }
    try {
      const st = await supervisorApi.getMemoryLifecycleStatus()
      if (!mountedRef.current) return
      if (st && st.ok !== false) {
        setMemStatus(st)
        setMemOffline(false)
      } else {
        setMemOffline(true)
      }
    } catch {
      if (mountedRef.current) setMemOffline(true)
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

  const hosts = useMemo<FleetHostItem[]>(() => {
    const blocked = new Set((snap.fleet?.blockedHosts || []).map((id) => String(id).toLowerCase()))
    blocked.add('m2')
    return (snap.fleet?.hosts || []).filter((h) => !blocked.has(String(h.id || '').toLowerCase()))
  }, [snap.fleet?.blockedHosts, snap.fleet?.hosts])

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

  const kpis = pickOverviewKpis(overview, snap.fleet?.alertCount)
  const hasKpis = kpis.wanLatencyMs !== null || kpis.wanMbps !== null || kpis.alerts !== null || kpis.tsPeers !== null
  const lancePill = extractLanceDbPill(memStatus, nasServices)
  const minioPill = extractMinioPill(nasServices)
  const ks = overview?.knowledgeStack || null
  const vw = ks?.vectorWorkflow || null
  const vwSources = Array.isArray(vw?.sources) ? vw!.sources! : []
  const embedder = vw?.embedder || null
  const vwEmbedders =
    Array.isArray(vw?.embedders) && vw!.embedders!.length > 0 ? vw!.embedders! : embedder ? [embedder] : []
  const vwRunning = Boolean(vw?.running || vw?.status === 'running')
  const onlineEmbeddersCount = vwEmbedders.filter((e) => e.online !== false && e.tunnelActive !== false).length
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

      <div className="fd-hl-card">
        <div className="fd-hl-card-head">
          <span className="fd-hl-card-title">
            <Database size={11} />
            <span>NAS 与向量存储</span>
          </span>
          <span className={`fd-hl-src-pill ${lancePill.online && minioPill.online ? 'tone-ok' : 'tone-neutral'}`}>
            {lancePill.online && minioPill.online ? '健康' : lancePill.online || minioPill.online ? '部分在线' : '待连接'}
          </span>
        </div>
        <div className="fd-hl-svc-list">
          {[lancePill, minioPill].map((svc) => (
            <div key={svc.label} className="fd-hl-svc-row">
              <span className="fd-hl-svc-name">
                <span className={`fd-live-dot ${svc.online ? 'tone-ok' : 'tone-neutral'}`} />
                <span className="mono">{svc.label}</span>
              </span>
              <span className={`fd-hl-svc-meta mono tnum ${svc.online ? 'tone-ok' : 'tone-neutral'}`} title={svc.detail}>
                {svc.detail}
              </span>
            </div>
          ))}
        </div>
        {ks && (
          <div className="fd-hl-vec-card">
            <div className="fd-hl-card-head">
              <span className="fd-hl-card-title">
                <span>向量算力池</span>
              </span>
              <span
                className={`fd-hl-src-pill ${
                  onlineEmbeddersCount >= 2 ? 'tone-ok' : onlineEmbeddersCount === 1 ? 'tone-accent' : 'tone-danger'
                }`}
              >
                {vwRunning
                  ? '运行中'
                  : onlineEmbeddersCount >= 2
                    ? `并行 ${onlineEmbeddersCount}`
                    : onlineEmbeddersCount === 1
                      ? '单机'
                      : '离线'}
              </span>
            </div>
            {vwEmbedders.map((emb, idx) => {
              const isBurst = emb.role === 'burst'
              const isOnline = emb.online !== false && emb.tunnelActive !== false
              const tone = isOnline ? 'tone-ok' : isBurst ? 'tone-neutral' : 'tone-danger'
              const chunks = toNum(emb.chunksLastRun)
              const ms = toNum(emb.latencyMs)
              const meta = isOnline
                ? [ms !== null ? `${ms.toFixed(ms >= 10 ? 0 : 1)}ms` : '在线', chunks !== null ? `${chunks}块` : null]
                    .filter(Boolean)
                    .join(' · ')
                : isBurst
                  ? '待机'
                  : '断开'
              return (
                <div key={emb.id || `emb-${idx}`} className="fd-hl-svc-row">
                  <span className="fd-hl-svc-name" title={emb.label || emb.id || ''}>
                    <span className={`fd-live-dot ${tone}`} />
                    <span className="mono">{emb.label || emb.id || 'embedder'}</span>
                  </span>
                  <span className={`fd-hl-svc-meta mono tnum ${tone}`}>{meta}</span>
                </div>
              )
            })}
            {vwSources.map((src) => {
              const total = Math.max(0, Number(src.total) || 0)
              const indexed = Math.max(0, Number(src.indexed) || 0)
              const pct = total > 0 ? Math.min(100, Math.round((indexed / total) * 1000) / 10) : 0
              const label = src.domain === 'memory' ? '记忆库 (memfw)' : src.domain === 'knowledge' ? '知识库 (Obsidian)' : src.id
              return (
                <div key={src.id} className="fd-hl-vec-src">
                  <div className="fd-hl-vec-src-head">
                    <span>{label}</span>
                    <span className="mono tnum">
                      {indexed}/{total} ({pct}%)
                    </span>
                  </div>
                  <div className="fd-hl-vec-bar" aria-label={label}>
                    <div
                      className={`fd-hl-vec-fill${pct >= 99 ? ' is-ok' : vwRunning ? '' : ' is-warn'}`}
                      style={{ width: `${Math.max(pct > 0 ? 2 : 0, pct)}%` }}
                    />
                  </div>
                </div>
              )
            })}
            <div className="fd-hl-kpi-strip">
              {ks.lancedb && (
                <span className="fd-hl-kpi mono tnum">
                  <span>LanceDB</span>
                  <strong>{ks.lancedb.sources ?? 0}源 / {ks.lancedb.chunks ?? 0}块</strong>
                </span>
              )}
              {ks.qmd?.coveragePct != null && (
                <span className="fd-hl-kpi mono tnum">
                  <span>QMD</span>
                  <strong>{Number(ks.qmd.coveragePct).toFixed(1)}%</strong>
                </span>
              )}
              {ks.qdrant?.points != null && (
                <span className={`fd-hl-kpi mono tnum ${ks.qdrant.online ? 'tone-ok' : 'tone-neutral'}`}>
                  <span>Qdrant</span>
                  <strong>{ks.qdrant.points}</strong>
                </span>
              )}
            </div>
            <div className="fd-hl-vec-actions">
              <button
                type="button"
                className="fd-btn-ghost fd-btn-xs"
                disabled={Boolean(vecAction) || vwRunning}
                onClick={() => handleVectorAction('mem', '补嵌记忆', 'lancedb', 'memory')}
              >
                {vecAction === 'mem' ? '触发中…' : '补嵌记忆'}
              </button>
              <button
                type="button"
                className="fd-btn-ghost fd-btn-xs"
                disabled={Boolean(vecAction) || vwRunning}
                onClick={() => handleVectorAction('kn', '补嵌知识', 'lancedb', 'knowledge')}
              >
                {vecAction === 'kn' ? '触发中…' : '补嵌知识'}
              </button>
              <button
                type="button"
                className="fd-btn-ghost fd-btn-xs"
                disabled={Boolean(vecAction)}
                onClick={() => handleVectorAction('tunnel', '重连隧道', 'tunnel_reconnect')}
              >
                {vecAction === 'tunnel' ? '重连中…' : '重连隧道'}
              </button>
            </div>
            {vecError && <div className="fd-hl-vec-err">{vecError}</div>}
            {vecNote && <div className="fd-hl-dryrun-box">{vecNote}</div>}
          </div>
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
            <span className="fd-subtle-meta">语义召回: {dryRunResult.semanticUsed ? 'ha500' : '本地3-gram'}</span>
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
    </div>
  )
}

