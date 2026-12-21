import React, { useCallback, useEffect, useState } from 'react'
import { ArrowLeft, Plus, RotateCcw, Save, SlidersHorizontal, Trash2 } from 'lucide-react'
import { supervisorApi } from '../../lib/supervisorApi'
import { HarnessProfileItem, parseTagsInput, previewSlug } from './SkillCatalogPane'

export interface SkillCreateFormProps {
  onBack: () => void
  onCreated: (createdId: string) => Promise<void> | void
  onToast: (msg: string) => void
}

export function SkillCreatePane({ onBack, onCreated, onToast }: SkillCreateFormProps) {
  const [createName, setCreateName] = useState('')
  const [createDesc, setCreateDesc] = useState('')
  const [createTags, setCreateTags] = useState('')
  const [createBody, setCreateBody] = useState('')
  const [creating, setCreating] = useState(false)

  const createSlugPreview = previewSlug(createName)

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (creating) return
    const slug = previewSlug(createName)
    if (!slug || slug.length < 2) return onToast('请输入合法的技能名称（至少 2 位小写字母、数字或短横线）')
    if (!createBody.trim()) return onToast('请输入技能的 Markdown 正文内容')
    setCreating(true)
    try {
      const res = await supervisorApi.skillHubCreate({
        name: slug,
        description: createDesc.trim(),
        tags: parseTagsInput(createTags),
        content: createBody.trim()
      })
      if (!res?.ok) return onToast(`创建技能失败：${res?.error || '未知错误'}`)
      const createdId = String(res.skillId || `local/${slug}`)
      setCreateName('')
      setCreateDesc('')
      setCreateTags('')
      setCreateBody('')
      await onCreated(createdId)
      onToast(`已创建本地技能 ${createdId}`)
    } catch (err: any) {
      onToast(`创建技能失败：${err?.message || err}`)
    } finally {
      setCreating(false)
    }
  }

  return (
    <div className="fd-sheet-body fd-skill-body">
      <div className="fd-skill-subhead">
        <button type="button" className="fd-btn-ghost fd-btn-xs" onClick={onBack}>
          <ArrowLeft size={12} />
          <span>返回列表</span>
        </button>
        <span className="fd-rail-section-title">新建本地技能</span>
      </div>

      <form className="fd-skill-form" onSubmit={handleSubmit}>
        <label className="fd-skill-field">
          <div className="fd-skill-label-row">
            <span className="fd-skill-label">技能名称 (name) *</span>
            {createSlugPreview && <span className="fd-subtle-meta mono">local/{createSlugPreview}</span>}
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
          <button type="button" className="fd-btn-ghost fd-btn-sm" disabled={creating} onClick={onBack}>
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
  )
}

export interface HarnessProfilesPaneProps {
  onToast: (msg: string) => void
}

