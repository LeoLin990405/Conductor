import React, { useEffect, useRef } from 'react'
import {
  ArrowRight,
  Cpu,
  FolderGit2,
  Lock,
  Send,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  Square,
  Zap
} from 'lucide-react'
import { SupervisorSnapshot } from '../lib/types'

const CONFIRM_CYCLE = ['off', 'smart', 'writes', 'always'] as const
const CONFIRM_LABELS: Record<string, string> = {
  off: '直跑',
  smart: '智能确认',
  writes: '改码确认',
  always: '每次确认'
}

interface ComposerDockProps {
  snap: SupervisorSnapshot
  draft: string
  onDraftChange: (v: string) => void
  worktree: string
  onWorktreeChange: (v: string) => void
  targetHost: string
  onTargetHostChange: (v: string) => void
  brainId: string
  onBrainIdChange: (v: string) => void
  sending: boolean
  isRunning: boolean
  errorBanner: string | null
  onSend: () => void
  onCancelTurn: () => void
  onCancelAllJobs: () => void
  onOpenTasksRail: () => void
  onOpenRolesRail: () => void
  onToggleConfirmMode: (nextMode: string) => void
  onToggleAsync: (next: boolean) => void
  onToggleAutoContinue: (next: boolean) => void
}

export function ComposerDock({
  snap,
  draft,
  onDraftChange,
  worktree,
  onWorktreeChange,
  targetHost,
  onTargetHostChange,
  brainId,
  onBrainIdChange,
  sending,
  isRunning,
  errorBanner,
  onSend,
  onCancelTurn,
  onCancelAllJobs,
  onOpenTasksRail,
  onOpenRolesRail,
  onToggleConfirmMode,
  onToggleAsync,
  onToggleAutoContinue
}: ComposerDockProps) {
  const taRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    const el = taRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(180, Math.max(44, el.scrollHeight))}px`
  }, [draft])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return
      if (document.querySelector('[role="dialog"]')) return
      const tag = (document.activeElement as HTMLElement | null)?.tagName
      if (e.key === '/' && tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
        if (taRef.current && !taRef.current.disabled) {
          e.preventDefault()
          taRef.current.focus()
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const activeJobs = snap.activeJobs || []
  const asyncMode = Boolean(snap.asyncWorkers)
  const autoContinue = snap.autoContinueOnWakeup !== false
  const lockComposer = isRunning && !asyncMode
  const activeThread = snap.activeThread
  const isPinned = Boolean(activeThread?.worktreePath && (activeThread?.messages?.length || 0) > 0)
  const worktrees = snap.worktrees || []
  const hasWorktreeOption = worktree === 'active' || worktrees.some((w: any) => `id:${w.id}` === worktree)
  const fallbackWorktreeLabel = activeThread?.worktreeName || worktree.replace(/^(id:|path:)/, '')
  const hosts = snap.fleet?.hosts || []
  const brains = snap.brains || [{ id: 'deepseek-flash', label: 'DeepSeek-1214 (快·省)' }]
  const curConfirm = snap.policy?.confirmBeforeDispatch || 'writes'
  const pinnedRoles = Object.values(snap.policy?.roleBindings || {}).filter((v) => v && v !== 'auto').length

  const nextConfirm = () => {
    const idx = CONFIRM_CYCLE.indexOf(curConfirm as any)
    return CONFIRM_CYCLE[(idx + 1) % CONFIRM_CYCLE.length]
  }

  return (
    <div className="fd-composer-wrap">
      {errorBanner && <div className="fd-err-banner">连接异常：{errorBanner}</div>}

      {activeJobs.length > 0 && (
        <div className="fd-live-jobs-strip">
          <button type="button" className="fd-live-jobs-btn" onClick={onOpenTasksRail}>
            <span className="fd-live-dot tone-warn is-pulse" />
            <span className="fd-live-jobs-summary">
              后台并行运行中 ({activeJobs.length})：
              {activeJobs
                .slice(0, 3)
                .map((j) => `${j.agentLabel || j.agentId} · ${j.title}`)
                .join(' / ')}
            </span>
            <span className="fd-live-jobs-cta">
              <span>查看任务台</span>
              <ArrowRight size={12} />
            </span>
          </button>
          <button type="button" className="fd-btn-ghost fd-btn-xs is-danger" onClick={onCancelAllJobs}>
            一键全停
          </button>
        </div>
      )}

      <div className={`fd-composer-box${lockComposer ? ' is-locked' : ''}`}>
        <textarea
          ref={taRef}
          className="fd-composer-input"
          rows={2}
          disabled={lockComposer}
          value={draft}
          placeholder={
            lockComposer
              ? '同步等待执行中，可点击右下角停止…'
              : activeJobs.length > 0
                ? `后台有 ${activeJobs.length} 个任务并行推进中，可随时追问、补充要求或追加新任务…（Enter 发送）`
                : '下达任务、追问进度，或让 Super-Agent 先只读盘点再给方案…（Enter 发送，Shift+Enter 换行）'
          }
          onChange={(e) => onDraftChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              if (draft.trim() && !sending && !lockComposer) onSend()
            }
          }}
        />

        <div className="fd-composer-bar">
          <div className="fd-composer-controls">
            <div className={`fd-control-chip${isPinned ? ' is-pinned' : ''}`} title={isPinned ? '本对话已锁定到该仓库工作树，防项目漂移' : '选择目标仓库工作树'}>
              {isPinned ? <Lock size={11} /> : <FolderGit2 size={11} />}
              <select
                className="fd-chip-select fd-chip-select--wt"
                value={worktree}
                disabled={isPinned}
                onChange={(e) => onWorktreeChange(e.target.value)}
              >
                <option value="active">当前工作区</option>
                {!hasWorktreeOption && worktree && (
                  <option value={worktree}>
                    {isPinned ? `锁定: ${fallbackWorktreeLabel}` : fallbackWorktreeLabel}
                  </option>
                )}
                {worktrees.map((w: any) => (
                  <option key={w.id} value={`id:${w.id}`}>
                    {isPinned ? `锁定: ${w.displayName || w.name}` : w.displayName || w.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="fd-control-chip" title="选择执行主机（本机或已授权 Homelab 节点）">
              <Server size={11} />
              <select className="fd-chip-select fd-chip-select--host" value={targetHost} onChange={(e) => onTargetHostChange(e.target.value)}>
                {hosts.map((h) => (
                  <option key={h.id} value={h.id} title={h.label || h.id}>
                    {h.isLocal ? `本机 ${h.id}` : h.id}
                  </option>
                ))}
                <option value="auto">机队自动</option>
              </select>
            </div>

            <div className="fd-control-chip" title="选择主管推理大脑">
              <Cpu size={11} />
              <select className="fd-chip-select fd-chip-select--brain" value={brainId} onChange={(e) => onBrainIdChange(e.target.value)}>
                {brains.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.label}
                  </option>
                ))}
              </select>
            </div>

            <button
              type="button"
              className={`fd-toggle-chip${pinnedRoles > 0 ? ' is-active' : ''}`}
              onClick={onOpenRolesRail}
              title="配置各角色使用的模型、思考强度与上下文"
            >
              <SlidersHorizontal size={11} />
              <span>{pinnedRoles > 0 ? `配队 (${pinnedRoles})` : '配队'}</span>
            </button>

            <button
              type="button"
              className={`fd-toggle-chip${curConfirm !== 'off' ? ' is-active' : ''}`}
              onClick={() => onToggleConfirmMode(nextConfirm())}
              title="点击切换派前确认模式：直跑 / 智能确认 / 改码确认 / 每次确认"
            >
              <ShieldCheck size={11} />
              <span>{CONFIRM_LABELS[curConfirm] || '改码确认'}</span>
            </button>

            <button
              type="button"
              className={`fd-toggle-chip${asyncMode ? ' is-active' : ''}`}
              onClick={() => onToggleAsync(!asyncMode)}
              title={asyncMode ? '当前异步并行：Worker 进右侧任务台，对话永不锁死' : '当前同步直等：等待 Worker 完成再回答'}
            >
              <Zap size={11} />
              <span>{asyncMode ? '异步并行' : '同步直等'}</span>
            </button>

            {asyncMode && (
              <button
                type="button"
                className={`fd-toggle-chip${!autoContinue ? ' is-warn' : ''}`}
                onClick={() => onToggleAutoContinue(!autoContinue)}
                title={autoContinue ? '后台完成后主管自动推进下一步' : '后台完成后仅汇报结果，等你拍板再继续'}
              >
                <span>{autoContinue ? '自动推进' : '仅汇报'}</span>
              </button>
            )}
          </div>

          <div className="fd-composer-actions">
            {isRunning && (
              <button type="button" className="fd-btn-ghost fd-btn-xs is-danger" onClick={onCancelTurn}>
                <Square size={11} />
                <span>{asyncMode ? '停主管' : '停止'}</span>
              </button>
            )}
            {!lockComposer && (
              <button
                type="button"
                className="fd-btn-primary fd-btn-sm"
                disabled={sending || !draft.trim()}
                onClick={onSend}
              >
                <Send size={12} />
                <span>{sending ? '发送中…' : '发送'}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
