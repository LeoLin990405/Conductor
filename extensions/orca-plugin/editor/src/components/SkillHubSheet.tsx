import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Dialog, Switch } from 'radix-ui'
import {
  ArrowLeft,
  BookOpen,
  ChevronRight,
  Copy,
  Download,
  Edit3,
  Eye,
  Lightbulb,
  Lock,
  Package,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X
} from 'lucide-react'
import { callWorker, copyTextToClipboard, formatRelativeTime } from '../../../ui-shared/ipc'
import { MarkdownBody } from './MarkdownBody'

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

interface HarnessProfileItem {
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

interface SkillHubDetail {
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

type SourceFilter = 'all' | 'local' | 'external' | 'disabled'
type SheetMode = 'list' | 'detail' | 'create' | 'profiles'
type DetailSubMode = 'preview' | 'edit' | 'learn'

function previewSlug(raw: string): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^local\//, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
}

function parseTagsInput(raw: string): string[] {
  return Array.from(
    new Set(
      String(raw || '')
        .split(/[,，\n]+/)
        .map((t) => t.trim().toLowerCase())
        .filter((t) => t && t.length <= 40)
    )
  ).slice(0, 12)
}

interface SkillHubSheetProps {
  open: boolean
  onOpenChange: (v: boolean) => void
  onToast: (msg: string) => void
}

export function SkillHubSheet({ open, onOpenChange, onToast }: SkillHubSheetProps) {
  const [skills, setSkills] = useState<SkillHubItem[]>([])
  const [packs, setPacks] = useState<SkillHubPack[]>([])
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [syncing, setSyncing] = useState(false)

  const [mode, setMode] = useState<SheetMode>('list')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<SourceFilter>('all')
  const [togglingIds, setTogglingIds] = useState<Record<string, boolean>>({})

  // Add external pack inline bar
  const [addPackOpen, setAddPackOpen] = useState(false)
  const [packRepoInput, setPackRepoInput] = useState('')
  const [packRefInput, setPackRefInput] = useState('')
  const [addingPack, setAddingPack] = useState(false)

  // Detail state
  const [selectedSkillId, setSelectedSkillId] = useState<string | null>(null)
  const [activeFile, setActiveFile] = useState('SKILL.md')
  const [detail, setDetail] = useState<SkillHubDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<string | null>(null)
  const [detailSubMode, setDetailSubMode] = useState<DetailSubMode>('preview')
  const readSeqRef = useRef(0)

  // Edit local skill draft
  const [editDesc, setEditDesc] = useState('')
  const [editTags, setEditTags] = useState('')
  const [editBody, setEditBody] = useState('')
  const [savingEdit, setSavingEdit] = useState(false)

  // Learn experience draft (Harness² cue + lesson + evidence triplet)
  const [learnCue, setLearnCue] = useState('')
  const [learnLesson, setLearnLesson] = useState('')
  const [learnEvidence, setLearnEvidence] = useState('')
  const [learnSource, setLearnSource] = useState('')
  const [savingLearn, setSavingLearn] = useState(false)

  // Per-domain Harness Profiles (`omitted-is-inherited`)
  const [profiles, setProfiles] = useState<HarnessProfileItem[]>([])
  const [profilesLoading, setProfilesLoading] = useState(false)
  const [hpDomain, setHpDomain] = useState('')
  const [hpAddendum, setHpAddendum] = useState('')
  const [hpPinnedSkills, setHpPinnedSkills] = useState('')
  const [hpGrounding, setHpGrounding] = useState('')
  const [hpGuard, setHpGuard] = useState('')
  const [hpEvidence, setHpEvidence] = useState('')
  const [savingProfile, setSavingProfile] = useState(false)
  const [rollingBackDomain, setRollingBackDomain] = useState<string | null>(null)

  // Delete confirmation (skillId or packId)
  const [confirmDeleteTarget, setConfirmDeleteTarget] = useState<string | null>(null)
  const [deletingTarget, setDeletingTarget] = useState<string | null>(null)
  const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // Create new skill draft
  const [createName, setCreateName] = useState('')
  const [createDesc, setCreateDesc] = useState('')
  const [createTags, setCreateTags] = useState('')
  const [createBody, setCreateBody] = useState('')
  const [creating, setCreating] = useState(false)

  const clearConfirmTimer = useCallback(() => {
    if (confirmTimerRef.current) {
      clearTimeout(confirmTimerRef.current)
      confirmTimerRef.current = null
    }
  }, [])

  useEffect(() => clearConfirmTimer, [clearConfirmTimer])

  const applyListPayload = useCallback((res: any) => {
    const listObj = res?.list && Array.isArray(res.list.skills) ? res.list : res
    if (Array.isArray(listObj?.skills)) {
      setSkills(listObj.skills)
    }
    if (Array.isArray(listObj?.packs)) {
      setPacks(listObj.packs)
    }
  }, [])

  const loadList = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      const res = await callWorker('supervisor.skillHubList', { includeDisabled: true }, 12000)
      if (res?.ok === false) {
        setLoadError(res.error || '加载技能列表失败')
      } else {
        applyListPayload(res)
      }
    } catch (err: any) {
      const msg = err?.message || String(err)
      setLoadError(msg)
      onToast(`读取 Skill Hub 失败：${msg}`)
    } finally {
      setLoading(false)
    }
  }, [applyListPayload, onToast])

  const loadDetail = useCallback(
    async (skillId: string, file = 'SKILL.md') => {
      const seq = ++readSeqRef.current
      setSelectedSkillId(skillId)
      setActiveFile(file)
      setDetailLoading(true)
      setDetailError(null)
      try {
        const res = await callWorker('supervisor.skillHubRead', { skillId, file, maxChars: 60000 }, 12000)
        if (seq !== readSeqRef.current) return
        if (!res?.ok) {
          setDetailError(res?.error || '无法读取 SKILL.md')
          return
        }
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
        setDetail(nextDetail)
        if (file === 'SKILL.md') {
          setEditDesc(nextDetail.description)
          setEditTags(nextDetail.tags.join(', '))
          setEditBody(nextDetail.body || nextDetail.content)
        }
      } catch (err: any) {
        if (seq !== readSeqRef.current) return
        const msg = err?.message || String(err)
        setDetailError(msg)
        onToast(`读取技能详情失败：${msg}`)
      } finally {
        if (seq === readSeqRef.current) setDetailLoading(false)
      }
    },
    [onToast]
  )

  useEffect(() => {
    if (open) {
      loadList()
    } else {
      setConfirmDeleteTarget(null)
      clearConfirmTimer()
    }
  }, [open, loadList, clearConfirmTimer])

  const counts = useMemo(() => {
    const total = skills.length
    let enabled = 0
    let local = 0
    let external = 0
    for (const s of skills) {
      if (s.enabled !== false) enabled += 1
      if (s.isLocal) local += 1
      else external += 1
    }
    return {
      total,
      enabled,
      disabled: total - enabled,
      local,
      external
    }
  }, [skills])

  const externalPackCount = useMemo(
    () => packs.filter((p) => p && p.packId !== 'local').length,
    [packs]
  )

  const filteredSkills = useMemo(() => {
    const q = query.trim().toLowerCase()
    return skills.filter((s) => {
      if (filter === 'local' && !s.isLocal) return false
      if (filter === 'external' && s.isLocal) return false
      if (filter === 'disabled' && s.enabled !== false) return false
      if (!q) return true
      const hay = [s.name, s.skillId, s.repo, s.packId, s.description, ...(s.tags || [])]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
      return hay.includes(q)
    })
  }, [skills, filter, query])

  const handleToggleEnabled = useCallback(
    async (skill: Pick<SkillHubItem, 'skillId' | 'name' | 'enabled'>, nextEnabled: boolean) => {
      const sid = skill.skillId
      if (togglingIds[sid]) return
      const prevEnabled = skill.enabled !== false

      // Optimistic update (list + active detail) without refreshing whole panel
      setTogglingIds((prev) => ({ ...prev, [sid]: true }))
      setSkills((prev) => prev.map((it) => (it.skillId === sid ? { ...it, enabled: nextEnabled } : it)))
      setDetail((prev) => (prev && prev.skillId === sid ? { ...prev, enabled: nextEnabled } : prev))

      try {
        const res = await callWorker('supervisor.skillHubUpdate', { skillId: sid, enabled: nextEnabled }, 12000)
        if (!res?.ok) {
          throw new Error(res?.error || '更新状态失败')
        }
        if (res.meta) {
          setSkills((prev) =>
            prev.map((it) =>
              it.skillId === sid
                ? { ...it, enabled: res.meta.enabled !== false, updatedAt: res.meta.updatedAt || it.updatedAt }
                : it
            )
          )
          setDetail((prev) =>
            prev && prev.skillId === sid
              ? { ...prev, enabled: res.meta.enabled !== false, updatedAt: res.meta.updatedAt || prev.updatedAt }
              : prev
          )
        }
        onToast(`${nextEnabled ? '已启用' : '已禁用'}技能 ${skill.name}`)
      } catch (err: any) {
        // Rollback optimistic update on failure
        setSkills((prev) => prev.map((it) => (it.skillId === sid ? { ...it, enabled: prevEnabled } : it)))
        setDetail((prev) => (prev && prev.skillId === sid ? { ...prev, enabled: prevEnabled } : prev))
        onToast(`切换技能状态失败：${err?.message || err}`)
      } finally {
        setTogglingIds((prev) => {
          const next = { ...prev }
          delete next[sid]
          return next
        })
      }
    },
    [togglingIds, onToast]
  )

  const handleSyncPacks = async () => {
    if (syncing) return
    setSyncing(true)
    try {
      const res = await callWorker('supervisor.skillHubSync', {}, 65000)
      applyListPayload(res)
      if (selectedSkillId && mode === 'detail') {
        loadDetail(selectedSkillId, activeFile)
      }
      const syncedCount = Number(res?.syncedCount || 0)
      const failedCount = Number(res?.failedCount || 0)
      if (failedCount > 0) {
        const firstErr = res?.failed?.[0]?.error || '部分外部包同步失败'
        onToast(`同步完成：成功 ${syncedCount} 个，失败 ${failedCount} 个（${firstErr}）`)
      } else if (syncedCount === 0) {
        onToast('当前暂无外部 GitHub 技能包需要同步')
      } else {
        onToast(`已同步 ${syncedCount} 个外部技能包并重建索引`)
      }
    } catch (err: any) {
      onToast(`同步外部包失败：${err?.message || err}`)
    } finally {
      setSyncing(false)
    }
  }

  const handleAddPack = async (e: React.FormEvent) => {
    e.preventDefault()
    const repo = packRepoInput.trim()
    if (!repo || addingPack) return
    setAddingPack(true)
    try {
      const res = await callWorker(
        'supervisor.skillHubAddPack',
        { repo, ref: packRefInput.trim() || null },
        65000
      )
      if (!res?.ok) {
        onToast(`添加外部包失败：${res?.error || '仓库无效或拉取失败'}`)
        return
      }
      applyListPayload(res)
      setPackRepoInput('')
      setPackRefInput('')
      setAddPackOpen(false)
      onToast(`已拉取外部包 ${res.repo || repo}（${res.skillCount || 0} 项技能）`)
    } catch (err: any) {
      onToast(`添加外部包失败：${err?.message || err}`)
    } finally {
      setAddingPack(false)
    }
  }

  const openSkillDetail = (skill: SkillHubItem) => {
    setMode('detail')
    setDetailSubMode('preview')
    setConfirmDeleteTarget(null)
    clearConfirmTimer()
    setLearnText('')
    setLearnSource('')
    loadDetail(skill.skillId, 'SKILL.md')
  }

  const backToList = () => {
    setMode('list')
    setDetailSubMode('preview')
    setConfirmDeleteTarget(null)
    clearConfirmTimer()
  }

  const openCreateForm = () => {
    setMode('create')
    setConfirmDeleteTarget(null)
    clearConfirmTimer()
  }

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!detail || !detail.isLocal || savingEdit) return
    const nextBody = editBody.trim()
    if (!nextBody) {
      onToast('技能 Markdown 正文不能为空')
      return
    }
    setSavingEdit(true)
    try {
      const parsedTags = parseTagsInput(editTags)
      const res = await callWorker(
        'supervisor.skillHubUpdate',
        {
          skillId: detail.skillId,
          description: editDesc.trim(),
          tags: parsedTags,
          content: nextBody
        },
        20000
      )
      if (!res?.ok) {
        onToast(`保存技能失败：${res?.error || '未知错误'}`)
        return
      }
      if (res.meta) {
        setSkills((prev) =>
          prev.map((it) =>
            it.skillId === detail.skillId
              ? {
                  ...it,
                  description: res.meta.description || '',
                  tags: res.meta.tags || [],
                  updatedAt: res.meta.updatedAt || it.updatedAt
                }
              : it
          )
        )
      } else {
        await loadList()
      }
      await loadDetail(detail.skillId, 'SKILL.md')
      setDetailSubMode('preview')
      onToast(`已更新本地技能 ${detail.skillId}`)
    } catch (err: any) {
      onToast(`保存技能失败：${err?.message || err}`)
    } finally {
      setSavingEdit(false)
    }
  }

  const loadProfiles = useCallback(async () => {
    setProfilesLoading(true)
    try {
      const res = await callWorker('supervisor.harnessProfileList', {}, 10000)
      if (Array.isArray(res?.profiles)) setProfiles(res.profiles)
    } catch {
      // non-fatal
    } finally {
      setProfilesLoading(false)
    }
  }, [])

  const openProfilesTab = () => {
    setMode('profiles')
    loadProfiles()
  }

  const editExistingProfile = (p: HarnessProfileItem) => {
    setHpDomain(p.domain)
    setHpAddendum(p.systemPromptAddendum || '')
    setHpPinnedSkills((p.pinnedSkills || []).join(', '))
    setHpGuard(p.guardOverrides?.guard || '')
    setHpGrounding(p.guardOverrides?.grounding || '')
    setHpEvidence(p.evidence || '')
  }

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault()
    if (savingProfile) return
    const domain = hpDomain.trim()
    if (!domain) {
      onToast('请输入项目或领域标识（如 conductor-dev / memfw）')
      return
    }
    const guardOverrides: Record<string, string> = {}
    if (hpGuard) guardOverrides.guard = hpGuard
    if (hpGrounding) guardOverrides.grounding = hpGrounding
    setSavingProfile(true)
    try {
      const res = await callWorker(
        'supervisor.harnessProfileSave',
        {
          domain,
          systemPromptAddendum: hpAddendum.trim(),
          pinnedSkills: parseTagsInput(hpPinnedSkills),
          guardOverrides: Object.keys(guardOverrides).length > 0 ? guardOverrides : null,
          evidence: hpEvidence.trim()
        },
        15000
      )
      if (!res?.ok) {
        onToast(`保存领域 Harness 失败：${res?.error || '未知错误'}`)
        return
      }
      if (Array.isArray(res?.list?.profiles)) setProfiles(res.list.profiles)
      else await loadProfiles()
      onToast(`已保存领域 Harness Profile：${res.domain} (v${res.profile?.version || 1})`)
    } catch (err: any) {
      onToast(`保存领域 Harness 失败：${err?.message || err}`)
    } finally {
      setSavingProfile(false)
    }
  }

  const handleRollbackProfile = async (domain: string) => {
    if (rollingBackDomain) return
    setRollingBackDomain(domain)
    try {
      const res = await callWorker('supervisor.harnessProfileRollback', { domain }, 12000)
      if (!res?.ok) {
        onToast(`回滚失败：${res?.error || '无历史快照'}`)
        return
      }
      if (Array.isArray(res?.list?.profiles)) setProfiles(res.list.profiles)
      else await loadProfiles()
      onToast(`已回滚 ${domain} 到上一版本快照`)
    } catch (err: any) {
      onToast(`回滚失败：${err?.message || err}`)
    } finally {
      setRollingBackDomain(null)
    }
  }

  const handleDeleteProfile = async (domain: string) => {
    try {
      const res = await callWorker('supervisor.harnessProfileDelete', { domain }, 12000)
      if (!res?.ok) {
        onToast(`删除失败：${res?.error || '未知错误'}`)
        return
      }
      if (Array.isArray(res?.list?.profiles)) setProfiles(res.list.profiles)
      else await loadProfiles()
      onToast(`已删除领域 Harness Profile：${domain}`)
    } catch (err: any) {
      onToast(`删除失败：${err?.message || err}`)
    }
  }

  const handleAppendLesson = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!detail || !detail.isLocal || savingLearn) return
    const cue = learnCue.trim()
    const lesson = learnLesson.trim()
    const evidence = learnEvidence.trim()
    if (!cue || !lesson || !evidence) {
      onToast('请完整填写触发信号 (Cue)、规则教训 (Lesson) 与真实证据 (Evidence)')
      return
    }
    setSavingLearn(true)
    try {
      const res = await callWorker(
        'supervisor.skillHubLearn',
        {
          name: detail.name,
          cue,
          lesson,
          evidence,
          requireEvidence: true,
          source: learnSource.trim() || 'Skill Hub UI'
        },
        20000
      )
      if (!res?.ok) {
        onToast(`追加经验失败：${res?.error || '未知错误'}`)
        return
      }
      setLearnCue('')
      setLearnLesson('')
      setLearnEvidence('')
      setLearnSource('')
      await Promise.all([loadList(), loadDetail(detail.skillId, 'SKILL.md')])
      setDetailSubMode('preview')
      onToast(
        res.action === 'deduped'
          ? `${detail.skillId} 已存在相同证据经验，已自动幂等去重`
          : `已向 ${detail.skillId} 沉淀证据三元组并重建索引`
      )
    } catch (err: any) {
      onToast(`追加经验失败：${err?.message || err}`)
    } finally {
      setSavingLearn(false)
    }
  }

  const handleDeleteTarget = async (target: string, isPack: boolean) => {
    if (!target || deletingTarget) return
    if (confirmDeleteTarget !== target) {
      setConfirmDeleteTarget(target)
      clearConfirmTimer()
      confirmTimerRef.current = setTimeout(() => {
        setConfirmDeleteTarget((cur) => (cur === target ? null : cur))
        confirmTimerRef.current = null
      }, 3600)
      return
    }
    clearConfirmTimer()
    setConfirmDeleteTarget(null)
    setDeletingTarget(target)
    try {
      const res = await callWorker('supervisor.skillHubRemove', { target }, 20000)
      if (!res?.ok) {
        onToast(`删除失败：${res?.error || '未知错误'}`)
        return
      }
      await loadList()
      setDetail(null)
      setSelectedSkillId(null)
      setMode('list')
      onToast(isPack ? `已删除外部技能包 ${target}` : `已删除本地技能 ${target}`)
    } catch (err: any) {
      onToast(`删除失败：${err?.message || err}`)
    } finally {
      setDeletingTarget(null)
    }
  }

  const handleCreateSkill = async (e: React.FormEvent) => {
    e.preventDefault()
    if (creating) return
    const slug = previewSlug(createName)
    if (!slug || slug.length < 2) {
      onToast('请输入合法的技能名称（至少 2 位小写字母、数字或短横线）')
      return
    }
    if (!createBody.trim()) {
      onToast('请输入技能的 Markdown 正文内容')
      return
    }
    setCreating(true)
    try {
      const res = await callWorker(
        'supervisor.skillHubCreate',
        {
          name: slug,
          description: createDesc.trim(),
          tags: parseTagsInput(createTags),
          content: createBody.trim()
        },
        20000
      )
      if (!res?.ok) {
        onToast(`创建技能失败：${res?.error || '未知错误'}`)
        return
      }
      const createdId = String(res.skillId || `local/${slug}`)
      setCreateName('')
      setCreateDesc('')
      setCreateTags('')
      setCreateBody('')
      await loadList()
      setMode('detail')
      setDetailSubMode('preview')
      await loadDetail(createdId, 'SKILL.md')
      onToast(`已创建本地技能 ${createdId}`)
    } catch (err: any) {
      onToast(`创建技能失败：${err?.message || err}`)
    } finally {
      setCreating(false)
    }
  }

  const createSlugPreview = previewSlug(createName)
  const detailPackSkillCount = useMemo(() => {
    if (!detail || detail.isLocal) return 0
    return skills.filter((s) => s.packId === detail.packId).length
  }, [detail, skills])

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fd-sheet-overlay" />
        <Dialog.Content className="fd-sheet fd-skill-sheet" aria-describedby={undefined}>
          <div className="fd-sheet-head fd-skill-head">
            <div className="fd-skill-head-left">
              <Sparkles size={15} className="fd-accent-icon" />
              <Dialog.Title className="fd-sheet-title fd-skill-title">Skill Hub 技能冷仓</Dialog.Title>
              <span
                className="fd-chip-meta mono tnum fd-skill-stat"
                title={`已启用 ${counts.enabled} / 共 ${counts.total} 项技能`}
              >
                {counts.enabled}/{counts.total}
              </span>
            </div>
            <div className="fd-skill-head-actions">
              <button
                type="button"
                className={`fd-btn-ghost fd-btn-xs${mode === 'profiles' ? ' is-active' : ''}`}
                onClick={mode === 'profiles' ? backToList : openProfilesTab}
                title="管理按项目/领域增量继承的 Harness Profile（omitted-is-inherited）"
              >
                <SlidersHorizontal size={11} />
                <span>{mode === 'profiles' ? '技能冷仓' : '领域 Harness'}</span>
              </button>
              <button
                type="button"
                className="fd-btn-ghost fd-btn-xs"
                disabled={syncing || loading}
                onClick={handleSyncPacks}
                title={
                  externalPackCount > 0
                    ? `同步 ${externalPackCount} 个外部 GitHub 技能包并重建索引`
                    : '同步已安装的外部 GitHub 技能包'
                }
              >
                <RefreshCw size={11} className={syncing ? 'fd-spin' : ''} />
                <span>{syncing ? '同步中…' : '同步外部包'}</span>
              </button>
              <button
                type="button"
                className={`fd-btn-primary fd-btn-xs${mode === 'create' ? ' is-current' : ''}`}
                onClick={mode === 'create' ? backToList : openCreateForm}
                title="新建本地自建技能 (local/*)"
              >
                <Plus size={12} />
                <span>{mode === 'create' ? '返回列表' : '新建技能'}</span>
              </button>
              <Dialog.Close asChild>
                <button type="button" className="fd-icon-btn" title="关闭">
                  <X size={15} />
                </button>
              </Dialog.Close>
            </div>
          </div>

          {mode === 'list' && (
            <div className="fd-sheet-body fd-skill-body">
              <div className="fd-skill-toolbar">
                <div className="fd-skill-search-wrap">
                  <Search size={12} className="fd-muted-icon" />
                  <input
                    type="text"
                    className="fd-skill-search-input"
                    placeholder="搜索技能名、skillId、描述或标签…"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                  {query && (
                    <button
                      type="button"
                      className="fd-skill-search-clear"
                      title="清空搜索"
                      onClick={() => setQuery('')}
                    >
                      <X size={12} />
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  className={`fd-btn-ghost fd-btn-xs${addPackOpen ? ' is-active' : ''}`}
                  onClick={() => setAddPackOpen((v) => !v)}
                  title="从 GitHub 拉取外部技能包 (owner/repo)"
                >
                  <Download size={11} />
                  <span>加外部包</span>
                </button>
              </div>

              {addPackOpen && (
                <form className="fd-skill-addpack-box" onSubmit={handleAddPack}>
                  <div className="fd-skill-addpack-row">
                    <input
                      type="text"
                      className="fd-input mono"
                      placeholder="GitHub 仓库，如 owner/skills"
                      value={packRepoInput}
                      onChange={(e) => setPackRepoInput(e.target.value)}
                      disabled={addingPack}
                    />
                    <input
                      type="text"
                      className="fd-input fd-skill-ref-input mono"
                      placeholder="分支/tag（可选）"
                      value={packRefInput}
                      onChange={(e) => setPackRefInput(e.target.value)}
                      disabled={addingPack}
                    />
                    <button
                      type="submit"
                      className="fd-btn-primary fd-btn-sm"
                      disabled={addingPack || !packRepoInput.trim()}
                    >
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
                    onClick={() => setFilter(id)}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {loadError && (
                <div className="fd-err-banner fd-skill-err-row">
                  <span>{loadError}</span>
                  <button type="button" className="fd-btn-ghost fd-btn-xs" onClick={loadList}>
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
                    <button type="button" className="fd-btn-ghost fd-btn-xs" onClick={() => setQuery('')}>
                      清空筛选词
                    </button>
                  ) : filter === 'local' ? (
                    <button type="button" className="fd-btn-primary fd-btn-xs" onClick={openCreateForm}>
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
                      <div
                        key={skill.skillId}
                        className={`fd-skill-card${isEnabled ? '' : ' is-disabled'}`}
                      >
                        <div className="fd-skill-card-head">
                          <button
                            type="button"
                            className="fd-skill-card-trigger"
                            onClick={() => openSkillDetail(skill)}
                            title={`查看 ${skill.skillId} 的 SKILL.md 详情`}
                          >
                            <span className="fd-skill-name">{skill.name}</span>
                            <span
                              className={`fd-chip-meta${skill.isLocal ? ' tone-accent' : ''}`}
                              title={skill.isLocal ? '本地自建技能（可编辑/追加经验/删除）' : `外部包 ${skill.repo}`}
                            >
                              {skill.isLocal ? '本地自建' : skill.repo || skill.packId}
                            </span>
                            {skill.origin === 'local-learned' && (
                              <span className="fd-chip-meta tone-warn">已沉淀</span>
                            )}
                          </button>
                          <div className="fd-skill-card-right">
                            <Switch.Root
                              className="fd-skill-switch"
                              checked={isEnabled}
                              disabled={isBusy}
                              aria-label={`${isEnabled ? '禁用' : '启用'}技能 ${skill.name}`}
                              onCheckedChange={(checked) => handleToggleEnabled(skill, checked)}
                            >
                              <Switch.Thumb className="fd-skill-switch-thumb" />
                            </Switch.Root>
                          </div>
                        </div>

                        <button
                          type="button"
                          className="fd-skill-card-body"
                          onClick={() => openSkillDetail(skill)}
                        >
                          <div className="fd-skill-meta-row">
                            <span className="fd-skill-id mono">{skill.skillId}</span>
                            {skill.updatedAt && (
                              <span className="fd-subtle-meta tnum">{formatRelativeTime(skill.updatedAt)}</span>
                            )}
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
          )}

          {mode === 'detail' && (
            <div className="fd-sheet-body fd-skill-body">
              <div className="fd-skill-subhead">
                <button type="button" className="fd-btn-ghost fd-btn-xs" onClick={backToList}>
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
                          onCheckedChange={(checked) => handleToggleEnabled(detail, checked)}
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
                    <button
                      type="button"
                      className="fd-btn-ghost fd-btn-xs"
                      onClick={() => loadDetail(selectedSkillId, activeFile)}
                    >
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
                      {detail.commit && !detail.isLocal && (
                        <span className="fd-chip-meta mono">{detail.commit}</span>
                      )}
                      {!detail.enabled && <span className="fd-chip-meta tone-warn">已禁用</span>}
                      {detail.updatedAt && (
                        <span className="fd-subtle-meta tnum">{formatRelativeTime(detail.updatedAt)}</span>
                      )}
                    </div>
                    {detail.description && (
                      <div className="fd-skill-detail-desc">{detail.description}</div>
                    )}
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
                        onClick={() => handleDeleteTarget(detail.packId, true)}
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
                          onClick={() => setDetailSubMode('preview')}
                        >
                          <Eye size={11} />
                          <span>预览</span>
                        </button>
                        <button
                          type="button"
                          className={`fd-seg-btn${detailSubMode === 'edit' ? ' is-active' : ''}`}
                          onClick={() => {
                            setEditDesc(detail.description)
                            setEditTags(detail.tags.join(', '))
                            setEditBody(detail.body || detail.content)
                            setDetailSubMode('edit')
                          }}
                        >
                          <Edit3 size={11} />
                          <span>编辑</span>
                        </button>
                        <button
                          type="button"
                          className={`fd-seg-btn${detailSubMode === 'learn' ? ' is-active' : ''}`}
                          onClick={() => setDetailSubMode('learn')}
                        >
                          <Lightbulb size={11} />
                          <span>追加经验</span>
                        </button>
                      </div>
                      <button
                        type="button"
                        className={`fd-btn-ghost fd-btn-xs${confirmDeleteTarget === detail.skillId ? ' is-danger' : ''}`}
                        disabled={deletingTarget === detail.skillId}
                        onClick={() => handleDeleteTarget(detail.skillId, false)}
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
                          onClick={() => loadDetail(detail.skillId, f)}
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
                    <form className="fd-skill-form" onSubmit={handleSaveEdit}>
                      <label className="fd-skill-field">
                        <span className="fd-skill-label">描述 (description)</span>
                        <input
                          type="text"
                          className="fd-input"
                          value={editDesc}
                          onChange={(e) => setEditDesc(e.target.value)}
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
                          onChange={(e) => setEditTags(e.target.value)}
                          placeholder="如 frontend, workflow, sqlite"
                          disabled={savingEdit}
                        />
                      </label>
                      <label className="fd-skill-field fd-skill-field--grow">
                        <span className="fd-skill-label">Markdown 正文</span>
                        <textarea
                          className="fd-skill-textarea mono"
                          value={editBody}
                          onChange={(e) => setEditBody(e.target.value)}
                          placeholder="# 规则标题&#10;&#10;写下清晰、可执行的规范…"
                          disabled={savingEdit}
                        />
                      </label>
                      <div className="fd-sheet-foot">
                        <button
                          type="button"
                          className="fd-btn-ghost fd-btn-sm"
                          disabled={savingEdit}
                          onClick={() => setDetailSubMode('preview')}
                        >
                          取消
                        </button>
                        <button
                          type="submit"
                          className="fd-btn-primary fd-btn-sm"
                          disabled={savingEdit || !editBody.trim()}
                        >
                          <Save size={12} />
                          <span>{savingEdit ? '保存中…' : '保存并重建索引'}</span>
                        </button>
                      </div>
                    </form>
                  )}

                  {detailSubMode === 'learn' && detail.isLocal && (
                    <form className="fd-skill-form" onSubmit={handleAppendLesson}>
                      <div className="fd-skill-learn-hint">
                        遵循 Harness² 证据三元组契约（<strong>Cue + Lesson + Evidence</strong>）：缺真实证据的空泛结论将被拦截，命中重复经验自动幂等去重。
                      </div>
                      <label className="fd-skill-field">
                        <span className="fd-skill-label">触发信号 (Cue) *</span>
                        <input
                          type="text"
                          className="fd-input"
                          value={learnCue}
                          onChange={(e) => setLearnCue(e.target.value)}
                          placeholder="如：流式输出包含 ```ts 代码块，在流结束瞬间坍塌成纯文本"
                          disabled={savingLearn}
                        />
                      </label>
                      <label className="fd-skill-field">
                        <span className="fd-skill-label">规则教训 (Lesson) *</span>
                        <textarea
                          className="fd-skill-textarea fd-skill-textarea--sm"
                          value={learnLesson}
                          onChange={(e) => setLearnLesson(e.target.value)}
                          placeholder="如：extractTopLevelJsonObjects 严禁全局 strip ```，仅在 depth > 0 时进入字符串状态机"
                          disabled={savingLearn}
                        />
                      </label>
                      <label className="fd-skill-field">
                        <span className="fd-skill-label">真实证据 (Evidence：命令/测试/日志) *</span>
                        <textarea
                          className="fd-skill-textarea fd-skill-textarea--sm mono"
                          value={learnEvidence}
                          onChange={(e) => setLearnEvidence(e.target.value)}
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
                          onChange={(e) => setLearnSource(e.target.value)}
                          placeholder="如 v9.7 实机复盘 / PR #346"
                          disabled={savingLearn}
                        />
                      </label>
                      <div className="fd-sheet-foot">
                        <button
                          type="button"
                          className="fd-btn-ghost fd-btn-sm"
                          disabled={savingLearn}
                          onClick={() => setDetailSubMode('preview')}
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
          )}

          {mode === 'profiles' && (
            <div className="fd-sheet-body fd-skill-body">
              <div className="fd-skill-learn-hint">
                按项目/领域存储增量 <strong>Harness Profile</strong>（<code>omitted-is-inherited</code>：留空项自动继承全局默认；每次保存自动保留上一版快照，支持一键回滚）。
              </div>

              {profilesLoading && profiles.length === 0 ? (
                <div className="fd-inspector-empty">正在读取领域 Harness Profiles…</div>
              ) : profiles.length > 0 ? (
                <div className="fd-skill-list">
                  {profiles.map((p) => (
                    <div key={p.domain} className="fd-skill-card">
                      <div className="fd-skill-card-head">
                        <div className="fd-skill-card-main">
                          <span className="fd-skill-card-name mono">{p.domain}</span>
                          <span className="fd-chip-meta mono tnum">v{p.version}</span>
                          {Object.keys(p.guardOverrides || {}).length > 0 && (
                            <span className="fd-chip-meta tone-warn">
                              护栏覆写 {Object.keys(p.guardOverrides).length}
                            </span>
                          )}
                          {p.pinnedSkills.length > 0 && (
                            <span className="fd-chip-meta tone-accent">
                              固定技能 {p.pinnedSkills.length}
                            </span>
                          )}
                        </div>
                        <div className="fd-row-gap">
                          <button
                            type="button"
                            className="fd-btn-ghost fd-btn-xs"
                            onClick={() => editExistingProfile(p)}
                          >
                            编辑
                          </button>
                          {p.hasRollback && (
                            <button
                              type="button"
                              className="fd-btn-ghost fd-btn-xs"
                              disabled={rollingBackDomain === p.domain}
                              onClick={() => handleRollbackProfile(p.domain)}
                              title="回滚到上一版本快照"
                            >
                              <RotateCcw size={11} />
                              <span>回滚</span>
                            </button>
                          )}
                          <button
                            type="button"
                            className="fd-icon-btn is-danger"
                            onClick={() => handleDeleteProfile(p.domain)}
                            title={`删除 ${p.domain}`}
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      </div>
                      {p.systemPromptAddendum && (
                        <div className="fd-skill-card-desc">{p.systemPromptAddendum}</div>
                      )}
                      {p.pinnedSkills.length > 0 && (
                        <div className="fd-skill-tags">
                          {p.pinnedSkills.map((sk) => (
                            <span key={sk} className="fd-skill-tag mono">
                              {sk}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <div className="fd-skill-empty">
                  <SlidersHorizontal size={16} className="fd-muted-icon" />
                  <div className="fd-skill-empty-text">暂无领域 Harness Profile，可在下方按项目名新建增量覆写。</div>
                </div>
              )}

              <form className="fd-skill-form" onSubmit={handleSaveProfile}>
                <label className="fd-skill-field">
                  <span className="fd-skill-label">项目 / 领域标识 (domain) *</span>
                  <input
                    type="text"
                    className="fd-input mono"
                    value={hpDomain}
                    onChange={(e) => setHpDomain(e.target.value)}
                    placeholder="如 conductor-dev / memfw / alphacn"
                    disabled={savingProfile}
                  />
                </label>
                <label className="fd-skill-field">
                  <span className="fd-skill-label">项目专属调度补充规则 (systemPromptAddendum，留空继承全局)</span>
                  <textarea
                    className="fd-skill-textarea fd-skill-textarea--sm"
                    value={hpAddendum}
                    onChange={(e) => setHpAddendum(e.target.value)}
                    placeholder="如：改完前端必须跑 npm run build:panels 与 260px 窄栏截图验证，严禁提交根目录未跟踪文件。"
                    disabled={savingProfile}
                  />
                </label>
                <label className="fd-skill-field">
                  <span className="fd-skill-label">固定注入技能 (pinnedSkills，逗号分隔 skillId)</span>
                  <input
                    type="text"
                    className="fd-input mono"
                    value={hpPinnedSkills}
                    onChange={(e) => setHpPinnedSkills(e.target.value)}
                    placeholder="如 emilkowalski/apple-design, local/sqlite-busy-guard"
                    disabled={savingProfile}
                  />
                </label>
                <div className="fd-skill-profile-guards">
                  <label className="fd-skill-field">
                    <span className="fd-skill-label">执行防护覆写</span>
                    <select
                      className="fd-select"
                      value={hpGuard}
                      onChange={(e) => setHpGuard(e.target.value)}
                      disabled={savingProfile}
                    >
                      <option value="">继承全局</option>
                      <option value="off">关 (off)</option>
                      <option value="shadow">观察 (shadow)</option>
                      <option value="enforce">拦截 (enforce)</option>
                    </select>
                  </label>
                  <label className="fd-skill-field">
                    <span className="fd-skill-label">汇报核实覆写</span>
                    <select
                      className="fd-select"
                      value={hpGrounding}
                      onChange={(e) => setHpGrounding(e.target.value)}
                      disabled={savingProfile}
                    >
                      <option value="">继承全局</option>
                      <option value="off">关 (off)</option>
                      <option value="shadow">观察 (shadow)</option>
                      <option value="enforce">拦截 (enforce)</option>
                    </select>
                  </label>
                </div>
                <label className="fd-skill-field">
                  <span className="fd-skill-label">采纳依据 (evidence，可选)</span>
                  <input
                    type="text"
                    className="fd-input"
                    value={hpEvidence}
                    onChange={(e) => setHpEvidence(e.target.value)}
                    placeholder="如：/probe 双探针对比发现开启 grounding=enforce 后零虚报"
                    disabled={savingProfile}
                  />
                </label>
                <div className="fd-sheet-foot">
                  <span className="fd-subtle-meta">保存自动留快照 · 支持一键回滚</span>
                  <button
                    type="submit"
                    className="fd-btn-primary fd-btn-sm"
                    disabled={savingProfile || !hpDomain.trim()}
                  >
                    <Save size={12} />
                    <span>{savingProfile ? '保存中…' : '保存领域 Harness'}</span>
                  </button>
                </div>
              </form>
            </div>
          )}

          {mode === 'create' && (
            <div className="fd-sheet-body fd-skill-body">
              <div className="fd-skill-subhead">
                <button type="button" className="fd-btn-ghost fd-btn-xs" onClick={backToList}>
                  <ArrowLeft size={12} />
                  <span>返回列表</span>
                </button>
                <span className="fd-rail-section-title">新建本地技能</span>
              </div>

              <form className="fd-skill-form" onSubmit={handleCreateSkill}>
                <label className="fd-skill-field">
                  <div className="fd-skill-label-row">
                    <span className="fd-skill-label">技能名称 (name) *</span>
                    {createSlugPreview && (
                      <span className="fd-subtle-meta mono">local/{createSlugPreview}</span>
                    )}
                  </div>
                  <input
                    type="text"
                    className="fd-input mono"
                    value={createName}
                    onChange={(e) => setCreateName(e.target.value)}
                    placeholder="小写字母、数字或短横线，如 release-checklist"
                    disabled={creating}
                    autoFocus
                  />
                </label>

                <label className="fd-skill-field">
                  <span className="fd-skill-label">简要描述 (description)</span>
                  <input
                    type="text"
                    className="fd-input"
                    value={createDesc}
                    onChange={(e) => setCreateDesc(e.target.value)}
                    placeholder="说明何时触发与核心价值，便于中英文语义召回…"
                    disabled={creating}
                  />
                </label>

                <label className="fd-skill-field">
                  <span className="fd-skill-label">标签 (tags，逗号分隔)</span>
                  <input
                    type="text"
                    className="fd-input"
                    value={createTags}
                    onChange={(e) => setCreateTags(e.target.value)}
                    placeholder="如 frontend, qa, deployment"
                    disabled={creating}
                  />
                </label>

                <label className="fd-skill-field fd-skill-field--grow">
                  <span className="fd-skill-label">Markdown 正文 *</span>
                  <textarea
                    className="fd-skill-textarea mono"
                    value={createBody}
                    onChange={(e) => setCreateBody(e.target.value)}
                    placeholder={'# 技能规范\n\n## 何时使用\n- ...\n\n## 核心步骤\n1. ...'}
                    disabled={creating}
                  />
                </label>

                <div className="fd-sheet-foot">
                  <button
                    type="button"
                    className="fd-btn-ghost fd-btn-sm"
                    disabled={creating}
                    onClick={backToList}
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    className="fd-btn-primary fd-btn-sm"
                    disabled={creating || createSlugPreview.length < 2 || !createBody.trim()}
                  >
                    <Plus size={12} />
                    <span>{creating ? '创建中…' : '创建并索引'}</span>
                  </button>
                </div>
              </form>
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
