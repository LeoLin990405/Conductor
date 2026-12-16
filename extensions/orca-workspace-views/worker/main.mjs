import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  BUILTIN_VIEWS,
  COLOR_PALETTE,
  DEFAULT_CONFIG_PATH,
  assignProjectToGroup,
  buildProjectKey,
  computeAutoTidyPlan,
  computeSidebarVisibilityPlan,
  deleteGroup,
  deriveProjectBadge,
  formatHostLabel,
  isRemoteHost,
  loadViewsConfig,
  normalizeHostId,
  resolveProjectGroupId,
  saveViewsConfig,
  setGroupCollapsed,
  summarizeProjectActivity,
  updateProjectMeta,
  upsertGroup
} from './views-store.mjs'
import { createGitProbeCache } from './git-probe.mjs'

const execFileAsync = promisify(execFile)

const REFRESH_INTERVAL_MS = 20_000
const DEBOUNCE_EVENT_MS = 350

function normalizeListResult(raw, key) {
  if (!raw) return []
  if (Array.isArray(raw)) return raw
  if (Array.isArray(raw[key])) return raw[key]
  if (raw.value && Array.isArray(raw.value[key])) return raw.value[key]
  return []
}

export function buildWorkspaceIndex(projects, workspaces) {
  const byProjectIdHost = new Map()
  const byProjectId = new Map()
  const byProjectName = new Map()

  for (const p of projects) {
    const key = buildProjectKey(p)
    const host = normalizeHostId(p.hostId)
    if (p.id) {
      byProjectIdHost.set(`${host}::${p.id}`, key)
      if (!byProjectId.has(p.id)) byProjectId.set(p.id, key)
    }
    const name = String(p.name || '').trim().toLowerCase()
    if (name && !byProjectName.has(`${host}::${name}`)) {
      byProjectName.set(`${host}::${name}`, key)
    }
  }

  const map = new Map()
  for (const ws of workspaces) {
    const host = normalizeHostId(ws.hostId)
    let key = null
    if (ws.projectId) {
      key = byProjectIdHost.get(`${host}::${ws.projectId}`) || byProjectId.get(ws.projectId) || null
    }
    if (!key && ws.project) {
      key = byProjectName.get(`${host}::${String(ws.project).trim().toLowerCase()}`) || null
    }
    if (!key && ws.path) {
      // Fallback: match folder workspace directly by path
      const wsPath = String(ws.path).replace(/\/+$/, '')
      const direct = `${host}::${wsPath}`
      if (projects.some((p) => buildProjectKey(p) === direct)) key = direct
    }
    if (!key) continue
    if (!map.has(key)) map.set(key, [])
    map.get(key).push(ws)
  }

  return map
}