export function HarnessProfilesPane({ onToast }: HarnessProfilesPaneProps) {
  const [profiles, setProfiles] = useState<HarnessProfileItem[]>([])
  const [profilesLoading, setProfilesLoading] = useState(false)
  const [hpDomain, setHpDomain] = useState('')
  const [hpAddendum, setHpAddendum] = useState('')
  const [hpPinnedSkills, setHpPinnedSkills] = useState('')
  const [hpGuard, setHpGuard] = useState('')
  const [hpGrounding, setHpGrounding] = useState('')
  const [hpEvidence, setHpEvidence] = useState('')
  const [savingProfile, setSavingProfile] = useState(false)
  const [rollingBackDomain, setRollingBackDomain] = useState<string | null>(null)

  const loadProfiles = useCallback(async () => {
    setProfilesLoading(true)
    try {
      const res = await supervisorApi.harnessProfileList()
      if (Array.isArray(res?.profiles)) setProfiles(res.profiles)
    } catch {
      // non-fatal
    } finally {
      setProfilesLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadProfiles()
  }, [loadProfiles])

  const editExisting = (p: HarnessProfileItem) => {
    setHpDomain(p.domain)
    setHpAddendum(p.systemPromptAddendum || '')
    setHpPinnedSkills((p.pinnedSkills || []).join(', '))
    setHpGuard(p.guardOverrides?.guard || '')
    setHpGrounding(p.guardOverrides?.grounding || '')
    setHpEvidence(p.evidence || '')
  }

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault()
    if (savingProfile) return
    const domain = hpDomain.trim()
    if (!domain) return onToast('请输入项目或领域标识（如 conductor-dev / memfw）')
    const guardOverrides: Record<string, string> = {}
    if (hpGuard) guardOverrides.guard = hpGuard
    if (hpGrounding) guardOverrides.grounding = hpGrounding
    setSavingProfile(true)
    try {
      const res = await supervisorApi.harnessProfileSave({
        domain,
        systemPromptAddendum: hpAddendum.trim(),
        pinnedSkills: parseTagsInput(hpPinnedSkills),
        guardOverrides: Object.keys(guardOverrides).length > 0 ? guardOverrides : null,
        evidence: hpEvidence.trim()
      })
      if (!res?.ok) return onToast(`保存领域 Harness 失败：${res?.error || '未知错误'}`)
      if (Array.isArray(res?.list?.profiles)) setProfiles(res.list.profiles)
      else await loadProfiles()
      onToast(`已保存领域 Harness Profile：${res.domain} (v${res.profile?.version || 1})`)
    } catch (err: any) {
      onToast(`保存领域 Harness 失败：${err?.message || err}`)
    } finally {
      setSavingProfile(false)
    }
  }

  const handleRollback = async (domain: string) => {
    if (rollingBackDomain) return
    setRollingBackDomain(domain)
    try {
      const res = await supervisorApi.harnessProfileRollback(domain)
      if (!res?.ok) return onToast(`回滚失败：${res?.error || '无历史快照'}`)
      if (Array.isArray(res?.list?.profiles)) setProfiles(res.list.profiles)
      else await loadProfiles()
      onToast(`已回滚 ${domain} 到上一版本快照`)
    } catch (err: any) {
      onToast(`回滚失败：${err?.message || err}`)
    } finally {
      setRollingBackDomain(null)
    }
  }

  const handleDelete = async (domain: string) => {
    try {
      const res = await supervisorApi.harnessProfileDelete(domain)
      if (!res?.ok) return onToast(`删除失败：${res?.error || '未知错误'}`)
      if (Array.isArray(res?.list?.profiles)) setProfiles(res.list.profiles)
      else await loadProfiles()
      onToast(`已删除领域 Harness Profile：${domain}`)
    } catch (err: any) {
      onToast(`删除失败：${err?.message || err}`)
    }
  }

  return (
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
                    <span className="fd-chip-meta tone-warn">护栏覆写 {Object.keys(p.guardOverrides).length}</span>
                  )}
                  {p.pinnedSkills.length > 0 && (
                    <span className="fd-chip-meta tone-accent">固定技能 {p.pinnedSkills.length}</span>
                  )}
                </div>
                <div className="fd-row-gap">
                  <button type="button" className="fd-btn-ghost fd-btn-xs" onClick={() => editExisting(p)}>
                    编辑
                  </button>
                  {p.hasRollback && (
                    <button
                      type="button"
                      className="fd-btn-ghost fd-btn-xs"
                      disabled={rollingBackDomain === p.domain}
                      onClick={() => handleRollback(p.domain)}
                      title="回滚到上一版本快照"
                    >
                      <RotateCcw size={11} />
                      <span>回滚</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="fd-icon-btn is-danger"
                    onClick={() => handleDelete(p.domain)}
                    title={`删除 ${p.domain}`}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              </div>
              {p.systemPromptAddendum && <div className="fd-skill-card-desc">{p.systemPromptAddendum}</div>}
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

      <form className="fd-skill-form" onSubmit={handleSave}>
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
          <button type="submit" className="fd-btn-primary fd-btn-sm" disabled={savingProfile || !hpDomain.trim()}>
            <Save size={12} />
            <span>{savingProfile ? '保存中…' : '保存领域 Harness'}</span>
          </button>
        </div>
      </form>
    </div>
  )
}
