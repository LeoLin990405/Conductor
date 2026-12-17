import React, { useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowDown,
  ArrowUpRight,
  BookmarkPlus,
  Check,
  CheckCircle2,
  ChevronRight,
  Copy,
  FileDiff,
  GitBranch,
  History,
  Loader2,
  Play,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  XCircle
} from 'lucide-react'
import { copyTextToClipboard, formatElapsed } from '../../../ui-shared/ipc'
import { AgentBadge, VendorIcon } from '../../../ui-shared/VendorIcon'
import {
  AttentionPayload,
  ChatMessage,
  DelegationPill,
  DispatchApproval,
  LivePillPatch,
  LiveStreamState,
  OptimisticTurn,
  SupervisorSnapshot
} from '../lib/types'
import { MarkdownBody } from './MarkdownBody'

const QUICK_STARTS = [
  { title: '盘点仓库现状', desc: '只读梳理目录结构、近期提交与潜在风险，先给方案再动手' },
  { title: '审查改动并补单测', desc: '检查当前分支变更的边界问题，补齐单元测试并安排跨厂复核' },
  { title: '定位报错并修复验证', desc: '排查最近失败的测试或运行错误，做最小修复并跑通套件' },
  { title: '架构与依赖体检', desc: '只读评估核心模块耦合与性能热点，输出前 5 项优先改进点' }
]

interface ChatPaneProps {
  snap: SupervisorSnapshot
  liveStreams: Record<string, LiveStreamState>
  livePills: Record<string, LivePillPatch>
  optimisticTurn: OptimisticTurn | null
  isRunning: boolean
  retrying: boolean
  answering: boolean
  confirmingDispatch: boolean
  onQuickPrompt: (text: string) => void
  onFocusTask: (params: { msgId?: string | null; pillKey?: string | null; jobId?: string | null; tab?: 'trace' | 'files' | 'raw' }) => void
  onAnswerAttention: (answer: string, saveToMemfw: boolean) => void
  onDismissAttention?: (msgId?: string | null) => void
  onConfirmDispatch: (items: any[], rememberRole: boolean) => void
  onRejectDispatch: (reason: string) => void
  onSaveToMemfw: (msg: ChatMessage) => void
  onRetry: (mode: 'resume' | 'restart') => void
  onOpenDiff: (wtPath?: string | null) => void
  onMarkReviewed: () => void
  onOpenEvents: () => void
  onToast: (msg: string) => void
}

function LiveClock({ startedAt, fallbackMs }: { startedAt?: number | null; fallbackMs?: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!startedAt) return
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [startedAt])
  const ms = startedAt ? Math.max(Number(fallbackMs || 0), now - startedAt) : Number(fallbackMs || 0)
  return <span className="mono tnum">{formatElapsed(ms)}</span>
}

function TaskChip({
  msgId,
  pill,
  patch,
  onFocus
}: {
  msgId: string
  pill: DelegationPill
  patch?: LivePillPatch
  onFocus: () => void
}) {
  const status = patch?.status || pill.status
  const agentId = patch?.agentId || pill.agentId
  const agentLabel = patch?.agentLabel || pill.agentLabel || agentId
  const vendor = patch?.vendor || pill.vendor
  const modelUsed = patch?.modelUsed || pill.modelUsed
  const tail = patch?.progressTail || pill.progressTail
  const isWorking = status === 'working'
  const isDone = status === 'done'
  const isFailed = status === 'failed'
  const filesCount = pill.changedFileCount || pill.changedFiles?.length || 0

  return (
    <button
      type="button"
      className={`fd-task-chip is-${status}`}
      onClick={onFocus}
      title="点击在右侧任务台查看实时轨迹、改动文件与完整日志"
    >
      <div className="fd-task-chip-main">
        <span className={`fd-task-chip-icon is-${status}`}>
          {isWorking ? (
            <Loader2 size={13} className="fd-spin" />
          ) : isDone ? (
            <CheckCircle2 size={13} />
          ) : isFailed ? (
            <XCircle size={13} />
          ) : (
            <AlertTriangle size={13} />
          )}
        </span>
        <span className="fd-task-chip-title">{pill.title || '后台任务'}</span>
        <div className="fd-task-chip-right">
          <AgentBadge agentId={agentId} agentLabel={agentLabel} vendor={vendor} size={12} />
          {modelUsed && <span className="fd-chip-meta mono">{modelUsed}</span>}
          {pill.reviewVerdict && (
            <span className={`fd-verdict-tag is-${pill.reviewVerdict.toLowerCase()}`}>
              {pill.reviewVerdict === 'APPROVE' ? '通过' : pill.reviewVerdict === 'REJECT' ? '驳回' : '建议修改'}
            </span>
          )}
          {filesCount > 0 && <span className="fd-chip-meta tnum">{filesCount} 文件</span>}
          <span className="fd-chip-time">
            {isWorking ? (
              <LiveClock startedAt={pill.startedAt} fallbackMs={pill.elapsedMs} />
            ) : (
              <span className="mono tnum">{formatElapsed(pill.elapsedMs)}</span>
            )}
          </span>
          <ChevronRight size={12} className="fd-muted-icon" />
        </div>
      </div>
      {isWorking && tail && <div className="fd-task-chip-tail mono">{tail.split('\n').at(-1)}</div>}
      {isFailed && pill.error && <div className="fd-task-chip-err">{pill.error}</div>}
    </button>
  )
}

