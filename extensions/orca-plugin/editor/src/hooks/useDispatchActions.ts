import { useState } from 'react'
import { PromptRefinerConfirmPayload } from '../components/PromptRefinerCard'
import { WorkbenchView } from '../components/TopBar'
import { supervisorApi } from '../lib/supervisorApi'
import {
  ChatMessage,
  OptimisticTurn,
  PromptRefineResponse,
  PromptRefinementDraft,
  SupervisorSnapshot
} from '../lib/types'

interface UseDispatchActionsOptions {
  activeThreadId: string | null
  setActiveThreadId: (id: string | null) => void
  snap: SupervisorSnapshot | null
  worktree: string
  brainId: string
  targetHost: string
  applyIncomingSnapshot: (next: SupervisorSnapshot, opts?: { forcePickers?: boolean }) => void
  resetThreadLiveState: () => void
  setSelectedTaskKey: (key: string | null) => void
  setView: (v: WorkbenchView) => void
  toast: (text: string) => void
}

export function useDispatchActions({
  activeThreadId,
  setActiveThreadId,
  snap,
  worktree,
  brainId,
  targetHost,
  applyIncomingSnapshot,
  resetThreadLiveState,
  setSelectedTaskKey,
  setView,
  toast
}: UseDispatchActionsOptions) {
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const [answering, setAnswering] = useState(false)
  const [confirmingDispatch, setConfirmingDispatch] = useState(false)
  const [memfwBusyMsgId, setMemfwBusyMsgId] = useState<string | null>(null)
  const [probingFleet, setProbingFleet] = useState(false)
  const [optimisticTurn, setOptimisticTurn] = useState<OptimisticTurn | null>(null)
  const [refinerResponse, setRefinerResponse] = useState<PromptRefineResponse | null>(null)
  const [refiningPrompt, setRefiningPrompt] = useState(false)
  const [autoRefineShort, setAutoRefineShort] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('conductor:autoRefineShort') === '1'
    } catch {
      return false
    }
  })

  const sendMessage = async (overrideText?: string, opts?: { entryConfirmed?: boolean }) => {
    const text = (overrideText ?? draft).trim()
    if (!text || sending) return
    const savedDraft = overrideText === undefined ? draft : null
    const wasBusy = Boolean(activeThreadId && (snap?.runningThreadIds || []).includes(activeThreadId))
    setSending(true)
    if (overrideText === undefined) setDraft('')
    setOptimisticTurn({ threadId: activeThreadId, text, createdAt: Date.now(), queued: wasBusy })
    try {
      const res = await supervisorApi.send({
        threadId: activeThreadId,
        text,
        worktreeSelector: worktree,
        brainId,
        targetHost,
        entryConfirmed: Boolean(opts?.entryConfirmed)
      })
      setOptimisticTurn(null)
      if (res?.threadId) setActiveThreadId(res.threadId)
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
    } catch (err: any) {
      setOptimisticTurn(null)
      if (savedDraft !== null) setDraft(savedDraft)
      toast(`发送失败：${err?.message || err}`)
    } finally {
      setSending(false)
    }
  }

  const handleToggleAutoRefineShort = (next: boolean) => {
    setAutoRefineShort(next)
    try {
      window.localStorage.setItem('conductor:autoRefineShort', next ? '1' : '0')
    } catch {
      // ignore storage errors
    }
  }

  const handleRequestRefine = async (rawText?: string) => {
    const clean = String(rawText ?? draft).trim()
    if (!clean || refiningPrompt || sending) return
    setRefiningPrompt(true)
    try {
      const res = await supervisorApi.refinePrompt({
        threadId: activeThreadId,
        worktreeSelector: worktree,
        rawText: clean
      })
      if (res?.ok && res.draft) setRefinerResponse(res)
      else toast(`提示词优化失败：${res?.error || '未返回补全结果'}`)
    } catch (err: any) {
      toast(`提示词优化失败：${err?.message || err}`)
    } finally {
      setRefiningPrompt(false)
    }
  }

  const handleReRefine = async (tweakInstruction: string, currentDraft: PromptRefinementDraft) => {
    const cleanTweak = tweakInstruction.trim()
    if (!cleanTweak || refiningPrompt) return
    setRefiningPrompt(true)
    try {
      const res = await supervisorApi.refinePrompt({
        threadId: activeThreadId,
        worktreeSelector: worktree,
        rawText: currentDraft.originalPrompt,
        tweakInstruction: cleanTweak,
        currentDraft
      })
      if (res?.ok && res.draft) setRefinerResponse(res)
      else toast(`提示词重写失败：${res?.error || '未返回补全结果'}`)
    } catch (err: any) {
      toast(`提示词重写失败：${err?.message || err}`)
    } finally {
      setRefiningPrompt(false)
    }
  }

  const handleConfirmRefine = async (payload: PromptRefinerConfirmPayload) => {
    setRefinerResponse(null)
    setDraft('')
    supervisorApi
      .commitPromptRefinement({
        threadId: activeThreadId,
        action: 'confirm',
        selectedDimensions: payload.selectedDimensions,
        removedDimensions: payload.removedDimensions,
        addedDimensions: payload.addedDimensions,
        tweakInstruction: payload.tweakInstruction,
        originalPrompt: payload.draft.originalPrompt,
        finalPrompt: payload.finalPrompt
      })
      .catch(() => {})
    await sendMessage(payload.finalPrompt, { entryConfirmed: true })
  }

  const handleSendOriginalFromRefine = async (refinedDraft: PromptRefinementDraft) => {
    const raw = refinedDraft.originalPrompt || draft.trim()
    setRefinerResponse(null)
    setDraft('')
    supervisorApi
      .commitPromptRefinement({
        threadId: activeThreadId,
        action: 'send_original',
        originalPrompt: raw
      })
      .catch(() => {})
    if (raw) await sendMessage(raw)
  }

  const handleCancelRefine = () => setRefinerResponse(null)

  const handleNewThread = async () => {
    try {
      const res = await supervisorApi.newThread({ worktreeSelector: 'active', brainId, targetHost })
      if (res?.thread?.id) setActiveThreadId(res.thread.id)
      setSelectedTaskKey(null)
      resetThreadLiveState()
      setRefinerResponse(null)
      setView('chat')
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot, { forcePickers: true })
    } catch (err: any) {
      toast(`新建失败：${err?.message || err}`)
    }
  }

  const handleDeleteThread = async (id: string) => {
    try {
      const res = await supervisorApi.deleteThread(id)
      if (res?.snapshot) {
        setActiveThreadId(res.snapshot.activeThread?.id || null)
        applyIncomingSnapshot(res.snapshot, { forcePickers: true })
      }
      toast('已删除对话')
    } catch (err: any) {
      toast(`删除失败：${err?.message || err}`)
    }
  }

  const handleCancelTurn = async () => {
    if (!activeThreadId) return
    try {
      const res = await supervisorApi.cancelTurn(activeThreadId)
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      toast(res?.alreadySettled ? '已同步最新状态' : '已停止主管当前轮次')
    } catch (err: any) {
      toast(`停止失败：${err?.message || err}`)
    }
  }

  const handleCancelJob = async (jobId: string) => {
    try {
      const res = await supervisorApi.cancelJob(jobId)
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      toast(res?.ok ? '已停止该后台任务' : res?.error || '该任务已结束')
    } catch (err: any) {
      toast(`停止失败：${err?.message || err}`)
    }
  }

  const handleCancelAllJobs = async () => {
    try {
      const res = await supervisorApi.cancelAllJobs(activeThreadId)
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      toast(res?.cancelledCount > 0 ? `已停止 ${res.cancelledCount} 个后台任务` : '当前无运行中的后台任务')
    } catch (err: any) {
      toast(`一键全停失败：${err?.message || err}`)
    }
  }

  const handleExtendJob = async (jobId: string, extraSec: number) => {
    try {
      const res = await supervisorApi.extendJob(jobId, extraSec)
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      toast(res?.ok ? `已续时 +${Math.round(extraSec / 60)} 分钟` : res?.error || '暂不可续时')
    } catch (err: any) {
      toast(`续时失败：${err?.message || err}`)
    }
  }

  const handleSetPrefs = async (patch: { asyncWorkers?: boolean; autoContinueOnWakeup?: boolean }) => {
    try {
      const res = await supervisorApi.setThreadPrefs({ threadId: activeThreadId, ...patch })
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
    } catch (err: any) {
      toast(`切换模式失败：${err?.message || err}`)
    }
  }

  const handleSavePolicy = async (patch: Record<string, any>) => {
    try {
      const res = await supervisorApi.saveRoleBindings({ threadId: activeThreadId, ...patch })
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      toast('已更新配队与策略')
    } catch (err: any) {
      toast(`保存策略失败：${err?.message || err}`)
    }
  }

  const handleAnswerAttention = async (answer: string, saveToMemfw: boolean) => {
    setAnswering(true)
    try {
      const res = await supervisorApi.answerAttention({
        threadId: activeThreadId,
        answer,
        brainId,
        targetHost,
        saveToMemfw
      })
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
    } catch (err: any) {
      toast(`提交拍板失败：${err?.message || err}`)
    } finally {
      setAnswering(false)
    }
  }

  const handleDismissAttention = async (msgId?: string | null) => {
    setAnswering(true)
    try {
      const res = await supervisorApi.dismissAttention({ threadId: activeThreadId, msgId: msgId || null })
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      toast('已跳过该拍板项')
    } catch (err: any) {
      toast(`跳过失败：${err?.message || err}`)
    } finally {
      setAnswering(false)
    }
  }

  const handleConfirmDispatch = async (items: any[], rememberRole: boolean) => {
    setConfirmingDispatch(true)
    try {
      const res = await supervisorApi.confirmDispatch({ threadId: activeThreadId, items, rememberRole })
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      toast('已按确认配置派发')
    } catch (err: any) {
      toast(`确认派发失败：${err?.message || err}`)
    } finally {
      setConfirmingDispatch(false)
    }
  }

  const handleRejectDispatch = async (reason: string) => {
    setConfirmingDispatch(true)
    try {
      const res = await supervisorApi.rejectDispatch({ threadId: activeThreadId, reason })
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      toast('已取消本步派发')
    } catch (err: any) {
      toast(`取消失败：${err?.message || err}`)
    } finally {
      setConfirmingDispatch(false)
    }
  }

  const handleConfirmSwarmPlan = async (params: {
    planId: string
    planSha256: string
    decision: 'approve' | 'revise' | 'cancel'
    feedback?: string
  }) => {
    setConfirmingDispatch(true)
    try {
      const res = await supervisorApi.confirmSwarmPlan({ threadId: activeThreadId, ...params })
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      if (!res?.ok) {
        toast(res?.error || '蜂群计划操作未生效')
      } else if (params.decision === 'approve') {
        toast('已批准计划，正在并发启动 Wave 1 蜂群')
      } else if (params.decision === 'revise') {
        toast('已交回 Planner 按你的意见修订计划')
      } else {
        toast('已取消该蜂群计划')
      }
    } catch (err: any) {
      toast(`蜂群计划操作失败：${err?.message || err}`)
    } finally {
      setConfirmingDispatch(false)
    }
  }

  const handleSaveToMemfw = async (msg: ChatMessage) => {
    setMemfwBusyMsgId(msg.id)
    try {
      const res = await supervisorApi.memfwPropose({
        threadId: activeThreadId,
        msgId: msg.id,
        source: 'user_click'
      })
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      if (res?.ok) {
        const n = res?.proposal?.items?.length || 1
        toast(`已提炼 ${n} 条 memfw 记忆草案，请在对话卡片中勾选确认写入`)
      } else {
        toast(res?.error || '未能生成记忆确认草案')
      }
    } catch (err: any) {
      toast(`提炼 memfw 草案失败：${err?.message || err}`)
    } finally {
      setMemfwBusyMsgId(null)
    }
  }

  const handleConfirmMemfwProposal = async (
    msgId: string,
    proposalId: string,
    items: any[],
    opts?: { allowTaintedConfirm?: boolean }
  ) => {
    setMemfwBusyMsgId(msgId)
    try {
      const res = await supervisorApi.memfwConfirmProposal({
        threadId: activeThreadId,
        msgId,
        proposalId,
        items,
        ...(opts?.allowTaintedConfirm ? { allowTaintedConfirm: true } : {})
      })
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      if (res?.partialCommit && res?.requiresSecondConfirm) {
        const w = Number(res.writtenCount || 0)
        const b = Array.isArray(res.blockedTaintedIds) ? res.blockedTaintedIds.length : 1
        toast(`已写入 ${w} 条安全项；仍有 ${b} 条疑似污染项需在卡片内二次确认`)
      } else if (res?.requiresSecondConfirm) {
        toast('检测到疑似污染提案，请在卡片内核对风险并完成二次确认')
      } else if (res?.ok) {
        const w = Number(res.writtenCount || 0)
        const s = Number(res.supersededCount || 0)
        const f = Number(res.failedCount || 0)
        toast(`已确认写入 memfw ${w} 条${s > 0 ? `（含替换 ${s} 条）` : ''}${f > 0 ? `，失败 ${f} 条` : ''}`)
      } else {
        toast(res?.error || '写入 memfw 失败')
      }
      return res
    } catch (err: any) {
      toast(`确认写入 memfw 失败：${err?.message || err}`)
      return null
    } finally {
      setMemfwBusyMsgId(null)
    }
  }

  const handleDismissMemfwProposal = async (msgId: string, proposalId: string) => {
    setMemfwBusyMsgId(msgId)
    try {
      const res = await supervisorApi.memfwDismissProposal({ threadId: activeThreadId, msgId, proposalId })
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      toast('已跳过本次 memfw 记忆写入')
    } catch (err: any) {
      toast(`跳过失败：${err?.message || err}`)
    } finally {
      setMemfwBusyMsgId(null)
    }
  }

  const handleUndoMemfwItem = async (msgId: string, proposalId: string, memoryId: string) => {
    setMemfwBusyMsgId(msgId)
    try {
      const res = await supervisorApi.memfwUndoItem({ threadId: activeThreadId, msgId, proposalId, memoryId })
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      toast(res?.ok ? `已撤销删除记忆 #${memoryId.slice(0, 10)}` : res?.error || '撤销失败')
    } catch (err: any) {
      toast(`撤销失败：${err?.message || err}`)
    } finally {
      setMemfwBusyMsgId(null)
    }
  }

  const handleRetry = async (mode: 'resume' | 'restart') => {
    setRetrying(true)
    try {
      const res = await supervisorApi.retry({ threadId: activeThreadId, brainId, targetHost, mode })
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      toast(mode === 'resume' ? '已从断点续跑' : '已从头重跑')
    } catch (err: any) {
      toast(`重试失败：${err?.message || err}`)
    } finally {
      setRetrying(false)
    }
  }

  const handleOpenDiff = async (wtPath?: string | null) => {
    try {
      const res = await supervisorApi.openDiff(wtPath || '')
      toast(res?.ok ? '已在 Orca 中打开变更 Diff' : `打开 Diff 失败：${res?.error || '无未提交改动'}`)
    } catch (err: any) {
      toast(`打开 Diff 失败：${err?.message || err}`)
    }
  }

  const handleMarkReviewed = async () => {
    try {
      const res = await supervisorApi.markReviewed(activeThreadId)
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      toast('已标记为已阅')
    } catch (err: any) {
      toast(`操作失败：${err?.message || err}`)
    }
  }

  const handleProbeFleet = async () => {
    setProbingFleet(true)
    try {
      const res = await supervisorApi.probeFleet({ force: true, threadId: activeThreadId })
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      toast('机队连通性探测完成')
    } catch (err: any) {
      toast(`探测失败：${err?.message || err}`)
    } finally {
      setProbingFleet(false)
    }
  }

  const handleRenameThread = async (threadId: string, title: string) => {
    const clean = title.trim()
    if (!clean) return
    try {
      const res = await supervisorApi.renameThread(threadId, clean)
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      if (res?.ok) toast('已重命名对话')
      else toast(res?.error || '重命名失败')
    } catch (err: any) {
      toast(`重命名失败：${err?.message || err}`)
    }
  }

  const handleAcknowledgeThread = async (threadId: string) => {
    try {
      const res = await supervisorApi.markReviewed(threadId)
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      toast('已清除该条提醒')
    } catch (err: any) {
      toast(`操作失败：${err?.message || err}`)
    }
  }

  const handleDistillExperience = async () => {
    try {
      const res = await supervisorApi.distillExperience()
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      toast(res?.ok ? '已完成编排经验提炼' : res?.error || '样本不足')
    } catch (err: any) {
      toast(`经验提炼失败：${err?.message || err}`)
    }
  }

  const handlePromoteRule = async (ruleId: string) => {
    try {
      const res = await supervisorApi.promoteRule(ruleId, true)
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      toast(res?.ok === false ? res?.error || '晋升规则失败' : '规则已晋升并同步 memfw')
    } catch (err: any) {
      toast(`晋升规则失败：${err?.message || err}`)
    }
  }

  const handleRejectRule = async (ruleId: string) => {
    try {
      const res = await supervisorApi.rejectRule(ruleId)
      if (res?.snapshot) applyIncomingSnapshot(res.snapshot)
      toast(res?.ok === false ? res?.error || '退役规则失败' : '规则已退役')
    } catch (err: any) {
      toast(`退役规则失败：${err?.message || err}`)
    }
  }

  return {
    draft,
    setDraft,
    sending,
    retrying,
    answering,
    confirmingDispatch,
    memfwBusyMsgId,
    probingFleet,
    optimisticTurn,
    refinerResponse,
    setRefinerResponse,
    refiningPrompt,
    autoRefineShort,
    sendMessage,
    handleToggleAutoRefineShort,
    handleRequestRefine,
    handleReRefine,
    handleConfirmRefine,
    handleSendOriginalFromRefine,
    handleCancelRefine,
    handleNewThread,
    handleDeleteThread,
    handleCancelTurn,
    handleCancelJob,
    handleCancelAllJobs,
    handleExtendJob,
    handleSetPrefs,
    handleSavePolicy,
    handleAnswerAttention,
    handleDismissAttention,
    handleConfirmDispatch,
    handleRejectDispatch,
    handleConfirmSwarmPlan,
    handleSaveToMemfw,
    handleConfirmMemfwProposal,
    handleDismissMemfwProposal,
    handleUndoMemfwItem,
    handleRetry,
    handleOpenDiff,
    handleMarkReviewed,
    handleProbeFleet,
    handleRenameThread,
    handleAcknowledgeThread,
    handleDistillExperience,
    handlePromoteRule,
    handleRejectRule
  }
}
