import React from 'react'
import { KnowledgeStackSnapshot } from '../../lib/types'

export interface VectorPipelineCardProps {
  knowledgeStack: KnowledgeStackSnapshot
  vecAction: string | null
  vecError: string | null
  vecNote: string | null
  onRunAction: (
    key: string,
    label: string,
    pipeline: 'lancedb' | 'memfw' | 'tunnel_reconnect',
    scope?: 'all' | 'memory' | 'knowledge'
  ) => void
}

const toNum = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function sourceDisplayLabel(id: string, domain?: string): string {
  if (domain === 'memory' || id === 'memfw-memory') return '记忆库 (memfw)'
  if (domain === 'knowledge' || id === 'obsidian-knowledge') return '知识库 (Obsidian)'
  return id
}

export function VectorPipelineCard({
  knowledgeStack: ks,
  vecAction,
  vecError,
  vecNote,
  onRunAction
}: VectorPipelineCardProps) {
  const vw = ks.vectorWorkflow || null
  const vwSources = Array.isArray(vw?.sources) ? vw.sources : []
  const embedder = vw?.embedder || null
  const vwEmbedders =
    Array.isArray(vw?.embedders) && vw.embedders.length > 0 ? vw.embedders : embedder ? [embedder] : []
  const vwRunning = Boolean(vw?.running || vw?.status === 'running')
  const nodeId = typeof vw?.nodeId === 'string' && vw.nodeId.trim() ? vw.nodeId.trim() : null
  const onlineEmbeddersCount = vwEmbedders.filter((e) => e.online !== false && e.tunnelActive !== false).length

  const poolTone = vwRunning
    ? 'tone-accent'
    : onlineEmbeddersCount >= 2
      ? 'tone-ok'
      : onlineEmbeddersCount === 1
        ? 'tone-accent'
        : vwEmbedders.length > 0
          ? 'tone-danger'
          : 'tone-neutral'
  const poolLabel = vwRunning
    ? '运行中'
    : onlineEmbeddersCount >= 2
      ? `并行 ${onlineEmbeddersCount}`
      : onlineEmbeddersCount === 1
        ? '单机'
        : vwEmbedders.length > 0
          ? '离线'
          : '待探测'

  return (
    <div className="fd-hl-vec-card">
      <div className="fd-hl-card-head">
        <span className="fd-hl-card-title">
          <span>向量算力池</span>
          {nodeId && (
            <span className="fd-hl-src-pill tone-accent mono" title={`向量调度节点: ${nodeId}`}>
              {nodeId}
            </span>
          )}
        </span>
        <span className={`fd-hl-src-pill ${poolTone}`}>{poolLabel}</span>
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
        const label = sourceDisplayLabel(src.id, src.domain)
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
          <span className={`fd-hl-kpi mono tnum ${ks.lancedb.online === false ? 'tone-neutral' : ''}`}>
            <span>LanceDB</span>
            <strong>
              {ks.lancedb.sources ?? 0}源 / {ks.lancedb.chunks ?? 0}块
            </strong>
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
          onClick={() => onRunAction('mem', '补嵌记忆', 'lancedb', 'memory')}
        >
          {vecAction === 'mem' ? '触发中…' : '补嵌记忆'}
        </button>
        <button
          type="button"
          className="fd-btn-ghost fd-btn-xs"
          disabled={Boolean(vecAction) || vwRunning}
          onClick={() => onRunAction('kn', '补嵌知识', 'lancedb', 'knowledge')}
        >
          {vecAction === 'kn' ? '触发中…' : '补嵌知识'}
        </button>
        <button
          type="button"
          className="fd-btn-ghost fd-btn-xs"
          disabled={Boolean(vecAction)}
          onClick={() => onRunAction('tunnel', '重连隧道', 'tunnel_reconnect')}
        >
          {vecAction === 'tunnel' ? '重连中…' : '重连隧道'}
        </button>
      </div>

      {vecError && <div className="fd-hl-vec-err">{vecError}</div>}
      {vecNote && <div className="fd-hl-dryrun-box">{vecNote}</div>}
    </div>
  )
}
