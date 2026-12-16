const state = {
  snapshot: null,
  loading: true,
  busyViewId: null,
  query: '',
  filter: 'all', // 'all' | 'running' | 'dirty' | 'remote' | 'hidden' | 'archived'
  expandedProjects: new Set(),
  editingProjectKey: null,
  renamingWsId: null,
  renamingWsDraft: '',
  groupEditor: null // { mode: 'new' | 'edit', id, name, color, selectedKeys: Set }
}

function h(tag, attrs = null, ...children) {
  const el = document.createElement(tag)
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue
      if (k === 'class') el.className = v
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v)
      else if (k.startsWith('on') && typeof v === 'function') {
        el.addEventListener(k.slice(2).toLowerCase(), v)
      } else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'value') {
        el[k] = v
      } else {
        el.setAttribute(k, String(v))
      }
    }
  }
  const append = (child) => {
    if (child === null || child === undefined || child === false) return
    if (Array.isArray(child)) {
      for (const c of child) append(c)
      return
    }
    if (child instanceof Node) el.appendChild(child)
    else el.appendChild(document.createTextNode(String(child)))
  }
  for (const c of children) append(c)
  return el
}

function showToast(message, isError = false) {
  const region = document.getElementById('toast')
  if (!region) return
  const item = h('div', { class: `toast${isError ? ' err' : ''}` }, message)
  region.appendChild(item)
  setTimeout(() => {
    item.remove()
  }, 2600)
}

async function rpc(method, params = {}) {
  if (!window.orca?.plugin?.request) {
    throw new Error('Orca plugin bridge unavailable')
  }
  return window.orca.plugin.request(method, params)
}

