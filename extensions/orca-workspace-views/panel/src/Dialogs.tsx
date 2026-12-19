import React, { useEffect, useRef, useState } from 'react'
import { Dialog } from 'radix-ui'
import { Check, Trash2, X } from 'lucide-react'
import type { GroupDef, ProjectRow, ViewSnapshot, WorkspaceRow } from './types'

interface ModalShellProps {
  open: boolean
  onClose: () => void
  title: string
  description?: string
  children: React.ReactNode
}

function ModalShell({ open, onClose, title, description, children }: ModalShellProps) {
  return (
    <Dialog.Root open={open} onOpenChange={(v) => { if (!v) onClose() }}>
      <Dialog.Portal>
        <Dialog.Overlay className="rx-overlay" />
        <Dialog.Content className="rx-dialog">
          <div className="rx-dialog-head">
            <div>
              <Dialog.Title className="rx-dialog-title">{title}</Dialog.Title>
              {description && <Dialog.Description className="rx-dialog-desc">{description}</Dialog.Description>}
            </div>
            <Dialog.Close asChild>
              <button className="ibtn" aria-label="关闭">
                <X size={14} strokeWidth={1.75} />
              </button>
            </Dialog.Close>
          </div>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

export function AddRepoDialog({
  open,
  onClose,
  groups,
  onSubmit
}: {
  open: boolean
  onClose: () => void
  groups: GroupDef[]
  onSubmit: (repoPath: string, groupId: string) => Promise<void>
}) {
  const [repoPath, setRepoPath] = useState('')
  const [groupId, setGroupId] = useState(groups[0]?.id || '__ungrouped__')
  const [busy, setBusy] = useState(false)
  const groupsRef = useRef(groups)
  groupsRef.current = groups

  useEffect(() => {
    if (open) {
      setRepoPath('')
      setGroupId(groupsRef.current[0]?.id || '__ungrouped__')
      setBusy(false)
    }
  }, [open])

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!repoPath.trim() || busy) return
    setBusy(true)
    try {
      await onSubmit(repoPath.trim(), groupId)
      onClose()
    } finally {
      setBusy(false)
    }
  }

  return (
    <ModalShell open={open} onClose={onClose} title="添加本地项目" description="将本地 Git 仓库或文件夹挂载到 Orca 并归入分组">
      <form className="rx-form" onSubmit={handleSave}>
        <label className="rx-field">
          <span className="rx-label">项目目录路径</span>
          <input
            className="rx-input"
            autoFocus
            placeholder="~/Projects/my-repo"
            value={repoPath}
            onChange={(e) => setRepoPath(e.target.value)}
          />
        </label>
        <label className="rx-field">
          <span className="rx-label">归属分组</span>
          <select className="rx-select" value={groupId} onChange={(e) => setGroupId(e.target.value)}>
            <option value="__ungrouped__">未分组</option>
            {groups.map((g) => (
              <option key={g.id} value={g.id}>{g.name}</option>
            ))}
          </select>
        </label>
        <div className="rx-dialog-foot">
          <button type="button" className="btn ghost" onClick={onClose}>取消</button>
          <button type="submit" className="btn primary" disabled={busy || !repoPath.trim()}>
            {busy ? '添加中…' : '添加项目'}
          </button>
        </div>
      </form>
    </ModalShell>
  )
}

