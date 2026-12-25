import React from 'react'
import { ArrowUp, ChevronDown, FolderGit2, Loader2, Lock, Server, Sparkles, Square } from 'lucide-react'
import { nextPonytailLevel, PonytailLevel, shouldAutoRefineShortPrompt } from './composerConstants'
import { StrategyPopover } from './StrategyPopover'

interface ComposerToolbarProps {
  showSlashMenu: boolean
  hasActiveSlash: boolean
  onToggleSlash: () => void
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
  grillActive: boolean
  onToggleGrill: () => void
  ponytailLevel: PonytailLevel
  onCyclePonytail: (next: PonytailLevel) => void
  canRefineDraft: boolean
  refinerActive: boolean
  refiningPrompt: boolean
  onRequestRefine?: () => void
  brains: Array<{ id: string; label: string }>
  brainId: string
  selectedBrainLabel: string
  onBrainIdChange: (v: string) => void
  isRunning: boolean
  lockComposer: boolean
  sending: boolean
  draft: string
  onCancelTurn: () => void
  onPrimarySubmit: () => void
}

export function ComposerToolbar(p: ComposerToolbarProps) {
  return (
    <div className="fd-composer-bar">
      <div className="fd-composer-controls">
        <button
          type="button"
          className={`fd-claude-icon-btn fd-slash-btn${p.showSlashMenu || p.hasActiveSlash ? ' is-active' : ''}`}
          title="打开 Freehand 斜杠命令与技能面板（快捷键 /）"
          aria-label="打开斜杠命令面板"
          onClick={p.onToggleSlash}
        >
          <span className="mono">/</span>
        </button>

        <div
          className={`fd-claude-ghost-select${p.isPinned ? ' is-pinned' : ''}`}
          title={p.isPinned ? `已锁定到仓库工作树：${p.fallbackWorktreeLabel}` : '选择目标仓库工作树'}
        >
          {p.isPinned ? <Lock size={12} className="fd-ghost-ico" /> : <FolderGit2 size={12} className="fd-ghost-ico" />}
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

        <div className="fd-claude-ghost-select" title="选择执行主机">
          <Server size={12} className="fd-ghost-ico" />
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

        <button
          type="button"
          className={`fd-discipline-chip${p.grillActive ? ' is-active' : ''}`}
          disabled={p.lockComposer}
          aria-pressed={p.grillActive}
          title="插入或移除 /grill 前缀，先做需求压测"
          onClick={p.onToggleGrill}
        >
          <span className="fd-discipline-chip-key mono">/grill</span>
          <span>压测</span>
        </button>

        <button
          type="button"
          className={`fd-discipline-chip is-${p.ponytailLevel}${p.ponytailLevel !== 'full' ? ' is-active' : ''}`}
          title={`切换极简纪律等级（当前 ${p.ponytailLevel}，点击切到 ${nextPonytailLevel(p.ponytailLevel)}）`}
          onClick={() => p.onCyclePonytail(nextPonytailLevel(p.ponytailLevel))}
        >
          <span className="fd-discipline-chip-key mono">/ponytail</span>
          <span>{p.ponytailLevel}</span>
        </button>

        {p.onRequestRefine && (
          <button
            type="button"
            className={`fd-claude-ghost-btn fd-refine-trigger${p.refinerActive || p.autoRefineShort ? ' is-active' : ''}`}
            disabled={!p.canRefineDraft || p.refiningPrompt}
            onClick={p.onRequestRefine}
            title={
              p.autoRefineShort
                ? '结构化补全提示词（短句自动优化已开启）'
                : '结构化补全提示词'
            }
          >
            {p.refiningPrompt ? (
              <Loader2 size={12} className="fd-spin" />
            ) : (
              <Sparkles size={12} className="fd-ghost-ico" />
            )}
            <span>{p.refiningPrompt ? '优化中…' : '优化'}</span>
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
            className="fd-claude-send-btn"
            disabled={p.sending || !p.draft.trim()}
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
            <ArrowUp size={16} strokeWidth={2.25} />
          </button>
        )}
      </div>
    </div>
  )
}
