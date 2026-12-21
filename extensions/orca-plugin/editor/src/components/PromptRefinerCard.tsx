import React, { useEffect, useState } from 'react'
import {
  ArrowRight,
  Check,
  Cpu,
  FolderCode,
  Loader2,
  Plus,
  RefreshCw,
  Send,
  Sparkles,
  X
} from 'lucide-react'
import { PromptDimensionItem, PromptRefineResponse, PromptRefinementDraft } from '../lib/types'

export interface PromptRefinerConfirmPayload {
  finalPrompt: string
  selectedDimensions: string[]
  removedDimensions: string[]
  addedDimensions: string[]
  tweakInstruction: string
  draft: PromptRefinementDraft
}

interface PromptRefinerCardProps {
  response: PromptRefineResponse
  refining: boolean
  onReRefine: (tweakInstruction: string, currentDraft: PromptRefinementDraft) => void
  onConfirm: (payload: PromptRefinerConfirmPayload) => void
  onSendOriginal: (draft: PromptRefinementDraft) => void
  onCancel: () => void
}

/**
 * Pure client-side deterministic re-composition so toggling dimension chips or
 * adding custom dimensions updates the editable expanded prompt with zero latency.
 */
export function composeRefinedPromptClient(params: {
  originalPrompt: string
  intentLabel?: string
  targetModules?: string[]
  dimensions?: PromptDimensionItem[]
  clarifyingAssumptions?: string[]
  repoSummary?: string
}): string {
  const goal = String(params.originalPrompt || '').trim()
  const intent = String(params.intentLabel || '').trim()
  const modules = (params.targetModules || []).map((m) => String(m || '').trim()).filter(Boolean)
  const checkedDims = (params.dimensions || []).filter((d) => d.checked)
  const assumptions = (params.clarifyingAssumptions || []).map((a) => String(a || '').trim()).filter(Boolean)
  const repo = String(params.repoSummary || '').trim()

  const sections: string[] = []
  const headerLine = intent ? `## 任务目标（${intent}）` : '## 任务目标'
  sections.push(`${headerLine}\n${goal || '（待补充任务描述）'}`)

  if (modules.length > 0) {
    sections.push(`## 涉及范围\n${modules.map((m) => `- ${m}`).join('\n')}`)
  }

  if (repo) {
    sections.push(`## 仓库上下文\n${repo}`)
  }

  if (checkedDims.length > 0) {
    const dimLines = checkedDims.map((d) => {
      const detail = String(d.detail || '').trim()
      return detail ? `- **${d.label}**：${detail}` : `- **${d.label}**`
    })
    sections.push(`## 核查与执行维度\n${dimLines.join('\n')}`)
  }

  if (assumptions.length > 0) {
    sections.push(`## 默认前提与边界\n${assumptions.map((a) => `- ${a}`).join('\n')}`)
  }

  sections.push('## 推进方式\n- 入口确认后按上述范围与维度自动推进，完成时给出变更清单与实测验证结果。')
  return sections.join('\n\n')
}

