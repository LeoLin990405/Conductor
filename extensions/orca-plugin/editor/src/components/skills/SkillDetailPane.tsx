import React from 'react'
import { Switch } from 'radix-ui'
import { ArrowLeft, Copy, Edit3, Eye, Lightbulb, Lock, Package, Save, Trash2 } from 'lucide-react'
import { copyTextToClipboard, formatRelativeTime } from '../../../../ui-shared/ipc'
import { MarkdownBody } from '../MarkdownBody'
import { DetailSubMode, SkillHubDetail, SkillHubItem } from './SkillCatalogPane'

export interface SkillDetailPaneProps {
  selectedSkillId: string | null
  activeFile: string
  detail: SkillHubDetail | null
  detailLoading: boolean
  detailError: string | null
  detailSubMode: DetailSubMode
  detailPackSkillCount: number
  togglingIds: Record<string, boolean>
  confirmDeleteTarget: string | null
  deletingTarget: string | null
  editDesc: string
  editTags: string
  editBody: string
  savingEdit: boolean
  learnCue: string
  learnLesson: string
  learnEvidence: string
  learnSource: string
  savingLearn: boolean
  onBack: () => void
  onLoadDetail: (skillId: string, file?: string) => void
  onToggleEnabled: (skill: Pick<SkillHubItem, 'skillId' | 'name' | 'enabled'>, nextEnabled: boolean) => void
  onSetDetailSubMode: (mode: DetailSubMode) => void
  onEnterEditMode: () => void
  onDeleteTarget: (target: string, isPack: boolean) => void
  onPatchEdit: (patch: { editDesc?: string; editTags?: string; editBody?: string }) => void
  onSaveEdit: (e: React.FormEvent) => void
  onPatchLearn: (patch: { learnCue?: string; learnLesson?: string; learnEvidence?: string; learnSource?: string }) => void
  onAppendLesson: (e: React.FormEvent) => void
  onToast: (msg: string) => void
}