export function CreateWorkspaceDialog({
  project,
  onClose,
  onSubmit
}: {
  project: ProjectRow | null
  onClose: () => void
  onSubmit: (payload: {
    projectId: string
    hostId: string
    name: string
    baseBranch: string
    agent: string
    prompt: string
  }) => Promise<void>
}) {
  const [name, setName] = useState('')
  const [baseBranch, setBaseBranch] = useState('')
  const [agent, setAgent] = useState('')
  const [prompt, setPrompt] = useState('')
  const [busy, setBusy] = useState(false)
  const projectRef = useRef(project)
  projectRef.current = project
  const projectKey = project ? `${project.hostId}:${project.id}` : null

  useEffect(() => {
    const p = projectRef.current
    if (p) {
      setName('')
      setBaseBranch(p.git?.branch || '')
      setAgent('')
      setPrompt('')
      setBusy(false)
    }
  }, [projectKey])

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!project || busy) return
    setBusy(true)
    try {
      await onSubmit({
        projectId: project.id,
        hostId: project.hostId,
        name: name.trim(),
        baseBranch: baseBranch.trim(),
        agent,
        prompt: prompt.trim()
      })
      onClose()
    } finally {
      setBusy(false)
    }
  }

  return (
    <ModalShell
      open={Boolean(project)}
      onClose={onClose}
      title={project ? `新建工作树 · ${project.name}` : '新建工作树'}
      description="创建新分支工作树并自动打开，可选同时启动 Agent"
    >
      <form className="rx-form" onSubmit={handleSave}>
        <label className="rx-field">
          <span className="rx-label">工作树名称（留空自动生成）</span>
          <input
            className="rx-input"
            autoFocus
            placeholder="例如：feat/auth-refresh"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label className="rx-field">
          <span className="rx-label">基准分支</span>
          <input
            className="rx-input mono"
            placeholder="main"
            value={baseBranch}
            onChange={(e) => setBaseBranch(e.target.value)}
          />
        </label>
        <label className="rx-field">
          <span className="rx-label">自动启动 Agent</span>
          <select className="rx-select" value={agent} onChange={(e) => setAgent(e.target.value)}>
            <option value="">暂不启动（仅打开工作树）</option>
            <option value="claude">Claude Code</option>
            <option value="codex">Codex</option>
            <option value="gemini">Gemini CLI</option>
          </select>
        </label>
        {agent && (
          <label className="rx-field">
            <span className="rx-label">首条任务说明（可选）</span>
            <input
              className="rx-input"
              placeholder="创建后自动发给 Agent…"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
            />
          </label>
        )}
        <div className="rx-dialog-foot">
          <button type="button" className="btn ghost" onClick={onClose}>取消</button>
          <button type="submit" className="btn primary" disabled={busy}>
            {busy ? '创建中…' : '创建并打开'}
          </button>
        </div>
      </form>
    </ModalShell>
  )
}

export function GroupEditorDialog({
  open,
  group,
  snap,
  onClose,
  onSave,
  onDelete
}: {
  open: boolean
  group: GroupDef | null
  snap: ViewSnapshot
  onClose: () => void
  onSave: (payload: { id?: string; name: string; color: string; projectKeys: string[] }) => Promise<void>
  onDelete: (group: GroupDef) => Promise<void>
}) {
  const [name, setName] = useState('')
  const [color, setColor] = useState(snap.palette[0] || '#C6613F')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const groupRef = useRef(group)
  groupRef.current = group
  const snapRef = useRef(snap)
  snapRef.current = snap
  const groupId = group?.id ?? null

  const candidates = snap.projects.filter((p) => !p.archived)

  useEffect(() => {
    if (!open) return
    const g = groupRef.current
    const s = snapRef.current
    if (g) {
      setName(g.name)
      setColor(g.color || s.palette[0])
      setSelected(new Set(s.projects.filter((p) => p.groupId === g.id).map((p) => p.key)))
    } else {
      setName('')
      setColor(s.palette[s.groups.length % s.palette.length] || '#C6613F')
      setSelected(new Set())
    }
    setBusy(false)
  }, [open, groupId])

  const toggleKey = (k: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(k)) next.delete(k)
      else next.add(k)
      return next
    })
  }

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!name.trim() || busy) return
    setBusy(true)
    try {
      await onSave({
        id: group?.id,
        name: name.trim(),
        color,
        projectKeys: [...selected]
      })
      onClose()
    } finally {
      setBusy(false)
    }
  }

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      title={group ? `编辑分组 · ${group.name}` : '新建项目分组'}
      description="分组同时作为左侧栏一键聚焦场景"
    >
      <form className="rx-form" onSubmit={handleSave}>
        <label className="rx-field">
          <span className="rx-label">分组名称</span>
          <input
            className="rx-input"
            autoFocus
            placeholder="例如：核心自研 / 开源 PR"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <div className="rx-field">
          <span className="rx-label">色标</span>
          <div className="swatch-row">
            {snap.palette.map((hex) => (
              <button
                key={hex}
                type="button"
                className={`swatch${color === hex ? ' is-selected' : ''}`}
                style={{ backgroundColor: hex }}
                onClick={() => setColor(hex)}
                aria-label={hex}
              >
                {color === hex && <Check size={11} color="#fff" strokeWidth={2.5} />}
              </button>
            ))}
          </div>
        </div>
        <div className="rx-field">
          <span className="rx-label">包含项目（已选 {selected.size}/{candidates.length}）</span>
          <div className="check-list">
            {candidates.map((p) => {
              const checked = selected.has(p.key)
              return (
                <label key={p.key} className={`check-item${checked ? ' is-checked' : ''}`}>
                  <input type="checkbox" checked={checked} onChange={() => toggleKey(p.key)} />
                  <span className="mono-badge sm" style={{ '--badge-c': p.badge.color } as React.CSSProperties}>
                    {p.badge.label}
                  </span>
                  <span className="check-name">{p.name}</span>
                  {p.isRemote && <span className="meta-muted">{p.hostLabel}</span>}
                </label>
              )
            })}
          </div>
        </div>
        <div className="rx-dialog-foot split">
          {group ? (
            <button
              type="button"
              className="btn danger-ghost"
              disabled={busy}
              onClick={async () => {
                setBusy(true)
                try {
                  await onDelete(group)
                  onClose()
                } finally {
                  setBusy(false)
                }
              }}
            >
              <Trash2 size={13} /> 删除分组
            </button>
          ) : <span />}
          <div className="btn-row">
            <button type="button" className="btn ghost" onClick={onClose}>取消</button>
            <button type="submit" className="btn primary" disabled={busy || !name.trim()}>保存</button>
          </div>
        </div>
      </form>
    </ModalShell>
  )
}

