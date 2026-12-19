import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DEFAULT_CONFIG_PATH = '~/.conductor/workspace-views.json'

export const COLOR_PALETTE = [
  '#C6613F', // terracotta (brand accent)
  '#2B6E47', // forest
  '#7C5AA6', // plum
  '#A95D14', // ochre
  '#2E7D87', // mineral teal
  '#B9382C', // brick rose
  '#3B6FB6', // editorial steel
  '#5E7A40', // olive moss
  '#B06A3B', // sienna
  '#6E6D68'  // warm stone
]

export const BUILTIN_VIEWS = [
  { id: 'all', name: '全部', kind: 'builtin', color: '#87867F', icon: 'layers' },
  { id: 'active', name: '活跃', kind: 'builtin', color: '#2B6E47', icon: 'zap' },
  { id: 'dirty', name: '有改动', kind: 'builtin', color: '#A95D14', icon: 'git' }
]

export function expandHomePath(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return ''
  if (rawPath === '~') return os.homedir()
  if (rawPath.startsWith('~/')) return path.join(os.homedir(), rawPath.slice(2))
  return rawPath
}

export function normalizeHostId(hostId) {
  const s = String(hostId || '').trim()
  return s || 'local'
}

export function isRemoteHost(hostId) {
  const h = normalizeHostId(hostId)
  return h !== 'local'
}

export function formatHostLabel(hostId) {
  const h = normalizeHostId(hostId)
  if (h === 'local') return '本机'
  return h.replace(/^(ssh|runtime):/i, '')
}

/**
 * Stable identifier for a project across Orca restarts and hosts.
 * Combines normalized hostId + normalized path so twin paths on different hosts never collide.
 */
export function buildProjectKey(project) {
  const host = normalizeHostId(project?.hostId)
  const rawPath = String(project?.path || '').trim()
  const cleanPath = rawPath.replace(/\/+$/, '') || rawPath
  if (cleanPath) return `${host}::${cleanPath}`
  const name = String(project?.name || project?.displayName || project?.id || 'unknown').trim()
  return `${host}::name:${name}`
}

function hashString(str) {
  let h = 2166136261
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

/**
 * Deterministic color + 2-3 char monogram so repos with identical GitHub avatars
 * or `?` folder icons remain visually distinct at a glance.
 */
export function deriveProjectBadge(project, meta = null) {
  const customColor = typeof meta?.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(meta.color)
    ? meta.color
    : null
  const customBadge = typeof meta?.badge === 'string' && meta.badge.trim()
    ? meta.badge.trim().slice(0, 3).toUpperCase()
    : null

  const name = String(project?.name || project?.displayName || '').trim()
  const host = normalizeHostId(project?.hostId)
  const key = buildProjectKey(project)
  const color = customColor || COLOR_PALETTE[hashString(key) % COLOR_PALETTE.length]

  if (customBadge) {
    return { color, label: customBadge }
  }

  // Home folder projects (`~`) on local or remote hosts get host-aware monograms instead of `?`
  if (!name || name === '~' || name === os.homedir()) {
    if (host === 'local') return { color, label: 'LOC' }
    const hostClean = formatHostLabel(host).replace(/[^a-zA-Z0-9]/g, '')
    return { color, label: (hostClean.slice(0, 2) || 'RM').toUpperCase() }
  }

  // Split camelCase / kebab-case / snake_case / spaces
  const parts = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^a-zA-Z0-9\u4e00-\u9fff]+/)
    .filter(Boolean)

  if (parts.length >= 2) {
    const first = parts[0][0] || ''
    const second = parts[1][0] || ''
    return { color, label: `${first}${second}`.toUpperCase() }
  }

  const single = parts[0] || name
  return { color, label: single.slice(0, 2).toUpperCase() }
}

export function createEmptyConfig() {
  return {
    version: 1,
    activeViewId: 'all',
    protectActiveAgents: true,
    groups: [],
    projectMeta: {}
  }
}