export function SkillDetailPane({
  selectedSkillId,
  activeFile,
  detail,
  detailLoading,
  detailError,
  detailSubMode,
  detailPackSkillCount,
  togglingIds,
  confirmDeleteTarget,
  deletingTarget,
  editDesc,
  editTags,
  editBody,
  savingEdit,
  learnCue,
  learnLesson,
  learnEvidence,
  learnSource,
  savingLearn,
  onBack,
  onLoadDetail,
  onToggleEnabled,
  onSetDetailSubMode,
  onEnterEditMode,
  onDeleteTarget,
  onPatchEdit,
  onSaveEdit,
  onPatchLearn,
  onAppendLesson,
  onToast
}: SkillDetailPaneProps) {
  return (
    <div className="fd-sheet-body fd-skill-body">
      <div className="fd-skill-subhead">
        <button type="button" className="fd-btn-ghost fd-btn-xs" onClick={onBack}>
          <ArrowLeft size={12} />
          <span>返回列表</span>
        </button>
        <div className="fd-row-gap">
          {detail && (
            <>
              <button
                type="button"
                className="fd-btn-ghost fd-btn-xs"
                onClick={async () => {
                  const ok = await copyTextToClipboard(detail.content || '')
                  onToast(ok ? '已复制 SKILL.md 全文' : '复制失败')
                }}
              >
                <Copy size={11} />
                <span>复制</span>
              </button>
              <label className="fd-skill-switch-label">
                <span className="fd-subtle-meta">{detail.enabled ? '已启用' : '已禁用'}</span>
                <Switch.Root
                  className="fd-skill-switch"
                  checked={detail.enabled}
                  disabled={Boolean(togglingIds[detail.skillId])}
                  aria-label={`${detail.enabled ? '禁用' : '启用'}技能 ${detail.name}`}
                  onCheckedChange={(checked) => onToggleEnabled(detail, checked)}
                >
                  <Switch.Thumb className="fd-skill-switch-thumb" />
                </Switch.Root>
              </label>
            </>
          )}
        </div>
      </div>

      {detailLoading && !detail ? (
        <div className="fd-inspector-empty">正在读取 SKILL.md 正文…</div>
      ) : detailError ? (
        <div className="fd-err-banner fd-skill-err-row">
          <span>{detailError}</span>
          {selectedSkillId && (
            <button type="button" className="fd-btn-ghost fd-btn-xs" onClick={() => onLoadDetail(selectedSkillId, activeFile)}>
              重试
            </button>
          )}
        </div>
      ) : detail ? (
        <>
          <div className="fd-skill-detail-header">
            <div className="fd-skill-detail-title">{detail.name}</div>
            <div className="fd-skill-detail-badges">
              <span className="fd-chip-meta mono">{detail.skillId}</span>
              <span className={`fd-chip-meta${detail.isLocal ? ' tone-accent' : ''}`}>
                {detail.isLocal ? '本地自建' : `外部包 · ${detail.repo}`}
              </span>
              {detail.commit && !detail.isLocal && <span className="fd-chip-meta mono">{detail.commit}</span>}
              {!detail.enabled && <span className="fd-chip-meta tone-warn">已禁用</span>}
              {detail.updatedAt && <span className="fd-subtle-meta tnum">{formatRelativeTime(detail.updatedAt)}</span>}
            </div>
            {detail.description && <div className="fd-skill-detail-desc">{detail.description}</div>}
            {detail.tags.length > 0 && (
              <div className="fd-skill-tags">
                {detail.tags.map((tag) => (
                  <span key={tag} className="fd-skill-tag">
                    #{tag}
                  </span>
                ))}
              </div>
            )}
          </div>

          {!detail.isLocal && (
            <div className="fd-skill-readonly-note">
              <div className="fd-skill-readonly-text">
                <Lock size={13} className="fd-skill-readonly-icon" />
                <span>
                  外部包技能为只读，避免下次「同步外部包」时覆盖本地改动。可随时启停此技能，或删除整个外部包（共{' '}
                  <span className="tnum">{detailPackSkillCount}</span> 项）。
                </span>
              </div>
              <button
                type="button"
                className={`fd-btn-ghost fd-btn-xs${confirmDeleteTarget === detail.packId ? ' is-danger' : ''}`}
                disabled={deletingTarget === detail.packId}
                onClick={() => onDeleteTarget(detail.packId, true)}
                title={
                  confirmDeleteTarget === detail.packId
                    ? `再点一次删除整包 ${detail.packId}`
                    : `删除整个外部技能包 ${detail.packId}`
                }
              >
                <Package size={11} />
                <span>
                  {deletingTarget === detail.packId
                    ? '删除中…'
                    : confirmDeleteTarget === detail.packId
                      ? '确认删整包？'
                      : '删除整包'}
                </span>
              </button>
            </div>
          )}

          {detail.isLocal && (
            <div className="fd-skill-local-bar">
              <div className="fd-seg fd-seg--sm">
                <button
                  type="button"
                  className={`fd-seg-btn${detailSubMode === 'preview' ? ' is-active' : ''}`}
                  onClick={() => onSetDetailSubMode('preview')}
                >
                  <Eye size={11} />
                  <span>预览</span>
                </button>
                <button
                  type="button"
                  className={`fd-seg-btn${detailSubMode === 'edit' ? ' is-active' : ''}`}
                  onClick={onEnterEditMode}
                >
                  <Edit3 size={11} />
                  <span>编辑</span>
                </button>
                <button
                  type="button"
                  className={`fd-seg-btn${detailSubMode === 'learn' ? ' is-active' : ''}`}
                  onClick={() => onSetDetailSubMode('learn')}
                >
                  <Lightbulb size={11} />
                  <span>追加经验</span>
                </button>
              </div>
              <button
                type="button"
                className={`fd-btn-ghost fd-btn-xs${confirmDeleteTarget === detail.skillId ? ' is-danger' : ''}`}
                disabled={deletingTarget === detail.skillId}
                onClick={() => onDeleteTarget(detail.skillId, false)}
                title={
                  confirmDeleteTarget === detail.skillId
                    ? `再点一次永久删除 ${detail.skillId}`
                    : `删除本地技能 ${detail.skillId}`
                }
              >
                <Trash2 size={11} />
                <span>
                  {deletingTarget === detail.skillId
                    ? '删除中…'
                    : confirmDeleteTarget === detail.skillId
                      ? '确认删除？'
                      : '删除'}
                </span>
              </button>
            </div>
          )}

          {detailSubMode === 'preview' && detail.extraFiles.length > 0 && (
            <div className="fd-skill-files-bar">
              {['SKILL.md', ...detail.extraFiles].map((f) => (
                <button
                  key={f}
                  type="button"
                  className={`fd-btn-ghost fd-btn-xs mono${activeFile === f ? ' is-active' : ''}`}
                  disabled={detailLoading}
                  onClick={() => onLoadDetail(detail.skillId, f)}
                >
                  {f}
                </button>
              ))}
            </div>
          )}

          {detailSubMode === 'preview' && (
            <>
              {detail.truncated && (
                <div className="fd-memfw-rh-note">正文较长，已截断预览；完整路径：{detail.path}</div>
              )}
              {detailLoading ? (
                <div className="fd-inspector-empty">正在切换文件内容…</div>
              ) : (
                <div className="fd-skill-md-box">
                  <MarkdownBody
                    text={
                      activeFile === 'SKILL.md'
                        ? detail.body || detail.content || '（空正文）'
                        : detail.content || '（空文件）'
                    }
                  />
                </div>
              )}
            </>
          )}

          {detailSubMode === 'edit' && detail.isLocal && (
            <form className="fd-skill-form" onSubmit={onSaveEdit}>
              <label className="fd-skill-field">
                <span className="fd-skill-label">描述 (description)</span>
                <input
                  type="text"
                  className="fd-input"
                  value={editDesc}
                  onChange={(e) => onPatchEdit({ editDesc: e.target.value })}
                  placeholder="简述适用场景与触发关键词…"
                  disabled={savingEdit}
                />
              </label>
              <label className="fd-skill-field">
                <span className="fd-skill-label">标签 (tags，逗号分隔)</span>
                <input
                  type="text"
                  className="fd-input"
                  value={editTags}
                  onChange={(e) => onPatchEdit({ editTags: e.target.value })}
                  placeholder="如 frontend, workflow, sqlite"
                  disabled={savingEdit}
                />
              </label>
              <label className="fd-skill-field fd-skill-field--grow">
                <span className="fd-skill-label">Markdown 正文</span>
                <textarea
                  className="fd-skill-textarea mono"
                  value={editBody}
                  onChange={(e) => onPatchEdit({ editBody: e.target.value })}
                  placeholder="# 规则标题&#10;&#10;写下清晰、可执行的规范…"
                  disabled={savingEdit}
                />
              </label>
              <div className="fd-sheet-foot">
                <button
                  type="button"
                  className="fd-btn-ghost fd-btn-sm"
                  disabled={savingEdit}
                  onClick={() => onSetDetailSubMode('preview')}
                >
                  取消
                </button>
                <button type="submit" className="fd-btn-primary fd-btn-sm" disabled={savingEdit || !editBody.trim()}>
                  <Save size={12} />
                  <span>{savingEdit ? '保存中…' : '保存并重建索引'}</span>
                </button>
              </div>
            </form>
          )}

          {detailSubMode === 'learn' && detail.isLocal && (
            <form className="fd-skill-form" onSubmit={onAppendLesson}>
              <div className="fd-skill-learn-hint">
                遵循 Harness² 证据三元组契约（<strong>Cue + Lesson + Evidence</strong>）：缺真实证据的空泛结论将被拦截，命中重复经验自动幂等去重。
              </div>
              <label className="fd-skill-field">
                <span className="fd-skill-label">触发信号 (Cue) *</span>
                <input
                  type="text"
                  className="fd-input"
                  value={learnCue}
                  onChange={(e) => onPatchLearn({ learnCue: e.target.value })}
                  placeholder="如：流式输出包含 ```ts 代码块，在流结束瞬间坍塌成纯文本"
                  disabled={savingLearn}
                />
              </label>
              <label className="fd-skill-field">
                <span className="fd-skill-label">规则教训 (Lesson) *</span>
                <textarea
                  className="fd-skill-textarea fd-skill-textarea--sm"
                  value={learnLesson}
                  onChange={(e) => onPatchLearn({ learnLesson: e.target.value })}
                  placeholder="如：extractTopLevelJsonObjects 严禁全局 strip ```，仅在 depth > 0 时进入字符串状态机"
                  disabled={savingLearn}
                />
              </label>
              <label className="fd-skill-field">
                <span className="fd-skill-label">真实证据 (Evidence：命令/测试/日志) *</span>
                <textarea
                  className="fd-skill-textarea fd-skill-textarea--sm mono"
                  value={learnEvidence}
                  onChange={(e) => onPatchLearn({ learnEvidence: e.target.value })}
                  placeholder="如：实机测试 verify-v951-live-settled.png 验证 HAS_TS_FENCE=true，单测 v95-streaming-render.test.mjs 4/4 pass"
                  disabled={savingLearn}
                />
              </label>
              <label className="fd-skill-field">
                <span className="fd-skill-label">来源备注（可选）</span>
                <input
                  type="text"
                  className="fd-input"
                  value={learnSource}
                  onChange={(e) => onPatchLearn({ learnSource: e.target.value })}
                  placeholder="如 v9.7 实机复盘 / PR #346"
                  disabled={savingLearn}
                />
              </label>
              <div className="fd-sheet-foot">
                <button
                  type="button"
                  className="fd-btn-ghost fd-btn-sm"
                  disabled={savingLearn}
                  onClick={() => onSetDetailSubMode('preview')}
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="fd-btn-primary fd-btn-sm"
                  disabled={savingLearn || !learnCue.trim() || !learnLesson.trim() || !learnEvidence.trim()}
                >
                  <Lightbulb size={12} />
                  <span>{savingLearn ? '沉淀中…' : '沉淀证据经验'}</span>
                </button>
              </div>
            </form>
          )}
        </>
      ) : null}
    </div>
  )
}