export function ProjectMetaDialog({
  project,
  snap,
  onClose,
  onSave
}: {
  project: ProjectRow | null
  snap: ViewSnapshot
  onClose: () => void
  onSave: (project: ProjectRow, patch: { badge: string; color: string; groupId: string }) => Promise<void>
}) {
  const [badge, setBadge] = useState('')
  const [color, setColor] = useState(snap.palette[0] || '#C6613F')
  const [groupId, setGroupId] = useState('__ungrouped__')
  const [busy, setBusy] = useState(false)
  const projectRef = useRef(project)
  projectRef.current = project
  const projectKey = project?.key ?? null

  useEffect(() => {
    const p = projectRef.current
    if (p) {
      setBadge(p.badge.label)
      setColor(p.badge.color)
      setGroupId(p.groupId || '__ungrouped__')
      setBusy(false)
    }
  }, [projectKey])

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!project || busy) return
    setBusy(true)
    try {
      await onSave(project, { badge: badge.trim().slice(0, 3), color, groupId })
      onClose()
    } finally {
      setBusy(false)
    }
  }

  return (
    <ModalShell
      open={Boolean(project)}
      onClose={onClose}
      title={project ? `项目设置 · ${project.name}` : '项目设置'}
      description="自定义徽章简称、色标与所属分组"
    >
      <form className="rx-form" onSubmit={handleSave}>
        <label className="rx-field">
          <span className="rx-label">所属分组</span>
          <select className="rx-select" value={groupId} onChange={(e) => setGroupId(e.target.value)}>
            <option value="__ungrouped__">未分组</option>
            {snap.groups.map((g) => (
              <option key={g.id} value={g.id}>{g.name}</option>
            ))}
          </select>
        </label>
        <label className="rx-field">
          <span className="rx-label">徽章简称（1–3 字符）</span>
          <input
            className="rx-input mono"
            maxLength={3}
            value={badge}
            onChange={(e) => setBadge(e.target.value.toUpperCase())}
          />
        </label>
        <div className="rx-field">
          <span className="rx-label">色标</span>
          <div className="swatch-row">
            {snap.palette.map((hex) => (
              <button
                key={hex}
                type="button"
                className={`swatch${color === hex ? ' is-selected' : ''}`}
                style={{ backgroundColor: hex }}
                onClick={() => setColor(hex)}
              >
                {color === hex && <Check size={11} color="#fff" strokeWidth={2.5} />}
              </button>
            ))}
          </div>
        </div>
        <div className="rx-dialog-foot">
          <button type="button" className="btn ghost" onClick={onClose}>取消</button>
          <button type="submit" className="btn primary" disabled={busy}>保存</button>
        </div>
      </form>
    </ModalShell>
  )
}

export function RemoveWorktreeDialog({
  worktree,
  onClose,
  onConfirm
}: {
  worktree: WorkspaceRow | null
  onClose: () => void
  onConfirm: (ws: WorkspaceRow) => Promise<void>
}) {
  const [busy, setBusy] = useState(false)
  return (
    <ModalShell
      open={Boolean(worktree)}
      onClose={onClose}
      title="移除工作树"
      description={worktree ? `确认从 Orca 移除工作树「${worktree.name}」？此操作会清理对应的 Git worktree。` : ''}
    >
      <div className="rx-dialog-foot">
        <button type="button" className="btn ghost" onClick={onClose}>取消</button>
        <button
          type="button"
          className="btn danger"
          disabled={busy || !worktree}
          onClick={async () => {
            if (!worktree) return
            setBusy(true)
            try {
              await onConfirm(worktree)
              onClose()
            } finally {
              setBusy(false)
            }
          }}
        >
          {busy ? '移除中…' : '确认移除'}
        </button>
      </div>
    </ModalShell>
  )
}
