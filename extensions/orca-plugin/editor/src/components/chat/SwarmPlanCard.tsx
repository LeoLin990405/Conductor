import React, { useState } from 'react'
import { CheckCircle2, GitBranch, Layers, Loader2, Play, RotateCcw, ShieldCheck, X, XCircle } from 'lucide-react'
import { SwarmPlanCardData, WavePipelineSnapshot } from '../../lib/types'

interface SwarmPlanCardProps {
  plan: SwarmPlanCardData
  pipeline?: WavePipelineSnapshot | null
  busy: boolean
  onConfirm: (params: {
    planId: string
    planSha256: string
    decision: 'approve' | 'revise' | 'cancel'
    feedback?: string
  }) => void
  onFocusJob?: (jobId: string) => void
}

function statusPillForPlan(plan: SwarmPlanCardData, pipeline?: WavePipelineSnapshot | null): { label: string; cls: string } {
  if (plan.status === 'awaiting_confirm') return { label: '待确认蜂群计划', cls: 'tone-warn' }
  if (plan.status === 'cancelled') return { label: '已取消', cls: 'tone-neutral' }
  if (plan.status === 'revised') return { label: '修订中', cls: 'tone-info' }
  const pStatus = pipeline?.status || ''
  if (pStatus === 'completed' || pStatus === 'done') return { label: '蜂群已完成', cls: 'tone-ok' }
  if (pStatus === 'failed' || pStatus === 'cancelled') return { label: '执行中断', cls: 'tone-danger' }
  return { label: '蜂群并发中', cls: 'tone-accent' }
}

