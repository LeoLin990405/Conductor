import React from 'react'
import { Switch } from 'radix-ui'
import { BookOpen, ChevronRight, Download, Plus, Search, X } from 'lucide-react'
import { formatRelativeTime } from '../../../../ui-shared/ipc'

export interface SkillHubItem {
  skillId: string
  name: string
  packId: string
  repo: string
  isLocal: boolean
  enabled: boolean
  origin: string
  description: string
  tags: string[]
  experienceCount?: number
  lastEvidenceAt?: string | null
  updatedAt: string | null
}

export interface HarnessProfileItem {
  domain: string
  version: number
  systemPromptAddendum: string
  pinnedSkills: string[]
  guardOverrides: Record<string, string>
  roleOverrides: Record<string, string>
  evidence: string
  hasRollback: boolean
  updatedAt: string | null
}

export interface SkillHubPack {
  packId: string
  repo: string
  cloneUrl?: string
  commit?: string
  skillCount?: number
  skillIds?: string[]
  updatedAt?: string | null
}

export interface SkillHubDetail {
  skillId: string
  name: string
  packId: string
  repo: string
  commit: string
  isLocal: boolean
  enabled: boolean
  origin: string
  description: string
  tags: string[]
  path: string
  extraFiles: string[]
  truncated: boolean
  content: string
  body: string
  updatedAt: string | null
}

export type SourceFilter = 'all' | 'local' | 'external' | 'disabled'
export type SheetMode = 'list' | 'detail' | 'create' | 'profiles'
export type DetailSubMode = 'preview' | 'edit' | 'learn'

export interface SkillHubState {
  skills: SkillHubItem[]
  packs: SkillHubPack[]
  loading: boolean
  loadError: string | null
  syncing: boolean
  mode: SheetMode
  query: string
  filter: SourceFilter
  togglingIds: Record<string, boolean>
  addPackOpen: boolean
  packRepoInput: string
  packRefInput: string
  addingPack: boolean
  selectedSkillId: string | null
  activeFile: string
  detail: SkillHubDetail | null
  detailLoading: boolean
  detailError: string | null
  detailSubMode: DetailSubMode
  editDesc: string
  editTags: string
  editBody: string
  savingEdit: boolean
  learnCue: string
  learnLesson: string
  learnEvidence: string
  learnSource: string
  savingLearn: boolean
  profiles: HarnessProfileItem[]
  profilesLoading: boolean
  hpDomain: string
  hpAddendum: string
  hpPinnedSkills: string
  hpGrounding: string
  hpGuard: string
  hpEvidence: string
  savingProfile: boolean
  rollingBackDomain: string | null
  confirmDeleteTarget: string | null
  deletingTarget: string | null
  createName: string
  createDesc: string
  createTags: string
  createBody: string
  creating: boolean
}

export const INITIAL_SKILL_HUB_STATE: SkillHubState = {
  skills: [],
  packs: [],
  loading: false,
  loadError: null,
  syncing: false,
  mode: 'list',
  query: '',
  filter: 'all',
  togglingIds: {},
  addPackOpen: false,
  packRepoInput: '',
  packRefInput: '',
  addingPack: false,
  selectedSkillId: null,
  activeFile: 'SKILL.md',
  detail: null,
  detailLoading: false,
  detailError: null,
  detailSubMode: 'preview',
  editDesc: '',
  editTags: '',
  editBody: '',
  savingEdit: false,
  learnCue: '',
  learnLesson: '',
  learnEvidence: '',
  learnSource: '',
  savingLearn: false,
  profiles: [],
  profilesLoading: false,
  hpDomain: '',
  hpAddendum: '',
  hpPinnedSkills: '',
  hpGrounding: '',
  hpGuard: '',
  hpEvidence: '',
  savingProfile: false,
  rollingBackDomain: null,
  confirmDeleteTarget: null,
  deletingTarget: null,
  createName: '',
  createDesc: '',
  createTags: '',
  createBody: '',
  creating: false
}

export type SkillHubAction =
  | { type: 'patch'; patch: Partial<SkillHubState> }
  | { type: 'setToggling'; skillId: string; busy: boolean }
  | { type: 'updateSkillInPlace'; skillId: string; patch: Partial<SkillHubItem> }
  | { type: 'clearConfirmIfMatch'; target: string }

