import React, { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowRight, X } from 'lucide-react'
import { supervisorApi } from '../lib/supervisorApi'
import { PromptRefineResponse, PromptRefinementDraft, SupervisorSnapshot } from '../lib/types'
import { PromptRefinerCard, PromptRefinerConfirmPayload } from './PromptRefinerCard'
import {
  CONFIRM_LABELS,
  DEFAULT_SLASH_ITEMS,
  extractLeadingSlashChain,
  parseActiveSlashToken,
  PonytailLevel,
  shouldAutoRefineShortPrompt,
  SlashCatalogItem
} from './composer/composerConstants'
import { ComposerToolbar } from './composer/ComposerToolbar'
import { SlashCommandPopover } from './composer/SlashCommandPopover'

export { shouldAutoRefineShortPrompt }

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
  onSavePolicy?: (patch: Record<string, any>) => void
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

export function ComposerDock(props: ComposerDockProps) {
  const {
    snap, draft, onDraftChange, worktree, targetHost, brainId, sending, isRunning,
    errorBanner, onSend, onCancelTurn, onCancelAllJobs, onOpenTasksRail, onSavePolicy,
    refinerResponse = null, refiningPrompt = false, autoRefineShort = false,
    onRequestRefine, onReRefine, onConfirmRefine, onSendOriginalFromRefine, onCancelRefine
  } = props

  const taRef = useRef<HTMLTextAreaElement>(null)
  const [strategyOpen, setStrategyOpen] = useState(false)
  const [slashIdx, setSlashIdx] = useState(0)
  const [slashDismissed, setSlashDismissed] = useState(false)
  const [slashForcedOpen, setSlashForcedOpen] = useState(false)
  const [slashCatalog, setSlashCatalog] = useState<SlashCatalogItem[]>(DEFAULT_SLASH_ITEMS)
  const activeThread = snap.activeThread

  useEffect(() => {
    let cancelled = false
    supervisorApi
      .getSlashCommands({ threadId: activeThread?.id || null, worktreePath: activeThread?.worktreePath || '' })
      .then((res) => {
        if (!cancelled && res?.ok && Array.isArray(res.commands) && res.commands.length > 0) setSlashCatalog(res.commands)
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [activeThread?.id, activeThread?.worktreePath])

  const catalogByCmd = useMemo(() => new Map(slashCatalog.map((it) => [it.cmd.toLowerCase(), it])), [slashCatalog])
  const activeToken = !slashDismissed ? parseActiveSlashToken(draft) : null

  const slashMatches = useMemo(() => {
    const q = activeToken ? activeToken.query : slashForcedOpen ? '/' : null
    if (q === null) return []
    const needle = q.slice(1).trim().toLowerCase()
    if (!needle) {
      const core = slashCatalog.filter((it) => it.category === 'freehand' || it.category === 'skill' || it.category === 'engineering')
      const extra = slashCatalog.filter((it) => it.category === 'skill-hub' || it.category === 'local').slice(0, 8)
      return [...core, ...extra]
    }
    const prefixHits: SlashCatalogItem[] = []
    const fuzzyHits: SlashCatalogItem[] = []
    for (const it of slashCatalog) {
      const cmdLow = it.cmd.toLowerCase()
      if (cmdLow.startsWith(`/${needle}`)) prefixHits.push(it)
      else if (`${cmdLow} ${it.desc || ''} ${it.keywords || ''} ${it.vendorLabel || ''}`.toLowerCase().includes(needle)) fuzzyHits.push(it)
    }
    return [...prefixHits, ...fuzzyHits].slice(0, 18)
  }, [activeToken, slashForcedOpen, slashCatalog])

  const activeSlashChain = useMemo(() => extractLeadingSlashChain(draft, catalogByCmd), [draft, catalogByCmd])
  const grillActive = /(?:^|\s)\/grill(?:\s|$)/i.test(draft.trimStart())
  const ponytailRaw = String(snap.policy?.ponytailLevel || 'full').toLowerCase()
  const ponytailLevel: PonytailLevel = ponytailRaw === 'lite' || ponytailRaw === 'ultra' ? ponytailRaw : 'full'

  useEffect(() => {
    setSlashIdx(0)
    if (!draft.trimStart().startsWith('/')) setSlashDismissed(false)
  }, [draft])

  const pickSlash = (item: SlashCatalogItem) => {
    const prefix = activeToken ? activeToken.prefix : ''
    onDraftChange(activeToken ? `${prefix}${item.cmd} ` : draft.trim() ? `${item.cmd} ${draft.trimStart()}` : `${item.cmd} `)
    setSlashDismissed(true)
    setSlashForcedOpen(false)
    taRef.current?.focus()
  }

  const toggleGrillChip = () => {
    const trimmed = draft.trimStart()
    onDraftChange(
      /(?:^|\s)\/grill(?:\s|$)/i.test(trimmed)
        ? trimmed.replace(/(?:^|\s)\/grill(?:\s+|$)/i, ' ').trimStart()
        : trimmed ? `/grill ${trimmed}` : '/grill '
    )
    setSlashDismissed(true)
    setSlashForcedOpen(false)
    taRef.current?.focus()
  }

  const handleCyclePonytail = (next: PonytailLevel) => {
    if (onSavePolicy) { onSavePolicy({ ponytailLevel: next }); return }
    onDraftChange(`/ponytail ${next}`)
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
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented || document.querySelector('[role="dialog"]')) return
      const tag = (document.activeElement as HTMLElement | null)?.tagName
      if (e.key === '/' && tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT' && taRef.current && !taRef.current.disabled) {
        e.preventDefault()
        taRef.current.focus()
        if (!taRef.current.value.trim()) { setSlashDismissed(false); onDraftChange('/') }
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
  const matchedWt = worktrees.find((w: any) => `id:${w.id}` === worktree)
  const fallbackWorktreeLabel = activeThread?.worktreeName || worktree.replace(/^(id:|path:)/, '')
  const selectedWorktreeLabel = worktree === 'active' ? '当前工作区' : matchedWt?.displayName || matchedWt?.name || fallbackWorktreeLabel || '当前工作区'
  const hosts = snap.fleet?.hosts || []
  const matchedHost = hosts.find((h) => h.id === targetHost)
  const selectedHostLabel = targetHost === 'auto' ? '机队自动' : matchedHost ? (matchedHost.isLocal ? `本机 ${matchedHost.id}` : matchedHost.id) : targetHost || '本机'
  const brains = snap.brains || [{ id: 'deepseek-flash', label: 'DeepSeek V4.1 Flash (快·省)' }]
  const selectedBrainLabel = brains.find((b) => b.id === brainId)?.label || brains[0]?.label || brainId
  const curConfirm = snap.policy?.confirmBeforeDispatch || 'writes'
  const curWakeupLimit = snap.policy?.maxConsecutiveAutoWakeups !== undefined ? Number(snap.policy.maxConsecutiveAutoWakeups) : 5
  const curHarness = {
    contextReadiness: snap.policy?.decisionHarness?.contextReadiness || 'shadow',
    guard: snap.policy?.decisionHarness?.guard || 'shadow',
    supervision: snap.policy?.decisionHarness?.supervision || 'shadow',
    grounding: snap.policy?.decisionHarness?.grounding || 'shadow',
    memoryGate: snap.policy?.decisionHarness?.memoryGate || 'shadow'
  }
  const hasSystemOne = String(snap.policy?.decisionBackend || '').toLowerCase() !== 'local-bandit' && /\/systemone/i.test(String(snap.policy?.decisionEndpoint || ''))
  const enforceCount = Object.values(curHarness).filter((v) => v === 'enforce').length
  const pinnedRoles = Object.values(snap.policy?.roleBindings || {}).filter((v) => v && v !== 'auto').length
  const strategySummary = `${asyncMode ? '异步' : '同步'} · ${CONFIRM_LABELS[curConfirm] || '改码确认'}${enforceCount > 0 ? ` · 护栏${enforceCount}` : ''}${asyncMode && !autoContinue ? ' · 仅汇报' : ''}`

  const slashPreviewNote = activeSlashChain.matched
    .map((it) => {
      if (it.cmd === '/grill') return '动工前压测关键边界与验收条件'
      if (it.cmd === '/ponytail') return '切换极简纪律等级'
      if (it.cmd === '/goal') return '自动推进不限轮'
      if (it.cmd === '/swarm') return '多厂并发 Worktree 隔离'
      if (it.cmd === '/audit') return '双厂独立只读审计'
      if (it.cmd === '/probe') return '双探针对比融合'
      if (it.control && activeSlashChain.matched.length === 1 && !activeSlashChain.rest) return '中断控制信号，Enter 立即停止'
      return it.modeLabel
    })
    .join(' · ')

  const handlePrimarySubmit = () => {
    const clean = draft.trim()
    if (!clean || sending || lockComposer) return
    if (autoRefineShort && onRequestRefine && !refinerResponse && !refiningPrompt && shouldAutoRefineShortPrompt(clean)) {
      onRequestRefine(clean)
      return
    }
    onSend()
  }

  return (
    <div className="fd-composer-wrap">
      {errorBanner && <div className="fd-err-banner">连接异常：{errorBanner}</div>}

      {activeJobs.length > 0 && (
        <div className="fd-live-jobs-strip">
          <button type="button" className="fd-live-jobs-btn" onClick={onOpenTasksRail}>
            <span className="fd-live-dot tone-warn is-pulse" />
            <span className="fd-live-jobs-summary">
              后台并行运行中 ({activeJobs.length})：{activeJobs.slice(0, 3).map((j) => `${j.agentLabel || j.agentId} · ${j.title}`).join(' / ')}
            </span>
            <span className="fd-live-jobs-cta"><span>查看任务台</span><ArrowRight size={12} /></span>
          </button>
          <button type="button" className="fd-btn-ghost fd-btn-xs is-danger" onClick={onCancelAllJobs}>一键全停</button>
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
        {showSlashMenu && <SlashCommandPopover matches={slashMatches} activeIdx={slashIdx} onHoverIdx={setSlashIdx} onPick={pickSlash} />}

        {activeSlashChain.matched.length > 0 && (
          <div className="fd-slash-preview">
            <div className="fd-slash-preview-left">
              {activeSlashChain.matched.map((it) => (
                <span key={it.cmd} className={`fd-slash-preview-pill mono${it.control ? ' is-instant' : ''}`}>{it.cmd}</span>
              ))}
              <span className="fd-slash-preview-note">{slashPreviewNote}</span>
            </div>
            <button type="button" className="fd-slash-preview-clear" title="清除斜杠命令前缀" onClick={() => { onDraftChange(activeSlashChain.rest); setSlashForcedOpen(false); setSlashDismissed(false); taRef.current?.focus() }}>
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
              ? '同步等待执行中，可输入 /stop 中断或点击停止…'
              : activeJobs.length > 0
                ? `后台 ${activeJobs.length} 个任务推进中，可追问或输入 /swarm /grill /stop…`
                : '下达任务、追问进度，或输入 /grill /goal /swarm /review…（Enter 发送）'
          }
          onChange={(e) => { setSlashForcedOpen(false); onDraftChange(e.target.value) }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (showSlashMenu) {
              if (e.key === 'ArrowDown') { e.preventDefault(); setSlashIdx((i) => (i + 1) % slashMatches.length); return }
              if (e.key === 'ArrowUp') { e.preventDefault(); setSlashIdx((i) => (i - 1 + slashMatches.length) % slashMatches.length); return }
              if (e.key === 'Tab') { e.preventDefault(); const t = slashMatches[slashIdx] || slashMatches[0]; if (t) pickSlash(t); return }
              if (e.key === 'Enter' && !e.shiftKey) {
                const t = slashMatches[slashIdx] || slashMatches[0]
                if (activeToken && t && activeToken.query === t.cmd.toLowerCase() && t.control && !activeToken.prefix) {
                  e.preventDefault(); setSlashDismissed(true); setSlashForcedOpen(false); if (!sending) onSend(); return
                }
                e.preventDefault(); if (t) pickSlash(t); return
              }
              if (e.key === 'Escape') { e.preventDefault(); setSlashDismissed(true); setSlashForcedOpen(false); return }
            }
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handlePrimarySubmit() }
          }}
        />

        <ComposerToolbar
          showSlashMenu={showSlashMenu}
          hasActiveSlash={activeSlashChain.matched.length > 0}
          onToggleSlash={() => {
            if (showSlashMenu) { setSlashForcedOpen(false); setSlashDismissed(true); return }
            setSlashDismissed(false); setSlashForcedOpen(true)
            if (!draft.trim()) onDraftChange('/')
            taRef.current?.focus()
          }}
          worktree={worktree}
          worktrees={worktrees}
          isPinned={isPinned}
          hasWorktreeOption={worktree === 'active' || Boolean(matchedWt)}
          fallbackWorktreeLabel={fallbackWorktreeLabel}
          selectedWorktreeLabel={selectedWorktreeLabel}
          onWorktreeChange={props.onWorktreeChange}
          targetHost={targetHost}
          hosts={hosts}
          selectedHostLabel={selectedHostLabel}
          onTargetHostChange={props.onTargetHostChange}
          strategyOpen={strategyOpen}
          onStrategyOpenChange={setStrategyOpen}
          asyncMode={asyncMode}
          autoContinue={autoContinue}
          curConfirm={curConfirm}
          curWakeupLimit={curWakeupLimit}
          curHarness={curHarness}
          hasSystemOne={hasSystemOne}
          enforceCount={enforceCount}
          pinnedRoles={pinnedRoles}
          strategySummary={strategySummary}
          strategyWarn={asyncMode && !autoContinue}
          autoRefineShort={autoRefineShort}
          onToggleAsync={props.onToggleAsync}
          onToggleAutoContinue={props.onToggleAutoContinue}
          onChangeMaxAutoWakeups={props.onChangeMaxAutoWakeups}
          onToggleConfirmMode={props.onToggleConfirmMode}
          onToggleAutoRefineShort={props.onToggleAutoRefineShort}
          onChangeDecisionHarness={props.onChangeDecisionHarness}
          onOpenRolesRail={props.onOpenRolesRail}
          grillActive={grillActive}
          onToggleGrill={toggleGrillChip}
          ponytailLevel={ponytailLevel}
          onCyclePonytail={handleCyclePonytail}
          canRefineDraft={Boolean(draft.trim()) && !draft.trim().startsWith('/') && !lockComposer && !sending}
          refinerActive={Boolean(refinerResponse || refiningPrompt)}
          refiningPrompt={refiningPrompt}
          onRequestRefine={onRequestRefine ? () => onRequestRefine(draft) : undefined}
          brains={brains}
          brainId={brainId}
          selectedBrainLabel={selectedBrainLabel}
          onBrainIdChange={props.onBrainIdChange}
          isRunning={isRunning}
          lockComposer={lockComposer}
          sending={sending}
          draft={draft}
          onCancelTurn={onCancelTurn}
          onPrimarySubmit={handlePrimarySubmit}
        />
      </div>
    </div>
  )
}
