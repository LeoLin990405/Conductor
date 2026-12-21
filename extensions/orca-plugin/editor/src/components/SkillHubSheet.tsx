import React, { useCallback, useEffect, useMemo, useReducer, useRef } from 'react'
import { Dialog } from 'radix-ui'
import { Plus, RefreshCw, SlidersHorizontal, Sparkles, X } from 'lucide-react'
import { supervisorApi } from '../lib/supervisorApi'
import { HarnessProfilesPane, SkillCreatePane } from './skills/SkillAuthorModal'
import {
  INITIAL_SKILL_HUB_STATE,
  parseTagsInput,
  SkillCatalogPane,
  SkillHubDetail,
  SkillHubItem,
  SkillHubPack,
  skillHubReducer,
  SkillHubState
} from './skills/SkillCatalogPane'
import { SkillDetailPane } from './skills/SkillDetailPane'

export type { SkillHubItem, SkillHubPack }

interface SkillHubSheetProps {
  open: boolean
  onOpenChange: (v: boolean) => void
  onToast: (msg: string) => void
}

export function SkillHubSheet({ open, onOpenChange, onToast }: SkillHubSheetProps) {
  const [st, dispatch] = useReducer(skillHubReducer, INITIAL_SKILL_HUB_STATE)
  const patch = useCallback((p: Partial<SkillHubState>) => dispatch({ type: 'patch', patch: p }), [])
  const readSeqRef = useRef(0)
  const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearConfirmTimer = useCallback(() => {
    if (confirmTimerRef.current) {
      clearTimeout(confirmTimerRef.current)
      confirmTimerRef.current = null
    }
  }, [])
  useEffect(() => clearConfirmTimer, [clearConfirmTimer])

  const applyListPayload = useCallback(
    (res: any) => {
      const listObj = res?.list && Array.isArray(res.list.skills) ? res.list : res
      const next: Partial<SkillHubState> = {}
      if (Array.isArray(listObj?.skills)) next.skills = listObj.skills
      if (Array.isArray(listObj?.packs)) next.packs = listObj.packs
      if (Object.keys(next).length > 0) patch(next)
    },
    [patch]
  )

  const loadList = useCallback(async () => {
    patch({ loading: true, loadError: null })
    try {
      const res = await supervisorApi.skillHubList({ includeDisabled: true })
      if (res?.ok === false) patch({ loadError: res.error || '加载技能列表失败' })
      else applyListPayload(res)
    } catch (err: any) {
      const msg = err?.message || String(err)
      patch({ loadError: msg })
      onToast(`读取 Skill Hub 失败：${msg}`)
    } finally {
      patch({ loading: false })
    }
  }, [applyListPayload, onToast, patch])

  const loadDetail = useCallback(
    async (skillId: string, file = 'SKILL.md') => {
      const seq = ++readSeqRef.current
      patch({ selectedSkillId: skillId, activeFile: file, detailLoading: true, detailError: null })
      try {
        const res = await supervisorApi.skillHubRead({ skillId, file, maxChars: 60000 })
        if (seq !== readSeqRef.current) return
        if (!res?.ok) return patch({ detailError: res?.error || '无法读取 SKILL.md' })
        const nextDetail: SkillHubDetail = {
          skillId: String(res.skillId || skillId),
          name: String(res.name || skillId),
          packId: String(res.packId || ''),
          repo: String(res.repo || ''),
          commit: String(res.commit || ''),
          isLocal: Boolean(res.isLocal),
          enabled: res.enabled !== false,
          origin: String(res.origin || (res.isLocal ? 'local' : 'external')),
          description: String(res.description || ''),
          tags: Array.isArray(res.tags) ? res.tags : [],
          path: String(res.path || ''),
          extraFiles: Array.isArray(res.extraFiles) ? res.extraFiles : [],
          truncated: Boolean(res.truncated),
          content: String(res.content || ''),
          body: String(res.body || ''),
          updatedAt: res.updatedAt || null
        }
        patch(
          file === 'SKILL.md'
            ? {
                detail: nextDetail,
                editDesc: nextDetail.description,
                editTags: nextDetail.tags.join(', '),
                editBody: nextDetail.body || nextDetail.content
              }
            : { detail: nextDetail }
        )
      } catch (err: any) {
        if (seq !== readSeqRef.current) return
        const msg = err?.message || String(err)
        patch({ detailError: msg })
        onToast(`读取技能详情失败：${msg}`)
      } finally {
        if (seq === readSeqRef.current) patch({ detailLoading: false })
      }
    },
    [onToast, patch]
  )

  useEffect(() => {
    if (open) loadList()
    else {
      patch({ confirmDeleteTarget: null })
      clearConfirmTimer()
    }
  }, [open, loadList, clearConfirmTimer, patch])

  const counts = useMemo(() => {
    let enabled = 0, local = 0, external = 0
    for (const s of st.skills) {
      if (s.enabled !== false) enabled += 1
      if (s.isLocal) local += 1
      else external += 1
    }
    return { total: st.skills.length, enabled, disabled: st.skills.length - enabled, local, external }
  }, [st.skills])

  const externalPackCount = useMemo(() => st.packs.filter((p) => p && p.packId !== 'local').length, [st.packs])

  const filteredSkills = useMemo(() => {
    const q = st.query.trim().toLowerCase()
    return st.skills.filter((s) => {
      if (st.filter === 'local' && !s.isLocal) return false
      if (st.filter === 'external' && s.isLocal) return false
      if (st.filter === 'disabled' && s.enabled !== false) return false
      if (!q) return true
      return [s.name, s.skillId, s.repo, s.packId, s.description, ...(s.tags || [])].filter(Boolean).join(' ').toLowerCase().includes(q)
    })
  }, [st.skills, st.filter, st.query])

  const detailPackSkillCount = useMemo(
    () => (!st.detail || st.detail.isLocal ? 0 : st.skills.filter((s) => s.packId === st.detail!.packId).length),
    [st.detail, st.skills]
  )

  const handleToggleEnabled = useCallback(
    async (skill: Pick<SkillHubItem, 'skillId' | 'name' | 'enabled'>, nextEnabled: boolean) => {
      const sid = skill.skillId
      if (st.togglingIds[sid]) return
      const prevEnabled = skill.enabled !== false
      dispatch({ type: 'setToggling', skillId: sid, busy: true })
      dispatch({ type: 'updateSkillInPlace', skillId: sid, patch: { enabled: nextEnabled } })
      try {
        const res = await supervisorApi.skillHubUpdate({ skillId: sid, enabled: nextEnabled })
        if (!res?.ok) throw new Error(res?.error || '更新状态失败')
        if (res.meta) {
          dispatch({ type: 'updateSkillInPlace', skillId: sid, patch: { enabled: res.meta.enabled !== false, updatedAt: res.meta.updatedAt || undefined } })
        }
        onToast(`${nextEnabled ? '已启用' : '已禁用'}技能 ${skill.name}`)
      } catch (err: any) {
        dispatch({ type: 'updateSkillInPlace', skillId: sid, patch: { enabled: prevEnabled } })
        onToast(`切换技能状态失败：${err?.message || err}`)
      } finally {
        dispatch({ type: 'setToggling', skillId: sid, busy: false })
      }
    },
    [st.togglingIds, onToast]
  )

  const handleSyncPacks = async () => {
    if (st.syncing) return
    patch({ syncing: true })
    try {
      const res = await supervisorApi.skillHubSync()
      applyListPayload(res)
      if (st.selectedSkillId && st.mode === 'detail') loadDetail(st.selectedSkillId, st.activeFile)
      const syncedCount = Number(res?.syncedCount || 0)
      const failedCount = Number(res?.failedCount || 0)
      if (failedCount > 0) onToast(`同步完成：成功 ${syncedCount} 个，失败 ${failedCount} 个（${res?.failed?.[0]?.error || '部分外部包同步失败'}）`)
      else if (syncedCount === 0) onToast('当前暂无外部 GitHub 技能包需要同步')
      else onToast(`已同步 ${syncedCount} 个外部技能包并重建索引`)
    } catch (err: any) {
      onToast(`同步外部包失败：${err?.message || err}`)
    } finally {
      patch({ syncing: false })
    }
  }

  const handleAddPack = async (e: React.FormEvent) => {
    e.preventDefault()
    const repo = st.packRepoInput.trim()
    if (!repo || st.addingPack) return
    patch({ addingPack: true })
    try {
      const res = await supervisorApi.skillHubAddPack({ repo, ref: st.packRefInput.trim() || null })
      if (!res?.ok) return onToast(`添加外部包失败：${res?.error || '仓库无效或拉取失败'}`)
      applyListPayload(res)
      patch({ packRepoInput: '', packRefInput: '', addPackOpen: false })
      onToast(`已拉取外部包 ${res.repo || repo}（${res.skillCount || 0} 项技能）`)
    } catch (err: any) {
      onToast(`添加外部包失败：${err?.message || err}`)
    } finally {
      patch({ addingPack: false })
    }
  }

  const backToList = () => {
    clearConfirmTimer()
    patch({ mode: 'list', detailSubMode: 'preview', confirmDeleteTarget: null })
  }

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!st.detail || !st.detail.isLocal || st.savingEdit) return
    const nextBody = st.editBody.trim()
    if (!nextBody) return onToast('技能 Markdown 正文不能为空')
    patch({ savingEdit: true })
    try {
      const res = await supervisorApi.skillHubUpdate({ skillId: st.detail.skillId, description: st.editDesc.trim(), tags: parseTagsInput(st.editTags), content: nextBody })
      if (!res?.ok) return onToast(`保存技能失败：${res?.error || '未知错误'}`)
      if (res.meta) dispatch({ type: 'updateSkillInPlace', skillId: st.detail.skillId, patch: { description: res.meta.description || '', tags: res.meta.tags || [], updatedAt: res.meta.updatedAt || undefined } })
      else await loadList()
      await loadDetail(st.detail.skillId, 'SKILL.md')
      patch({ detailSubMode: 'preview' })
      onToast(`已更新本地技能 ${st.detail.skillId}`)
    } catch (err: any) {
      onToast(`保存技能失败：${err?.message || err}`)
    } finally {
      patch({ savingEdit: false })
    }
  }

  const handleAppendLesson = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!st.detail || !st.detail.isLocal || st.savingLearn) return
    const [cue, lesson, evidence] = [st.learnCue.trim(), st.learnLesson.trim(), st.learnEvidence.trim()]
    if (!cue || !lesson || !evidence) return onToast('请完整填写触发信号 (Cue)、规则教训 (Lesson) 与真实证据 (Evidence)')
    patch({ savingLearn: true })
    try {
      const res = await supervisorApi.skillHubLearn({ name: st.detail.name, cue, lesson, evidence, requireEvidence: true, source: st.learnSource.trim() || 'Skill Hub UI' })
      if (!res?.ok) return onToast(`追加经验失败：${res?.error || '未知错误'}`)
      patch({ learnCue: '', learnLesson: '', learnEvidence: '', learnSource: '', detailSubMode: 'preview' })
      await Promise.all([loadList(), loadDetail(st.detail.skillId, 'SKILL.md')])
      onToast(res.action === 'deduped' ? `${st.detail.skillId} 已存在相同证据经验，已自动幂等去重` : `已向 ${st.detail.skillId} 沉淀证据三元组并重建索引`)
    } catch (err: any) {
      onToast(`追加经验失败：${err?.message || err}`)
    } finally {
      patch({ savingLearn: false })
    }
  }

  const handleDeleteTarget = async (target: string, isPack: boolean) => {
    if (!target || st.deletingTarget) return
    if (st.confirmDeleteTarget !== target) {
      patch({ confirmDeleteTarget: target })
      clearConfirmTimer()
      confirmTimerRef.current = setTimeout(() => { dispatch({ type: 'clearConfirmIfMatch', target }); confirmTimerRef.current = null }, 3600)
      return
    }
    clearConfirmTimer()
    patch({ confirmDeleteTarget: null, deletingTarget: target })
    try {
      const res = await supervisorApi.skillHubRemove(target)
      if (!res?.ok) return onToast(`删除失败：${res?.error || '未知错误'}`)
      await loadList()
      patch({ detail: null, selectedSkillId: null, mode: 'list' })
      onToast(isPack ? `已删除外部技能包 ${target}` : `已删除本地技能 ${target}`)
    } catch (err: any) {
      onToast(`删除失败：${err?.message || err}`)
    } finally {
      patch({ deletingTarget: null })
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fd-sheet-overlay" />
        <Dialog.Content className="fd-sheet fd-skill-sheet" aria-describedby={undefined}>
          <div className="fd-sheet-head fd-skill-head">
            <div className="fd-skill-head-left">
              <Sparkles size={15} className="fd-accent-icon" />
              <Dialog.Title className="fd-sheet-title fd-skill-title">Skill Hub 技能冷仓</Dialog.Title>
              <span className="fd-chip-meta mono tnum fd-skill-stat" title={`已启用 ${counts.enabled} / 共 ${counts.total} 项技能`}>
                {counts.enabled}/{counts.total}
              </span>
            </div>
            <div className="fd-skill-head-actions">
              <button
                type="button"
                className={`fd-btn-ghost fd-btn-xs${st.mode === 'profiles' ? ' is-active' : ''}`}
                onClick={() => (st.mode === 'profiles' ? backToList() : patch({ mode: 'profiles' }))}
                title="管理按项目/领域增量继承的 Harness Profile（omitted-is-inherited）"
              >
                <SlidersHorizontal size={11} />
                <span>{st.mode === 'profiles' ? '技能冷仓' : '领域 Harness'}</span>
              </button>
              <button
                type="button"
                className="fd-btn-ghost fd-btn-xs"
                disabled={st.syncing || st.loading}
                onClick={handleSyncPacks}
                title={externalPackCount > 0 ? `同步 ${externalPackCount} 个外部 GitHub 技能包并重建索引` : '同步已安装的外部 GitHub 技能包'}
              >
                <RefreshCw size={11} className={st.syncing ? 'fd-spin' : ''} />
                <span>{st.syncing ? '同步中…' : '同步外部包'}</span>
              </button>
              <button
                type="button"
                className={`fd-btn-primary fd-btn-xs${st.mode === 'create' ? ' is-current' : ''}`}
                onClick={() => { if (st.mode === 'create') backToList(); else { clearConfirmTimer(); patch({ mode: 'create', confirmDeleteTarget: null }) } }}
                title="新建本地自建技能 (local/*)"
              >
                <Plus size={12} />
                <span>{st.mode === 'create' ? '返回列表' : '新建技能'}</span>
              </button>
              <Dialog.Close asChild>
                <button type="button" className="fd-icon-btn" title="关闭">
                  <X size={15} />
                </button>
              </Dialog.Close>
            </div>
          </div>

          {st.mode === 'list' && (
            <SkillCatalogPane
              skills={st.skills}
              filteredSkills={filteredSkills}
              counts={counts}
              loading={st.loading}
              loadError={st.loadError}
              query={st.query}
              filter={st.filter}
              togglingIds={st.togglingIds}
              addPackOpen={st.addPackOpen}
              packRepoInput={st.packRepoInput}
              packRefInput={st.packRefInput}
              addingPack={st.addingPack}
              onQueryChange={(query) => patch({ query })}
              onFilterChange={(filter) => patch({ filter })}
              onToggleAddPack={() => patch({ addPackOpen: !st.addPackOpen })}
              onPackRepoChange={(packRepoInput) => patch({ packRepoInput })}
              onPackRefChange={(packRefInput) => patch({ packRefInput })}
              onAddPack={handleAddPack}
              onReloadList={loadList}
              onOpenCreate={() => { clearConfirmTimer(); patch({ mode: 'create', confirmDeleteTarget: null }) }}
              onOpenDetail={(skill) => {
                clearConfirmTimer()
                patch({ mode: 'detail', detailSubMode: 'preview', confirmDeleteTarget: null, learnCue: '', learnLesson: '', learnEvidence: '', learnSource: '' })
                loadDetail(skill.skillId, 'SKILL.md')
              }}
              onToggleEnabled={handleToggleEnabled}
            />
          )}

          {st.mode === 'detail' && (
            <SkillDetailPane
              selectedSkillId={st.selectedSkillId}
              activeFile={st.activeFile}
              detail={st.detail}
              detailLoading={st.detailLoading}
              detailError={st.detailError}
              detailSubMode={st.detailSubMode}
              detailPackSkillCount={detailPackSkillCount}
              togglingIds={st.togglingIds}
              confirmDeleteTarget={st.confirmDeleteTarget}
              deletingTarget={st.deletingTarget}
              editDesc={st.editDesc}
              editTags={st.editTags}
              editBody={st.editBody}
              savingEdit={st.savingEdit}
              learnCue={st.learnCue}
              learnLesson={st.learnLesson}
              learnEvidence={st.learnEvidence}
              learnSource={st.learnSource}
              savingLearn={st.savingLearn}
              onBack={backToList}
              onLoadDetail={loadDetail}
              onToggleEnabled={handleToggleEnabled}
              onSetDetailSubMode={(detailSubMode) => patch({ detailSubMode })}
              onEnterEditMode={() => st.detail && patch({ editDesc: st.detail.description, editTags: st.detail.tags.join(', '), editBody: st.detail.body || st.detail.content, detailSubMode: 'edit' })}
              onDeleteTarget={handleDeleteTarget}
              onPatchEdit={patch}
              onSaveEdit={handleSaveEdit}
              onPatchLearn={patch}
              onAppendLesson={handleAppendLesson}
              onToast={onToast}
            />
          )}

          {st.mode === 'profiles' && <HarnessProfilesPane onToast={onToast} />}

          {st.mode === 'create' && (
            <SkillCreatePane
              onBack={backToList}
              onToast={onToast}
              onCreated={async (createdId) => {
                patch({ mode: 'detail', detailSubMode: 'preview' })
                await loadList()
                await loadDetail(createdId, 'SKILL.md')
              }}
            />
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