export function skillHubReducer(state: SkillHubState, action: SkillHubAction): SkillHubState {
  switch (action.type) {
    case 'patch':
      return { ...state, ...action.patch }
    case 'setToggling': {
      const next = { ...state.togglingIds }
      if (action.busy) next[action.skillId] = true
      else delete next[action.skillId]
      return { ...state, togglingIds: next }
    }
    case 'updateSkillInPlace': {
      const skills = state.skills.map((it) => (it.skillId === action.skillId ? { ...it, ...action.patch } : it))
      const detail =
        state.detail && state.detail.skillId === action.skillId ? { ...state.detail, ...action.patch } : state.detail
      return { ...state, skills, detail }
    }
    case 'clearConfirmIfMatch':
      return state.confirmDeleteTarget === action.target ? { ...state, confirmDeleteTarget: null } : state
    default:
      return state
  }
}

export function previewSlug(raw: string): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^local\//, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
}

export function parseTagsInput(raw: string): string[] {
  return Array.from(
    new Set(
      String(raw || '')
        .split(/[,，\n]+/)
        .map((t) => t.trim().toLowerCase())
        .filter((t) => t && t.length <= 40)
    )
  ).slice(0, 12)
}

export interface SkillCatalogPaneProps {
  skills: SkillHubItem[]
  filteredSkills: SkillHubItem[]
  counts: { total: number; enabled: number; disabled: number; local: number; external: number }
  loading: boolean
  loadError: string | null
  query: string
  filter: SourceFilter
  togglingIds: Record<string, boolean>
  addPackOpen: boolean
  packRepoInput: string
  packRefInput: string
  addingPack: boolean
  onQueryChange: (q: string) => void
  onFilterChange: (f: SourceFilter) => void
  onToggleAddPack: () => void
  onPackRepoChange: (v: string) => void
  onPackRefChange: (v: string) => void
  onAddPack: (e: React.FormEvent) => void
  onReloadList: () => void
  onOpenCreate: () => void
  onOpenDetail: (skill: SkillHubItem) => void
  onToggleEnabled: (skill: Pick<SkillHubItem, 'skillId' | 'name' | 'enabled'>, nextEnabled: boolean) => void
}

