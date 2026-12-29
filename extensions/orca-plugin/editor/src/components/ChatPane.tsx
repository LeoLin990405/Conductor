import React, { useEffect, useRef, useState } from 'react'
import {
  ArrowDown,
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  History,
  Loader2,
  LocateFixed,
  ShieldAlert
} from 'lucide-react'
import { SuperAgentLogo } from '../../../ui-shared/SuperAgentLogo'
import { supervisorApi } from '../lib/supervisorApi'
import { ChatMessage, LivePillPatch, LiveStreamState, OptimisticTurn, SupervisorSnapshot } from '../lib/types'
import { AttentionCard } from './chat/AttentionCard'
import { MessageBubble, renderUserContentWithSlash } from './chat/MessageBubble'
import { InheritedHandoffBanner } from './chat/InheritedHandoffBanner'
import { SwarmPlanCard } from './chat/SwarmPlanCard'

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
  onConfirmSwarmPlan?: (params: { planId: string; planSha256: string; decision: 'approve' | 'revise' | 'cancel'; feedback?: string }) => void
  onSaveToMemfw: (msg: ChatMessage) => void
  onConfirmMemfwProposal: (msgId: string, proposalId: string, items: any[], opts?: { allowTaintedConfirm?: boolean }) => Promise<any>
  onDismissMemfwProposal: (msgId: string, proposalId: string) => Promise<void>
  onUndoMemfwItem: (msgId: string, proposalId: string, memoryId: string) => Promise<void>
  memfwBusyMsgId?: string | null
  onRetry: (mode: 'resume' | 'restart') => void
  onOpenDiff: (wtPath?: string | null) => void
  onMarkReviewed: () => void
  onOpenEvents: () => void
  onToast: (msg: string) => void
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
  onConfirmSwarmPlan,
  onSaveToMemfw,
  onConfirmMemfwProposal,
  onDismissMemfwProposal,
  onUndoMemfwItem,
  memfwBusyMsgId = null,
  onRetry,
  onOpenDiff,
  onMarkReviewed,
  onOpenEvents,
  onToast
}: ChatPaneProps) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const spotlightTimerRef = useRef<number | null>(null)
  const scrollLockUntilRef = useRef(0)
  const [scrolledUp, setScrolledUp] = useState(false)
  const [expandedDiffIds, setExpandedDiffIds] = useState<Set<string>>(() => new Set())
  const [pinnedExpanded, setPinnedExpanded] = useState(false)
  const [spotlightMsgId, setSpotlightMsgId] = useState<string | null>(null)
  const [capturedCaseIds, setCapturedCaseIds] = useState<Record<string, boolean>>({})

  const activeThread = snap.activeThread || null
  const messages = activeThread?.messages || []
  const lastMsg = messages.at(-1)
  const pendingAtt = activeThread?.pendingAttention || null
  const pendingAttMsgId = pendingAtt?.msgId || null
  const pendingAttInDom = Boolean(pendingAttMsgId && messages.some((m) => m.id === pendingAttMsgId))
  const [inlineCardVisible, setInlineCardVisible] = useState(() =>
    Boolean(pendingAttMsgId && pendingAttMsgId === lastMsg?.id)
  )
  const showPinnedAtt = Boolean(pendingAtt && pendingAttMsgId && (pinnedExpanded || !inlineCardVisible))

  const lastLive = lastMsg?.id ? liveStreams[lastMsg.id] : undefined
  const lastLiveSig = lastLive
    ? `${lastLive.phase}:${lastLive.content?.length || 0}:${lastLive.reasoningTail?.length || 0}`
    : ''

  const handleCaptureRegression = async (msg: ChatMessage) => {
    if (capturedCaseIds[msg.id]) return
    try {
      const res = await supervisorApi.captureFeedbackCase({
        kind: 'harness_gate',
        gate: msg.groundingCheck?.status === 'FAIL' ? 'grounding' : 'guard',
        expected: msg.status === 'error' || msg.groundingCheck?.status === 'FAIL' ? 'FAIL' : 'PASS',
        title: String(msg.content || '').slice(0, 120),
        projectId: (activeThread as any)?.projectName || activeThread?.worktreeName || '',
        sourceEventId: msg.id,
        input: {
          draft: String(msg.content || '').slice(0, 800),
          userConstraint: String(activeThread?.title || '')
        }
      })
      if (res?.ok) {
        setCapturedCaseIds((prev) => ({ ...prev, [msg.id]: true }))
        onToast(res.duplicate ? '该回归用例已在样本库中' : `已沉淀为回归用例（共 ${res.total ?? 1} 条）`)
      } else {
        onToast(`沉淀回归用例失败：${res?.error || '未知错误'}`)
      }
    } catch (err: any) {
      onToast(`沉淀回归用例异常：${err?.message || err}`)
    }
  }

  const toggleDiff = (msgId: string) => {
    setExpandedDiffIds((prev) => {
      const next = new Set(prev)
      if (next.has(msgId)) next.delete(msgId)
      else next.add(msgId)
      return next
    })
  }

  useEffect(() => {
    setScrolledUp(false)
    setPinnedExpanded(false)
    setSpotlightMsgId(null)
  }, [activeThread?.id])

  useEffect(() => {
    setPinnedExpanded(false)
    setInlineCardVisible(Boolean(pendingAttMsgId && pendingAttMsgId === lastMsg?.id))
  }, [pendingAttMsgId])

  useEffect(() => {
    return () => {
      if (spotlightTimerRef.current !== null) window.clearTimeout(spotlightTimerRef.current)
    }
  }, [])

  // Hide pinned attention bar automatically whenever the real inline AttentionCard is already in viewport
  useEffect(() => {
    const root = scrollRef.current
    if (!root || !pendingAttMsgId) {
      setInlineCardVisible(false)
      return
    }
    const target = root.querySelector<HTMLElement>(`[data-attention-msg-id="${CSS.escape(pendingAttMsgId)}"]`)
    if (!target) {
      setInlineCardVisible(false)
      return
    }
    if (typeof IntersectionObserver === 'undefined') {
      setInlineCardVisible(pendingAttMsgId === lastMsg?.id)
      return
    }
    const io = new IntersectionObserver(
      (entries) => {
        const entry = entries[0]
        if (!entry) return
        setInlineCardVisible(Boolean(entry.isIntersecting && entry.intersectionRatio >= 0.25))
      },
      { root, threshold: [0, 0.25, 0.5] }
    )
    io.observe(target)
    return () => io.disconnect()
  }, [pendingAttMsgId, messages.length, activeThread?.id])

  // Collapse expanded pinned drawer on Escape without closing RightRail
  useEffect(() => {
    if (!pinnedExpanded) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        setPinnedExpanded(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [pinnedExpanded])

  useEffect(() => {
    if (scrolledUp || Date.now() < scrollLockUntilRef.current || !scrollRef.current) return
    const rafId = window.requestAnimationFrame(() => {
      if (scrollRef.current && Date.now() >= scrollLockUntilRef.current) {
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight
      }
    })
    return () => window.cancelAnimationFrame(rafId)
  }, [activeThread?.id, messages.length, lastMsg?.content?.length, lastLiveSig, optimisticTurn?.createdAt, scrolledUp])

  const handleScroll = () => {
    const el = scrollRef.current
    if (!el || Date.now() < scrollLockUntilRef.current) return
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 72
    setScrolledUp(!nearBottom)
  }

  const scrollToBottom = () => {
    scrollLockUntilRef.current = 0
    setScrolledUp(false)
    if (scrollRef.current) {
      scrollRef.current.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' })
    }
  }

  const scrollToAttention = (msgId: string) => {
    const root = scrollRef.current
    const el =
      root?.querySelector<HTMLElement>(`[data-attention-msg-id="${CSS.escape(msgId)}"]`) ||
      root?.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(msgId)}"]`)
    if (root && el) {
      scrollLockUntilRef.current = Date.now() + 1200
      setPinnedExpanded(false)
      setScrolledUp(true)
      const targetTop = Math.max(
        0,
        el.getBoundingClientRect().top -
          root.getBoundingClientRect().top +
          root.scrollTop -
          Math.max(36, (root.clientHeight - el.offsetHeight) / 2)
      )
      root.scrollTo({ top: targetTop, behavior: 'smooth' })
      setSpotlightMsgId(null)
      window.requestAnimationFrame(() => setSpotlightMsgId(msgId))
      if (spotlightTimerRef.current !== null) window.clearTimeout(spotlightTimerRef.current)
      spotlightTimerRef.current = window.setTimeout(() => {
        spotlightTimerRef.current = null
        setSpotlightMsgId(null)
      }, 1900)
    } else {
      setPinnedExpanded(true)
      onToast('原拍板卡位于已折叠的历史轮次，已直接为你展开就地拍板')
    }
  }

  const isEmpty = messages.length === 0 && !optimisticTurn

  return (
    <div className="fd-chat-pane">
      {showPinnedAtt && pendingAtt && (
        <div
          className={`fd-pinned-wrap${pinnedExpanded ? ' is-expanded' : ''}`}
          data-pinned-attention-open={pinnedExpanded ? '1' : undefined}
        >
          <div className="fd-pinned-bar">
            <button
              type="button"
              className="fd-pinned-bar-text"
              onClick={() => setPinnedExpanded((v) => !v)}
              title={pinnedExpanded ? '收起拍板面板' : `${pendingAtt.attention.question}\n（点击就地展开拍板）`}
              aria-expanded={pinnedExpanded}
            >
              <ShieldAlert size={13} className="fd-pinned-icon" />
              <span className="fd-status-pill tone-danger">待拍板</span>
              <span className="fd-pinned-q">{pendingAtt.attention.question}</span>
            </button>
            <div className="fd-pinned-actions">
              {onDismissAttention && (
                <button
                  type="button"
                  className="fd-btn-ghost fd-btn-xs"
                  disabled={answering}
                  onClick={() => {
                    setPinnedExpanded(false)
                    onDismissAttention(pendingAtt.msgId)
                  }}
                  title="标记此旧拍板为已跳过，不再提醒"
                >
                  跳过
                </button>
              )}
              <button
                type="button"
                className="fd-btn-ghost fd-btn-xs"
                onClick={() => scrollToAttention(pendingAtt.msgId)}
                title={pendingAttInDom ? '滚动到原拍板卡位置并高亮' : '原轮次已折叠，点击就地展开拍板'}
              >
                <LocateFixed size={11} />
                <span>定位</span>
              </button>
              <button
                type="button"
                className={pinnedExpanded ? 'fd-btn-ghost fd-btn-xs' : 'fd-btn-primary fd-btn-xs'}
                onClick={() => setPinnedExpanded((v) => !v)}
                aria-expanded={pinnedExpanded}
              >
                <span>{pinnedExpanded ? '收起' : '展开拍板'}</span>
                {pinnedExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
              </button>
            </div>
          </div>
          {pinnedExpanded && (
            <div className="fd-pinned-drawer">
              <AttentionCard
                attention={pendingAtt.attention}
                answering={answering}
                embedded
                onSubmit={(answer, saveMem) => {
                  setPinnedExpanded(false)
                  onAnswerAttention(answer, saveMem)
                }}
                onDismiss={
                  onDismissAttention
                    ? () => {
                        setPinnedExpanded(false)
                        onDismissAttention(pendingAtt.msgId)
                      }
                    : undefined
                }
              />
            </div>
          )}
        </div>
      )}

      <div ref={scrollRef} className="fd-messages-scroll" onScroll={handleScroll}>
        <div className="fd-messages-col">
          {isEmpty ? (
            <div className="fd-empty-desk">
              <div className="fd-empty-head">
                <div className="fd-empty-mark">
                  <SuperAgentLogo size={26} />
                </div>
                <h1>今天想推进什么？</h1>
                <p>
                  Freehand 纯调度工作台 · 左侧专注对话与决策，多厂并行 Worker 实时轨迹与日志常驻右侧任务台。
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

              {messages.map((msg, idx) => (
                <MessageBubble
                  key={msg.id}
                  msg={msg}
                  isLast={idx === messages.length - 1}
                  snap={snap}
                  liveStreams={liveStreams}
                  livePills={livePills}
                  isRunning={isRunning}
                  retrying={retrying}
                  answering={answering}
                  confirmingDispatch={confirmingDispatch}
                  spotlightMsgId={spotlightMsgId}
                  diffExpanded={expandedDiffIds.has(msg.id)}
                  captured={Boolean(capturedCaseIds[msg.id])}
                  memfwBusyMsgId={memfwBusyMsgId}
                  onToggleDiff={toggleDiff}
                  onFocusTask={onFocusTask}
                  onAnswerAttention={onAnswerAttention}
                  onDismissAttention={onDismissAttention}
                  onConfirmDispatch={onConfirmDispatch}
                  onRejectDispatch={onRejectDispatch}
                  onSaveToMemfw={onSaveToMemfw}
                  onConfirmMemfwProposal={onConfirmMemfwProposal}
                  onDismissMemfwProposal={onDismissMemfwProposal}
                  onUndoMemfwItem={onUndoMemfwItem}
                  onCaptureRegression={handleCaptureRegression}
                  onRetry={onRetry}
                  onOpenDiff={onOpenDiff}
                  onMarkReviewed={onMarkReviewed}
                  onToast={onToast}
                />
              ))}

              {activeThread?.inheritedHandoffs && activeThread.inheritedHandoffs.length > 0 && <InheritedHandoffBanner handoffs={activeThread.inheritedHandoffs} />}
              {activeThread?.pendingSwarmPlan && onConfirmSwarmPlan && (
                <SwarmPlanCard plan={activeThread.pendingSwarmPlan} pipeline={activeThread.wavePipeline || null} busy={confirmingDispatch} onConfirm={onConfirmSwarmPlan} onFocusJob={(jobId) => onFocusTask({ jobId, tab: 'raw' })} />
              )}
              {optimisticTurn && (!optimisticTurn.threadId || optimisticTurn.threadId === activeThread?.id) && (
                <>
                  <article className="fd-msg fd-msg--user is-optimistic">
                    <div className="fd-user-bubble">{renderUserContentWithSlash(optimisticTurn.text)}</div>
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