function AttentionCard({
  attention,
  answering,
  onSubmit,
  onDismiss
}: {
  attention: AttentionPayload
  answering: boolean
  onSubmit: (answer: string, saveToMemfw: boolean) => void
  onDismiss?: () => void
}) {
  const [custom, setCustom] = useState('')
  const [saveMem, setSaveMem] = useState(false)
  const answered = Boolean(attention.answeredAt)

  return (
    <div className={`fd-decision-card${answered ? ' is-answered' : ''}`}>
      <div className="fd-decision-head">
        <span className={`fd-status-pill ${answered ? 'tone-ok' : 'tone-danger'}`}>
          {answered ? '已拍板' : '需你拍板'}
        </span>
        {attention.context && <span className="fd-decision-ctx">{attention.context}</span>}
      </div>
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
            {onDismiss && (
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

function DispatchApprovalCard({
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
  const [drafts, setDrafts] = useState<Record<number, { agentId: string; model: string; mode: string; effort: string; context: string }>>(() => {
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
        <span className={`fd-status-pill ${settled ? 'tone-ok' : 'tone-warn'}`}>
          {settled ? (approval.decision === 'rejected' ? '已取消派发' : '已确认派发') : '派前配队确认'}
        </span>
        <span className="fd-decision-ctx">可微调 Agent、模型、思考强度与上下文窗口后再放行</span>
      </div>

      <div className="fd-dispatch-items">
        {(approval.items || []).map((it) => {
          const d = drafts[it.index] || { agentId: it.agentId || 'auto', model: it.model || '', mode: it.mode || 'build', effort: it.effort || 'medium', context: it.context || 'auto' }
          const update = (patch: Partial<typeof d>) => setDrafts((prev) => ({ ...prev, [it.index]: { ...d, ...patch } }))
          const modelSuggestions = snap.agentModels?.[d.agentId] || []
          return (
            <div key={it.index} className="fd-dispatch-row">
              <div className="fd-dispatch-row-head">
                <span className="fd-dispatch-role">{it.role}</span>
                <span className="fd-dispatch-label">{it.label}</span>
              </div>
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
                    {modelSuggestions.map((m) => (
                      <option key={m} value={m} />
                    ))}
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

export function ChatPane({
  snap,
  liveStreams,
  livePills,
  optimisticTurn,
  isRunning,
  retrying,
  answering,
  confirmingDispatch,
  onQuickPrompt,
  onFocusTask,
  onAnswerAttention,
  onDismissAttention,
  onConfirmDispatch,
  onRejectDispatch,
  onSaveToMemfw,
  onRetry,
  onOpenDiff,
  onMarkReviewed,
  onOpenEvents,
  onToast
}: ChatPaneProps) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const [scrolledUp, setScrolledUp] = useState(false)
  const [expandedDiffIds, setExpandedDiffIds] = useState<Set<string>>(() => new Set())

  const activeThread = snap.activeThread || null
  const messages = activeThread?.messages || []
  const lastMsg = messages.at(-1)
  const pendingAtt = activeThread?.pendingAttention || null
  const showPinnedAtt = Boolean(pendingAtt && pendingAtt.msgId && pendingAtt.msgId !== lastMsg?.id)

  const lastLiveLen = lastMsg?.id ? liveStreams[lastMsg.id]?.content?.length || 0 : 0

  useEffect(() => {
    setScrolledUp(false)
  }, [activeThread?.id])

  useEffect(() => {
    if (!scrolledUp && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight
    }
  }, [activeThread?.id, messages.length, lastMsg?.content?.length, lastLiveLen, optimisticTurn?.createdAt, scrolledUp])

  const handleScroll = () => {
    const el = scrollRef.current
    if (!el) return
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 72
    setScrolledUp(!nearBottom)
  }

  const scrollToBottom = () => {
    setScrolledUp(false)
    if (scrollRef.current) {
      scrollRef.current.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' })
    }
  }

  const scrollToMessage = (msgId: string) => {
    const el = document.querySelector(`[data-msg-id="${CSS.escape(msgId)}"]`)
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' })
    } else {
      onToast('该拍板卡位于较早历史轮次，可在「记忆 → 事件库」查看或点击「跳过」')
    }
  }

  const isEmpty = messages.length === 0 && !optimisticTurn

  return (
    <div className="fd-chat-pane">
      {showPinnedAtt && pendingAtt && (
        <div className="fd-pinned-bar tone-danger">
          <div className="fd-pinned-bar-text">
            <ShieldAlert size={14} />
            <span className="fd-status-pill tone-danger">需你拍板</span>
            <span className="fd-pinned-q">{pendingAtt.attention.question}</span>
          </div>
          <div className="fd-row-gap">
            {onDismissAttention && (
              <button
                type="button"
                className="fd-btn-ghost fd-btn-xs"
                disabled={answering}
                onClick={() => onDismissAttention(pendingAtt.msgId)}
                title="标记此旧拍板为已跳过，不再置顶提醒"
              >
                跳过
              </button>
            )}
            <button
              type="button"
              className="fd-btn-primary fd-btn-xs"
              onClick={() => scrollToMessage(pendingAtt.msgId)}
            >
              定位拍板卡
            </button>
          </div>
        </div>
      )}

      <div ref={scrollRef} className="fd-messages-scroll" onScroll={handleScroll}>
        <div className="fd-messages-col">
          {isEmpty ? (
            <div className="fd-empty-desk">
              <div className="fd-empty-head">
                <h1>Super-Agent</h1>
                <p>
                  单窗口多模型工程调度台。左侧专注决策与对话，所有并行后台 Worker 的实时轨迹与完整日志常驻右侧任务台。
                </p>
              </div>
              <div className="fd-quick-grid">
                {QUICK_STARTS.map((q) => (
                  <button
                    key={q.title}
                    type="button"
                    className="fd-quick-card"
                    onClick={() => onQuickPrompt(`${q.title}：${q.desc}`)}
                  >
                    <div className="fd-quick-title">
                      <span>{q.title}</span>
                      <ArrowUpRight size={13} className="fd-muted-icon" />
                    </div>
                    <div className="fd-quick-desc">{q.desc}</div>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <>
              {Number(activeThread?.omittedMessageCount || 0) > 0 && (
                <div className="fd-omitted-bar">
                  <History size={12} />
                  <span>已折叠较早的 {activeThread?.omittedMessageCount} 条历史轮次以保持极速渲染</span>
                  <button type="button" className="fd-link-btn" onClick={onOpenEvents}>
                    查看完整事件库
                  </button>
                </div>
              )}

              {messages.map((msg, idx) => {
                const isLast = idx === messages.length - 1
                if (msg.role === 'user') {
                  return (
                    <article key={msg.id} data-msg-id={msg.id} className="fd-msg fd-msg--user">
                      <div className="fd-user-bubble">{msg.content}</div>
                    </article>
                  )
                }

                const isBusy = ['thinking', 'delegating', 'synthesizing'].includes(String(msg.status || ''))
                const live = isBusy ? liveStreams[msg.id] : undefined
                const delegations = msg.delegations || []
                const diffExpanded = expandedDiffIds.has(msg.id)

                return (
                  <article key={msg.id} data-msg-id={msg.id} className="fd-msg fd-msg--assistant">
                    <div className="fd-asst-head">
                      <div className="fd-asst-ident">
                        <span className="fd-asst-name">Super-Agent</span>
                        {msg.isAsyncWakeup && (
                          <button
                            type="button"
                            className={`fd-wakeup-chip ${msg.wakeupJobStatus === 'done' ? 'tone-ok' : 'tone-warn'}`}
                            title="点击在右侧任务台定位该任务详情"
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
                            <span>
                              ↳ {msg.wakeupJobTitle || '后台任务'}
                              {msg.wakeupWorkerLabel ? ` · ${msg.wakeupWorkerLabel}` : ''}
                              {msg.wakeupElapsedSec ? ` · ${formatElapsed(msg.wakeupElapsedSec * 1000)}` : ''}
                            </span>
                          </button>
                        )}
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
                        {msg.status === 'error' && <span className="fd-status-pill tone-danger">执行中断</span>}
                        {msg.status === 'cancelled' && <span className="fd-status-pill tone-neutral">已停止</span>}
                      </div>
                    </div>

                    {(live?.intro || msg.intro) && isBusy && (
                      <div className="fd-asst-intro">{live?.intro || msg.intro}</div>
                    )}

                    {delegations.length > 0 && (
                      <div className="fd-chips-stack">
                        {delegations.map((d) => (
                          <TaskChip
                            key={d.key}
                            msgId={msg.id}
                            pill={d}
                            patch={livePills[`${msg.id}:${d.key}`]}
                            onFocus={() =>
                              onFocusTask({
                                msgId: msg.id,
                                pillKey: d.key,
                                jobId: d.jobId || null,
                                tab: (d.traceCount || d.traceEvents?.length || 0) > 0 ? 'trace' : 'raw'
                              })
                            }
                          />
                        ))}
                      </div>
                    )}

                    {msg.attention && (
                      <AttentionCard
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
                            <MarkdownBody text={live.content} />
                            <span className="fd-caret" />
                          </div>
                        ) : (
                          <div className="fd-thinking-row">
                            <Sparkles size={13} className="fd-accent-icon" />
                            <span>{live?.reasoningTail ? `思考中：${live.reasoningTail.slice(-90)}` : '主管正在规划下一步调度…'}</span>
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
                            <button
                              type="button"
                              className="fd-btn-ghost fd-btn-xs"
                              onClick={() =>
                                setExpandedDiffIds((prev) => {
                                  const next = new Set(prev)
                                  if (next.has(msg.id)) next.delete(msg.id)
                                  else next.add(msg.id)
                                  return next
                                })
                              }
                            >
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
                            onClick={() => onSaveToMemfw(msg)}
                          >
                            <BookmarkPlus size={12} />
                            <span>{msg.savedToMemfw ? '已存入 memfw' : '存入 memfw'}</span>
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
                            <button
                              type="button"
                              className="fd-action-link"
                              disabled={retrying}
                              onClick={() => onRetry('restart')}
                            >
                              <RotateCcw size={12} />
                              <span>从头重跑</span>
                            </button>
                          </>
                        )}
                      </div>
                    )}
                  </article>
                )
              })}

              {optimisticTurn && (!optimisticTurn.threadId || optimisticTurn.threadId === activeThread?.id) && (
                <>
                  <article className="fd-msg fd-msg--user is-optimistic">
                    <div className="fd-user-bubble">{optimisticTurn.text}</div>
                  </article>
                  <article className="fd-msg fd-msg--assistant is-optimistic">
                    <div className="fd-asst-head">
                      <span className="fd-asst-name">Super-Agent</span>
                      <span className="fd-status-pill tone-accent">
                        <Loader2 size={11} className="fd-spin" />
                        <span>{optimisticTurn.queued ? '已排队，主管空闲后紧接处理…' : '正在调度主管…'}</span>
                      </span>
                    </div>
                  </article>
                </>
              )}
            </>
          )}
        </div>
      </div>

      {scrolledUp && (
        <button type="button" className="fd-jump-bottom" onClick={scrollToBottom}>
          <ArrowDown size={13} />
          <span>回到最新</span>
        </button>
      )}
    </div>
  )
}