export function buildViewSnapshot({
  projects = [],
  workspaces = [],
  activeContext = null,
  gitByProjectKey = new Map(),
  config,
  settings = {},
  nowMs = Date.now()
}) {
  const activeWindowHours = Number(settings.activeWindowHours) || 24
  const wsByProject = buildWorkspaceIndex(projects, workspaces)
  const metaMap = config?.projectMeta || {}
  const groups = Array.isArray(config?.groups) ? config.groups : []
  const activeWsId = activeContext?.workspaceId || activeContext?.worktreeId || null

  const enrichedProjects = projects.map((p) => {
    const key = buildProjectKey(p)
    const meta = metaMap[key] || {}
    const wsList = (wsByProject.get(key) || []).map((ws) => ({
      id: ws.id,
      kind: ws.kind,
      name: ws.name,
      branch: ws.branch || null,
      path: ws.path || '',
      hostId: normalizeHostId(ws.hostId),
      isActive: Boolean(activeWsId && (ws.id === activeWsId || ws.id.endsWith(`::${activeWsId}`))),
      status: ws.status || {
        state: 'inactive',
        unread: false,
        terminalCount: 0,
        lastActivityAt: null
      }
    }))
    // Sort workspaces: working/permission first, then unread, then most recent activity
    wsList.sort((a, b) => {
      const rank = (w) => {
        if (w.status?.state === 'permission') return 0
        if (w.status?.state === 'working') return 1
        if (w.status?.unread) return 2
        if (w.status?.state === 'active') return 3
        return 4
      }
      const d = rank(a) - rank(b)
      if (d !== 0) return d
      return (b.status?.lastActivityAt || 0) - (a.status?.lastActivityAt || 0)
    })

    const gitInfo = gitByProjectKey.get(key) || null
    const activity = summarizeProjectActivity(p, wsList, gitInfo, nowMs, activeWindowHours)
    const groupId = resolveProjectGroupId(p, groups)
    const badge = deriveProjectBadge(p, meta)

    return {
      id: p.id,
      key,
      name: p.name,
      kind: p.kind,
      path: p.path,
      hostId: normalizeHostId(p.hostId),
      hostLabel: formatHostLabel(p.hostId),
      isRemote: isRemoteHost(p.hostId),
      hidden: Boolean(p.hidden),
      groupId,
      pinned: Boolean(meta.pinned),
      archived: Boolean(meta.archived),
      note: meta.note || '',
      badge,
      git: gitInfo,
      activity,
      workspaces: wsList
    }
  })

  // Sort projects: pinned first, running agents next, then visible before hidden, then alphabetical
  enrichedProjects.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    if (a.activity.hasRunningAgent !== b.activity.hasRunningAgent) {
      return a.activity.hasRunningAgent ? -1 : 1
    }
    if (a.hidden !== b.hidden) return a.hidden ? 1 : -1
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
  })

  const nonArchived = enrichedProjects.filter((p) => !p.archived)
  const visibleCount = enrichedProjects.filter((p) => !p.hidden).length
  const hiddenCount = enrichedProjects.length - visibleCount
  const runningAgentCount = enrichedProjects.reduce(
    (sum, p) => sum + p.activity.workingCount + p.activity.permissionCount,
    0
  )
  const activeProjectCount = nonArchived.filter((p) => p.activity.isActive).length
  const dirtyProjectCount = nonArchived.filter((p) => p.activity.hasDirtyChanges).length

  const views = [
    {
      ...BUILTIN_VIEWS[0],
      count: nonArchived.length,
      visibleCount: nonArchived.filter((p) => !p.hidden).length
    },
    {
      ...BUILTIN_VIEWS[1],
      count: activeProjectCount,
      visibleCount: nonArchived.filter((p) => p.activity.isActive && !p.hidden).length
    },
    {
      ...BUILTIN_VIEWS[2],
      count: dirtyProjectCount,
      visibleCount: nonArchived.filter((p) => p.activity.hasDirtyChanges && !p.hidden).length
    },
    ...groups.map((g) => {
      const members = enrichedProjects.filter((p) => p.groupId === g.id && !p.archived)
      return {
        id: g.id,
        name: g.name,
        kind: 'group',
        color: g.color,
        collapsed: g.collapsed,
        count: members.length,
        visibleCount: members.filter((p) => !p.hidden).length,
        runningCount: members.reduce(
          (sum, p) => sum + p.activity.workingCount + p.activity.permissionCount,
          0
        )
      }
    })
  ]

  return {
    ts: nowMs,
    activeViewId: config.activeViewId || 'all',
    protectActiveAgents: config.protectActiveAgents !== false,
    palette: COLOR_PALETTE,
    stats: {
      total: enrichedProjects.length,
      nonArchived: nonArchived.length,
      visible: visibleCount,
      hidden: hiddenCount,
      runningAgents: runningAgentCount,
      activeProjects: activeProjectCount,
      dirtyProjects: dirtyProjectCount
    },
    views,
    groups,
    projects: enrichedProjects
  }
}

