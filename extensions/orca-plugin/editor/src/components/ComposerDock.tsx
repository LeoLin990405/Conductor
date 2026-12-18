import React, { useEffect, useRef, useState } from 'react'
import { Popover } from 'radix-ui'
import {
  ArrowRight,
  ChevronDown,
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

const CONFIRM_OPTIONS = [
  { id: 'off', label: '直跑', desc: '免确认直接派发' },
  { id: 'smart', label: '智能确认', desc: '仅低置信度/高风险时确认' },
  { id: 'writes', label: '改码确认', desc: '仅写入/改码前确认' },
  { id: 'always', label: '每次确认', desc: '每次派发前先确认配队' }
] as const
const CONFIRM_LABELS: Record<string, string> = {
  off: '直跑',
  smart: '智能确认',
  writes: '改码确认',
  always: '每次确认'
}

const WAKEUP_LIMIT_OPTIONS = [
  { value: 5, label: '5 轮' },
  { value: 10, label: '10 轮' },
  { value: 20, label: '20 轮' },
  { value: 0, label: '不限' }
] as const

const HARNESS_GATES = [
  { key: 'contextReadiness' as const, label: '资料完备', allowEnforce: true, desc: '派发前核对三层 OKF 口径卡与物理文件是否齐备' },
  { key: 'guard' as const, label: '执行防护', allowEnforce: true, desc: '改码前核验用户约束（拦截态失败闭环转人工）' },
  { key: 'supervision' as const, label: '语义监督', allowEnforce: false, desc: '连环唤醒时检测空转/偏航并提前暂停（仅观察）' },
  { key: 'grounding' as const, label: '汇报核实', allowEnforce: true, desc: '核对最终汇报与执行证据（拦截态单轮纯文本修订）' },
  { key: 'memoryGate' as const, label: '记忆准入', allowEnforce: true, desc: '写入 memfw 前筛重或自动替换旧记忆' }
] as const

const GATE_MODE_LABELS: Record<string, string> = {
  off: '关',
  shadow: '观察',
  enforce: '拦截'
}

const SLASH_HINTS = [
  { cmd: '/review', mode: '只读', desc: '跨厂代码审查与风险定位' },
  { cmd: '/plan', mode: '只读', desc: '架构拆解与分步实施计划' },
  { cmd: '/security', mode: '只读', desc: '权限、注入与密钥安全审计' },
  { cmd: '/test', mode: '改码', desc: '运行或补全单测与回归验证' },
  { cmd: '/fix', mode: '改码', desc: '定位根因并修复缺陷' },
  { cmd: '/explain', mode: '只读', desc: '梳理模块调用链与数据流' },
  { cmd: '/diff', mode: '只读', desc: '总结当前工作树改动与影响面' },
  { cmd: '/status', mode: '只读', desc: '盘点仓库与后台任务状态' },
  { cmd: '/compact', mode: '只读', desc: '压缩整理上下文与工作记忆' }
] as const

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
  onChangeMaxAutoWakeups: (nextLimit: number) => void
  onChangeDecisionHarness: (patch: Record<string, string>) => void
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
  onToggleAutoContinue,
  onChangeMaxAutoWakeups,
  onChangeDecisionHarness
}: ComposerDockProps) {
  const taRef = useRef<HTMLTextAreaElement>(null)
  const [strategyOpen, setStrategyOpen] = useState(false)
  const [slashIdx, setSlashIdx] = useState(0)
  const [slashDismissed, setSlashDismissed] = useState(false)

  const trimmedDraft = draft.trimStart()
  const slashQuery =
    !slashDismissed && /^\/[a-z-]*$/i.test(trimmedDraft) ? trimmedDraft.toLowerCase() : null
  const slashMatches = slashQuery ? SLASH_HINTS.filter((s) => s.cmd.startsWith(slashQuery)) : []

  useEffect(() => {
    setSlashIdx(0)
    if (!draft.trimStart().startsWith('/')) setSlashDismissed(false)
  }, [draft])

  const pickSlash = (cmd: string) => {
    onDraftChange(`${cmd} `)
    setSlashDismissed(true)
    taRef.current?.focus()
  }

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
  const showSlashMenu = !lockComposer && slashMatches.length > 0
  const activeThread = snap.activeThread
  const isPinned = Boolean(activeThread?.worktreePath && (activeThread?.messages?.length || 0) > 0)
  const worktrees = snap.worktrees || []
  const hasWorktreeOption = worktree === 'active' || worktrees.some((w: any) => `id:${w.id}` === worktree)
  const fallbackWorktreeLabel = activeThread?.worktreeName || worktree.replace(/^(id:|path:)/, '')
  const hosts = snap.fleet?.hosts || []
  const brains = snap.brains || [{ id: 'deepseek-flash', label: 'DeepSeek V4.1 Flash (快·省)' }]
  const curConfirm = snap.policy?.confirmBeforeDispatch || 'writes'
  const curWakeupLimit =
    snap.policy?.maxConsecutiveAutoWakeups !== undefined ? Number(snap.policy.maxConsecutiveAutoWakeups) : 5
  const curHarness = {
    contextReadiness: snap.policy?.decisionHarness?.contextReadiness || 'shadow',
    guard: snap.policy?.decisionHarness?.guard || 'shadow',
    supervision: snap.policy?.decisionHarness?.supervision || 'shadow',
    grounding: snap.policy?.decisionHarness?.grounding || 'shadow',
    memoryGate: snap.policy?.decisionHarness?.memoryGate || 'shadow'
  }
  const hasSystemOne =
    String(snap.policy?.decisionBackend || '').toLowerCase() !== 'local-bandit' &&
    /\/systemone/i.test(String(snap.policy?.decisionEndpoint || ''))
  const enforceCount = Object.values(curHarness).filter((v) => v === 'enforce').length
  const pinnedRoles = Object.values(snap.policy?.roleBindings || {}).filter((v) => v && v !== 'auto').length
  const confirmLabel = CONFIRM_LABELS[curConfirm] || '改码确认'
  const strategySummary = `${asyncMode ? '异步' : '同步'} · ${confirmLabel}${
    enforceCount > 0 ? ` · 护栏${enforceCount}` : ''
  }${asyncMode && !autoContinue ? ' · 仅汇报' : ''}`
  const strategyWarn = asyncMode && !autoContinue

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
        {showSlashMenu && (
          <div className="fd-slash-menu" role="listbox" aria-label="斜杠命令补全">
            {slashMatches.map((item, idx) => (
              <button
                key={item.cmd}
                type="button"
                role="option"
                aria-selected={idx === slashIdx}
                className={`fd-slash-item${idx === slashIdx ? ' is-active' : ''}`}
                onMouseDown={(e) => {
                  e.preventDefault()
                  pickSlash(item.cmd)
                }}
              >
                <span className="fd-slash-cmd mono">{item.cmd}</span>
                <span className={`fd-chip-meta ${item.mode === '改码' ? 'tone-warn' : 'tone-accent'}`}>{item.mode}</span>
                <span className="fd-slash-desc">{item.desc}</span>
              </button>
            ))}
          </div>
        )}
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
                ? `后台有 ${activeJobs.length} 个任务并行推进中，可随时追问或输入 /review 等斜杠命令…（Enter 发送）`
                : '下达任务、追问进度，或输入 /review /plan /security 快捷派发…（Enter 发送，Shift+Enter 换行）'
          }
          onChange={(e) => onDraftChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (showSlashMenu) {
              if (e.key === 'ArrowDown') {
                e.preventDefault()
                setSlashIdx((i) => (i + 1) % slashMatches.length)
                return
              }
              if (e.key === 'ArrowUp') {
                e.preventDefault()
                setSlashIdx((i) => (i - 1 + slashMatches.length) % slashMatches.length)
                return
              }
              if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
                e.preventDefault()
                const target = slashMatches[slashIdx] || slashMatches[0]
                if (target) pickSlash(target.cmd)
                return
              }
              if (e.key === 'Escape') {
                e.preventDefault()
                setSlashDismissed(true)
                return
              }
            }
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              if (draft.trim() && !sending && !lockComposer) onSend()
            }
          }}
        />

        <div className="fd-composer-bar">
          <div className="fd-composer-controls">
            <div className={`fd-control-chip${isPinned ? ' is-pinned' : ''}`} title={isPinned ? `已锁定到仓库工作树：${fallbackWorktreeLabel}（防项目漂移）` : '选择目标仓库工作树'}>
              {isPinned ? <Lock size={11} /> : <FolderGit2 size={11} />}
              <select
                className="fd-chip-select fd-chip-select--wt"
                value={worktree}
                disabled={isPinned}
                onChange={(e) => onWorktreeChange(e.target.value)}
              >
                <option value="active">当前工作区</option>
                {!hasWorktreeOption && worktree && (
                  <option value={worktree}>{fallbackWorktreeLabel}</option>
                )}
                {worktrees.map((w: any) => (
                  <option key={w.id} value={`id:${w.id}`}>
                    {w.displayName || w.name}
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

            <Popover.Root open={strategyOpen} onOpenChange={setStrategyOpen}>
              <Popover.Trigger asChild>
                <button
                  type="button"
                  className={`fd-toggle-chip fd-strategy-trigger${strategyWarn ? ' is-warn' : asyncMode || curConfirm !== 'off' || pinnedRoles > 0 ? ' is-active' : ''}`}
                  title="配置执行模式（异步/同步）、自动推进、派前确认与角色配队"
                >
                  {asyncMode ? <Zap size={11} /> : <SlidersHorizontal size={11} />}
                  <span className="fd-strategy-label">{strategySummary}</span>
                  {pinnedRoles > 0 && <span className="fd-strategy-badge tnum">配队 {pinnedRoles}</span>}
                  <ChevronDown size={11} className="fd-strategy-chev" />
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
                        setStrategyOpen(false)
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
