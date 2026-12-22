export interface WorkspaceStatus {
  state: 'working' | 'permission' | 'done' | 'active' | 'inactive'
  unread: boolean
  terminalCount: number
  lastActivityAt: number | null
}

export interface WorkspaceRow {
  id: string
  kind: 'worktree' | 'folder'
  name: string
  branch: string | null
  path: string
  hostId: string
  isActive: boolean
  status: WorkspaceStatus
}

export interface GitInfo {
  branch: string | null
  ahead: number
  behind: number
  dirtyCount: number
  clean: boolean
}

export interface ProjectActivity {
  workingCount: number
  permissionCount: number
  unreadCount: number
  terminalCount: number
  lastActivityAt: number | null
  hasRunningAgent: boolean
  isRecentlyActive: boolean
  dirtyCount: number
  hasDirtyChanges: boolean
  isActive: boolean
}

export interface ProjectRow {
  id: string
  key: string
  name: string
  kind: 'git' | 'folder'
  path: string
  hostId: string
  hostLabel: string
  isRemote: boolean
  hidden: boolean
  groupId: string | null
  pinned: boolean
  archived: boolean
  note: string
  badge: { color: string; label: string }
  git: GitInfo | null
  activity: ProjectActivity
  workspaces: WorkspaceRow[]
}

export interface GroupDef {
  id: string
  name: string
  color: string
  collapsed: boolean
  projectKeys: string[]
  matchNames: string[]
}

export interface ViewItem {
  id: string
  name: string
  kind: 'builtin' | 'group'
  color: string
  icon?: string
  collapsed?: boolean
  count: number
  visibleCount: number
  runningCount?: number
}

export interface ViewSnapshot {
  ts: number
  activeViewId: string
  protectActiveAgents: boolean
  palette: string[]
  stats: {
    total: number
    nonArchived: number
    visible: number
    hidden: number
    runningAgents: number
    activeProjects: number
    dirtyProjects: number
  }
  views: ViewItem[]
  groups: GroupDef[]
  projects: ProjectRow[]
}

export interface AutomationRow {
  id: string
  name: string
  agent: string
  prompt: string
  projectId: string | null
  projectName: string | null
  schedule: string | null
  enabled: boolean
  nextRunAt: number | null
  lastRunAt: number | null
}

export interface SessionRow {
  sessionId: string
  agent: string
  title: string
  workspaceId: string | null
  hostId: string
  branch: string | null
  updatedAt: number
  messageCount: number
  totalTokens: number
  running: boolean
}

export interface TerminalRow {
  id: string
  title?: string
}

declare global {
  interface Window {
    orca?: {
      plugin?: {
        request: <T = any>(method: string, params?: Record<string, unknown>) => Promise<T>
        on?: (event: string, cb: (payload: any) => void) => (() => void) | void
      }
    }
  }
}

export async function rpc<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  if (!window.orca?.plugin?.request) {
    throw new Error('Orca plugin bridge unavailable')
  }
  return window.orca.plugin.request<T>(method, params)
}

export function formatRelTime(ts: number | null | undefined): string {
  if (!ts) return ''
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60_000))
  if (diffMin < 1) return '刚刚'
  if (diffMin < 60) return `${diffMin}分`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr}时`
  return `${Math.floor(diffHr / 24)}天`
}

export function formatFutureTime(ts: number | null | undefined): string {
  if (!ts) return '未排程'
  const diffMin = Math.round((ts - Date.now()) / 60_000)
  if (diffMin <= 0) return '即将执行'
  if (diffMin < 60) return `${diffMin}分钟后`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr}小时后`
  return `${Math.floor(diffHr / 24)}天后`
}

export function formatTokens(n: number | null | undefined): string {
  if (!n || n <= 0) return ''
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`
  return String(n)
}