export function SkillCatalogPane({
  skills,
  filteredSkills,
  counts,
  loading,
  loadError,
  query,
  filter,
  togglingIds,
  addPackOpen,
  packRepoInput,
  packRefInput,
  addingPack,
  onQueryChange,
  onFilterChange,
  onToggleAddPack,
  onPackRepoChange,
  onPackRefChange,
  onAddPack,
  onReloadList,
  onOpenCreate,
  onOpenDetail,
  onToggleEnabled
}: SkillCatalogPaneProps) {
  return (
    <div className="fd-sheet-body fd-skill-body">
      <div className="fd-skill-toolbar">
        <div className="fd-skill-search-wrap">
          <Search size={12} className="fd-muted-icon" />
          <input
            type="text"
            className="fd-skill-search-input"
            placeholder="搜索技能名、skillId、描述或标签…"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
          />
          {query && (
            <button type="button" className="fd-skill-search-clear" title="清空搜索" onClick={() => onQueryChange('')}>
              <X size={12} />
            </button>
          )}
        </div>
        <button
          type="button"
          className={`fd-btn-ghost fd-btn-xs${addPackOpen ? ' is-active' : ''}`}
          onClick={onToggleAddPack}
          title="从 GitHub 拉取外部技能包 (owner/repo)"
        >
          <Download size={11} />
          <span>加外部包</span>
        </button>
      </div>

      {addPackOpen && (
        <form className="fd-skill-addpack-box" onSubmit={onAddPack}>
          <div className="fd-skill-addpack-row">
            <input
              type="text"
              className="fd-input mono"
              placeholder="GitHub 仓库，如 owner/skills"
              value={packRepoInput}
              onChange={(e) => onPackRepoChange(e.target.value)}
              disabled={addingPack}
            />
            <input
              type="text"
              className="fd-input fd-skill-ref-input mono"
              placeholder="分支/tag（可选）"
              value={packRefInput}
              onChange={(e) => onPackRefChange(e.target.value)}
              disabled={addingPack}
            />
            <button type="submit" className="fd-btn-primary fd-btn-sm" disabled={addingPack || !packRepoInput.trim()}>
              {addingPack ? '拉取中…' : '拉取'}
            </button>
          </div>
        </form>
      )}

      <div className="fd-seg fd-seg--sm fd-skill-filter-bar" role="tablist" aria-label="技能来源筛选">
        {(
          [
            ['all', `全部 (${counts.total})`],
            ['local', `本地自建 (${counts.local})`],
            ['external', `外部包 (${counts.external})`],
            ['disabled', `已禁用 (${counts.disabled})`]
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={filter === id}
            className={`fd-seg-btn${filter === id ? ' is-active' : ''}`}
            onClick={() => onFilterChange(id)}
          >
            {label}
          </button>
        ))}
      </div>

      {loadError && (
        <div className="fd-err-banner fd-skill-err-row">
          <span>{loadError}</span>
          <button type="button" className="fd-btn-ghost fd-btn-xs" onClick={onReloadList}>
            重试
          </button>
        </div>
      )}

      {loading && skills.length === 0 ? (
        <div className="fd-inspector-empty">正在读取 Skill Hub 冷仓目录…</div>
      ) : filteredSkills.length === 0 ? (
        <div className="fd-skill-empty">
          <BookOpen size={18} className="fd-muted-icon" />
          <div className="fd-skill-empty-text">
            {query
              ? `未找到匹配 “${query}” 的技能`
              : filter === 'local'
                ? '还没有本地自建技能，可以点击右上角「新建技能」沉淀团队规范'
                : filter === 'disabled'
                  ? '当前所有技能均处于启用状态'
                  : 'Skill Hub 冷仓暂无技能'}
          </div>
          {query ? (
            <button type="button" className="fd-btn-ghost fd-btn-xs" onClick={() => onQueryChange('')}>
              清空筛选词
            </button>
          ) : filter === 'local' ? (
            <button type="button" className="fd-btn-primary fd-btn-xs" onClick={onOpenCreate}>
              <Plus size={12} />
              <span>新建本地技能</span>
            </button>
          ) : null}
        </div>
      ) : (
        <div className="fd-skill-list">
          {filteredSkills.map((skill) => {
            const isEnabled = skill.enabled !== false
            const isBusy = Boolean(togglingIds[skill.skillId])
            const visibleTags = (skill.tags || []).slice(0, 6)
            const extraTagCount = Math.max(0, (skill.tags || []).length - visibleTags.length)
            return (
              <div key={skill.skillId} className={`fd-skill-card${isEnabled ? '' : ' is-disabled'}`}>
                <div className="fd-skill-card-head">
                  <button
                    type="button"
                    className="fd-skill-card-trigger"
                    onClick={() => onOpenDetail(skill)}
                    title={`查看 ${skill.skillId} 的 SKILL.md 详情`}
                  >
                    <span className="fd-skill-name">{skill.name}</span>
                    <span
                      className={`fd-chip-meta${skill.isLocal ? ' tone-accent' : ''}`}
                      title={skill.isLocal ? '本地自建技能（可编辑/追加经验/删除）' : `外部包 ${skill.repo}`}
                    >
                      {skill.isLocal ? '本地自建' : skill.repo || skill.packId}
                    </span>
                    {skill.origin === 'local-learned' && <span className="fd-chip-meta tone-warn">已沉淀</span>}
                  </button>
                  <div className="fd-skill-card-right">
                    <Switch.Root
                      className="fd-skill-switch"
                      checked={isEnabled}
                      disabled={isBusy}
                      aria-label={`${isEnabled ? '禁用' : '启用'}技能 ${skill.name}`}
                      onCheckedChange={(checked) => onToggleEnabled(skill, checked)}
                    >
                      <Switch.Thumb className="fd-skill-switch-thumb" />
                    </Switch.Root>
                  </div>
                </div>

                <button type="button" className="fd-skill-card-body" onClick={() => onOpenDetail(skill)}>
                  <div className="fd-skill-meta-row">
                    <span className="fd-skill-id mono">{skill.skillId}</span>
                    {skill.updatedAt && <span className="fd-subtle-meta tnum">{formatRelativeTime(skill.updatedAt)}</span>}
                  </div>
                  {skill.description && <div className="fd-skill-desc">{skill.description}</div>}
                  <div className="fd-skill-card-foot">
                    <div className="fd-skill-tags">
                      {visibleTags.map((tag) => (
                        <span key={tag} className="fd-skill-tag">
                          #{tag}
                        </span>
                      ))}
                      {extraTagCount > 0 && <span className="fd-skill-tag">+{extraTagCount}</span>}
                    </div>
                    <span className="fd-skill-open-hint">
                      <span>详情</span>
                      <ChevronRight size={12} />
                    </span>
                  </div>
                </button>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