export function PromptRefinerCard({
  response,
  refining,
  onReRefine,
  onConfirm,
  onSendOriginal,
  onCancel
}: PromptRefinerCardProps) {
  const draft = response.draft
  const meta = response.meta || {}

  const [dimensions, setDimensions] = useState<PromptDimensionItem[]>(() => draft.dimensions || [])
  const [addedDimLabels, setAddedDimLabels] = useState<string[]>([])
  const [newDimInput, setNewDimInput] = useState('')
  const [addingDim, setAddingDim] = useState(false)
  const [editablePrompt, setEditablePrompt] = useState<string>(
    () => draft.expandedPrompt || composeRefinedPromptClient(draft)
  )
  const [tweakText, setTweakText] = useState('')
  const [lastAppliedTweak, setLastAppliedTweak] = useState('')

  useEffect(() => {
    const nextDims = draft.dimensions || []
    setDimensions(nextDims)
    setEditablePrompt(draft.expandedPrompt || composeRefinedPromptClient({ ...draft, dimensions: nextDims }))
    setAddedDimLabels([])
    setNewDimInput('')
    setAddingDim(false)
  }, [draft])

  const rebuildPrompt = (nextDims: PromptDimensionItem[]) => {
    const nextText = composeRefinedPromptClient({
      originalPrompt: draft.originalPrompt,
      intentLabel: draft.intentLabel,
      targetModules: draft.targetModules,
      dimensions: nextDims,
      clarifyingAssumptions: draft.clarifyingAssumptions,
      repoSummary: draft.repoSummary
    })
    setEditablePrompt(nextText)
  }

  const handleToggleDimension = (id: string) => {
    const next = dimensions.map((d) => (d.id === id ? { ...d, checked: !d.checked } : d))
    setDimensions(next)
    rebuildPrompt(next)
  }

  const handleAddDimension = () => {
    const clean = newDimInput.trim()
    if (!clean) {
      setAddingDim(false)
      return
    }
    const label = clean.slice(0, 32)
    const item: PromptDimensionItem = {
      id: `custom_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      label,
      detail: '',
      checked: true,
      source: 'custom'
    }
    const next = [...dimensions, item]
    setDimensions(next)
    setAddedDimLabels((prev) => [...prev, label])
    setNewDimInput('')
    setAddingDim(false)
    rebuildPrompt(next)
  }

  const handleConfirm = () => {
    const selectedDimensions = dimensions.filter((d) => d.checked).map((d) => d.label)
    const removedDimensions = dimensions.filter((d) => !d.checked).map((d) => d.label)
    onConfirm({
      finalPrompt: editablePrompt.trim() || draft.expandedPrompt || draft.originalPrompt,
      selectedDimensions,
      removedDimensions,
      addedDimensions: addedDimLabels,
      tweakInstruction: lastAppliedTweak,
      draft: { ...draft, dimensions, expandedPrompt: editablePrompt }
    })
  }

  const handleTriggerTweak = () => {
    const clean = tweakText.trim()
    if (!clean || refining) return
    setLastAppliedTweak(clean)
    setTweakText('')
    onReRefine(clean, { ...draft, dimensions, expandedPrompt: editablePrompt })
  }

  const latencyMs = meta.latencyMs ?? meta.elapsedMs ?? 0
  const hasRepoIntel = Boolean(meta.hasAoci || meta.hasCodeGraph)
  const repoIntelLabel =
    meta.hasAoci && meta.hasCodeGraph
      ? 'AOCI + CodeGraph'
      : meta.hasAoci
        ? 'AOCI 仓库索引'
        : 'CodeGraph 符号图'
  const modules = Array.isArray(draft.targetModules) ? draft.targetModules.filter(Boolean) : []
  const assumptions = Array.isArray(draft.clarifyingAssumptions) ? draft.clarifyingAssumptions.filter(Boolean) : []

  return (
    <div className="fd-refiner-card" role="region" aria-label="提示词补全确认">
      <div className="fd-refiner-head">
        <div className="fd-refiner-head-left">
          <span className="fd-refiner-title">
            <Sparkles size={13} className="fd-refiner-sparkle" />
            <span>提示词补全 · 确认一次后全程自动推进</span>
          </span>
          {draft.intentLabel && <span className="fd-refiner-badge is-intent">{draft.intentLabel}</span>}
          {modules.slice(0, 4).map((mod) => (
            <span key={mod} className="fd-refiner-badge is-module mono">
              <FolderCode size={10} />
              <span>{mod}</span>
            </span>
          ))}
          {hasRepoIntel && (
            <span
              className="fd-refiner-badge is-intel"
              title={meta.repoSummaryLine || draft.repoSummary || '已探测仓库只读智能索引'}
            >
              <Cpu size={10} />
              <span>{repoIntelLabel}</span>
            </span>
          )}
        </div>

        <div className="fd-refiner-head-right">
          <span className="fd-refiner-meta mono tnum">
            {meta.usedTraitsCount && meta.usedTraitsCount > 0
              ? `已融入 ${meta.usedTraitsCount} 条习惯 · `
              : meta.blankCanvas
                ? '空白画布 · '
                : ''}
            {meta.usedLlm ? 'LLM 补全' : '规则补全'}
            {latencyMs > 0 ? ` ${(latencyMs / 1000).toFixed(1)}s` : ''}
          </span>
          <button
            type="button"
            className="fd-icon-btn fd-refiner-close"
            onClick={onCancel}
            aria-label="关闭补全卡片"
            title="取消并保留草稿"
          >
            <X size={13} />
          </button>
        </div>
      </div>

      <div className="fd-refiner-body">
        <div className="fd-refiner-dims-wrap">
          <div className="fd-refiner-dims-head">
            <span>点击勾选或取消核查维度（实时重排下方提示词，你的取舍会自动沉淀为个人工程偏好）</span>
            {draft.appliedTraits && draft.appliedTraits.length > 0 && (
              <span className="fd-refiner-traits" title={draft.appliedTraits.join('；')}>
                已应用：{draft.appliedTraits[0]}
                {draft.appliedTraits.length > 1 ? ` 等 ${draft.appliedTraits.length} 条` : ''}
              </span>
            )}
          </div>
          <div className="fd-refiner-chips">
            {dimensions.map((dim) => {
              const isPersonal = dim.source === 'personal' || dim.source === 'custom' || dim.source === 'tweak'
              return (
                <button
                  key={dim.id}
                  type="button"
                  title={dim.detail || dim.label}
                  onClick={() => handleToggleDimension(dim.id)}
                  className={`fd-refiner-chip${dim.checked ? ' is-checked' : ' is-unchecked'}${isPersonal ? ' is-personal' : ''}`}
                >
                  {dim.checked ? <Check size={11} /> : <X size={11} />}
                  <span>{dim.label}</span>
                </button>
              )
            })}

            {addingDim ? (
              <div className="fd-refiner-add-input-wrap">
                <input
                  type="text"
                  autoFocus
                  value={newDimInput}
                  onChange={(e) => setNewDimInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || (e as any).keyCode === 229) return
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      handleAddDimension()
                    } else if (e.key === 'Escape') {
                      setAddingDim(false)
                      setNewDimInput('')
                    }
                  }}
                  placeholder="输入自定义维度…"
                  className="fd-refiner-add-input"
                />
                <button type="button" className="fd-refiner-add-confirm" onClick={handleAddDimension}>
                  添加
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="fd-refiner-chip is-add"
                onClick={() => setAddingDim(true)}
              >
                <Plus size={11} />
                <span>添加维度</span>
              </button>
            )}
          </div>
        </div>

        {assumptions.length > 0 && (
          <div className="fd-refiner-assumptions">
            <div className="fd-refiner-assumptions-label">默认假设与执行边界</div>
            <ul className="fd-refiner-assumptions-list">
              {assumptions.map((item, idx) => (
                <li key={idx}>{item}</li>
              ))}
            </ul>
          </div>
        )}

        <textarea
          value={editablePrompt}
          onChange={(e) => setEditablePrompt(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault()
              if (!refining && editablePrompt.trim()) handleConfirm()
            }
          }}
          rows={5}
          aria-label="扩写后的工程提示词"
          className="fd-refiner-textarea"
        />

        <div className="fd-refiner-footer">
          <div className="fd-refiner-tweak-box">
            <input
              type="text"
              value={tweakText}
              disabled={refining}
              onChange={(e) => setTweakText(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || (e as any).keyCode === 229) return
                if (e.key === 'Enter') {
                  e.preventDefault()
                  handleTriggerTweak()
                }
              }}
              placeholder="一句话微调重排（如：只做只读排查，不要改代码）"
              className="fd-refiner-tweak-input"
            />
            <button
              type="button"
              className="fd-btn-ghost fd-btn-xs"
              disabled={!tweakText.trim() || refining}
              onClick={handleTriggerTweak}
            >
              {refining ? <Loader2 size={11} className="fd-spin" /> : <RefreshCw size={11} />}
              <span>重写</span>
            </button>
          </div>

          <div className="fd-refiner-actions">
            <button
              type="button"
              className="fd-btn-ghost fd-btn-sm"
              disabled={refining}
              onClick={onCancel}
            >
              <span>取消</span>
            </button>
            <button
              type="button"
              className="fd-btn-ghost fd-btn-sm"
              disabled={refining}
              onClick={() => onSendOriginal(draft)}
            >
              <Send size={11} />
              <span>直接发原文</span>
            </button>
            <button
              type="button"
              className="fd-btn-primary fd-btn-sm"
              disabled={refining || !editablePrompt.trim()}
              onClick={handleConfirm}
              title="确认一次后全程自动推进，跳过中途逐项弹窗（⌘+Enter）"
            >
              <span>确认并自动推进</span>
              <ArrowRight size={13} />
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
