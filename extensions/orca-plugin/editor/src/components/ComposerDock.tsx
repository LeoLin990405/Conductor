import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Popover } from 'radix-ui'
import {
  ArrowRight,
  ArrowUp,
  ChevronDown,
  Cpu,
  FolderGit2,
  Loader2,
  Lock,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Square,
  X,
  Zap
} from 'lucide-react'
import { callWorker } from '../../../ui-shared/ipc'
import { PromptRefineResponse, PromptRefinementDraft, SupervisorSnapshot } from '../lib/types'
import { PromptRefinerCard, PromptRefinerConfirmPayload } from './PromptRefinerCard'

const CONFIRM_OPTIONS = [
  { id: 'off', label: '经验自动', desc: '按配对经验自动派发并自迭代，仅高危破坏操作拦截（推荐）' },
  { id: 'smart', label: '低置信确认', desc: '仅决策置信度低于阈值或高风险时确认' },
  { id: 'writes', label: '改码确认', desc: '仅写入/改码前确认' },
  { id: 'always', label: '每次确认', desc: '每次派发前先确认配队' }
] as const
const CONFIRM_LABELS: Record<string, string> = {
  off: '经验自动',
  smart: '低置信确认',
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

interface SlashCatalogItem {
  cmd: string
  category: 'freehand' | 'skill' | 'engineering' | 'local' | 'skill-hub'
  modeLabel: string
  desc: string
  keywords?: string
  vendorLabel?: string
  composable?: boolean
  control?: boolean
}

const DEFAULT_SLASH_ITEMS: SlashCatalogItem[] = [
  { cmd: '/goal', category: 'freehand', modeLabel: '编排', desc: '长程自动推进：解除唤醒上限、分阶段验证直至达成目标', keywords: 'goal 目标 自动推进 持续', vendorLabel: '纯调度', composable: true },
  { cmd: '/swarm', category: 'freehand', modeLabel: '并行', desc: '多厂蜂群并发：按子任务并发派发多路 Worker（改码自动隔离）', keywords: 'swarm 蜂群 并行 并发 多厂', vendorLabel: '纯调度', composable: true },
  { cmd: '/audit', category: 'freehand', modeLabel: '跨厂审查', desc: '双厂独立只读审计：同时派发两家不同厂商 Worker 交叉核查', keywords: 'audit 审计 复核 交叉', vendorLabel: '纯调度', composable: true },
  { cmd: '/probe', category: 'freehand', modeLabel: '双探针', desc: 'Harness² 双探针对比融合：同一高难任务探测 2 条正交策略并对比实跑结果融合', keywords: 'probe 探针 对比 融合 harness2 propose compose', vendorLabel: '纯调度', composable: true },
  { cmd: '/stop', category: 'freehand', modeLabel: '控制', desc: '中断控制信号：立即停止当前主管回合与本对话全部后台 Worker', keywords: 'stop 停止 取消 中断', vendorLabel: '控制信号', control: true },
  { cmd: '/skill', category: 'skill', modeLabel: '技能召回', desc: '按需召回 Skill Hub 规范并随调度指令注入给 Worker 执行', keywords: 'skill 技能 动效 前端 设计 召回', vendorLabel: 'Skill Hub', composable: true },
  { cmd: '/skill-create', category: 'skill', modeLabel: '造技能', desc: '派 Worker 编写新 SKILL.md 并通过 sa-skill-hub create 入冷仓建索引', keywords: 'skill-create 创建 创造 新建 编写 技能', vendorLabel: 'Skill Hub' },
  { cmd: '/learn', category: 'skill', modeLabel: '学技能', desc: '派 Worker 按证据三元组（cue/lesson/evidence）复盘并沉淀进 Skill Hub', keywords: 'learn 学习 沉淀 复盘 经验 教训 证据 技能', vendorLabel: 'Skill Hub' },
  { cmd: '/harness', category: 'skill', modeLabel: '领域进化', desc: '派 Worker 管理当前项目增量 Harness Profile（覆写/回滚/继承）', keywords: 'harness profile 领域 进化 配置 覆写 回滚', vendorLabel: 'Harness²' },
  { cmd: '/remember', category: 'skill', modeLabel: '记入记忆', desc: '提炼当前对话长期记忆并在对话内弹出实时选定确认卡，经你确认后写入 memfw', keywords: 'remember 记忆 记住 沉淀 memfw 确认 归档', vendorLabel: 'memfw' },
  { cmd: '/skill-manage', category: 'skill', modeLabel: '管技能', desc: '派 Worker 管理 Skill Hub（列表/启停/更新/同步 GitHub 包/删除）', keywords: 'skill-manage 管理 列表 启用 禁用 删除 同步 技能', vendorLabel: 'Skill Hub' },
  { cmd: '/review', category: 'engineering', modeLabel: '只读', desc: '跨厂代码审查与风险定位', keywords: 'review 审查 评审 代码', vendorLabel: '跨厂' },
  { cmd: '/plan', category: 'engineering', modeLabel: '只读', desc: '架构拆解与分步实施计划', keywords: 'plan 规划 方案 架构', vendorLabel: '跨厂' },
  { cmd: '/security', category: 'engineering', modeLabel: '只读', desc: '权限、注入与密钥安全审计', keywords: 'security 安全 注入 密钥', vendorLabel: '跨厂' },
  { cmd: '/test', category: 'engineering', modeLabel: '改码', desc: '运行或补全单测与回归验证', keywords: 'test 测试 单测 回归', vendorLabel: '跨厂' },
  { cmd: '/fix', category: 'engineering', modeLabel: '改码', desc: '定位根因并做最小化缺陷修复', keywords: 'fix 修复 bug 排障', vendorLabel: '跨厂' },
  { cmd: '/explain', category: 'engineering', modeLabel: '只读', desc: '梳理模块调用链与数据流', keywords: 'explain 解释 原理 调用链', vendorLabel: '跨厂' },
  { cmd: '/diff', category: 'engineering', modeLabel: '只读', desc: '总结当前工作树改动与影响面', keywords: 'diff 变更 差异 改动', vendorLabel: '跨厂' },
  { cmd: '/status', category: 'engineering', modeLabel: '只读', desc: '派发只读查探盘点仓库、分支与改动状态', keywords: 'status 状态 进度 盘点', vendorLabel: '跨厂' },
  { cmd: '/compact', category: 'engineering', modeLabel: '整理', desc: '整理提炼当前对话上下文与工作记忆', keywords: 'compact 压缩 记忆 清理', vendorLabel: '跨厂' }
]

const CATEGORY_LABELS: Record<string, string> = {
  freehand: 'Freehand 纯调度编排 · 控制',
  skill: '技能生命周期（造技能 · 学技能 · 管技能）',
  engineering: '跨厂工程快捷派发',
  'skill-hub': 'Skill Hub 冷仓技能（按需召回）',
  local: '本机命令模板与技能'
}

/**
 * Detect active slash query at start of input OR after composable leading slash prefixes
 * (e.g. `/rev`, `/goal /sw`, `/安全`, `/`).
 */
function parseActiveSlashToken(draft: string): { prefix: string; query: string } | null {
  const trimmed = draft.trimStart()
  if (!trimmed.startsWith('/')) return null
  // Match leading chain of completed `/cmd ` followed by an in-progress `/...` token at the end
  const m = trimmed.match(/^((?:\/[a-zA-Z0-9._:-]+\s+){0,2})(\/[^\s]*)$/)
  if (!m) return null
  return { prefix: m[1] || '', query: m[2].toLowerCase() }
}

function extractLeadingSlashChain(draft: string, catalogByCmd: Map<string, SlashCatalogItem>): {
  matched: SlashCatalogItem[]
  rest: string
} {
  const matched: SlashCatalogItem[] = []
  let cursor = draft.trimStart()
  for (let i = 0; i < 3; i += 1) {
    const m = cursor.match(/^(\/[a-zA-Z0-9._:-]+)(?:\s+([\s\S]*)|$)/)
    if (!m) break
    const hit = catalogByCmd.get(m[1].toLowerCase())
    if (!hit) break
    matched.push(hit)
    cursor = (m[2] || '').trimStart()
    if (!hit.composable) break
  }
  return { matched, rest: cursor }
}

const SHORT_CONTROL_WORDS_RE =
  /^(?:好|好的|好吧|好了|行|行吧|可以|可以了|可以的|没问题|继续|继续吧|继续推进|确认|确认执行|同意|批准|通过|跳过|不用了|算了|取消|停止|暂停|重试|全部按默认|按默认|默认即可|按这个做|就这样|谢谢|收到|明白|知道了|开始|开始吧|开始做|开始做吧|可以了开始做吧|可以开始做吧|好的开始吧|搞吧|开干|执行|下一步|ok|okay|yes|yep|yeah|y|no|nope|n|go|go ahead|continue|proceed|confirm|confirmed|approve|approved|stop|cancel|abort|skip|done|thanks|thx|lgtm|ship it|default|all default|retry|sure)[。！!？?，,、~～.\s]*$/i

const STRUCTURED_PROMPT_RE = /(?:^#{1,4}\s|^[-*•]\s|^\d+[.)]\s|```)/m

export function shouldAutoRefineShortPrompt(rawText: string): boolean {
  const clean = String(rawText || '').trim()
  if (!clean) return false
  if (clean.startsWith('/')) return false
  if (clean.includes('\n') || clean.includes('\r')) return false
  if (STRUCTURED_PROMPT_RE.test(clean)) return false
  if (clean.length < 3 || clean.length > 64) return false
  const compact = clean.replace(/[，,、。！!？?~～.\s]+/g, '')
  if (SHORT_CONTROL_WORDS_RE.test(clean) || SHORT_CONTROL_WORDS_RE.test(compact)) return false
  return true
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
  onChangeMaxAutoWakeups: (nextLimit: number) => void
  onChangeDecisionHarness: (patch: Record<string, string>) => void
  refinerResponse?: PromptRefineResponse | null
  refiningPrompt?: boolean
  autoRefineShort?: boolean
  onToggleAutoRefineShort?: (next: boolean) => void
  onRequestRefine?: (rawText?: string) => void
  onReRefine?: (tweakInstruction: string, currentDraft: PromptRefinementDraft) => void
  onConfirmRefine?: (payload: PromptRefinerConfirmPayload) => void
  onSendOriginalFromRefine?: (draft: PromptRefinementDraft) => void
  onCancelRefine?: () => void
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
  onChangeDecisionHarness,
  refinerResponse = null,
  refiningPrompt = false,
  autoRefineShort = false,
  onToggleAutoRefineShort,
  onRequestRefine,
  onReRefine,
  onConfirmRefine,
  onSendOriginalFromRefine,
  onCancelRefine
}: ComposerDockProps) {
  const taRef = useRef<HTMLTextAreaElement>(null)
  const [strategyOpen, setStrategyOpen] = useState(false)
  const [slashIdx, setSlashIdx] = useState(0)
  const [slashDismissed, setSlashDismissed] = useState(false)
  const [slashForcedOpen, setSlashForcedOpen] = useState(false)
  const [slashCatalog, setSlashCatalog] = useState<SlashCatalogItem[]>(DEFAULT_SLASH_ITEMS)

  const activeThread = snap.activeThread

  // Load live Freehand + 15-CLI + local templates + Skill Hub slash catalog
  useEffect(() => {
    let cancelled = false
    callWorker(
      'supervisor.slashCommands',
      { threadId: activeThread?.id || null, worktreePath: activeThread?.worktreePath || '' },
      6000
    )
      .then((res) => {
        if (!cancelled && res?.ok && Array.isArray(res.commands) && res.commands.length > 0) {
          setSlashCatalog(res.commands)
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [activeThread?.id, activeThread?.worktreePath])

  const catalogByCmd = useMemo(() => {
    const map = new Map<string, SlashCatalogItem>()
    for (const it of slashCatalog) map.set(it.cmd.toLowerCase(), it)
    return map
  }, [slashCatalog])

  const activeToken = !slashDismissed ? parseActiveSlashToken(draft) : null
  const slashMatches = useMemo(() => {
    const q = activeToken ? activeToken.query : slashForcedOpen ? '/' : null
    if (q === null) return []
    const needle = q.slice(1).trim().toLowerCase()
    if (!needle) {
      // Show Freehand + skill lifecycle + engineering + top 8 Skill Hub / local items cleanly
      const core = slashCatalog.filter(
        (it) => it.category === 'freehand' || it.category === 'skill' || it.category === 'engineering'
      )
      const extra = slashCatalog.filter((it) => it.category === 'skill-hub' || it.category === 'local').slice(0, 8)
      return [...core, ...extra]
    }
    const prefixHits: SlashCatalogItem[] = []
    const fuzzyHits: SlashCatalogItem[] = []
    for (const it of slashCatalog) {
      const cmdLow = it.cmd.toLowerCase()
      if (cmdLow.startsWith(`/${needle}`)) {
        prefixHits.push(it)
      } else {
        const hay = `${cmdLow} ${it.desc || ''} ${it.keywords || ''} ${it.vendorLabel || ''}`.toLowerCase()
        if (hay.includes(needle)) fuzzyHits.push(it)
      }
    }
    return [...prefixHits, ...fuzzyHits].slice(0, 18)
  }, [activeToken, slashForcedOpen, slashCatalog])

  const activeSlashChain = useMemo(() => extractLeadingSlashChain(draft, catalogByCmd), [draft, catalogByCmd])

  useEffect(() => {
    setSlashIdx(0)
    if (!draft.trimStart().startsWith('/')) {
      setSlashDismissed(false)
    }
  }, [draft])

  const pickSlash = (item: SlashCatalogItem) => {
    const prefix = activeToken ? activeToken.prefix : ''
    const nextDraft = activeToken
      ? `${prefix}${item.cmd} `
      : draft.trim()
        ? `${item.cmd} ${draft.trimStart()}`
        : `${item.cmd} `
    onDraftChange(nextDraft)
    setSlashDismissed(true)
    setSlashForcedOpen(false)
    taRef.current?.focus()
  }

  const toggleSlashPaletteButton = () => {
    if (showSlashMenu) {
      setSlashForcedOpen(false)
      setSlashDismissed(true)
      return
    }
    setSlashDismissed(false)
    setSlashForcedOpen(true)
    if (!draft.trim()) {
      onDraftChange('/')
    }
    taRef.current?.focus()
  }

  const clearSlashPrefix = () => {
    onDraftChange(activeSlashChain.rest)
    setSlashForcedOpen(false)
    setSlashDismissed(false)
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
          if (!taRef.current.value.trim()) {
            setSlashDismissed(false)
            onDraftChange('/')
          }
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onDraftChange])

  const activeJobs = snap.activeJobs || []
  const asyncMode = Boolean(snap.asyncWorkers)
  const autoContinue = snap.autoContinueOnWakeup !== false
  const lockComposer = isRunning && !asyncMode
  const showSlashMenu = !lockComposer && slashMatches.length > 0
  const isPinned = Boolean(activeThread?.worktreePath && (activeThread?.messages?.length || 0) > 0)
  const worktrees = snap.worktrees || []
  const hasWorktreeOption = worktree === 'active' || worktrees.some((w: any) => `id:${w.id}` === worktree)
  const fallbackWorktreeLabel = activeThread?.worktreeName || worktree.replace(/^(id:|path:)/, '')
  const selectedWorktreeLabel = useMemo(() => {
    if (worktree === 'active') return '当前工作区'
    const found = worktrees.find((w: any) => `id:${w.id}` === worktree)
    return found ? found.displayName || found.name : fallbackWorktreeLabel || '当前工作区'
  }, [worktree, worktrees, fallbackWorktreeLabel])
  const hosts = snap.fleet?.hosts || []
  const selectedHostLabel = useMemo(() => {
    if (targetHost === 'auto') return '机队自动'
    const found = hosts.find((h) => h.id === targetHost)
    if (found) return found.isLocal ? `本机 ${found.id}` : found.id
    return targetHost || '本机'
  }, [targetHost, hosts])
  const brains = snap.brains || [{ id: 'deepseek-flash', label: 'DeepSeek V4.1 Flash (快·省)' }]
  const selectedBrainLabel = useMemo(() => {
    const found = brains.find((b) => b.id === brainId)
    return found?.label || brains[0]?.label || brainId
  }, [brainId, brains])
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

  const slashPreviewNote = useMemo(() => {
    const items = activeSlashChain.matched
    if (items.length === 0) return ''
    if (items.length === 1 && items[0].control && !activeSlashChain.rest) {
      return '中断控制信号 · Enter 立即停止当前任务'
    }
    const parts: string[] = []
    for (const it of items) {
      if (it.cmd === '/goal') parts.push('自动推进不限轮')
      else if (it.cmd === '/swarm') parts.push('多厂并发 Worktree 隔离')
      else if (it.cmd === '/audit') parts.push('双厂独立只读审计')
      else if (it.cmd === '/probe') parts.push('双探针对比融合（Propose–Probe–Compose）')
      else if (it.cmd === '/skill') parts.push('按需召回 Skill Hub 规范')
      else if (it.cmd === '/skill-create') parts.push('派 Worker 造技能并入冷仓索引')
      else if (it.cmd === '/learn') parts.push('派 Worker 按 cue/lesson/evidence 沉淀经验')
      else if (it.cmd === '/harness') parts.push('派 Worker 管理领域 Harness Profile')
      else if (it.cmd === '/skill-manage') parts.push('派 Worker 管理 Skill Hub 技能库')
      else if (it.vendorLabel) parts.push(`${it.vendorLabel} · ${it.modeLabel}`)
      else parts.push(it.modeLabel)
    }
    return `${parts.join(' · ')}（Freehand 纯调度）`
  }, [activeSlashChain])

  // Group palette matches by category while preserving global keyboard index
  const groupedSlashMatches = useMemo(() => {
    const groups: { category: string; label: string; items: { item: SlashCatalogItem; flatIndex: number }[] }[] = []
    const map = new Map<string, { category: string; label: string; items: { item: SlashCatalogItem; flatIndex: number }[] }>()
    slashMatches.forEach((item, flatIndex) => {
      let g = map.get(item.category)
      if (!g) {
        g = { category: item.category, label: CATEGORY_LABELS[item.category] || item.category, items: [] }
        map.set(item.category, g)
        groups.push(g)
      }
      g.items.push({ item, flatIndex })
    })
    return groups
  }, [slashMatches])

  const handlePrimarySubmit = () => {
    const clean = draft.trim()
    if (!clean || sending || lockComposer) return
    if (autoRefineShort && onRequestRefine && !refinerResponse && !refiningPrompt && shouldAutoRefineShortPrompt(clean)) {
      onRequestRefine(clean)
      return
    }
    onSend()
  }

  const canRefineDraft = Boolean(draft.trim()) && !draft.trim().startsWith('/') && !lockComposer && !sending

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

      {refinerResponse?.draft && onReRefine && onConfirmRefine && onSendOriginalFromRefine && onCancelRefine && (
        <PromptRefinerCard
          response={refinerResponse}
          refining={refiningPrompt}
          onReRefine={onReRefine}
          onConfirm={onConfirmRefine}
          onSendOriginal={onSendOriginalFromRefine}
          onCancel={onCancelRefine}
        />
      )}

      <div className={`fd-composer-box${lockComposer ? ' is-locked' : ''}`}>
        {showSlashMenu && (
          <div className="fd-slash-menu" role="listbox" aria-label="Freehand 斜杠命令与技能补全">
            {groupedSlashMatches.map((grp) => (
              <div key={grp.category} className="fd-slash-group">
                <div className="fd-slash-group-head">{grp.label}</div>
                {grp.items.map(({ item, flatIndex }) => (
                  <button
                    key={item.cmd}
                    type="button"
                    role="option"
                    aria-selected={flatIndex === slashIdx}
                    className={`fd-slash-item${flatIndex === slashIdx ? ' is-active' : ''}`}
                    onMouseEnter={() => setSlashIdx(flatIndex)}
                    onMouseDown={(e) => {
                      e.preventDefault()
                      pickSlash(item)
                    }}
                  >
                    <span className="fd-slash-cmd mono">{item.cmd}</span>
                    <span
                      className={`fd-chip-meta ${
                        item.modeLabel === '改码' || item.modeLabel === '造技能' || item.modeLabel === '管技能'
                          ? 'tone-warn'
                          : item.control || item.modeLabel === '学技能'
                            ? 'tone-ok'
                            : 'tone-accent'
                      }`}
                    >
                      {item.modeLabel}
                    </span>
                    <span className="fd-slash-desc">{item.desc}</span>
                    {item.vendorLabel && <span className="fd-slash-vendor">{item.vendorLabel}</span>}
                  </button>
                ))}
              </div>
            ))}
          </div>
        )}

        {activeSlashChain.matched.length > 0 && (
          <div className="fd-slash-preview">
            <div className="fd-slash-preview-left">
              {activeSlashChain.matched.map((it) => (
                <span key={it.cmd} className={`fd-slash-preview-pill mono${it.control ? ' is-instant' : ''}`}>
                  {it.cmd}
                </span>
              ))}
              <span className="fd-slash-preview-note">{slashPreviewNote}</span>
            </div>
            <button
              type="button"
              className="fd-slash-preview-clear"
              title="清除斜杠命令前缀"
              onClick={clearSlashPrefix}
            >
              <X size={11} />
            </button>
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
              ? '同步等待执行中，可输入 /stop 立即中断或点击右下角停止…'
              : activeJobs.length > 0
                ? `后台有 ${activeJobs.length} 个任务并行推进中，可随时追问或输入 /swarm /learn /stop…`
                : '下达任务、追问进度，或输入 /goal /swarm /review /skill-create /learn 快捷调度…（Enter 发送）'
          }
          onChange={(e) => {
            setSlashForcedOpen(false)
            onDraftChange(e.target.value)
          }}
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
              if (e.key === 'Tab') {
                e.preventDefault()
                const target = slashMatches[slashIdx] || slashMatches[0]
                if (target) pickSlash(target)
                return
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                const target = slashMatches[slashIdx] || slashMatches[0]
                const exactTyped = activeToken && target && activeToken.query === target.cmd.toLowerCase()
                if (exactTyped && target.control && !activeToken.prefix) {
                  // Allow immediate Enter on pure control signal /stop
                  e.preventDefault()
                  setSlashDismissed(true)
                  setSlashForcedOpen(false)
                  if (!sending) onSend()
                  return
                }
                e.preventDefault()
                if (target) pickSlash(target)
                return
              }
              if (e.key === 'Escape') {
                e.preventDefault()
                setSlashDismissed(true)
                setSlashForcedOpen(false)
                return
              }
            }
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              handlePrimarySubmit()
            }
          }}
        />

        <div className="fd-composer-bar">
          <div className="fd-composer-controls">
            <button
              type="button"
              className={`fd-claude-icon-btn fd-slash-btn${showSlashMenu || activeSlashChain.matched.length > 0 ? ' is-active' : ''}`}
              title="打开 Freehand 斜杠命令与技能面板（快捷键 /）"
              aria-label="打开斜杠命令面板"
              onClick={toggleSlashPaletteButton}
            >
              <span className="mono">/</span>
            </button>

            <div
              className={`fd-claude-ghost-select${isPinned ? ' is-pinned' : ''}`}
              title={isPinned ? `已锁定到仓库工作树：${fallbackWorktreeLabel}（防项目漂移）` : '选择目标仓库工作树'}
            >
              {isPinned ? <Lock size={12} className="fd-ghost-ico" /> : <FolderGit2 size={12} className="fd-ghost-ico" />}
              <span className="fd-select-mirror fd-select-mirror--wt">{selectedWorktreeLabel}</span>
              {!isPinned && <ChevronDown size={11} className="fd-select-chev" />}
              <select
                className="fd-native-select-overlay"
                aria-label="选择目标仓库工作树"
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

            <div className="fd-claude-ghost-select" title="选择执行主机（本机或已授权 Homelab 节点）">
              <Server size={12} className="fd-ghost-ico" />
              <span className="fd-select-mirror fd-select-mirror--host">{selectedHostLabel}</span>
              <ChevronDown size={11} className="fd-select-chev" />
              <select
                className="fd-native-select-overlay"
                aria-label="选择执行主机"
                value={targetHost}
                onChange={(e) => onTargetHostChange(e.target.value)}
              >
                {hosts.map((h) => (
                  <option key={h.id} value={h.id} title={h.label || h.id}>
                    {h.isLocal ? `本机 ${h.id}` : h.id}
                  </option>
                ))}
                <option value="auto">机队自动</option>
              </select>
            </div>

            <Popover.Root open={strategyOpen} onOpenChange={setStrategyOpen}>
              <Popover.Trigger asChild>
                <button
                  type="button"
                  className={`fd-claude-ghost-btn fd-strategy-trigger${strategyWarn ? ' is-warn' : strategyOpen || enforceCount > 0 ? ' is-active' : ''}`}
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
                            仅点 ✨ 触发
                          </button>
                        </div>
                        <div className="fd-strategy-hint">
                          开启后发送简短口语需求时自动弹出确认卡（跳过 /命令 与「继续/可以了」等短控制词）。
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

            {onRequestRefine && (
              <button
                type="button"
                className={`fd-claude-ghost-btn fd-refine-trigger${refinerResponse || refiningPrompt || autoRefineShort ? ' is-active' : ''}`}
                disabled={!canRefineDraft || refiningPrompt}
                onClick={() => onRequestRefine(draft)}
                title={
                  autoRefineShort
                    ? '智能补全并结构化当前提示词（短句自动优化已开启，可在策略菜单切换）'
                    : '智能补全并结构化当前提示词（确认一次后全程自动推进）'
                }
              >
                {refiningPrompt ? (
                  <Loader2 size={12} className="fd-spin" />
                ) : (
                  <Sparkles size={12} className="fd-ghost-ico" />
                )}
                <span>{refiningPrompt ? '优化中…' : '优化'}</span>
                {autoRefineShort && <span className="fd-auto-refine-dot is-on" aria-hidden="true" />}
              </button>
            )}
          </div>

          <div className="fd-composer-actions">
            <div className="fd-claude-model-select" title="选择主管推理大脑">
              <span className="fd-select-mirror fd-select-mirror--brain">{selectedBrainLabel}</span>
              <ChevronDown size={12} className="fd-select-chev" />
              <select
                className="fd-native-select-overlay"
                aria-label="选择主管推理大脑"
                value={brainId}
                onChange={(e) => onBrainIdChange(e.target.value)}
              >
                {brains.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.label}
                  </option>
                ))}
              </select>
            </div>

            {isRunning && asyncMode && (
              <button
                type="button"
                className="fd-claude-stop-icon-btn"
                onClick={onCancelTurn}
                title="停止当前主管推理回合"
                aria-label="停止当前主管推理回合"
              >
                <Square size={11} fill="currentColor" />
              </button>
            )}

            {lockComposer ? (
              <button
                type="button"
                className="fd-claude-send-btn is-stop"
                onClick={onCancelTurn}
                title="停止当前执行"
                aria-label="停止当前执行"
              >
                <Square size={12} fill="currentColor" />
              </button>
            ) : (
              <button
                type="button"
                className="fd-claude-send-btn"
                disabled={sending || !draft.trim()}
                onClick={handlePrimarySubmit}
                title={
                  sending
                    ? '发送中…'
                    : autoRefineShort && shouldAutoRefineShortPrompt(draft) && !refinerResponse
                      ? '先优化补全提示词再自动推进 (Enter)'
                      : '发送消息 (Enter)'
                }
                aria-label={sending ? '发送中' : '发送消息'}
              >
                <ArrowUp size={16} strokeWidth={2.25} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