function formatRelTime(ts) {
  if (!ts) return ''
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60_000))
  if (diffMin < 1) return '刚刚'
  if (diffMin < 60) return `${diffMin}分钟`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr}小时`
  const diffDay = Math.floor(diffHr / 24)
  return `${diffDay}天`
}

async function loadSnapshot(forceGit = false) {
  state.loading = true
  render()
  try {
    const res = await rpc('views.getSnapshot', { forceGit })
    if (res?.snapshot) {
      state.snapshot = res.snapshot
    }
  } catch (err) {
    showToast(`刷新失败: ${err?.message || err}`, true)
  } finally {
    state.loading = false
    render()
  }
}

async function applyFocusView(viewId) {
  state.busyViewId = viewId
  render()
  try {
    const res = await rpc('views.applyView', { viewId })
    if (res?.snapshot) state.snapshot = res.snapshot
    const target = state.snapshot?.views?.find((v) => v.id === viewId)
    const label = target?.name || viewId
    const protectNote = res?.protectedCount > 0 ? `（保留 ${res.protectedCount} 个运行中）` : ''
    showToast(`左侧栏已切至「${label}」· 调整 ${res?.applied ?? 0} 项${protectNote}`)
  } catch (err) {
    showToast(`切换场景失败: ${err?.message || err}`, true)
  } finally {
    state.busyViewId = null
    render()
  }
}

async function toggleProjectHidden(project) {
  const nextHidden = !project.hidden
  try {
    const res = await rpc('views.toggleProjectHidden', {
      projectId: project.id,
      hostId: project.hostId,
      hidden: nextHidden
    })
    if (!res?.ok) throw new Error(res?.error || '操作失败')
    if (res.snapshot) state.snapshot = res.snapshot
    showToast(nextHidden ? `已在左侧栏隐藏 ${project.name}` : `已在左侧栏显示 ${project.name}`)
    render()
  } catch (err) {
    showToast(String(err?.message || err), true)
  }
}

async function openWorkspace(ws) {
  try {
    const res = await rpc('views.openWorkspace', { workspaceId: ws.id })
    if (!res?.ok) throw new Error(res?.error || '打开失败')
  } catch (err) {
    showToast(`打开工作区失败: ${err?.message || err}`, true)
  }
}

async function commitRenameWorkspace(ws) {
  const name = state.renamingWsDraft.trim()
  if (!name || name === ws.name) {
    state.renamingWsId = null
    render()
    return
  }
  try {
    const res = await rpc('views.renameWorkspace', { workspaceId: ws.id, name })
    if (!res?.ok) throw new Error(res?.error || '重命名失败')
    if (res.snapshot) state.snapshot = res.snapshot
    state.renamingWsId = null
    showToast(`已重命名为 ${name}`)
    render()
  } catch (err) {
    showToast(String(err?.message || err), true)
  }
}

async function runAutoTidy() {
  try {
    const res = await rpc('views.autoTidy', {})
    if (res?.snapshot) state.snapshot = res.snapshot
    showToast(
      res?.applied > 0
        ? `已收起 ${res.applied} 个超过 ${res.idleDays} 天闲置的项目`
        : '没有需要收起的闲置项目'
    )
    render()
  } catch (err) {
    showToast(`整理失败: ${err?.message || err}`, true)
  }
}

function openGroupEditor(group = null) {
  const snap = state.snapshot
  const palette = snap?.palette || ['#2563eb', '#16a34a', '#7c3aed', '#d97706', '#0891b2']
  if (group) {
    const currentKeys = (snap?.projects || [])
      .filter((p) => p.groupId === group.id)
      .map((p) => p.key)
    state.groupEditor = {
      mode: 'edit',
      id: group.id,
      name: group.name,
      color: group.color || palette[0],
      selectedKeys: new Set(currentKeys)
    }
  } else {
    state.groupEditor = {
      mode: 'new',
      id: '',
      name: '',
      color: palette[(snap?.groups?.length || 0) % palette.length],
      selectedKeys: new Set()
    }
  }
  render()
}

async function saveGroupEditor() {
  const ed = state.groupEditor
  if (!ed) return
  const name = ed.name.trim()
  if (!name) {
    showToast('请先输入分组名称', true)
    return
  }
  try {
    const res = await rpc('views.saveGroup', {
      id: ed.id || undefined,
      name,
      color: ed.color,
      projectKeys: [...ed.selectedKeys]
    })
    if (!res?.ok) throw new Error(res?.error || '保存失败')
    if (res.snapshot) state.snapshot = res.snapshot
    state.groupEditor = null
    showToast(`已保存分组「${name}」`)
    render()
  } catch (err) {
    showToast(String(err?.message || err), true)
  }
}

async function deleteGroupById(group) {
  try {
    const res = await rpc('views.deleteGroup', { groupId: group.id })
    if (res?.snapshot) state.snapshot = res.snapshot
    if (state.groupEditor?.id === group.id) state.groupEditor = null
    showToast(`已删除分组「${group.name}」`)
    render()
  } catch (err) {
    showToast(String(err?.message || err), true)
  }
}

function matchesFilter(project) {
  if (state.filter === 'archived') {
    if (!project.archived) return false
  } else {
    if (project.archived) return false
  }
  if (state.filter === 'running' && !project.activity.hasRunningAgent) return false
  if (state.filter === 'dirty' && !project.activity.hasDirtyChanges) return false
  if (state.filter === 'remote' && !project.isRemote) return false
  if (state.filter === 'hidden' && !project.hidden) return false

  const q = state.query.trim().toLowerCase()
  if (!q) return true
  if (project.name.toLowerCase().includes(q)) return true
  if (project.hostLabel.toLowerCase().includes(q)) return true
  if (project.path.toLowerCase().includes(q)) return true
  if (project.git?.branch?.toLowerCase().includes(q)) return true
  if (project.workspaces.some((w) => w.name.toLowerCase().includes(q) || (w.branch || '').toLowerCase().includes(q))) {
    return true
  }
  return false
}

function renderGroupEditor(snap) {
  const ed = state.groupEditor
  if (!ed) return null
  const palette = snap.palette || []
  const candidates = (snap.projects || []).filter((p) => !p.archived)

  return h('div', { class: 'drawer' },
    h('div', { class: 'card-head' },
      h('span', { class: 'card-title' }, ed.mode === 'edit' ? `编辑分组 · ${ed.name}` : '新建项目分组'),
      h('div', { class: 'header-actions' },
        ed.mode === 'edit' && h('button', {
          class: 'icon-btn danger',
          onclick: () => deleteGroupById({ id: ed.id, name: ed.name })
        }, '删除'),
        h('button', {
          class: 'icon-btn ghost',
          onclick: () => { state.groupEditor = null; render() }
        }, '取消'),
        h('button', {
          class: 'icon-btn primary',
          onclick: () => saveGroupEditor()
        }, '保存')
      )
    ),
    h('div', { class: 'form-row' },
      h('span', { class: 'form-label' }, '名称'),
      h('input', {
        class: 'form-input',
        placeholder: '例如：核心自研 / 开源 PR / 工具',
        value: ed.name,
        oninput: (e) => { ed.name = e.target.value }
      })
    ),
    h('div', { class: 'form-row' },
      h('span', { class: 'form-label' }, '色标'),
      h('div', { class: 'swatch-row' },
        palette.map((hex) => h('button', {
          class: `swatch${ed.color === hex ? ' selected' : ''}`,
          style: { backgroundColor: hex },
          title: hex,
          onclick: () => { ed.color = hex; render() }
        }))
      )
    ),
    h('div', { class: 'card-title' }, `包含项目（已选 ${ed.selectedKeys.size} / ${candidates.length}）`),
    h('div', { class: 'check-grid' },
      candidates.map((p) => {
        const checked = ed.selectedKeys.has(p.key)
        return h('label', { class: 'check-row' },
          h('input', {
            type: 'checkbox',
            checked,
            onchange: (e) => {
              if (e.target.checked) ed.selectedKeys.add(p.key)
              else ed.selectedKeys.delete(p.key)
              render()
            }
          }),
          h('span', {
            class: 'proj-badge',
            style: { backgroundColor: p.badge.color, width: '18px', height: '18px', fontSize: '9px' }
          }, p.badge.label),
          h('span', { style: { flex: '1', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, p.name),
          p.isRemote && h('span', { class: 'tag remote' }, p.hostLabel)
        )
      })
    )
  )
}

function renderProjectEditor(project, snap) {
  if (state.editingProjectKey !== project.key) return null
  const palette = snap.palette || []
  const groups = snap.groups || []

  return h('div', { class: 'proj-editor' },
    h('div', { class: 'form-row' },
      h('span', { class: 'form-label' }, '分组'),
      h('select', {
        class: 'form-select',
        onchange: async (e) => {
          const res = await rpc('views.assignProjectGroup', {
            projectKey: project.key,
            groupId: e.target.value
          })
          if (res?.snapshot) state.snapshot = res.snapshot
          render()
        }
      },
        h('option', { value: '__ungrouped__', selected: !project.groupId }, '未分组'),
        groups.map((g) => h('option', { value: g.id, selected: project.groupId === g.id }, g.name))
      )
    ),
    h('div', { class: 'form-row' },
      h('span', { class: 'form-label' }, '徽章'),
      h('input', {
        class: 'form-input',
        maxlength: 3,
        placeholder: project.badge.label,
        value: project.badge.label,
        onchange: async (e) => {
          const res = await rpc('views.updateProjectMeta', {
            projectKey: project.key,
            patch: { badge: e.target.value }
          })
          if (res?.snapshot) state.snapshot = res.snapshot
          render()
        }
      })
    ),
    h('div', { class: 'form-row' },
      h('span', { class: 'form-label' }, '颜色'),
      h('div', { class: 'swatch-row' },
        palette.map((hex) => h('button', {
          class: `swatch${project.badge.color === hex ? ' selected' : ''}`,
          style: { backgroundColor: hex },
          onclick: async () => {
            const res = await rpc('views.updateProjectMeta', {
              projectKey: project.key,
              patch: { color: hex }
            })
            if (res?.snapshot) state.snapshot = res.snapshot
            render()
          }
        }))
      )
    ),
    h('div', { class: 'form-row', style: { justifyContent: 'space-between', marginTop: '2px' } },
      h('button', {
        class: 'mini-btn',
        onclick: async () => {
          const nextArchived = !project.archived
          const res = await rpc('views.updateProjectMeta', {
            projectKey: project.key,
            projectId: project.id,
            hostId: project.hostId,
            patch: { archived: nextArchived }
          })
          if (res?.snapshot) state.snapshot = res.snapshot
          state.editingProjectKey = null
          showToast(nextArchived ? `已归档 ${project.name}（切换「全部」时保持隐藏）` : `已取消归档 ${project.name}`)
          render()
        }
      }, project.archived ? '取消归档' : '归档（永久排除）'),
      h('button', {
        class: 'mini-btn',
        onclick: () => { state.editingProjectKey = null; render() }
      }, '完成')
    )
  )
}

function renderProjectItem(project, snap) {
  const hasWorkspaces = project.workspaces.length > 0
  const autoOpen = project.activity.hasRunningAgent || project.workspaces.some((w) => w.isActive)
  const isExpanded = state.expandedProjects.has(project.key) || (autoOpen && !state.expandedProjects.has(`closed:${project.key}`))

  const toggleExpand = () => {
    if (isExpanded) {
      state.expandedProjects.delete(project.key)
      state.expandedProjects.add(`closed:${project.key}`)
    } else {
      state.expandedProjects.delete(`closed:${project.key}`)
      state.expandedProjects.add(project.key)
    }
    render()
  }

  const openPrimaryWorkspace = () => {
    if (project.workspaces.length > 0) {
      openWorkspace(project.workspaces[0])
    } else {
      toggleExpand()
    }
  }

  const subTags = []
  if (project.isRemote) {
    subTags.push(h('span', { class: 'tag remote' }, project.hostLabel))
  }
  if (project.activity.workingCount > 0) {
    subTags.push(h('span', { class: 'tag ok' }, `⚡ ${project.activity.workingCount} 运行`))
  }
  if (project.activity.permissionCount > 0) {
    subTags.push(h('span', { class: 'tag warn' }, `待确认 ${project.activity.permissionCount}`))
  }
  if (project.git?.branch) {
    subTags.push(h('span', { class: 'tag' }, project.git.branch))
  }
  if (project.git?.dirtyCount > 0) {
    subTags.push(h('span', { class: 'tag warn' }, `+${project.git.dirtyCount} 改动`))
  }
  if (project.hidden) {
    subTags.push(h('span', { class: 'tag' }, '左侧已隐藏'))
  }

  return h('div', { class: `project-item${project.hidden ? ' is-hidden' : ''}` },
    h('div', { class: 'project-row' },
      h('div', {
        class: 'proj-badge',
        style: { backgroundColor: project.badge.color },
        title: `${project.name} (${project.hostLabel})`,
        onclick: openPrimaryWorkspace
      }, project.badge.label),
      h('div', { class: 'proj-main', onclick: openPrimaryWorkspace },
        h('div', { class: 'proj-title-line' },
          h('span', { class: 'proj-name', title: project.path }, project.name),
          project.pinned && h('span', { style: { color: 'var(--warn)', fontSize: '10px' }, title: '已置顶（切换场景时不隐藏）' }, '★')
        ),
        subTags.length > 0 && h('div', { class: 'proj-sub' }, subTags)
      ),
      h('div', { class: 'proj-controls' },
        h('button', {
          class: `ctrl-btn ${project.hidden ? 'eye-off' : 'eye-on'}`,
          title: project.hidden ? '在左侧栏显示该项目' : '在左侧栏隐藏该项目（不中断后台 Agent）',
          onclick: (e) => { e.stopPropagation(); toggleProjectHidden(project) }
        }, project.hidden ? '○' : '●'),
        h('button', {
          class: `ctrl-btn${project.pinned ? ' on' : ''}`,
          title: project.pinned ? '取消置顶' : '置顶（任何场景下都保留在左侧栏）',
          onclick: async (e) => {
            e.stopPropagation()
            const res = await rpc('views.updateProjectMeta', {
              projectKey: project.key,
              patch: { pinned: !project.pinned }
            })
            if (res?.snapshot) state.snapshot = res.snapshot
            render()
          }
        }, project.pinned ? '★' : '☆'),
        hasWorkspaces && h('button', {
          class: 'ctrl-btn',
          title: isExpanded ? '收起工作树' : `展开 ${project.workspaces.length} 个工作树`,
          onclick: (e) => { e.stopPropagation(); toggleExpand() }
        }, isExpanded ? '▾' : '▸'),
        h('button', {
          class: 'ctrl-btn',
          title: '分组 / 色标 / 归档设置',
          onclick: (e) => {
            e.stopPropagation()
            state.editingProjectKey = state.editingProjectKey === project.key ? null : project.key
            render()
          }
        }, '⋯')
      )
    ),
    renderProjectEditor(project, snap),
    isExpanded && hasWorkspaces && h('div', { class: 'ws-list' },
      project.workspaces.map((ws) => {
        const st = ws.status?.state || 'inactive'
        const dotClass = st === 'working'
          ? 'working'
          : st === 'permission'
            ? 'permission'
            : ws.status?.unread
              ? 'unread'
              : st === 'active'
                ? 'active'
                : ''
        const isRenaming = state.renamingWsId === ws.id
        const shortBranch = ws.branch ? ws.branch.replace(/^[^/]+\//, '') : ''
        const showBranch = Boolean(
          shortBranch &&
          shortBranch.toLowerCase() !== ws.name.toLowerCase() &&
          shortBranch.replace(/[-_]/g, ' ').toLowerCase() !== ws.name.toLowerCase()
        )

        return h('div', {
          class: `ws-row${ws.isActive ? ' is-active' : ''}`,
          onclick: () => { if (!isRenaming) openWorkspace(ws) }
        },
          h('div', { class: 'ws-left' },
            h('span', { class: `status-dot ${dotClass}`, title: st }),
            isRenaming
              ? h('input', {
                  class: 'form-input',
                  value: state.renamingWsDraft,
                  onclick: (e) => e.stopPropagation(),
                  oninput: (e) => { state.renamingWsDraft = e.target.value },
                  onkeydown: (e) => {
                    if (e.key === 'Enter') commitRenameWorkspace(ws)
                    if (e.key === 'Escape') { state.renamingWsId = null; render() }
                  },
                  onblur: () => commitRenameWorkspace(ws)
                })
              : h('span', { class: 'ws-name', title: ws.path }, ws.name),
            !isRenaming && showBranch && h('span', { class: 'ws-branch', title: ws.branch }, shortBranch)
          ),
          h('div', { class: 'ws-right' },
            ws.status?.lastActivityAt && h('span', { class: 'ws-meta' }, formatRelTime(ws.status.lastActivityAt)),
            !isRenaming && h('button', {
              class: 'ctrl-btn',
              style: { width: '18px', height: '18px', fontSize: '10px' },
              title: '重命名工作树（同步左侧栏）',
              onclick: (e) => {
                e.stopPropagation()
                state.renamingWsId = ws.id
                state.renamingWsDraft = ws.name
                render()
              }
            }, '✎')
          )
        )
      })
    )
  )
}

function renderGroupSection(group, projects, snap, { editable = true, focusable = true } = {}) {
  if (projects.length === 0 && !editable) return null
  const visibleInGroup = projects.filter((p) => !p.hidden).length
  const runningInGroup = projects.reduce(
    (sum, p) => sum + p.activity.workingCount + p.activity.permissionCount,
    0
  )
  const isFocused = snap.activeViewId === group.id
  const collapsed = Boolean(group.collapsed) && !state.query.trim()

  return h('div', { class: `group-block${collapsed ? ' collapsed' : ''}` },
    h('div', {
      class: 'group-head',
      onclick: async () => {
        if (!editable) return
        const res = await rpc('views.toggleGroupCollapse', {
          groupId: group.id,
          collapsed: !collapsed
        })
        if (res?.snapshot) state.snapshot = res.snapshot
        render()
      }
    },
      h('div', { class: 'group-head-left' },
        h('span', { class: 'chev' }, collapsed ? '▸' : '▾'),
        h('span', { class: 'group-dot', style: { backgroundColor: group.color || '#64748b' } }),
        h('span', { class: 'group-name' }, group.name),
        h('span', { class: 'group-count' }, `${visibleInGroup}/${projects.length}`),
        runningInGroup > 0 && h('span', { class: 'pill ok' }, `⚡${runningInGroup}`)
      ),
      h('div', { class: 'group-actions', onclick: (e) => e.stopPropagation() },
        focusable && h('button', {
          class: `mini-btn${isFocused ? ' active' : ''}`,
          title: '仅在左侧栏显示该分组项目',
          onclick: () => applyFocusView(group.id)
        }, isFocused ? '已聚焦' : '聚焦'),
        editable && h('button', {
          class: 'mini-btn',
          title: '编辑分组名称/颜色/成员',
          onclick: () => openGroupEditor(group)
        }, '编辑')
      )
    ),
    !collapsed && h('div', { class: 'project-list' },
      projects.length > 0
        ? projects.map((p) => renderProjectItem(p, snap))
        : h('div', { class: 'empty-state' }, '该分组暂无项目，点「编辑」添加')
    )
  )
}

function render() {
  const root = document.getElementById('app')
  if (!root) return
  const snap = state.snapshot

  if (!snap) {
    root.replaceChildren(
      h('div', { class: 'header' },
        h('div', { class: 'header-left' }, h('span', { class: 'title' }, '项目视图'))
      ),
      h('div', { class: 'empty-state' }, state.loading ? '正在读取 Orca 项目与工作树状态…' : '暂无项目数据')
    )
    return
  }

  const filtered = snap.projects.filter(matchesFilter)
  const groupedSections = []

  if (state.filter === 'archived') {
    groupedSections.push(
      renderGroupSection(
        { id: '__archived__', name: '已归档（切换全部时保持隐藏）', color: '#71717a', collapsed: false },
        filtered,
        snap,
        { editable: false, focusable: false }
      )
    )
  } else {
    for (const g of snap.groups) {
      const members = filtered.filter((p) => p.groupId === g.id)
      // Show empty groups only when no search/filter is active
      if (members.length === 0 && (state.query.trim() || state.filter !== 'all')) continue
      groupedSections.push(renderGroupSection(g, members, snap, { editable: true, focusable: true }))
    }
    const ungrouped = filtered.filter((p) => !p.groupId)
    if (ungrouped.length > 0) {
      groupedSections.push(
        renderGroupSection(
          { id: '__ungrouped__', name: '未分组项目', color: '#94a3b8', collapsed: false },
          ungrouped,
          snap,
          { editable: false, focusable: false }
        )
      )
    }
  }

  const archivedCount = snap.projects.filter((p) => p.archived).length

  root.replaceChildren(
    // Header
    h('div', { class: 'header' },
      h('div', { class: 'header-left' },
        h('span', { class: 'title' }, '项目视图'),
        h('span', { class: 'pill' }, `${snap.stats.visible}/${snap.stats.nonArchived} 显示`),
        snap.stats.runningAgents > 0 && h('span', { class: 'pill ok' }, `⚡ ${snap.stats.runningAgents}`)
      ),
      h('div', { class: 'header-actions' },
        h('button', {
          class: 'icon-btn',
          title: '自动收起闲置且无改动的项目（不中断后台 Agent）',
          onclick: () => runAutoTidy()
        }, '收起闲置'),
        h('button', {
          class: 'icon-btn primary',
          title: '新建自定义项目分组',
          onclick: () => openGroupEditor(null)
        }, '+ 分组'),
        h('button', {
          class: 'icon-btn ghost',
          title: '刷新项目与 Git 状态',
          onclick: () => loadSnapshot(true)
        }, '↻')
      )
    ),

    // Body
    h('div', { class: 'body' },
      // Focus Scene Switcher Card
      h('div', { class: 'card' },
        h('div', { class: 'card-head' },
          h('span', { class: 'card-title' }, '左侧栏场景一键切换'),
          h('label', {
            class: 'protect-toggle',
            title: '开启后，正在运行或等待确认的 Agent 项目绝不会被场景切换隐藏'
          },
            h('input', {
              type: 'checkbox',
              checked: snap.protectActiveAgents,
              onchange: async (e) => {
                const res = await rpc('views.setProtectActive', { enabled: e.target.checked })
                if (res?.snapshot) state.snapshot = res.snapshot
                render()
              }
            }),
            '保护运行中'
          )
        ),
        h('div', { class: 'scene-grid' },
          snap.views.map((v) => {
            const active = snap.activeViewId === v.id
            const busy = state.busyViewId === v.id
            return h('button', {
              class: `scene-pill${active ? ' active' : ''}`,
              disabled: Boolean(state.busyViewId),
              title: `将左侧栏切换为「${v.name}」（共 ${v.count} 个项目）`,
              onclick: () => applyFocusView(v.id)
            },
              h('span', { class: 'dot', style: { backgroundColor: v.color } }),
              h('span', null, busy ? `${v.name}…` : v.name),
              h('span', { class: 'cnt' }, String(v.count))
            )
          })
        )
      ),

      // Group Editor Drawer (when active)
      renderGroupEditor(snap),

      // Search & Filter
      h('div', { class: 'search-wrap' },
        h('input', {
          class: 'search-input',
          type: 'search',
          placeholder: '搜索项目 / 分支 / 主机名…',
          value: state.query,
          oninput: (e) => { state.query = e.target.value; render() }
        }),
        h('div', { class: 'filter-row' },
          [
            { id: 'all', label: `全部 ${snap.stats.nonArchived}` },
            { id: 'running', label: `运行中 ${snap.stats.runningAgents}` },
            { id: 'dirty', label: `有改动 ${snap.stats.dirtyProjects}` },
            { id: 'remote', label: '远端' },
            { id: 'hidden', label: `已隐藏 ${snap.stats.hidden}` },
            archivedCount > 0 ? { id: 'archived', label: `归档 ${archivedCount}` } : null
          ].filter(Boolean).map((f) => h('button', {
            class: `filter-chip${state.filter === f.id ? ' active' : ''}`,
            onclick: () => { state.filter = f.id; render() }
          }, f.label))
        )
      ),

      // Grouped Project Tree
      groupedSections.length > 0
        ? groupedSections
        : h('div', { class: 'empty-state' }, '没有匹配当前筛选条件的项目')
    )
  )
}

// Subscribe to live worker broadcasts
if (window.orca?.plugin?.on) {
  window.orca.plugin.on('views:snapshot', (snap) => {
    if (snap && Array.isArray(snap.projects)) {
      state.snapshot = snap
      state.loading = false
      render()
    }
  })
}

loadSnapshot(false)
