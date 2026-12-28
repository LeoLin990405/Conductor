import React, { useEffect, useState } from 'react'
import { ArrowLeft, Copy, Link2, RefreshCw, Search, ShieldAlert, ShieldCheck } from 'lucide-react'
import { copyTextToClipboard, formatRelativeTime } from '../../../../ui-shared/ipc'
import { supervisorApi } from '../../lib/supervisorApi'
import { MarkdownBody } from '../MarkdownBody'

interface MemoryMemfwTabProps {
  memfwHealth: any
  memfwQuery: string
  memfwSearchedQuery: string
  memfwResults: any[]
  memfwRetrievalHealth: any
  memfwLoading: boolean
  selectedMem: any
  selectedMemLoading: boolean
  handoffList: any[]
  pullingHandoffId: string | null
  onQueryChange: (q: string) => void
  onRefreshHealth: () => void
  onSearch: (q?: string) => void
  onOpenDetail: (id: string) => void
  onClearDetail: () => void
  onPullHandoff: (s: any) => void
  onToast: (msg: string) => void
}

export function MemoryMemfwTab({
  memfwHealth,
  memfwQuery,
  memfwSearchedQuery,
  memfwResults,
  memfwRetrievalHealth,
  memfwLoading,
  selectedMem,
  selectedMemLoading,
  handoffList,
  pullingHandoffId,
  onQueryChange,
  onRefreshHealth,
  onSearch,
  onOpenDetail,
  onClearDetail,
  onPullHandoff,
  onToast
}: MemoryMemfwTabProps) {
  const privacyAudit = memfwHealth?.privacyAudit || null
  const privacyAffected = Number(privacyAudit?.affectedCount || 0)
  const [handoffStatus, setHandoffStatus] = useState<any>(null)
  const [handoffRunning, setHandoffRunning] = useState(false)

  useEffect(() => {
    let alive = true
    supervisorApi.getMemoryHandoffStatus().then((res) => { if (alive) setHandoffStatus(res) }).catch(() => {})
    return () => { alive = false }
  }, [])

  const triggerHandoff = async () => {
    if (handoffRunning) return
    setHandoffRunning(true)
    try {
      const res = await supervisorApi.runMemoryHandoff({ dryRun: false })
      const s = res?.summary || {}
      onToast(res?.ok ? `已沉淀交接：整理 ${s.consolidated ?? 0} 条 · 导出 ${s.exportedSignals ?? 0} 条信号` : `交接部分异常：${res?.error || '未知错误'}`)
      const next = await supervisorApi.getMemoryHandoffStatus()
      setHandoffStatus(next)
    } catch (err: any) {
      onToast(`交接失败：${err?.message || err}`)
    } finally {
      setHandoffRunning(false)
    }
  }

  return (
    <>
      {handoffStatus && (
        <div className="fd-memfw-health">
          <div className="fd-row-gap">
            <span className={`fd-status-pill ${handoffStatus.lastError ? 'tone-warn' : 'tone-ok'}`}>
              自动交接
            </span>
            <span className="fd-subtle-meta tnum">
              队列 {handoffStatus.queuePending ?? 0} · {handoffStatus.lastRunAt ? `上次 ${formatRelativeTime(handoffStatus.lastRunAt)}` : '每 30m 自动'}
              {handoffStatus.lastSummary?.distillReadyCount ? ` · 待沉淀 ${handoffStatus.lastSummary.distillReadyCount}` : ''}
            </span>
          </div>
          <button type="button" className="fd-btn-ghost fd-btn-xs" disabled={handoffRunning} onClick={triggerHandoff}>
            <RefreshCw size={11} className={handoffRunning ? 'fd-spin' : ''} />
            <span>{handoffRunning ? '交接中…' : '立即交接'}</span>
          </button>
        </div>
      )}
      {memfwHealth && (
        <div className="fd-memfw-health">
          <div className="fd-row-gap">
            <span className={`fd-status-pill ${memfwHealth.ok ? 'tone-ok' : 'tone-danger'}`}>
              memfw {memfwHealth.version || 'CLI'}
            </span>
            {memfwHealth.ok && (
              <span className="fd-subtle-meta tnum">
                {memfwHealth.memoryDocuments || memfwHealth.memories || 0} 记忆 · {memfwHealth.changeEvents || 0} 变更
              </span>
            )}
          </div>
          <div className="fd-row-gap">
            {privacyAudit?.supported && (
              <span
                className={`fd-status-pill ${privacyAffected === 0 && privacyAudit.ok ? 'tone-ok' : 'tone-warn'}`}
                title="memfw 隐私 fail-closed 审计"
              >
                {privacyAffected === 0 && privacyAudit.ok ? <ShieldCheck size={11} /> : <ShieldAlert size={11} />}
                <span>{privacyAudit.ok ? `隐私审计 ${privacyAffected} 异常` : privacyAudit.errorCode || '审计异常'}</span>
              </span>
            )}
            <button type="button" className="fd-icon-btn" title="刷新 memfw 状态" disabled={memfwLoading} onClick={onRefreshHealth}>
              <RefreshCw size={11} className={memfwLoading ? 'fd-spin' : ''} />
            </button>
          </div>
        </div>
      )}
      {memfwHealth && !memfwHealth.ok && memfwHealth.error && <div className="fd-err-banner">{memfwHealth.error}</div>}

      {selectedMem ? (
        <div className="fd-memfw-detail">
          <div className="fd-rail-section-head">
            <button type="button" className="fd-btn-ghost fd-btn-xs" onClick={onClearDetail}>
              <ArrowLeft size={12} />
              <span>返回列表</span>
            </button>
            <button
              type="button"
              className="fd-btn-ghost fd-btn-xs"
              onClick={async () => {
                const ok = await copyTextToClipboard(selectedMem.body || '')
                onToast(ok ? '已复制记忆正文' : '复制失败')
              }}
            >
              <Copy size={11} />
              <span>复制正文</span>
            </button>
          </div>
          <div className="fd-memfw-detail-title">{selectedMem.title}</div>
          {selectedMemLoading && <div className="fd-memfw-rh-note">正在读取关联记忆正文…</div>}
          <div className="fd-memfw-badges">
            <span className="fd-chip-meta mono">{selectedMem.id}</span>
            {selectedMem.layer && <span className="fd-chip-meta">{selectedMem.layer}</span>}
            {selectedMem.privacy && <span className="fd-chip-meta tone-accent">{selectedMem.privacy}</span>}
            {selectedMem.tier && <span className="fd-chip-meta">{selectedMem.tier}</span>}
            {selectedMem.updatedAt && <span className="fd-subtle-meta tnum">{formatRelativeTime(selectedMem.updatedAt)}</span>}
          </div>
          <div className="fd-memfw-detail-body">
            <MarkdownBody text={selectedMem.body || '（空正文）'} />
          </div>
          {Array.isArray(selectedMem.related) && selectedMem.related.length > 0 && (
            <div className="fd-memfw-related">
              <div className="fd-rail-section-title">
                <Link2 size={11} /> 关联记忆 ({selectedMem.related.length})
              </div>
              <div className="fd-memfw-list">
                {selectedMem.related.map((r: any) => (
                  <button
                    key={r.id}
                    type="button"
                    className="fd-quota-card fd-memfw-clickable"
                    disabled={selectedMemLoading}
                    onClick={() => onOpenDetail(r.id)}
                  >
                    <div className="fd-quota-name">{r.title}</div>
                    <div className="fd-fleet-sub mono">{r.id}</div>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : (
        <>
          <div className="fd-decision-custom">
            <input
              type="text"
              className="fd-input"
              placeholder="检索 memfw 长期记忆（中英文关键词）…"
              value={memfwQuery}
              onChange={(e) => onQueryChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return
                if (e.key === 'Enter') onSearch(memfwQuery)
              }}
            />
            <button type="button" className="fd-btn-primary fd-btn-sm" disabled={memfwLoading} onClick={() => onSearch(memfwQuery)}>
              <Search size={12} />
              <span>{memfwLoading ? '检索中…' : '检索'}</span>
            </button>
          </div>

          {memfwRetrievalHealth?.mode === 'degraded' && (
            <div className="fd-memfw-rh-note">
              检索提示：{memfwRetrievalHealth.note || '当前以关键词检索为主'}（{(memfwRetrievalHealth.reasons || []).join(', ')}）
            </div>
          )}

          {selectedMemLoading && <div className="fd-inspector-empty">正在读取记忆正文与关联边…</div>}

          {!memfwLoading && memfwSearchedQuery && memfwResults.length === 0 && (
            <div className="fd-inspector-empty">未找到与 “{memfwSearchedQuery}” 匹配的长期记忆。</div>
          )}

          {memfwResults.length > 0 && (
            <div className="fd-memfw-list">
              {memfwResults.map((it: any) => (
                <button
                  key={it.id}
                  type="button"
                  className="fd-quota-card fd-memfw-clickable"
                  onClick={() => onOpenDetail(it.id)}
                >
                  <div className="fd-quota-head">
                    <span className="fd-quota-name">{it.title || it.id}</span>
                    <div className="fd-row-gap">
                      {it.privacy && <span className="fd-chip-meta">{it.privacy}</span>}
                      {it.layer && <span className="fd-chip-meta">{it.layer}</span>}
                    </div>
                  </div>
                  {it.excerpt && <div className="fd-fleet-sub">{it.excerpt}</div>}
                  <div className="fd-memfw-item-foot">
                    <span className="mono">{it.id}</span>
                    {it.why && <span>· {it.why}</span>}
                    {it.updatedAt && <span className="tnum">· {formatRelativeTime(it.updatedAt)}</span>}
                  </div>
                </button>
              ))}
            </div>
          )}

          {handoffList.length > 0 && (
            <>
              <div className="fd-rail-section-head" style={{ marginTop: 10 }}>
                <span className="fd-rail-section-title">跨 App 会话交接 ({handoffList.length})</span>
              </div>
              <div className="fd-memfw-list">
                {handoffList.map((s: any) => {
                  const sid = String(s.sessionId || s.id || '')
                  const isPulling = pullingHandoffId === sid
                  return (
                    <div key={sid} className="fd-quota-card">
                      <div className="fd-quota-head">
                        <span className="fd-quota-name">{s.title || s.summary || s.sessionId}</span>
                        <button
                          type="button"
                          className="fd-btn-ghost fd-btn-xs"
                          disabled={Boolean(pullingHandoffId)}
                          onClick={() => onPullHandoff(s)}
                        >
                          {isPulling ? '导入中…' : '导入交接'}
                        </button>
                      </div>
                      <div className="fd-memfw-badges">
                        <span className="fd-chip-meta">{s.app || 'app'}</span>
                        {s.project && <span className="fd-chip-meta tone-accent">{s.project}</span>}
                        {s.turns ? <span className="fd-subtle-meta tnum">{s.turns} 轮</span> : null}
                        {s.archived && <span className="fd-chip-meta">已归档</span>}
                        {s.updatedAt && <span className="fd-subtle-meta tnum">{formatRelativeTime(s.updatedAt)}</span>}
                      </div>
                    </div>
                  )
                })}
              </div>
            </>
          )}
        </>
      )}
    </>
  )
}