export function SwarmPlanCard({ plan, pipeline, busy, onConfirm, onFocusJob }: SwarmPlanCardProps) {
  const [showRevise, setShowRevise] = useState(false)
  const [feedback, setFeedback] = useState('')
  const pill = statusPillForPlan(plan, pipeline)
  const isAwaiting = plan.status === 'awaiting_confirm'
  const liveWaves = pipeline && pipeline.pipelineId === plan.pipelineId ? pipeline.waves || [] : []

  const submitRevise = () => {
    const clean = feedback.trim()
    if (!clean) return
    onConfirm({ planId: plan.planId, planSha256: plan.planSha256, decision: 'revise', feedback: clean })
    setFeedback('')
    setShowRevise(false)
  }

  return (
    <section className={`fd-swarm-card is-${plan.status}`} aria-label="蜂群执行计划总控卡">
      <header className="fd-swarm-head">
        <div className="fd-swarm-title-row">
          <Layers size={14} className="fd-accent-icon" />
          <span className="fd-swarm-title">{plan.title}</span>
          <span className={`fd-status-pill ${pill.cls}`}>
            {plan.status === 'executing' && !['completed', 'done', 'failed', 'cancelled'].includes(pipeline?.status || '') && (
              <Loader2 size={10} className="fd-spin" />
            )}
            <span>{pill.label}</span>
          </span>
        </div>
        <div className="fd-swarm-meta">
          <span>{plan.waves.length} 波次</span>
          <span>·</span>
          <span>{plan.totalWorkers} 张卡片</span>
          {plan.planReview && (
            <span className="fd-swarm-review-badge">
              <ShieldCheck size={11} />
              跨厂审阅
            </span>
          )}
          {plan.holdReasonLabel && isAwaiting && <span className="fd-swarm-reason">{plan.holdReasonLabel}</span>}
        </div>
      </header>

      {plan.goal && <p className="fd-swarm-goal">{plan.goal}</p>}

      <div className="fd-swarm-waves">
        {plan.waves.map((wave) => {
          const liveW = liveWaves.find((lw) => lw.index === wave.index)
          const doneCount = liveW?.completedJobIds?.length || 0
          const failCount = liveW?.failedJobIds?.length || 0
          const expected = liveW?.expectedJobCount || wave.workers.length
          const spawned = liveW?.spawnedJobIds || []
          const waveDone = liveW?.status === 'completed' || liveW?.status === 'done'
          const waveRunning = liveW?.status === 'running'
          return (
            <div key={wave.id} className={`fd-swarm-wave${waveRunning ? ' is-running' : ''}${waveDone ? ' is-done' : ''}`}>
              <div className="fd-swarm-wave-head">
                <span className="fd-swarm-wave-label">
                  Wave {wave.index + 1} · {wave.label}
                </span>
                <span className="fd-swarm-wave-meta">
                  {wave.wakeupPolicy === 'barrier' ? '屏障汇合' : '逐卡唤醒'}
                  {liveW ? ` · ${doneCount}/${expected}${failCount > 0 ? ` (失败 ${failCount})` : ''}` : ''}
                </span>
              </div>
              <div className="fd-swarm-grid">
                {wave.workers.map((wk, wkIdx) => {
                  const jobId = spawned[wkIdx] || ''
                  const isJobDone = Boolean(jobId && liveW?.completedJobIds?.includes(jobId))
                  const isJobFail = Boolean(jobId && liveW?.failedJobIds?.includes(jobId))
                  const isJobRun = Boolean(jobId && !isJobDone && !isJobFail && waveRunning)
                  const clickable = Boolean(jobId && onFocusJob)
                  return (
                    <button
                      key={wk.id}
                      type="button"
                      className={`fd-swarm-slice${isJobDone ? ' is-done' : isJobFail ? ' is-failed' : isJobRun ? ' is-running' : ''}`}
                      disabled={!clickable}
                      onClick={() => clickable && onFocusJob?.(jobId)}
                      title={clickable ? '点击在右侧查看该子卡 CLI 实时日志' : wk.label}
                    >
                      <div className="fd-swarm-slice-head">
                        <span className="fd-swarm-slice-state">
                          {isJobDone ? (
                            <CheckCircle2 size={12} className="fd-swarm-ico-ok" />
                          ) : isJobFail ? (
                            <XCircle size={12} className="fd-swarm-ico-err" />
                          ) : isJobRun ? (
                            <Loader2 size={12} className="fd-spin fd-accent-icon" />
                          ) : (
                            <span className="fd-swarm-dot" />
                          )}
                        </span>
                        <span className="fd-swarm-slice-label">{wk.label}</span>
                      </div>
                      <div className="fd-swarm-slice-tags">
                        <span className="fd-swarm-tag">{wk.role}</span>
                        <span className={`fd-swarm-tag${wk.mode === 'build' ? ' is-build' : ''}`}>{wk.mode}</span>
                        <span className="fd-swarm-tag">{wk.agent === 'auto' ? '自动路由' : wk.agent}</span>
                        {wk.worktreeIso && (
                          <span className="fd-swarm-tag">
                            <GitBranch size={10} />
                            隔离 wt
                          </span>
                        )}
                      </div>
                      {wk.ownedPaths.length > 0 && (
                        <div className="fd-swarm-paths" title={wk.ownedPaths.join(', ')}>
                          {wk.ownedPaths.slice(0, 2).join(', ')}
                          {wk.ownedPaths.length > 2 ? ` +${wk.ownedPaths.length - 2}` : ''}
                        </div>
                      )}
                    </button>
                  )
                })}
              </div>
            </div>
          )
        })}
      </div>

      {isAwaiting && (
        <footer className="fd-swarm-actions">
          {showRevise && (
            <div className="fd-swarm-revise-box">
              <textarea
                value={feedback}
                onChange={(e) => setFeedback(e.target.value)}
                rows={2}
                placeholder="说明需要调整哪些切片、路径边界或波次顺序…"
              />
              <div className="fd-swarm-revise-btns">
                <button type="button" className="fd-btn-ghost fd-btn-sm" onClick={() => setShowRevise(false)} disabled={busy}>
                  收起
                </button>
                <button type="button" className="fd-btn-primary fd-btn-sm" onClick={submitRevise} disabled={busy || !feedback.trim()}>
                  提交修订意见
                </button>
              </div>
            </div>
          )}
          <div className="fd-swarm-btn-row">
            <button
              type="button"
              className="fd-btn-primary fd-btn-sm fd-swarm-action-btn"
              disabled={busy}
              onClick={() => onConfirm({ planId: plan.planId, planSha256: plan.planSha256, decision: 'approve' })}
            >
              <Play size={12} />
              <span>批准并并发执行</span>
            </button>
            <button
              type="button"
              className="fd-btn-ghost fd-btn-sm fd-swarm-action-btn"
              disabled={busy}
              onClick={() => setShowRevise((v) => !v)}
            >
              <RotateCcw size={12} />
              <span>调整计划</span>
            </button>
            <button
              type="button"
              className="fd-btn-ghost fd-btn-sm fd-swarm-action-btn"
              disabled={busy}
              onClick={() => onConfirm({ planId: plan.planId, planSha256: plan.planSha256, decision: 'cancel' })}
            >
              <X size={12} />
              <span>取消</span>
            </button>
          </div>
        </footer>
      )}
    </section>
  )
}
