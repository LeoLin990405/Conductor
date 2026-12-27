import React from 'react'
import { ArrowUp, ChevronDown, FolderGit2, Loader2, Lock, Server, Sparkles, Square } from 'lucide-react'
import { shouldAutoRefineShortPrompt } from './composerConstants'
import { StrategyPopover } from './StrategyPopover'

export interface ComposerContextStripProps {
  worktree: string
  worktrees: any[]
  isPinned: boolean
  hasWorktreeOption: boolean
  fallbackWorktreeLabel: string
  selectedWorktreeLabel: string
  onWorktreeChange: (v: string) => void
  targetHost: string
  hosts: Array<{ id: string; label?: string; isLocal?: boolean }>
  selectedHostLabel: string
  onTargetHostChange: (v: string) => void
  strategyOpen: boolean
  onStrategyOpenChange: (v: boolean) => void
  asyncMode: boolean
  autoContinue: boolean
  curConfirm: string
  curWakeupLimit: number
  curHarness: Record<string, string>
  hasSystemOne: boolean
  enforceCount: number
  pinnedRoles: number
  strategySummary: string
  strategyWarn: boolean
  autoRefineShort: boolean
  onToggleAsync: (next: boolean) => void
  onToggleAutoContinue: (next: boolean) => void
  onChangeMaxAutoWakeups: (nextLimit: number) => void
  onToggleConfirmMode: (nextMode: string) => void
  onToggleAutoRefineShort?: (next: boolean) => void
  onChangeDecisionHarness: (patch: Record<string, string>) => void
  onOpenRolesRail: () => void
}

export function ComposerContextStrip(p: ComposerContextStripProps) {
  return (
    <div className="fd-composer-context">
      <div className="fd-composer-scope">
        <div
          className={`fd-ctx-pill${p.isPinned ? ' is-pinned' : ''}`}
          title={p.isPinned ? `已锁定到仓库工作树：${p.fallbackWorktreeLabel}` : '选择目标仓库工作树'}
        >
          {p.isPinned ? <Lock size={11} className="fd-ghost-ico" /> : <FolderGit2 size={11} className="fd-ghost-ico" />}
          <span className="fd-select-mirror fd-select-mirror--wt">{p.selectedWorktreeLabel}</span>
          {!p.isPinned && <ChevronDown size={11} className="fd-select-chev" />}
          <select
            className="fd-native-select-overlay"
            aria-label="选择目标仓库工作树"
            value={p.worktree}
            disabled={p.isPinned}
            onChange={(e) => p.onWorktreeChange(e.target.value)}
          >
            <option value="active">当前工作区</option>
            {!p.hasWorktreeOption && p.worktree && (
              <option value={p.worktree}>{p.fallbackWorktreeLabel}</option>
            )}
            {p.worktrees.map((w: any) => (
              <option key={w.id} value={`id:${w.id}`}>
                {w.displayName || w.name}
              </option>
            ))}
          </select>
        </div>

        <span className="fd-ctx-sep" aria-hidden="true" />

        <div className="fd-ctx-pill" title="选择执行主机">
          <Server size={11} className="fd-ghost-ico" />
          <span className="fd-select-mirror fd-select-mirror--host">{p.selectedHostLabel}</span>
          <ChevronDown size={11} className="fd-select-chev" />
          <select
            className="fd-native-select-overlay"
            aria-label="选择执行主机"
            value={p.targetHost}
            onChange={(e) => p.onTargetHostChange(e.target.value)}
          >
            {p.hosts.map((h) => (
              <option key={h.id} value={h.id} title={h.label || h.id}>
                {h.isLocal ? `本机 ${h.id}` : h.id}
              </option>
            ))}
            <option value="auto">机队自动</option>
          </select>
        </div>

        <span className="fd-ctx-sep" aria-hidden="true" />

        <StrategyPopover
          open={p.strategyOpen}
          onOpenChange={p.onStrategyOpenChange}
          asyncMode={p.asyncMode}
          autoContinue={p.autoContinue}
          curConfirm={p.curConfirm}
          curWakeupLimit={p.curWakeupLimit}
          curHarness={p.curHarness}
          hasSystemOne={p.hasSystemOne}
          enforceCount={p.enforceCount}
          pinnedRoles={p.pinnedRoles}
          strategySummary={p.strategySummary}
          strategyWarn={p.strategyWarn}
          autoRefineShort={p.autoRefineShort}
          onToggleAsync={p.onToggleAsync}
          onToggleAutoContinue={p.onToggleAutoContinue}
          onChangeMaxAutoWakeups={p.onChangeMaxAutoWakeups}
          onToggleConfirmMode={p.onToggleConfirmMode}
          onToggleAutoRefineShort={p.onToggleAutoRefineShort}
          onChangeDecisionHarness={p.onChangeDecisionHarness}
          onOpenRolesRail={p.onOpenRolesRail}
        />
      </div>
    </div>
  )
}

