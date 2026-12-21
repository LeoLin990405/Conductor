import React, { useState } from 'react'
import { Check, Play } from 'lucide-react'
import { AttentionPayload, DispatchApproval, SupervisorSnapshot } from '../../lib/types'

export function AttentionCard({
  attention,
  answering,
  onSubmit,
  onDismiss,
  msgId,
  spotlight = false,
  embedded = false
}: {
  attention: AttentionPayload
  answering: boolean
  onSubmit: (answer: string, saveToMemfw: boolean) => void
  onDismiss?: () => void
  msgId?: string
  spotlight?: boolean
  embedded?: boolean
}) {
  const [custom, setCustom] = useState('')
  const [saveMem, setSaveMem] = useState(false)
  const answered = Boolean(attention.answeredAt)

  return (
    <div
      data-attention-msg-id={!embedded && msgId ? msgId : undefined}
      className={`fd-decision-card${answered ? ' is-answered' : ''}${spotlight ? ' is-spotlight' : ''}${embedded ? ' is-embedded' : ''}`}
    >
      {(!embedded || attention.context) && (
        <div className="fd-decision-head">
          {!embedded && (
            <span className={`fd-status-pill ${answered ? 'tone-ok' : 'tone-danger'}`}>
              {answered ? '已拍板' : '需你拍板'}
            </span>
          )}
          {attention.context && <span className="fd-decision-ctx">{attention.context}</span>}
        </div>
      )}
      <div className="fd-decision-q">{attention.question}</div>
      {answered ? (
        <div className="fd-decision-answer">
          <Check size={13} />
          <span>{attention.answer}</span>
        </div>
      ) : (
        <div className="fd-decision-controls">
          {Array.isArray(attention.options) && attention.options.length > 0 && (
            <div className="fd-decision-opts">
              {attention.options.map((opt, idx) => (
                <button
                  key={idx}
                  type="button"
                  className="fd-decision-opt-btn"
                  disabled={answering}
                  onClick={() => onSubmit(opt, saveMem)}
                >
                  <span className="fd-opt-idx mono">{idx + 1}</span>
                  <span>{opt}</span>
                </button>
              ))}
            </div>
          )}
          <div className="fd-decision-custom">
            <input
              type="text"
              className="fd-input"
              placeholder="或输入自定义拍板意见…"
              value={custom}
              disabled={answering}
              onChange={(e) => setCustom(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return
                if (e.key === 'Enter' && custom.trim()) {
                  e.preventDefault()
                  onSubmit(custom.trim(), saveMem)
                  setCustom('')
                }
              }}
            />
            <button
              type="button"
              className="fd-btn-primary fd-btn-sm"
              disabled={answering || !custom.trim()}
              onClick={() => {
                onSubmit(custom.trim(), saveMem)
                setCustom('')
              }}
            >
              {answering ? '提交中…' : '拍板执行'}
            </button>
          </div>
          <div className="fd-dispatch-foot">
            <label className="fd-check-label">
              <input type="checkbox" checked={saveMem} onChange={(e) => setSaveMem(e.target.checked)} />
              <span>同时沉淀此决定到 memfw 长期记忆</span>
            </label>
            {!embedded && onDismiss && (
              <button type="button" className="fd-btn-ghost fd-btn-xs" disabled={answering} onClick={onDismiss}>
                跳过此拍板
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

export function DispatchApprovalCard({
  approval,
  snap,
  confirming,
  onConfirm,
  onReject
}: {
  approval: DispatchApproval
  snap: SupervisorSnapshot
  confirming: boolean
  onConfirm: (items: any[], rememberRole: boolean) => void
  onReject: (reason: string) => void
}) {
  const roster = (snap.roster || []).filter((a: any) => a.available)
  const [rememberRole, setRememberRole] = useState(false)
  const [drafts, setDrafts] = useState<
    Record<number, { agentId: string; model: string; mode: string; effort: string; context: string }>
  >(() => {
    const init: Record<number, any> = {}
    for (const it of approval.items || []) {
      init[it.index] = {
        agentId: it.agentId || 'auto',
        model: it.model || '',
        mode: it.mode || 'build',
        effort: it.effort || 'medium',
        context: it.context || 'auto'
      }
    }
    return init
  })
  const settled = Boolean(approval.resolvedAt || approval.decision || (approval.status && approval.status !== 'pending'))

  return (
    <div className={`fd-decision-card fd-dispatch-card${settled ? ' is-answered' : ''}`}>
      <div className="fd-decision-head">
        <span className={`fd-status-pill ${settled ? 'tone-ok' : approval.guardTriggered ? 'tone-danger' : 'tone-warn'}`}>
          {settled
            ? approval.decision === 'rejected'
              ? '已取消派发'
              : '已确认派发'
            : approval.guardTriggered
              ? '执行防护拦停 · 需人工确认'
              : '派前配队确认'}
        </span>
        <span className="fd-decision-ctx">
          {approval.guardTriggered
            ? 'SystemOne 执行防护检测到潜在约束冲突或不确定风险，请复核后再放行'
            : '可微调 Agent、模型、思考强度与上下文窗口后再放行'}
        </span>
      </div>

      <div className="fd-dispatch-items">
        {(approval.items || []).map((it) => {
          const d = drafts[it.index] || {
            agentId: it.agentId || 'auto',
            model: it.model || '',
            mode: it.mode || 'build',
            effort: it.effort || 'medium',
            context: it.context || 'auto'
          }
          const update = (patch: Partial<typeof d>) => setDrafts((prev) => ({ ...prev, [it.index]: { ...d, ...patch } }))
          const modelSuggestions = snap.agentModels?.[d.agentId] || []
          return (
            <div key={it.index} className="fd-dispatch-row">
              <div className="fd-dispatch-row-head">
                <span className="fd-dispatch-role">{it.role}</span>
                <span className="fd-dispatch-label">{it.label}</span>
              </div>
              {it.guardVerdict && it.guardVerdict.status !== 'PASS' && it.guardVerdict.status !== 'SKIPPED' && (
                <div className={`fd-guard-banner ${it.guardVerdict.shouldBlock ? 'is-block' : 'is-warn'}`}>
                  <span className="fd-guard-tag mono">{it.guardVerdict.status}</span>
                  <span>{it.guardVerdict.reason || '执行防护提示：请复核该命令是否符合当前约束'}</span>
                  {typeof it.guardVerdict.safeProb === 'number' && (
                    <span className="fd-guard-prob mono tnum">p={Math.round(it.guardVerdict.safeProb * 100)}%</span>
                  )}
                </div>
              )}
              {it.briefPreview && <div className="fd-dispatch-brief">{it.briefPreview}</div>}
              {it.isWorker && !settled && (
                <div className="fd-dispatch-grid">
                  <select className="fd-select" value={d.agentId} onChange={(e) => update({ agentId: e.target.value, model: '' })}>
                    <option value="auto">自动选厂 (auto)</option>
                    {roster.map((a: any) => (
                      <option key={a.id} value={a.id}>
                        {a.label} ({a.remainingPct ?? '?'}%)
                      </option>
                    ))}
                  </select>
                  <input
                    type="text"
                    className="fd-input mono"
                    list={`dl-models-${approval.id}-${it.index}`}
                    placeholder="默认模型"
                    value={d.model}
                    onChange={(e) => update({ model: e.target.value })}
                  />
                  <datalist id={`dl-models-${approval.id}-${it.index}`}>
                    {modelSuggestions.map((m) => {
                      const id = typeof m === 'string' ? m : m.id
                      const label = typeof m === 'string' ? m : m.label || m.id
                      return <option key={id} value={id} label={label} />
                    })}
                  </datalist>
                  <select className="fd-select" value={d.mode} onChange={(e) => update({ mode: e.target.value })}>
                    <option value="plan">规划 (只读)</option>
                    <option value="build">执行 (改码)</option>
                  </select>
                  <select className="fd-select" value={d.effort} onChange={(e) => update({ effort: e.target.value })}>
                    <option value="low">low</option>
                    <option value="medium">medium</option>
                    <option value="high">high</option>
                    <option value="xhigh">xhigh</option>
                    <option value="max">max</option>
                  </select>
                  <select className="fd-select" value={d.context} onChange={(e) => update({ context: e.target.value })}>
                    <option value="auto">上下文默认</option>
                    <option value="compact">128K</option>
                    <option value="standard">256K</option>
                    <option value="large">500K</option>
                    <option value="max_1m">1M</option>
                  </select>
                </div>
              )}
            </div>
          )
        })}
      </div>

      {!settled && (
        <div className="fd-dispatch-foot">
          <label className="fd-check-label">
            <input type="checkbox" checked={rememberRole} onChange={(e) => setRememberRole(e.target.checked)} />
            <span>记住此角色配队偏好</span>
          </label>
          <div className="fd-row-gap">
            <button type="button" className="fd-btn-ghost fd-btn-sm" disabled={confirming} onClick={() => onReject('用户取消派发')}>
              取消
            </button>
            <button
              type="button"
              className="fd-btn-primary fd-btn-sm"
              disabled={confirming}
              onClick={() => {
                const payload = (approval.items || []).map((it) => ({
                  index: it.index,
                  ...(drafts[it.index] || {})
                }))
                onConfirm(payload, rememberRole)
              }}
            >
              <Play size={12} />
              <span>{confirming ? '派发中…' : '确认派发'}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