export default async function activate(orca) {
  const gitCache = createGitProbeCache()
  let lastSnapshot = null
  let refreshTimer = null
  let debounceTimer = null
  let refreshing = false

  async function readSettings() {
    try {
      const raw = (await orca.host.call('settings.get')) || {}
      return {
        configPath: typeof raw.configPath === 'string' && raw.configPath.trim()
          ? raw.configPath.trim()
          : DEFAULT_CONFIG_PATH,
        protectActiveAgents: raw.protectActiveAgents !== false,
        respectArchived: raw.respectArchived !== false,
        activeWindowHours: Number(raw.activeWindowHours) > 0 ? Number(raw.activeWindowHours) : 24,
        idleDays: Number(raw.idleDays) > 0 ? Number(raw.idleDays) : 3
      }
    } catch {
      return {
        configPath: DEFAULT_CONFIG_PATH,
        protectActiveAgents: true,
        respectArchived: true,
        activeWindowHours: 24,
        idleDays: 3
      }
    }
  }

  async function updateStatusBar(snap) {
    if (!snap) return
    const activeView = snap.views.find((v) => v.id === snap.activeViewId) || snap.views[0]
    const label = activeView ? activeView.name : '全部'
    const runBadge = snap.stats.runningAgents > 0 ? ` · ⚡${snap.stats.runningAgents}` : ''
    const text = `视图: ${label} (${snap.stats.visible}/${snap.stats.nonArchived})${runBadge}`
    const tone = snap.stats.runningAgents > 0
      ? 'positive'
      : snap.activeViewId !== 'all'
        ? 'accent'
        : 'neutral'
    const tooltip = [
      `当前左侧栏场景: ${label}`,
      `已显示 ${snap.stats.visible} 个 / 共 ${snap.stats.nonArchived} 个项目（隐藏 ${snap.stats.hidden}）`,
      snap.stats.runningAgents > 0 ? `运行中 Agent: ${snap.stats.runningAgents}` : '当前无运行中 Agent',
      '点击循环切换场景（⌘⌥V）· 仅切换视图，不中断后台会话'
    ].join('\n')

    try {
      await orca.host.call('statusBar.update', {
        id: 'focus-view',
        icon: snap.activeViewId === 'active' ? 'zap' : 'folder',
        text,
        tone,
        tooltip
      })
    } catch {
      // Status bar unavailable in headless serve
    }
  }

  async function collectSnapshot({ forceGit = false } = {}) {
    const settings = await readSettings()
    const { config } = loadViewsConfig(settings.configPath)

    const [projRes, wsRes, ctxRes] = await Promise.all([
      orca.host.call('project.list').catch(() => ({ projects: [] })),
      orca.host.call('workspace.list', { includeStatus: true }).catch(() => ({ workspaces: [] })),
      orca.host.call('workspace.readContext').catch(() => null)
    ])

    const projects = normalizeListResult(projRes, 'projects')
    const workspaces = normalizeListResult(wsRes, 'workspaces')
    const gitMap = await gitCache.probeProjects(projects, { force: forceGit })

    const snap = buildViewSnapshot({
      projects,
      workspaces,
      activeContext: ctxRes,
      gitByProjectKey: gitMap,
      config,
      settings
    })
    lastSnapshot = snap
    await updateStatusBar(snap)
    return { snap, projects, workspaces, gitMap, config, settings }
  }

  async function refreshAndBroadcast({ forceGit = false } = {}) {
    if (refreshing && !forceGit) return lastSnapshot
    refreshing = true
    try {
      const { snap } = await collectSnapshot({ forceGit })
      try {
        orca.panels.post('views:snapshot', snap)
      } catch {
        // No open panel
      }
      return snap
    } finally {
      refreshing = false
    }
  }

  async function applyVisibilityChanges(changes) {
    let applied = 0
    const errors = []
    // Run in small parallel batches of 4 to stay responsive without flooding IPC
    for (let i = 0; i < changes.length; i += 4) {
      const batch = changes.slice(i, i + 4)
      await Promise.all(
        batch.map(async (c) => {
          try {
            await orca.host.call('project.setHidden', {
              projectId: c.projectId,
              hostId: c.hostId,
              hidden: c.hidden
            })
            applied += 1
          } catch (err) {
            errors.push(`${c.name}: ${String(err?.message || err)}`)
          }
        })
      )
    }
    return { applied, errors }
  }

  async function applyFocusView(viewId, { notify = false } = {}) {
    const { projects, workspaces, gitMap, config, settings } = await collectSnapshot({ forceGit: false })
    const wsByProject = buildWorkspaceIndex(projects, workspaces)
    const protect = config.protectActiveAgents !== false && settings.protectActiveAgents !== false
    const plan = computeSidebarVisibilityPlan({
      projects,
      workspacesByProjectKey: wsByProject,
      gitByProjectKey: gitMap,
      config,
      viewId,
      protectActiveAgents: protect,
      respectArchived: settings.respectArchived,
      activeWindowHours: settings.activeWindowHours
    })

    const nextConfig = { ...config, activeViewId: plan.viewId }
    saveViewsConfig(nextConfig, settings.configPath)

    const { applied, errors } = await applyVisibilityChanges(plan.changes)
    const fresh = await refreshAndBroadcast({ forceGit: false })

    if (notify) {
      const targetView = fresh.views.find((v) => v.id === plan.viewId)
      const label = targetView?.name || plan.viewId
      const protectMsg = plan.protectedCount > 0 ? `（已保护 ${plan.protectedCount} 个运行中项目）` : ''
      try {
        await orca.host.call('notifications.show', {
          title: `左侧栏已切至「${label}」`,
          body: `显示 ${fresh.stats.visible} 个项目，变更 ${applied} 项${protectMsg}`
        })
      } catch {
        // Ignore notification failures
      }
    }

    return {
      ok: errors.length === 0,
      viewId: plan.viewId,
      applied,
      protectedCount: plan.protectedCount,
      errors,
      snapshot: fresh
    }
  }

  async function cycleFocusView() {
    const settings = await readSettings()
    const { config } = loadViewsConfig(settings.configPath)
    const order = ['all', 'active', ...config.groups.map((g) => g.id)]
    const idx = order.indexOf(config.activeViewId || 'all')
    const nextId = order[(idx + 1) % order.length]
    return applyFocusView(nextId, { notify: true })
  }

  async function runAutoTidy({ idleDays: overrideDays, notify = false } = {}) {
    const { projects, workspaces, gitMap, config, settings } = await collectSnapshot({ forceGit: false })
    const wsByProject = buildWorkspaceIndex(projects, workspaces)
    const days = Number(overrideDays) > 0 ? Number(overrideDays) : settings.idleDays
    const plan = computeAutoTidyPlan({
      projects,
      workspacesByProjectKey: wsByProject,
      gitByProjectKey: gitMap,
      config,
      idleDays: days
    })
    const { applied, errors } = await applyVisibilityChanges(plan.changes)
    const fresh = await refreshAndBroadcast({ forceGit: false })

    if (notify) {
      try {
        await orca.host.call('notifications.show', {
          title: '左侧栏闲置整理完成',
          body: applied > 0
            ? `已收起 ${applied} 个超过 ${days} 天未活跃且无改动的项目`
            : `没有需要收起的闲置项目（阈值 ${days} 天）`
        })
      } catch {
        // Ignore
      }
    }

    return { ok: errors.length === 0, applied, errors, idleDays: days, snapshot: fresh }
  }

  // --- Panel RPC Handlers ---
  orca.panels.handle('views.getSnapshot', async (input) => {
    const snap = await refreshAndBroadcast({ forceGit: Boolean(input?.forceGit) })
    return { ok: true, snapshot: snap }
  })

  orca.panels.handle('views.applyView', async (input) => {
    const viewId = String(input?.viewId || 'all').trim()
    return applyFocusView(viewId, { notify: false })
  })

  orca.panels.handle('views.toggleProjectHidden', async (input) => {
    try {
      await orca.host.call('project.setHidden', {
        projectId: String(input?.projectId || ''),
        hostId: input?.hostId ? String(input.hostId) : undefined,
        hidden: Boolean(input?.hidden)
      })
      const snap = await refreshAndBroadcast({ forceGit: false })
      return { ok: true, snapshot: snap }
    } catch (err) {
      return { ok: false, error: String(err?.message || err) }
    }
  })

  orca.panels.handle('views.openWorkspace', async (input) => {
    try {
      await orca.host.call('workspace.open', { workspaceId: String(input?.workspaceId || '') })
      return { ok: true }
    } catch (err) {
      return { ok: false, error: String(err?.message || err) }
    }
  })

  orca.panels.handle('views.renameWorkspace', async (input) => {
    const workspaceId = String(input?.workspaceId || '').trim()
    const name = String(input?.name || '').trim()
    if (!workspaceId || !name) return { ok: false, error: '工作树名称不能为空' }
    try {
      await orca.host.call('workspace.rename', { workspaceId, name })
      const snap = await refreshAndBroadcast({ forceGit: false })
      return { ok: true, snapshot: snap }
    } catch (err) {
      return { ok: false, error: String(err?.message || err) }
    }
  })

  orca.panels.handle('views.setWorktreeUnread', async (input) => {
    const workspaceId = String(input?.workspaceId || '').trim()
    if (!workspaceId) return { ok: false, error: '缺少 workspaceId' }
    const flag = input?.unread ? '--unread' : '--read'
    try {
      await execFileAsync('orca', ['worktree', 'set', '--worktree', `identity:${workspaceId}`, flag, '--json'], {
        timeout: 5000
      })
      const snap = await refreshAndBroadcast({ forceGit: false })
      return { ok: true, snapshot: snap }
    } catch (err) {
      return { ok: false, error: String(err?.message || err) }
    }
  })

  orca.panels.handle('views.setProtectActive', async (input) => {
    const settings = await readSettings()
    const { config } = loadViewsConfig(settings.configPath)
    saveViewsConfig({ ...config, protectActiveAgents: Boolean(input?.enabled) }, settings.configPath)
    const snap = await refreshAndBroadcast({ forceGit: false })
    return { ok: true, snapshot: snap }
  })

  orca.panels.handle('views.saveGroup', async (input) => {
    try {
      const settings = await readSettings()
      const { config } = loadViewsConfig(settings.configPath)
      const { config: next, groupId } = upsertGroup(config, input)
      saveViewsConfig(next, settings.configPath)
      const snap = await refreshAndBroadcast({ forceGit: false })
      return { ok: true, groupId, snapshot: snap }
    } catch (err) {
      return { ok: false, error: String(err?.message || err) }
    }
  })

  orca.panels.handle('views.deleteGroup', async (input) => {
    const settings = await readSettings()
    const { config } = loadViewsConfig(settings.configPath)
    const next = deleteGroup(config, String(input?.groupId || ''))
    saveViewsConfig(next, settings.configPath)
    const snap = await refreshAndBroadcast({ forceGit: false })
    return { ok: true, snapshot: snap }
  })

  orca.panels.handle('views.assignProjectGroup', async (input) => {
    const settings = await readSettings()
    const { config } = loadViewsConfig(settings.configPath)
    const next = assignProjectToGroup(config, input?.projectKey, input?.groupId)
    saveViewsConfig(next, settings.configPath)
    const snap = await refreshAndBroadcast({ forceGit: false })
    return { ok: true, snapshot: snap }
  })

  orca.panels.handle('views.toggleGroupCollapse', async (input) => {
    const settings = await readSettings()
    const { config } = loadViewsConfig(settings.configPath)
    const next = setGroupCollapsed(config, input?.groupId, Boolean(input?.collapsed))
    saveViewsConfig(next, settings.configPath)
    const snap = await refreshAndBroadcast({ forceGit: false })
    return { ok: true, snapshot: snap }
  })

  orca.panels.handle('views.updateProjectMeta', async (input) => {
    const settings = await readSettings()
    const { config } = loadViewsConfig(settings.configPath)
    const next = updateProjectMeta(config, input?.projectKey, input?.patch || {})
    saveViewsConfig(next, settings.configPath)
    // If user archived a project, also hide it immediately in native sidebar
    if (input?.patch?.archived === true && input?.projectId) {
      await orca.host.call('project.setHidden', {
        projectId: String(input.projectId),
        hostId: input.hostId ? String(input.hostId) : undefined,
        hidden: true
      }).catch(() => {})
    }
    const snap = await refreshAndBroadcast({ forceGit: false })
    return { ok: true, snapshot: snap }
  })

  orca.panels.handle('views.autoTidy', async (input) => {
    return runAutoTidy({ idleDays: input?.idleDays, notify: false })
  })

  // --- Commands ---
  orca.commands.register('views.cycleFocus', () => cycleFocusView())
  orca.commands.register('views.showActiveOnly', () => applyFocusView('active', { notify: true }))
  orca.commands.register('views.showAll', () => applyFocusView('all', { notify: true }))
  orca.commands.register('views.autoTidy', () => runAutoTidy({ notify: true }))
  orca.commands.register('views.refresh', () => refreshAndBroadcast({ forceGit: true }))

  // --- Host Events (debounced live sync) ---
  const scheduleEventRefresh = () => {
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      refreshAndBroadcast({ forceGit: false }).catch(() => {})
    }, DEBOUNCE_EVENT_MS)
  }

  if (orca.events && typeof orca.events.on === 'function') {
    orca.events.on('workspace.changed', scheduleEventRefresh)
    orca.events.on('workspace.created', scheduleEventRefresh)
    orca.events.on('workspace.removed', scheduleEventRefresh)
  }

  // Initial warm-up + periodic background status bar sync
  refreshAndBroadcast({ forceGit: false }).catch(() => {})
  refreshTimer = setInterval(() => {
    refreshAndBroadcast({ forceGit: false }).catch(() => {})
  }, REFRESH_INTERVAL_MS)

  return {
    async deactivate() {
      if (refreshTimer) {
        clearInterval(refreshTimer)
        refreshTimer = null
      }
      if (debounceTimer) {
        clearTimeout(debounceTimer)
        debounceTimer = null
      }
      gitCache.clear()
    }
  }
}

export { activate }