export interface ComposerActionBarProps {
  canRefineDraft: boolean
  refinerActive: boolean
  refiningPrompt: boolean
  autoRefineShort: boolean
  onRequestRefine?: () => void
  onToggleAutoRefineShort?: (next: boolean) => void
  brains: Array<{ id: string; label: string }>
  brainId: string
  selectedBrainLabel: string
  onBrainIdChange: (v: string) => void
  asyncMode: boolean
  isRunning: boolean
  lockComposer: boolean
  sending: boolean
  draft: string
  onCancelTurn: () => void
  onPrimarySubmit: () => void
}

export function ComposerActionBar(p: ComposerActionBarProps) {
  const hasDraft = Boolean(p.draft.trim())
  return (
    <div className="fd-composer-bar">
      <div className="fd-composer-tools">
        {(p.onRequestRefine || p.onToggleAutoRefineShort) && (
          <button
            type="button"
            className={`fd-claude-ghost-btn fd-refine-trigger${p.refinerActive || p.autoRefineShort ? ' is-active' : ''}`}
            disabled={p.refiningPrompt || p.lockComposer || (!p.canRefineDraft && !p.onToggleAutoRefineShort)}
            aria-pressed={p.autoRefineShort}
            onClick={() => {
              if (p.canRefineDraft && p.onRequestRefine) {
                p.onRequestRefine()
                return
              }
              p.onToggleAutoRefineShort?.(!p.autoRefineShort)
            }}
            title={
              p.canRefineDraft
                ? '点击立即智能优化当前输入内容'
                : p.autoRefineShort
                  ? '智能优化已开启（发送短句自动补全确认，点击关闭）'
                  : '智能优化已关闭（点击开启自动补全；输入内容后点击可立即优化）'
            }
          >
            {p.refiningPrompt ? (
              <Loader2 size={12} className="fd-spin" />
            ) : (
              <Sparkles size={12} className="fd-ghost-ico" />
            )}
            <span>{p.refiningPrompt ? '优化中…' : '智能优化'}</span>
            {p.autoRefineShort && <span className="fd-auto-refine-dot is-on" aria-hidden="true" />}
          </button>
        )}
      </div>

      <div className="fd-composer-actions">
        <div className="fd-claude-model-select" title="选择主管推理大脑">
          <span className="fd-select-mirror fd-select-mirror--brain">{p.selectedBrainLabel}</span>
          <ChevronDown size={12} className="fd-select-chev" />
          <select
            className="fd-native-select-overlay"
            aria-label="选择主管推理大脑"
            value={p.brainId}
            onChange={(e) => p.onBrainIdChange(e.target.value)}
          >
            {p.brains.map((b) => (
              <option key={b.id} value={b.id}>
                {b.label}
              </option>
            ))}
          </select>
        </div>

        {p.isRunning && p.asyncMode && (
          <button
            type="button"
            className="fd-claude-stop-icon-btn"
            onClick={p.onCancelTurn}
            title="停止当前主管推理回合"
            aria-label="停止当前主管推理回合"
          >
            <Square size={11} fill="currentColor" />
          </button>
        )}

        {p.lockComposer ? (
          <button
            type="button"
            className="fd-claude-send-btn is-stop"
            onClick={p.onCancelTurn}
            title="停止当前执行"
            aria-label="停止当前执行"
          >
            <Square size={12} fill="currentColor" />
          </button>
        ) : (
          <button
            type="button"
            className={`fd-claude-send-btn${hasDraft ? ' is-ready' : ''}`}
            disabled={p.sending || !hasDraft}
            onClick={p.onPrimarySubmit}
            title={
              p.sending
                ? '发送中…'
                : p.autoRefineShort && shouldAutoRefineShortPrompt(p.draft) && !p.refinerActive
                  ? '先优化补全提示词再自动推进 (Enter)'
                  : '发送消息 (Enter)'
            }
            aria-label={p.sending ? '发送中' : '发送消息'}
          >
            <ArrowUp size={15} strokeWidth={2.25} />
          </button>
        )}
      </div>
    </div>
  )
}
