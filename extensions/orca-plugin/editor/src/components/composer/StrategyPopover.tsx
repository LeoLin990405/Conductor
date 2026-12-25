import React from 'react'
import { Popover } from 'radix-ui'
import { ChevronDown, Cpu, ShieldCheck, SlidersHorizontal, Sparkles, Zap } from 'lucide-react'
import {
  CONFIRM_OPTIONS,
  GATE_MODE_LABELS,
  HARNESS_GATES,
  WAKEUP_LIMIT_OPTIONS
} from './composerConstants'

interface StrategyPopoverProps {
  open: boolean
  onOpenChange: (v: boolean) => void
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

export function StrategyPopover({
  open,
  onOpenChange,
  asyncMode,
  autoContinue,
  curConfirm,
  curWakeupLimit,
  curHarness,
  hasSystemOne,
  enforceCount,
  pinnedRoles,
  strategySummary,
  strategyWarn,
  autoRefineShort,
  onToggleAsync,
  onToggleAutoContinue,
  onChangeMaxAutoWakeups,
  onToggleConfirmMode,
  onToggleAutoRefineShort,
  onChangeDecisionHarness,
  onOpenRolesRail
}: StrategyPopoverProps) {
  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className={`fd-claude-ghost-btn fd-strategy-trigger${strategyWarn ? ' is-warn' : open || enforceCount > 0 ? ' is-active' : ''}`}
          title="配置执行模式（异步/同步）、自动推进、派前确认与角色配队"
        >
          {asyncMode ? <Zap size={12} className="fd-ghost-ico" /> : <SlidersHorizontal size={12} className="fd-ghost-ico" />}
          <span className="fd-strategy-label">{strategySummary}</span>
          {pinnedRoles > 0 && <span className="fd-strategy-badge tnum">配队 {pinnedRoles}</span>}
          <ChevronDown size={11} className="fd-select-chev" />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content className="fd-popover fd-strategy-popover" side="top" align="start" sideOffset={8}>
          <div className="fd-popover-head">
            <span>调度与执行策略</span>
            <span className="fd-subtle-meta">{asyncMode ? '不锁对话' : '同步等待'}</span>
          </div>

          <div className="fd-strategy-body">
            <div className="fd-strategy-section">
              <div className="fd-strategy-row-head">
                <span className="fd-strategy-title">
                  <Zap size={11} />
                  <span>执行模式</span>
                </span>
              </div>
              <div className="fd-strategy-seg">
                <button
                  type="button"
                  className={`fd-strategy-opt${asyncMode ? ' is-active' : ''}`}
                  onClick={() => !asyncMode && onToggleAsync(true)}
                >
                  异步并行
                </button>
                <button
                  type="button"
                  className={`fd-strategy-opt${!asyncMode ? ' is-active' : ''}`}
                  onClick={() => asyncMode && onToggleAsync(false)}
                >
                  同步直等
                </button>
              </div>
              <div className="fd-strategy-hint">
                {asyncMode ? 'Worker 进右侧任务台后台推进，对话随时可继续追问或追加任务。' : '发送后同步等待 Worker 执行完毕再输出回复。'}
              </div>
            </div>

            {asyncMode && (
              <div className="fd-strategy-section">
                <div className="fd-strategy-row-head">
                  <span className="fd-strategy-title">后台完成后</span>
                </div>
                <div className="fd-strategy-seg">
                  <button
                    type="button"
                    className={`fd-strategy-opt${autoContinue ? ' is-active' : ''}`}
                    onClick={() => !autoContinue && onToggleAutoContinue(true)}
                  >
                    自动推进
                  </button>
                  <button
                    type="button"
                    className={`fd-strategy-opt${!autoContinue ? ' is-warn' : ''}`}
                    onClick={() => autoContinue && onToggleAutoContinue(false)}
                  >
                    仅汇报等拍板
                  </button>
                </div>
              </div>
            )}

            {asyncMode && autoContinue && (
              <div className="fd-strategy-section">
                <div className="fd-strategy-row-head">
                  <span className="fd-strategy-title">连续自动推进上限</span>
                  <span className="fd-subtle-meta tnum">
                    {curWakeupLimit === 0 ? '不限（连续失败3轮仍熔断）' : `满 ${curWakeupLimit} 轮暂停确认`}
                  </span>
                </div>
                <div className="fd-strategy-grid">
                  {WAKEUP_LIMIT_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      className={`fd-strategy-opt${curWakeupLimit === opt.value ? ' is-active' : ''}`}
                      onClick={() => curWakeupLimit !== opt.value && onChangeMaxAutoWakeups(opt.value)}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="fd-strategy-section">
              <div className="fd-strategy-row-head">
                <span className="fd-strategy-title">
                  <ShieldCheck size={11} />
                  <span>派前确认</span>
                </span>
              </div>
              <div className="fd-strategy-grid">
                {CONFIRM_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    className={`fd-strategy-opt${curConfirm === opt.id ? ' is-active' : ''}`}
                    title={opt.desc}
                    onClick={() => curConfirm !== opt.id && onToggleConfirmMode(opt.id)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              <div className="fd-strategy-hint">
                {CONFIRM_OPTIONS.find((o) => o.id === curConfirm)?.desc || '控制派发 Worker 前是否弹出确认卡。'}
              </div>
            </div>

            {onToggleAutoRefineShort && (
              <div className="fd-strategy-section">
                <div className="fd-strategy-row-head">
                  <span className="fd-strategy-title">
                    <Sparkles size={11} />
                    <span>短句自动优化提示词</span>
                  </span>
                  <span className={`fd-chip-meta ${autoRefineShort ? 'tone-ok' : ''}`}>
                    {autoRefineShort ? '已开启' : '手动触发'}
                  </span>
                </div>
                <div className="fd-strategy-seg">
                  <button
                    type="button"
                    className={`fd-strategy-opt${autoRefineShort ? ' is-active' : ''}`}
                    onClick={() => !autoRefineShort && onToggleAutoRefineShort(true)}
                  >
                    自动补全确认
                  </button>
                  <button
                    type="button"
                    className={`fd-strategy-opt${!autoRefineShort ? ' is-active' : ''}`}
                    onClick={() => autoRefineShort && onToggleAutoRefineShort(false)}
                  >
                    仅点优化触发
                  </button>
                </div>
                <div className="fd-strategy-hint">
                  开启后发送简短口语需求时自动弹出确认卡（跳过 /命令 与短控制词）。
                </div>
              </div>
            )}

            <div className="fd-strategy-section">
              <div className="fd-strategy-row-head">
                <span className="fd-strategy-title">
                  <Cpu size={11} />
                  <span>SystemOne 决策护栏</span>
                </span>
                <span className={`fd-chip-meta ${hasSystemOne ? 'tone-ok' : ''}`}>
                  {hasSystemOne ? '已就绪' : '需配 SystemOne'}
                </span>
              </div>
              <div className="fd-harness-list">
                {HARNESS_GATES.map((g) => {
                  const curVal = curHarness[g.key] || 'shadow'
                  const modes = g.allowEnforce ? (['off', 'shadow', 'enforce'] as const) : (['off', 'shadow'] as const)
                  return (
                    <div key={g.key} className="fd-harness-row" title={g.desc}>
                      <span className="fd-harness-label">{g.label}</span>
                      <div className="fd-harness-seg">
                        {modes.map((m) => (
                          <button
                            key={m}
                            type="button"
                            className={`fd-harness-pill${
                              curVal === m ? (m === 'enforce' ? ' is-enforce' : m === 'shadow' ? ' is-active' : ' is-off') : ''
                            }`}
                            onClick={() => curVal !== m && onChangeDecisionHarness({ [g.key]: m })}
                          >
                            {GATE_MODE_LABELS[m]}
                          </button>
                        ))}
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          </div>

          <div className="fd-strategy-foot">
            <span className="fd-subtle-meta">
              {pinnedRoles > 0 ? `已固定 ${pinnedRoles} 个角色模型` : '角色配队：自动选厂'}
            </span>
            <button
              type="button"
              className="fd-btn-ghost fd-btn-xs"
              onClick={() => {
                onOpenChange(false)
                onOpenRolesRail()
              }}
            >
              <SlidersHorizontal size={11} />
              <span>配置配队</span>
            </button>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}