export function sanitizeGroup(raw, idx = 0) {
  if (!raw || typeof raw !== 'object') return null
  const name = String(raw.name || '').trim()
  if (!name) return null
  const idRaw = String(raw.id || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-')
  const id = idRaw && !BUILTIN_VIEWS.some((v) => v.id === idRaw) ? idRaw : `group-${idx + 1}`
  const color = typeof raw.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(raw.color)
    ? raw.color
    : COLOR_PALETTE[idx % COLOR_PALETTE.length]
  const projectKeys = Array.isArray(raw.projectKeys)
    ? [...new Set(raw.projectKeys.map((k) => String(k || '').trim()).filter(Boolean))]
    : []
  const matchNames = Array.isArray(raw.matchNames)
    ? [...new Set(raw.matchNames.map((k) => String(k || '').trim().toLowerCase()).filter(Boolean))]
    : []
  return {
    id,
    name: name.slice(0, 48),
    color,
    collapsed: Boolean(raw.collapsed),
    projectKeys,
    matchNames
  }
}

export function normalizeConfig(raw) {
  const base = createEmptyConfig()
  if (!raw || typeof raw !== 'object') return base
  const seenIds = new Set(BUILTIN_VIEWS.map((v) => v.id))
  const groups = []
  if (Array.isArray(raw.groups)) {
    for (let i = 0; i < raw.groups.length; i += 1) {
      const g = sanitizeGroup(raw.groups[i], i)
      if (!g || seenIds.has(g.id)) continue
      seenIds.add(g.id)
      groups.push(g)
    }
  }
  const projectMeta = {}
  if (raw.projectMeta && typeof raw.projectMeta === 'object') {
    for (const [k, v] of Object.entries(raw.projectMeta)) {
      if (!k || !v || typeof v !== 'object') continue
      const entry = {}
      if (typeof v.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(v.color)) entry.color = v.color
      if (typeof v.badge === 'string' && v.badge.trim()) entry.badge = v.badge.trim().slice(0, 3).toUpperCase()
      if (typeof v.pinned === 'boolean') entry.pinned = v.pinned
      if (typeof v.archived === 'boolean') entry.archived = v.archived
      if (typeof v.note === 'string' && v.note.trim()) entry.note = v.note.trim().slice(0, 120)
      if (Object.keys(entry).length > 0) projectMeta[k] = entry
    }
  }
  const activeCandidate = String(raw.activeViewId || 'all').trim()
  const activeViewId = seenIds.has(activeCandidate) ? activeCandidate : 'all'
  return {
    version: 1,
    activeViewId,
    protectActiveAgents: raw.protectActiveAgents !== false,
    groups,
    projectMeta
  }
}

export function loadViewsConfig(configPath = DEFAULT_CONFIG_PATH) {
  const resolved = expandHomePath(configPath || DEFAULT_CONFIG_PATH)
  try {
    if (!fs.existsSync(resolved)) {
      return { config: createEmptyConfig(), path: resolved, existed: false }
    }
    const raw = JSON.parse(fs.readFileSync(resolved, 'utf8'))
    return { config: normalizeConfig(raw), path: resolved, existed: true }
  } catch {
    return { config: createEmptyConfig(), path: resolved, existed: false }
  }
}

export function saveViewsConfig(config, configPath = DEFAULT_CONFIG_PATH) {
  const resolved = expandHomePath(configPath || DEFAULT_CONFIG_PATH)
  const normalized = normalizeConfig(config)
  const dir = path.dirname(resolved)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmpPath = `${resolved}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmpPath, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600 })
  fs.renameSync(tmpPath, resolved)
  try {
    fs.chmodSync(resolved, 0o600)
  } catch {
    // Ignore on platforms where chmod is unsupported
  }
  return { config: normalized, path: resolved }
}

/**
 * Determine which custom group (if any) a project belongs to.
 * Matches explicit projectKeys first, then optional case-insensitive matchNames.
 */
export function resolveProjectGroupId(project, groups) {
  if (!Array.isArray(groups) || groups.length === 0) return null
  const key = buildProjectKey(project)
  const nameLower = String(project?.name || project?.displayName || '').trim().toLowerCase()
  const host = normalizeHostId(project?.hostId)

  for (const g of groups) {
    if (Array.isArray(g.projectKeys) && g.projectKeys.includes(key)) {
      return g.id
    }
  }
  if (nameLower) {
    for (const g of groups) {
      if (!Array.isArray(g.matchNames)) continue
      for (const pat of g.matchNames) {
        if (pat === nameLower) return g.id
        if (pat === `${host}:${nameLower}`) return g.id
      }
    }
  }
  return null
}

export function summarizeProjectActivity(project, workspaces, gitInfo, nowMs = Date.now(), activeWindowHours = 24) {
  const wsList = Array.isArray(workspaces) ? workspaces : []
  let workingCount = 0
  let permissionCount = 0
  let unreadCount = 0
  let terminalCount = 0
  let lastActivityAt = null

  for (const ws of wsList) {
    const st = ws?.status
    if (!st) continue
    if (st.state === 'working') workingCount += 1
    if (st.state === 'permission') permissionCount += 1
    if (st.unread) unreadCount += 1
    if (typeof st.terminalCount === 'number') terminalCount += st.terminalCount
    if (typeof st.lastActivityAt === 'number' && Number.isFinite(st.lastActivityAt)) {
      if (lastActivityAt === null || st.lastActivityAt > lastActivityAt) {
        lastActivityAt = st.lastActivityAt
      }
    }
  }

  const windowMs = Math.max(1, Number(activeWindowHours) || 24) * 3600 * 1000
  const hasRunningAgent = workingCount > 0 || permissionCount > 0
  const isRecentlyActive = lastActivityAt !== null && (nowMs - lastActivityAt) <= windowMs
  const dirtyCount = typeof gitInfo?.dirtyCount === 'number' ? gitInfo.dirtyCount : 0
  const hasDirtyChanges = dirtyCount > 0

  return {
    workingCount,
    permissionCount,
    unreadCount,
    terminalCount,
    lastActivityAt,
    hasRunningAgent,
    isRecentlyActive,
    dirtyCount,
    hasDirtyChanges,
    isActive: hasRunningAgent || unreadCount > 0 || isRecentlyActive
  }
}

/**
 * Pure diff engine computing the minimal set of `project.setHidden` operations
 * needed to switch Orca's native left sidebar into `viewId`.
 */
export function computeSidebarVisibilityPlan({
  projects = [],
  workspacesByProjectKey = new Map(),
  gitByProjectKey = new Map(),
  config = createEmptyConfig(),
  viewId = 'all',
  protectActiveAgents = true,
  respectArchived = true,
  activeWindowHours = 24,
  nowMs = Date.now()
}) {
  const groups = Array.isArray(config?.groups) ? config.groups : []
  const metaMap = config?.projectMeta || {}
  const targetGroup = groups.find((g) => g.id === viewId) || null
  const isBuiltin = BUILTIN_VIEWS.some((v) => v.id === viewId)
  const effectiveViewId = (isBuiltin || targetGroup) ? viewId : 'all'

  const changes = []
  let visibleCount = 0
  let hiddenCount = 0
  let protectedCount = 0

  for (const project of projects) {
    const key = buildProjectKey(project)
    const meta = metaMap[key] || {}
    const currentHidden = Boolean(project.hidden)
    const wsList = workspacesByProjectKey.get(key) || []
    const gitInfo = gitByProjectKey.get(key) || null
    const activity = summarizeProjectActivity(project, wsList, gitInfo, nowMs, activeWindowHours)
    const groupId = resolveProjectGroupId(project, groups)

    let desiredHidden = false
    let reason = 'view-match'

    if (meta.archived && respectArchived) {
      desiredHidden = true
      reason = 'archived'
    } else if (meta.pinned) {
      desiredHidden = false
      reason = 'pinned'
    } else if (effectiveViewId === 'all') {
      desiredHidden = false
      reason = 'all'
    } else if (effectiveViewId === 'active') {
      desiredHidden = !activity.isActive
      reason = activity.isActive ? 'active' : 'inactive'
    } else if (effectiveViewId === 'dirty') {
      desiredHidden = !activity.hasDirtyChanges
      reason = activity.hasDirtyChanges ? 'dirty' : 'clean'
    } else if (targetGroup) {
      desiredHidden = groupId !== targetGroup.id
      reason = desiredHidden ? 'outside-group' : 'in-group'
    }

    if (desiredHidden && protectActiveAgents && activity.hasRunningAgent) {
      desiredHidden = false
      reason = 'protected-active-agent'
      protectedCount += 1
    }

    if (desiredHidden) hiddenCount += 1
    else visibleCount += 1

    if (desiredHidden !== currentHidden) {
      changes.push({
        projectId: project.id,
        hostId: normalizeHostId(project.hostId),
        projectKey: key,
        name: project.name,
        hidden: desiredHidden,
        reason
      })
    }
  }

  return {
    viewId: effectiveViewId,
    changes,
    visibleCount,
    hiddenCount,
    protectedCount
  }
}

/**
 * Compute projects to hide during one-click "Auto-Tidy Idle Projects".
 * Never hides pinned projects, active-agent projects, dirty projects, or projects active within idleDays.
 */
export function computeAutoTidyPlan({
  projects = [],
  workspacesByProjectKey = new Map(),
  gitByProjectKey = new Map(),
  config = createEmptyConfig(),
  idleDays = 3,
  nowMs = Date.now()
}) {
  const metaMap = config?.projectMeta || {}
  const idleMs = Math.max(1, Number(idleDays) || 3) * 24 * 3600 * 1000
  const changes = []

  for (const project of projects) {
    if (project.hidden) continue
    const key = buildProjectKey(project)
    const meta = metaMap[key] || {}
    if (meta.pinned) continue

    const wsList = workspacesByProjectKey.get(key) || []
    const gitInfo = gitByProjectKey.get(key) || null
    const activity = summarizeProjectActivity(project, wsList, gitInfo, nowMs, 24)
    if (activity.hasRunningAgent || activity.unreadCount > 0 || activity.hasDirtyChanges) continue

    const isIdle = activity.lastActivityAt === null || (nowMs - activity.lastActivityAt) >= idleMs
    if (isIdle) {
      changes.push({
        projectId: project.id,
        hostId: normalizeHostId(project.hostId),
        projectKey: key,
        name: project.name,
        hidden: true,
        reason: 'idle'
      })
    }
  }

  return { changes }
}

export function upsertGroup(config, input) {
  const next = normalizeConfig(config)
  const name = String(input?.name || '').trim()
  if (!name) throw new Error('分组名称不能为空')

  const requestedId = String(input?.id || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-')
  const color = typeof input?.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(input.color)
    ? input.color
    : COLOR_PALETTE[next.groups.length % COLOR_PALETTE.length]
  const projectKeys = Array.isArray(input?.projectKeys)
    ? [...new Set(input.projectKeys.map((k) => String(k || '').trim()).filter(Boolean))]
    : null

  const existingIdx = requestedId ? next.groups.findIndex((g) => g.id === requestedId) : -1
  let targetId = requestedId

  if (existingIdx >= 0) {
    const existing = next.groups[existingIdx]
    const updatedKeys = projectKeys !== null ? projectKeys : existing.projectKeys
    next.groups[existingIdx] = {
      ...existing,
      name: name.slice(0, 48),
      color,
      projectKeys: updatedKeys
    }
    targetId = existing.id
  } else {
    const slugBase = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'group'
    let candidate = requestedId || slugBase
    const taken = new Set([...BUILTIN_VIEWS.map((v) => v.id), ...next.groups.map((g) => g.id)])
    let suffix = 2
    while (taken.has(candidate)) {
      candidate = `${slugBase}-${suffix}`
      suffix += 1
    }
    targetId = candidate
    next.groups.push({
      id: targetId,
      name: name.slice(0, 48),
      color,
      collapsed: false,
      projectKeys: projectKeys || [],
      matchNames: []
    })
  }

  // Ensure a project belongs to at most one custom group when projectKeys were explicitly passed
  if (projectKeys !== null) {
    const assigned = new Set(projectKeys)
    for (const g of next.groups) {
      if (g.id === targetId) continue
      g.projectKeys = g.projectKeys.filter((k) => !assigned.has(k))
    }
  }

  return { config: next, groupId: targetId }
}

export function deleteGroup(config, groupId) {
  const next = normalizeConfig(config)
  next.groups = next.groups.filter((g) => g.id !== groupId)
  if (next.activeViewId === groupId) next.activeViewId = 'all'
  return next
}

export function assignProjectToGroup(config, projectKey, groupId) {
  const next = normalizeConfig(config)
  const key = String(projectKey || '').trim()
  if (!key) return next
  for (const g of next.groups) {
    g.projectKeys = g.projectKeys.filter((k) => k !== key)
  }
  if (groupId && groupId !== '__ungrouped__') {
    const target = next.groups.find((g) => g.id === groupId)
    if (target && !target.projectKeys.includes(key)) {
      target.projectKeys.push(key)
    }
  }
  return next
}

export function setGroupCollapsed(config, groupId, collapsed) {
  const next = normalizeConfig(config)
  const target = next.groups.find((g) => g.id === groupId)
  if (target) target.collapsed = Boolean(collapsed)
  return next
}

export function updateProjectMeta(config, projectKey, patch) {
  const next = normalizeConfig(config)
  const key = String(projectKey || '').trim()
  if (!key || !patch || typeof patch !== 'object') return next
  const cur = { ...(next.projectMeta[key] || {}) }
  if ('pinned' in patch) cur.pinned = Boolean(patch.pinned)
  if ('archived' in patch) cur.archived = Boolean(patch.archived)
  if ('color' in patch) {
    if (patch.color && /^#[0-9a-fA-F]{6}$/.test(patch.color)) cur.color = patch.color
    else delete cur.color
  }
  if ('badge' in patch) {
    const b = String(patch.badge || '').trim().slice(0, 3).toUpperCase()
    if (b) cur.badge = b
    else delete cur.badge
  }
  if ('note' in patch) {
    const n = String(patch.note || '').trim().slice(0, 120)
    if (n) cur.note = n
    else delete cur.note
  }
  // Remove false flags to keep JSON tidy
  if (cur.pinned === false) delete cur.pinned
  if (cur.archived === false) delete cur.archived

  if (Object.keys(cur).length === 0) {
    delete next.projectMeta[key]
  } else {
    next.projectMeta[key] = cur
  }
  return next
}
