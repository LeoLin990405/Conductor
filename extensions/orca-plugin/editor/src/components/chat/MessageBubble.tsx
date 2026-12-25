import React from 'react'
import {
  BookmarkPlus,
  Copy,
  FileDiff,
  FlaskConical,
  Loader2,
  Play,
  RotateCcw,
  Sparkles
} from 'lucide-react'
import { copyTextToClipboard, formatElapsed } from '../../../../ui-shared/ipc'
import { ChatMessage, LivePillPatch, LiveStreamState, SupervisorSnapshot } from '../../lib/types'
import { MarkdownBody } from '../MarkdownBody'
import { MemoryProposalCard } from '../MemoryProposalCard'
import { AttentionCard, DispatchApprovalCard } from './AttentionCard'
import { DelegationList } from './DelegationList'

export function renderUserContentWithSlash(raw: string) {
  const text = String(raw || '')
  const m = text.match(/^((?:\/[a-zA-Z0-9][a-zA-Z0-9._:-]{0,40}\s*){1,3})([\s\S]*)$/)
  if (!m) return text
  const tokens = m[1].trim().split(/\s+/).filter((t) => /^\/[a-zA-Z0-9][a-zA-Z0-9._:-]{0,40}$/.test(t) && !/^\/[^/]+\//.test(t))
  if (tokens.length === 0) return text
  const rest = m[2] || ''
  return (
    <>
      <span className="fd-user-slash-row">
        {tokens.map((tok, i) => (
          <span key={`${tok}-${i}`} className="fd-user-slash-pill mono">
            {tok}
          </span>
        ))}
      </span>
      {rest ? ` ${rest}` : ''}
    </>
  )
}

interface MessageBubbleProps {
  msg: ChatMessage
  isLast: boolean
  snap: SupervisorSnapshot
  liveStreams: Record<string, LiveStreamState>
  livePills: Record<string, LivePillPatch>
  isRunning: boolean
  retrying: boolean
  answering: boolean
  confirmingDispatch: boolean
  spotlightMsgId: string | null
  diffExpanded: boolean
  captured: boolean
  memfwBusyMsgId: string | null
  onToggleDiff: (msgId: string) => void
  onFocusTask: (params: { msgId?: string | null; pillKey?: string | null; jobId?: string | null; tab?: 'trace' | 'files' | 'raw' }) => void
  onAnswerAttention: (answer: string, saveToMemfw: boolean) => void
  onDismissAttention?: (msgId?: string | null) => void
  onConfirmDispatch: (items: any[], rememberRole: boolean) => void
  onRejectDispatch: (reason: string) => void
  onSaveToMemfw: (msg: ChatMessage) => void
  onConfirmMemfwProposal: (
    msgId: string,
    proposalId: string,
    items: any[],
    opts?: { allowTaintedConfirm?: boolean }
  ) => Promise<any>
  onDismissMemfwProposal: (msgId: string, proposalId: string) => Promise<void>
  onUndoMemfwItem: (msgId: string, proposalId: string, memoryId: string) => Promise<void>
  onCaptureRegression: (msg: ChatMessage) => void
  onRetry: (mode: 'resume' | 'restart') => void
  onOpenDiff: (wtPath?: string | null) => void
  onMarkReviewed: () => void
  onToast: (msg: string) => void
}

export function MessageBubble({
  msg,
  isLast,
  snap,
  liveStreams,
  livePills,
  isRunning,
  retrying,
  answering,
  confirmingDispatch,
  spotlightMsgId,
  diffExpanded,
  captured,
  memfwBusyMsgId,
  onToggleDiff,
  onFocusTask,
  onAnswerAttention,
  onDismissAttention,
  onConfirmDispatch,
  onRejectDispatch,
  onSaveToMemfw,
  onConfirmMemfwProposal,
  onDismissMemfwProposal,
  onUndoMemfwItem,
  onCaptureRegression,
  onRetry,
  onOpenDiff,
  onMarkReviewed,
  onToast
}: MessageBubbleProps) {
  const activeThread = snap.activeThread || null

  if (msg.role === 'user') {
    return (
      <article data-msg-id={msg.id} className="fd-msg fd-msg--user">
        <div className="fd-user-bubble">{renderUserContentWithSlash(msg.content || '')}</div>
      </article>
    )
  }

  const isBusy = ['thinking', 'delegating', 'synthesizing'].includes(String(msg.status || ''))
  const live = isBusy ? liveStreams[msg.id] : undefined
  const delegations = msg.delegations || []
  const reusedCount = delegations.filter((d) => d.reused || /已复用/.test(String(d.livenessLabel || ''))).length
  const bgTailCount = delegations.filter((d) => d.movedToBackground || /慢尾|转后台/.test(String(d.livenessLabel || ''))).length
  const reconciledCount = delegations.filter((d) => d.reconciledFromOrca || /回捞/.test(String(d.livenessLabel || ''))).length

  return (
    <article data-msg-id={msg.id} className="fd-msg fd-msg--assistant">
      <div className="fd-asst-head">
        <div className="fd-asst-ident">
          <span className="fd-asst-name">Super-Agent</span>
          {msg.isAsyncWakeup && (() => {
            const rawTitle = String(msg.wakeupJobTitle || '后台任务').trim()
            const cleanWorker = String(msg.wakeupWorkerLabel || '')
              .replace(/[·•\s]*默认/gu, '')
              .trim()
            const elapsedText = msg.wakeupElapsedSec ? formatElapsed(msg.wakeupElapsedSec * 1000) : ''
            const fullTitle = [rawTitle, cleanWorker, elapsedText].filter(Boolean).join(' · ')
            return (
              <button
                type="button"
                className={`fd-wakeup-chip ${msg.wakeupJobStatus === 'done' ? 'tone-ok' : 'tone-warn'}`}
                title={`${fullTitle}\n点击在右侧任务台定位该任务详情`}
                onClick={() => {
                  const match = (snap.threadJobs || []).find((j) => j.jobId === msg.wakeupJobId)
                  onFocusTask({
                    msgId: match?.turnId || null,
                    pillKey: match?.pillKey || null,
                    jobId: msg.wakeupJobId || null,
                    tab: 'raw'
                  })
                }}
              >
                <span className="fd-wakeup-title">↳ {rawTitle}</span>
                {cleanWorker && <span className="fd-wakeup-meta">· {cleanWorker}</span>}
                {elapsedText && <span className="fd-wakeup-time tnum">· {elapsedText}</span>}
              </button>
            )
          })()}
          {msg.brainLabel && <span className="fd-asst-sub">{msg.brainLabel}</span>}
        </div>

        <div className="fd-asst-right">
          {msg.meter && (
            <span className="fd-meter-compact tnum">
              {msg.meter.step ? `${msg.meter.step}/${msg.meter.maxSteps || 15}步` : ''}
              {msg.meter.elapsedMs ? ` · ${formatElapsed(msg.meter.elapsedMs)}` : ''}
              {msg.meter.ctxChars ? ` · ${(msg.meter.ctxChars / 1000).toFixed(1)}k` : ''}
            </span>
          )}
          {isBusy && (
            <span className="fd-status-pill tone-accent">
              <Loader2 size={11} className="fd-spin" />
              <span>{msg.status === 'delegating' ? '调度执行中' : msg.status === 'synthesizing' ? '整理汇报' : '推演中'}</span>
            </span>
          )}
          {msg.groundingCheck &&
            msg.groundingCheck.status !== 'SKIPPED' &&
            (msg.groundingCheck.revised ||
              msg.groundingCheck.status === 'FAIL' ||
              msg.groundingCheck.status === 'PASS') && (
              <span
                className={`fd-status-pill ${
                  msg.groundingCheck.revised || msg.groundingCheck.status === 'PASS' ? 'tone-ok' : 'tone-warn'
                }`}
                title={`SystemOne 汇报核实 · ${msg.groundingCheck.status}${
                  typeof msg.groundingCheck.groundedProb === 'number'
                    ? ` (p=${Math.round(msg.groundingCheck.groundedProb * 100)}%)`
                    : ''
                }${msg.groundingCheck.latencyMs ? ` · ${msg.groundingCheck.latencyMs}ms` : ''}`}
              >
                {msg.groundingCheck.revised
                  ? '已按证据修订'
                  : msg.groundingCheck.status === 'PASS'
                    ? '证据已核实'
                    : '依据告警'}
              </span>
            )}
          {reusedCount > 0 && (
            <span className="fd-status-pill tone-ok" title="复用已有完成产物，未重复启动 Worker">
              已复用已有产物{reusedCount > 1 ? ` ${reusedCount}` : ''}
            </span>
          )}
          {bgTailCount > 0 && (
            <span className="fd-status-pill tone-warn" title="慢尾任务已转入后台继续推进">
              慢尾转后台{bgTailCount > 1 ? ` ${bgTailCount}` : ''}
            </span>
          )}
          {reconciledCount > 0 && (
            <span className="fd-status-pill tone-info" title="已从 Orca 会话回捞状态与结果">
              已从 Orca 回捞{reconciledCount > 1 ? ` ${reconciledCount}` : ''}
            </span>
          )}
          {msg.status === 'error' && <span className="fd-status-pill tone-danger">执行中断</span>}
          {msg.status === 'cancelled' && <span className="fd-status-pill tone-neutral">已停止</span>}
        </div>
      </div>

      {(live?.intro || msg.intro) && isBusy && <div className="fd-asst-intro">{live?.intro || msg.intro}</div>}

      <DelegationList msgId={msg.id} delegations={delegations} livePills={livePills} onFocusTask={onFocusTask} />

      {msg.attention && (
        <AttentionCard
          msgId={msg.id}
          spotlight={spotlightMsgId === msg.id}
          attention={msg.attention}
          answering={answering}
          onSubmit={onAnswerAttention}
          onDismiss={onDismissAttention ? () => onDismissAttention(msg.id) : undefined}
        />
      )}

      {msg.dispatchApproval && (
        <DispatchApprovalCard
          approval={msg.dispatchApproval}
          snap={snap}
          confirming={confirmingDispatch}
          onConfirm={onConfirmDispatch}
          onReject={onRejectDispatch}
        />
      )}

      {msg.content ? (
        <MarkdownBody text={msg.content} />
      ) : isBusy ? (
        <div className="fd-stream-box">
          {live?.phase === 'reply' && live.content ? (
            <div className="fd-stream-reply">
              <MarkdownBody text={live.content} streaming />
            </div>
          ) : live?.phase === 'planning_bash' ? (
            <div className="fd-thinking-row">
              <Loader2 size={13} className="fd-accent-icon fd-spin" />
              <span className="fd-thinking-text">
                {live.content ? `准备派发：${live.content}` : '正在组装 Worker 调度命令…'}
              </span>
            </div>
          ) : live?.phase === 'asking' && live.content ? (
            <div className="fd-thinking-row">
              <Sparkles size={13} className="fd-accent-icon" />
              <span className="fd-thinking-text">正在起草拍板项：{live.content}</span>
            </div>
          ) : (
            <div className="fd-thinking-row">
              <Sparkles size={13} className="fd-accent-icon" />
              <span className="fd-thinking-text">
                {live?.reasoningTail ? `思考中：${live.reasoningTail}` : '主管正在规划下一步调度…'}
              </span>
            </div>
          )}
        </div>
      ) : null}

      {msg.error && !msg.content && <div className="fd-err-banner">{msg.error}</div>}

      {msg.diffStat && (
        <div className={`fd-diff-bar${msg.reviewedAt ? ' is-reviewed' : ''}`}>
          <div className="fd-diff-bar-head">
            <span className="fd-row-gap">
              <FileDiff size={13} />
              <span>{msg.reviewedAt ? '工作区代码改动（已阅）' : '工作区已有代码改动 · 待审阅'}</span>
            </span>
            <div className="fd-row-gap">
              {!msg.reviewedAt && (
                <button type="button" className="fd-btn-ghost fd-btn-xs" onClick={onMarkReviewed}>
                  标记已阅
                </button>
              )}
              <button type="button" className="fd-btn-ghost fd-btn-xs" onClick={() => onToggleDiff(msg.id)}>
                {diffExpanded ? '收起统计' : '变更统计'}
              </button>
              <button
                type="button"
                className="fd-btn-primary fd-btn-xs"
                onClick={() => onOpenDiff(msg.worktreePath || activeThread?.worktreePath)}
              >
                打开 Diff
              </button>
            </div>
          </div>
          {diffExpanded && <pre className="fd-diff-pre mono">{msg.diffStat}</pre>}
        </div>
      )}

      {msg.probeComparison && (
        <div className="fd-probe-card">
          <div className="fd-probe-head">
            <span className="fd-status-pill tone-accent">
              <Sparkles size={11} />
              <span>
                /probe 双探针评估 ·{' '}
                {msg.probeComparison.winner === 'tie'
                  ? '平局融合'
                  : `Probe ${msg.probeComparison.winner} 胜出 (${Math.round((msg.probeComparison.confidence || 0) * 100)}%)`}
              </span>
            </span>
            <span className="fd-mem-meta">
              {msg.probeComparison.scorer === 'decision-model' ? 'Decision Model 评判' : '实证指标评判'}
              {msg.probeComparison.ledgerRecorded ? ' · 已写入 FuguNano 账本' : ''}
            </span>
          </div>
          <div className="fd-probe-grid">
            {(['A', 'B'] as const).map((side) => {
              const p = side === 'A' ? msg.probeComparison!.probeA : msg.probeComparison!.probeB
              const isWin = msg.probeComparison!.winner === side
              return (
                <div key={side} className={`fd-probe-col${isWin ? ' is-winner' : ''}`}>
                  <div className="fd-probe-col-head">
                    <span className="fd-probe-side">
                      Probe {side} · {p?.agentLabel || 'Worker'}
                    </span>
                    {typeof p?.score === 'number' && <span className="fd-mem-tag">{Math.round(p.score * 100)} 分</span>}
                  </div>
                  <div className="fd-probe-col-meta">
                    <span>{p?.status === 'done' ? '完成' : '失败'}</span>
                    {p?.testsPassed === true && <span>· 单测通过</span>}
                    {p?.testsPassed === false && <span>· 单测异常</span>}
                    {p?.elapsedMs ? <span>· {formatElapsed(p.elapsedMs)}</span> : null}
                    {p?.changedFilesCount ? <span>· {p.changedFilesCount} 改动</span> : null}
                  </div>
                </div>
              )
            })}
          </div>
          {msg.probeComparison.reason && <div className="fd-probe-reason">{msg.probeComparison.reason}</div>}
        </div>
      )}

      {msg.memoryProposal && (
        <MemoryProposalCard
          proposal={msg.memoryProposal}
          busy={memfwBusyMsgId === msg.id}
          onConfirm={(items, opts) => onConfirmMemfwProposal(msg.id, msg.memoryProposal!.id, items, opts)}
          onDismiss={() => onDismissMemfwProposal(msg.id, msg.memoryProposal!.id)}
          onUndoItem={(memoryId) => onUndoMemfwItem(msg.id, msg.memoryProposal!.id, memoryId)}
          onReopen={() => onSaveToMemfw(msg)}
        />
      )}

      {!isBusy && (msg.content || isLast) && (
        <div className="fd-msg-actions">
          {msg.content && (
            <button
              type="button"
              className="fd-action-link"
              onClick={async () => {
                const ok = await copyTextToClipboard(msg.content || '')
                onToast(ok ? '已复制回复内容' : '复制失败')
              }}
            >
              <Copy size={12} />
              <span>复制</span>
            </button>
          )}
          {msg.content && (
            <button
              type="button"
              className={`fd-action-link${msg.savedToMemfw ? ' is-ok' : ''}`}
              disabled={memfwBusyMsgId === msg.id}
              onClick={() => onSaveToMemfw(msg)}
            >
              <BookmarkPlus size={12} />
              <span>
                {memfwBusyMsgId === msg.id
                  ? '提炼中…'
                  : msg.savedToMemfw
                    ? '已存入 memfw'
                    : msg.memoryProposal?.status === 'pending'
                      ? '待确认 memfw'
                      : '存入 memfw'}
              </span>
            </button>
          )}
          {msg.content && (
            <button
              type="button"
              className={`fd-action-link${captured ? ' is-ok' : ''}`}
              title="将此轮回复/问题一键沉淀为 Promptfoo & EDD 回归用例"
              onClick={() => onCaptureRegression(msg)}
            >
              <FlaskConical size={12} />
              <span>{captured ? '已沉淀回归' : '沉淀回归'}</span>
            </button>
          )}
          {isLast && !isRunning && (
            <>
              {(msg.status === 'error' || msg.status === 'cancelled') && (
                <button
                  type="button"
                  className="fd-action-link is-accent"
                  disabled={retrying}
                  onClick={() => onRetry('resume')}
                >
                  <Play size={12} />
                  <span>{retrying ? '续跑中…' : '从断点续跑'}</span>
                </button>
              )}
              <button type="button" className="fd-action-link" disabled={retrying} onClick={() => onRetry('restart')}>
                <RotateCcw size={12} />
                <span>从头重跑</span>
              </button>
            </>
          )}
        </div>
      )}
    </article>
  )
}
