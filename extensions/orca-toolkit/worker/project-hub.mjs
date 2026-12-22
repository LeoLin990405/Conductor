import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import {
  DEFAULT_VAULT_ROOT,
  ORCA_BIN,
  buildHandoffPack,
  listRecentSessions,
  redactTextsViaMemfw,
  resolveMemfwBinaries
} from './memory-service.mjs'

const execFileAsync = promisify(execFile)

export const PROJECT_HUB_STORE_PATH = path.join(os.homedir(), '.conductor', 'project-hub.json')
export const DEFAULT_ORCA_PROJECTS_DIR = path.join(os.homedir(), 'Orca-Projects')
export const DEFAULT_BRIEFS_DIR = path.join(os.homedir(), '.conductor', 'project-briefs')
export const DEFAULT_CODEX_STATE_DB = path.join(os.homedir(), '.codex', 'state_5.sqlite')
export const ARCHIVED_PROJECT_ID = '__archived__'
export const DEEPSEEK_BRIDGE_URL = 'http://127.0.0.1:8093/deepseek/v1/chat/completions'
export const STEPFUN_BRIDGE_URL = DEEPSEEK_BRIDGE_URL

export const DEFAULT_PROJECTS = [
  {
    id: 'conductor',
    name: 'Conductor',
    repoPaths: [],
    keywords: ['conductor', 'super-agent', 'dispatch', 'fugunano', 'freehand']
  },
  {
    id: 'orca',
    name: 'Orca 生态',
    repoPaths: [],
    keywords: ['orca', 'mimo', 'qwen-code', 'acp', 'agent-toolkit', 'codexbar-status', 'stepfun']
  },
  {
    id: 'codexbar',
    name: 'CodexBar',
    repoPaths: [],
    keywords: ['codexbar', 'quota', '额度快照']
  },
  {
    id: 'memfw',
    name: 'memfw 记忆框架',
    repoPaths: [path.join(os.homedir(), '.local', 'share', 'memfw')],
    keywords: ['memfw', 'fleet-vault', 'fleet memory', 'handoff', '交接包', 'okf']
  },
  {
    id: 'blurt',
    name: 'Blurt 口喷机',
    repoPaths: [path.join(os.homedir(), '.blurt')],
    keywords: ['blurt', '口喷', 'voice-to-issue']
  },
  {
    id: 'homelab',
    name: 'Homelab 运维',
    repoPaths: [],
    keywords: ['homelab', 'tailscale', 'crossdesk', 'fnos', '软路由', 'fleet-ego']
  }
]

function normalizePath(p) {
  return String(p || '').replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
}

export function loadProjectHubStore(storePath = PROJECT_HUB_STORE_PATH) {
  try {
    if (fs.existsSync(storePath)) {
      const raw = JSON.parse(fs.readFileSync(storePath, 'utf8'))
      const projects = Array.isArray(raw?.projects) && raw.projects.length > 0 ? raw.projects : DEFAULT_PROJECTS
      const overrides = raw?.overrides && typeof raw.overrides === 'object' ? raw.overrides : {}
      return { projects, overrides }
    }
  } catch {
    // fall back to defaults
  }
  return {
    projects: DEFAULT_PROJECTS.map((p) => ({
      ...p,
      repoPaths: [...p.repoPaths],
      keywords: [...p.keywords]
    })),
    overrides: {}
  }
}

export function saveProjectHubStore(store, storePath = PROJECT_HUB_STORE_PATH) {
  fs.mkdirSync(path.dirname(storePath), { recursive: true })
  const tmp = `${storePath}.${process.pid}.tmp`
  fs.writeFileSync(
    tmp,
    JSON.stringify({ updatedAt: Date.now(), projects: store.projects, overrides: store.overrides }, null, 2) + '\n',
    'utf8'
  )
  fs.renameSync(tmp, storePath)
}

/**
 * Merge live Orca registered repos into the project list without duplicating existing projects.
 */
async function fetchOrcaRepos() {
  try {
    const { stdout } = await execFileAsync(ORCA_BIN, ['repo', 'list', '--json'], {
      timeout: 8000,
      maxBuffer: 1024 * 1024
    })
    const parsed = JSON.parse(String(stdout || '{}').trim() || '{}')
    const rows = parsed?.result?.repos || parsed?.result?.projects || []
    return Array.isArray(rows) ? rows : []
  } catch {
    return []
  }
}

export function mergeOrcaReposIntoProjects(projects, orcaRepos) {
  const result = projects.map((p) => ({
    ...p,
    repoPaths: [...(p.repoPaths || [])],
    keywords: [...(p.keywords || [])]
  }))
  for (const r of orcaRepos || []) {
    if (r?.hiddenAt) continue
    const repoPath = String(r?.path || r?.rootPath || '').trim()
    const repoName = String(r?.name || r?.displayName || path.basename(repoPath) || '').trim()
    if (!repoPath || !repoName || repoName === '~' || repoPath === os.homedir()) continue
    const norm = normalizePath(repoPath)
    const existing = result.find(
      (p) =>
        p.repoPaths.some((rp) => norm.startsWith(normalizePath(rp)) || normalizePath(rp).startsWith(norm)) ||
        p.name.toLowerCase() === repoName.toLowerCase()
    )
    if (existing) {
      if (!existing.repoPaths.some((rp) => normalizePath(rp) === norm)) {
        existing.repoPaths.push(repoPath)
      }
    } else {
      const slug = repoName.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-').replace(/^-|-$/g, '') || `repo-${result.length + 1}`
      result.push({
        id: slug,
        name: repoName,
        repoPaths: [repoPath],
        keywords: [repoName.toLowerCase()]
      })
    }
  }
  return result
}

/**
 * 3-tier deterministic attribution:
 * 1. Explicit user override (`overrides[sessionKey]`)
 * 2. Path / Git worktree root match against project `repoPaths`
 * 3. Title / snippet / project-field keyword match (rescues `Unknown location` / `outside-of-project`)
 */
export function classifySession(session, projects, overrides = {}) {
  const key = session.key || `${session.source}:${session.sessionId}`
  if (overrides[key]) {
    if (overrides[key] === ARCHIVED_PROJECT_ID) {
      return { projectId: ARCHIVED_PROJECT_ID, reason: 'archived' }
    }
    const target = projects.find((p) => p.id === overrides[key])
    if (target) return { projectId: target.id, reason: 'manual' }
  }

  const normCwd = normalizePath(session.cwd || '')
  const normProj = normalizePath(session.rawProject || '')

  // Tier 2: Path / worktree match
  if (normCwd || normProj) {
    for (const p of projects) {
      for (const rp of p.repoPaths || []) {
        const nrp = normalizePath(rp)
        if (!nrp) continue
        if (normCwd && (normCwd === nrp || normCwd.startsWith(nrp))) {
          return { projectId: p.id, reason: 'path' }
        }
        const base = path.basename(nrp)
        if (normProj && base && normProj === base && base !== 'default-workspace') {
          return { projectId: p.id, reason: 'path' }
        }
      }
    }
  }

  // Tier 3: Keyword / title / snippet inference
  const haystack = `${session.title || ''} ${session.snippet || ''} ${session.rawProject || ''} ${session.cwd || ''}`.toLowerCase()
  for (const p of projects) {
    for (const kw of p.keywords || []) {
      const cleanKw = String(kw || '').trim().toLowerCase()
      if (cleanKw && haystack.includes(cleanKw)) {
        return { projectId: p.id, reason: 'keyword' }
      }
    }
  }

  return { projectId: 'unassigned', reason: 'none' }
}

/**
 * Fetch cross-agent Orca indexed hits for a project's primary name (mandatorily redacted via memfw).
 */
async function fetchRedactedOrcaHitsForProjects(projects) {
  const collected = []
  const queries = projects.slice(0, 6).map((p) => ({
    projectId: p.id,
    q: p.keywords?.[0] || p.name
  }))

  const settled = await Promise.allSettled(
    queries.map(async ({ q }) => {
      const { stdout } = await execFileAsync(
        ORCA_BIN,
        ['search', q, '--limit', '6', '--json'],
        { timeout: 8000, maxBuffer: 2 * 1024 * 1024 }
      )
      const parsed = JSON.parse(String(stdout || '{}').trim() || '{}')
      return parsed?.result?.hits || []
    })
  )

  const seen = new Set()
  const rawRows = []
  for (const r of settled) {
    if (r.status !== 'fulfilled') continue
    for (const h of r.value) {
      const sid = String(h?.sessionId || '').trim()
      if (!sid || seen.has(sid)) continue
      seen.add(sid)
      const ev = h.evidence || {}
      const rawSnippet =
        ev.snippet ||
        ev.text ||
        ev.excerpt ||
        (Array.isArray(ev.matches) ? ev.matches.map((m) => m.snippet || m.text || '').join(' … ') : '') ||
        ''
      rawRows.push({
        sessionId: sid,
        agent: h.agent || 'orca',
        rawTitle: String(h.title || '(无标题会话)'),
        rawSnippet: String(rawSnippet).replace(/\[\[\[|\]\]\]/g, ''),
        cwd: h.cwd || h.workspacePath || '',
        updatedAt: h.updatedAt || '',
        messageCount: h.messageCount || 0,
        resumeCommand: h.resumeCommand || ''
      })
    }
  }

  if (rawRows.length === 0) return collected
  const flatTexts = []
  for (const row of rawRows) {
    flatTexts.push(row.rawTitle, row.rawSnippet)
  }
  const safeTexts = await redactTextsViaMemfw(flatTexts)
  rawRows.forEach((row, idx) => {
    collected.push({
      key: `orca:${row.sessionId}`,
      source: 'orca',
      sessionId: row.sessionId,
      app: row.agent,
      title: safeTexts[idx * 2] || '(无标题)',
      snippet: (safeTexts[idx * 2 + 1] || '').slice(0, 220),
      cwd: row.cwd,
      rawProject: '',
      updatedAt: row.updatedAt,
      turnCount: row.messageCount,
      resumeCommand: row.resumeCommand,
      canHandoff: false
    })
  })
  return collected
}

function shellSingleQuote(str) {
  return `'${String(str || '').replaceAll("'", "'\\''")}'`
}

/**
 * Read recent Codex threads directly from ~/.codex/state_5.sqlite in strict read-only URI mode,
 * scrubbing titles and first_user_message through memfw.history.redact (fail-closed).
 */
export async function fetchRedactedCodexThreads({
  dbPath = DEFAULT_CODEX_STATE_DB,
  limit = 180,
  pythonBin = null
} = {}) {
  if (!dbPath || !fs.existsSync(dbPath)) return []
  const { memfwPython } = pythonBin ? { memfwPython: pythonBin } : resolveMemfwBinaries()
  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 180))

  const script = `
import json, re, sqlite3, sys
from datetime import datetime, timezone
from urllib.parse import quote
try:
    from memfw.history.redact import redact
except Exception:
    _SECRET_RE = re.compile(r"\\b(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|AIzaSy[A-Za-z0-9_-]{20,})\\b")
    _HOME_RE = re.compile(r"/(?:Users|home)/[^/\\s]+/")
    def redact(text):
        s = _SECRET_RE.sub("[REDACTED]", str(text or ""))
        return _HOME_RE.sub("~/", s)

cfg = json.loads(sys.stdin.read())
uri = "file:" + quote(cfg["dbPath"], safe="/:") + "?mode=ro"
conn = sqlite3.connect(uri, uri=True, timeout=3.0)
conn.row_factory = sqlite3.Row
cols = {r[1] for r in conn.execute("PRAGMA table_info(threads)")}
if "id" not in cols or "cwd" not in cols:
    conn.close()
    sys.stdout.write("[]")
    sys.exit(0)

sel_title = "title" if "title" in cols else "'' AS title"
sel_first = "first_user_message" if "first_user_message" in cols else "'' AS first_user_message"
sel_source = "source" if "source" in cols else "'' AS source"
sel_branch = "git_branch" if "git_branch" in cols else "'' AS git_branch"
sel_origin = "git_origin_url" if "git_origin_url" in cols else "'' AS git_origin_url"
sel_ts = "updated_at" if "updated_at" in cols else ("created_at" if "created_at" in cols else "0 AS updated_at")
where_clauses = []
params = []
if "archived" in cols:
    where_clauses.append("COALESCE(archived, 0) = 0")
if "source" in cols:
    where_clauses.append("COALESCE(source, '') NOT LIKE ?")
    params.append('{"subagent":%')
where_sql = ("WHERE " + " AND ".join(where_clauses)) if where_clauses else ""
params.append(cfg["limit"])

rows = conn.execute(
    f"SELECT id, cwd, {sel_title}, {sel_first}, {sel_source}, {sel_branch}, {sel_origin}, {sel_ts} AS ts FROM threads {where_sql} ORDER BY ts DESC LIMIT ?",
    tuple(params)
).fetchall()
conn.close()

out = []
for r in rows:
    sid = str(r["id"] or "").strip()
    if not sid:
        continue
    raw_t = str(r["title"] or "").strip()
    raw_f = " ".join(str(r["first_user_message"] or "").split())
    if not raw_t and not raw_f:
        continue
    display_title = raw_t or raw_f[:96]
    snippet = raw_f[:220] if raw_f and raw_f != raw_t else ""
    ts_val = r["ts"] or 0
    iso = ""
    try:
        iv = int(ts_val)
        if iv > 1_000_000_000_000:
            iv = iv / 1000.0
        if iv > 0:
            iso = datetime.fromtimestamp(iv, tz=timezone.utc).isoformat()
    except Exception:
        iso = str(ts_val)
    out.append({
        "sessionId": sid,
        "cwd": str(r["cwd"] or "").strip(),
        "title": redact(display_title),
        "snippet": redact(snippet) if snippet else "",
        "gitBranch": str(r["git_branch"] or "").strip(),
        "gitOriginUrl": str(r["git_origin_url"] or "").strip(),
        "updatedAt": iso
    })

sys.stdout.write(json.dumps(out, ensure_ascii=False))
`

  return new Promise((resolve) => {
    const child = spawn(memfwPython, ['-c', script], { stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    let settled = false
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        child.kill('SIGKILL')
        resolve([])
      }
    }, 8000)
    child.stdout.on('data', (d) => { out += d.toString('utf8') })
    child.on('error', () => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        resolve([])
      }
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code !== 0) return resolve([])
      try {
        const rows = JSON.parse(out)
        if (!Array.isArray(rows)) return resolve([])
        resolve(
          rows.map((r) => ({
            key: `codex:${r.sessionId}`,
            source: 'codex',
            sessionId: r.sessionId,
            app: 'codex',
            title: r.title || `Codex · ${r.sessionId.slice(0, 8)}`,
            snippet: r.snippet || '',
            cwd: r.cwd || '',
            gitBranch: r.gitBranch || '',
            rawProject: r.cwd ? path.basename(r.cwd) : '',
            updatedAt: r.updatedAt || '',
            turnCount: null,
            resumeCommand: r.cwd
              ? `cd ${shellSingleQuote(r.cwd)} && codex resume ${shellSingleQuote(r.sessionId)}`
              : `codex resume ${shellSingleQuote(r.sessionId)}`,
            canHandoff: false
          }))
        )
      } catch {
        resolve([])
      }
    })
    child.stdin.end(JSON.stringify({ dbPath, limit: safeLimit }))
  })
}

function cleanAutoProjectName(dirPath) {
  let base = path.basename(String(dirPath || '').trim())
  base = base.replace(/^https?-github-com-[^-]+-/i, '')
  return base || path.basename(dirPath) || 'codex-project'
}

function isEphemeralProjectPath(dirPath) {
  const norm = normalizePath(dirPath)
  const home = normalizePath(os.homedir())
  if (!norm || norm === home) return true
  if (norm.startsWith('/tmp') || norm.startsWith('/private/tmp')) return true
  if (
    norm.includes('/.codex/worktrees/') ||
    norm.includes('/conductor-wt') ||
    norm.includes('/agentware-wt/') ||
    norm.includes('/scratch-workspaces/')
  ) {
    return true
  }
  return false
}

/**
 * Automatically promote active unmounted Codex project directories (with >= minThreads)
 * into real project buckets so their conversations are grouped under the project rather than
 * dumped into standalone no-project chats.
 */
export function discoverCodexProjectsFromThreads(projects, codexThreads, { minThreads = 2, checkExists = true } = {}) {
  const result = projects.map((p) => ({
    ...p,
    repoPaths: [...(p.repoPaths || [])],
    keywords: [...(p.keywords || [])]
  }))

  const countsByCwd = new Map()
  for (const t of codexThreads || []) {
    const cwd = String(t?.cwd || '').trim()
    if (!cwd || isEphemeralProjectPath(cwd)) continue
    if (checkExists && !fs.existsSync(cwd)) continue
    const norm = normalizePath(cwd)
    const alreadyMatched = result.some((p) =>
      (p.repoPaths || []).some((rp) => {
        const nrp = normalizePath(rp)
        return nrp && (norm === nrp || norm.startsWith(`${nrp}/`))
      })
    )
    if (alreadyMatched) continue
    const prev = countsByCwd.get(norm) || { cwd, count: 0 }
    prev.count += 1
    countsByCwd.set(norm, prev)
  }

  for (const { cwd, count } of countsByCwd.values()) {
    if (count < minThreads) continue
    const displayName = cleanAutoProjectName(cwd)
    const slugBase = displayName
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
      .replace(/^-|-$/g, '')
    const slug = slugBase ? `codex-${slugBase}` : `codex-${result.length + 1}`
    if (result.some((p) => p.id === slug)) continue
    result.push({
      id: slug,
      name: displayName,
      repoPaths: [cwd],
      keywords: [displayName.toLowerCase()],
      autoDiscoveredFrom: 'codex'
    })
  }

  return result
}

export async function buildProjectHubSnapshot({
  vaultRoot = DEFAULT_VAULT_ROOT,
  storePath = PROJECT_HUB_STORE_PATH,
  codexDbPath = DEFAULT_CODEX_STATE_DB,
  limit = 120,
  includeOrca = true,
  includeCodexDb = true
} = {}) {
  const store = loadProjectHubStore(storePath)
  const [orcaRepos, memRes, codexThreads] = await Promise.all([
    fetchOrcaRepos(),
    listRecentSessions(vaultRoot, limit),
    includeCodexDb ? fetchRedactedCodexThreads({ dbPath: codexDbPath, limit: Math.max(120, limit) }) : Promise.resolve([])
  ])
  const mergedRepos = mergeOrcaReposIntoProjects(store.projects, orcaRepos)
  const projects = discoverCodexProjectsFromThreads(mergedRepos, codexThreads, { minThreads: 2 })

  const sessionsById = new Map()
  for (const s of memRes?.sessions || []) {
    if (!s.sessionId) continue
    const item = {
      key: `memfw:${s.sessionId}`,
      source: 'memfw',
      sessionId: s.sessionId,
      app: s.app || 'agent',
      title: s.title || s.sessionId.slice(0, 10),
      snippet: '',
      cwd: '',
      rawProject: s.project || '',
      updatedAt: s.updatedAt || '',
      turnCount: s.turnCount ?? null,
      resumeCommand: '',
      canHandoff: true
    }
    sessionsById.set(s.sessionId, item)
  }

  for (const c of codexThreads || []) {
    if (!c.sessionId) continue
    const existing = sessionsById.get(c.sessionId)
    if (existing) {
      if (!existing.cwd && c.cwd) existing.cwd = c.cwd
      if (!existing.snippet && c.snippet) existing.snippet = c.snippet
      if (!existing.resumeCommand && c.resumeCommand) existing.resumeCommand = c.resumeCommand
      if (!existing.rawProject && c.rawProject) existing.rawProject = c.rawProject
    } else {
      sessionsById.set(c.sessionId, c)
    }
  }

  if (includeOrca) {
    try {
      const orcaSessions = await fetchRedactedOrcaHitsForProjects(projects)
      for (const o of orcaSessions) {
        const existing = sessionsById.get(o.sessionId)
        if (existing) {
          if (!existing.cwd && o.cwd) existing.cwd = o.cwd
          if (!existing.snippet && o.snippet) existing.snippet = o.snippet
          if (!existing.resumeCommand && o.resumeCommand) existing.resumeCommand = o.resumeCommand
        } else {
          sessionsById.set(o.sessionId, o)
        }
      }
    } catch {
      // fail-open
    }
  }

  const grouped = new Map()
  for (const p of projects) {
    grouped.set(p.id, {
      id: p.id,
      name: p.name,
      repoPaths: p.repoPaths,
      keywords: p.keywords,
      autoDiscoveredFrom: p.autoDiscoveredFrom || null,
      sessions: [],
      agents: new Set(),
      agentCounts: {}
    })
  }
  grouped.set('unassigned', {
    id: 'unassigned',
    name: '无项目 · 纯对话',
    repoPaths: [],
    keywords: [],
    autoDiscoveredFrom: null,
    isStandaloneBucket: true,
    sessions: [],
    agents: new Set(),
    agentCounts: {}
  })
  grouped.set(ARCHIVED_PROJECT_ID, {
    id: ARCHIVED_PROJECT_ID,
    name: '已归档 / 非开发',
    repoPaths: [],
    keywords: [],
    autoDiscoveredFrom: null,
    sessions: [],
    agents: new Set(),
    agentCounts: {}
  })

  const globalAgentCounts = {}
  for (const s of sessionsById.values()) {
    const appName = String(s.app || 'agent').toLowerCase()
    globalAgentCounts[appName] = (globalAgentCounts[appName] || 0) + 1
    const { projectId, reason } = classifySession(s, projects, store.overrides)
    const bucket = grouped.get(projectId) || grouped.get('unassigned')
    bucket.sessions.push({ ...s, app: appName, projectId: bucket.id, attribution: reason })
    bucket.agents.add(appName)
    bucket.agentCounts[appName] = (bucket.agentCounts[appName] || 0) + 1
  }

  const visibleOrcaPaths = new Set(
    (orcaRepos || [])
      .filter((r) => !r?.hiddenAt && (r?.path || r?.rootPath))
      .map((r) => normalizePath(r.path || r.rootPath))
  )

  const projectSummaries = Array.from(grouped.values()).map((b) => {
    b.sessions.sort((a, b2) => String(b2.updatedAt || '').localeCompare(String(a.updatedAt || '')))
    const managedDir = path.join(DEFAULT_ORCA_PROJECTS_DIR, b.id)
    const mountedPath =
      [...(b.repoPaths || []), managedDir].find((rp) => visibleOrcaPaths.has(normalizePath(rp))) || null
    const total = b.sessions.length
    const agentBreakdown = Object.entries(b.agentCounts)
      .sort((a, b2) => b2[1] - a[1])
      .map(([agent, count]) => ({
        agent,
        count,
        pct: total > 0 ? Math.round((count / total) * 100) : 0
      }))
    return {
      id: b.id,
      name: b.name,
      repoPaths: b.repoPaths,
      keywords: b.keywords,
      autoDiscoveredFrom: b.autoDiscoveredFrom || null,
      isStandaloneBucket: Boolean(b.isStandaloneBucket),
      inOrcaSidebar: Boolean(mountedPath),
      sidebarPath: mountedPath,
      sessionCount: total,
      agents: agentBreakdown.map((x) => x.agent),
      agentCounts: b.agentCounts,
      agentBreakdown,
      sessions: b.sessions
    }
  })

  // Sort real projects by sessionCount desc, keep 'unassigned' second-to-last and '__archived__' last
  projectSummaries.sort((a, b) => {
    if (a.id === ARCHIVED_PROJECT_ID) return 1
    if (b.id === ARCHIVED_PROJECT_ID) return -1
    if (a.id === 'unassigned') return 1
    if (b.id === 'unassigned') return -1
    return b.sessionCount - a.sessionCount
  })

  const unassignedCount = grouped.get('unassigned')?.sessions.length || 0
  const archivedCount = grouped.get(ARCHIVED_PROJECT_ID)?.sessions.length || 0
  const projectCount = projectSummaries.filter(
    (p) => p.id !== 'unassigned' && p.id !== ARCHIVED_PROJECT_ID && p.sessionCount > 0
  ).length

  return {
    ts: Date.now(),
    totalSessions: sessionsById.size,
    projectCount,
    unassignedCount,
    standaloneCount: unassignedCount,
    archivedCount,
    globalAgentCounts,
    rescuedCount: Array.from(sessionsById.values()).filter((s) => {
      const c = classifySession(s, projects, store.overrides)
      return c.projectId !== 'unassigned' && c.projectId !== ARCHIVED_PROJECT_ID && (c.reason === 'keyword' || c.reason === 'manual')
    }).length,
    projects: projectSummaries
  }
}

export function assignSessionToProject({
  sessionKey,
  projectId,
  storePath = PROJECT_HUB_STORE_PATH
}) {
  const store = loadProjectHubStore(storePath)
  const key = String(sessionKey || '').trim()
  if (!key) throw new Error('sessionKey required')
  if (!projectId || projectId === 'unassigned') {
    delete store.overrides[key]
  } else {
    store.overrides[key] = String(projectId)
  }
  saveProjectHubStore(store, storePath)
  return { ok: true, sessionKey: key, projectId: projectId || 'unassigned' }
}

export function addCustomProject({
  name,
  keywords = [],
  repoPath = '',
  storePath = PROJECT_HUB_STORE_PATH
}) {
  const cleanName = String(name || '').trim()
  if (!cleanName) throw new Error('项目名称不能为空')
  const store = loadProjectHubStore(storePath)
  const id =
    cleanName
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
      .replace(/^-|-$/g, '') || `proj-${Date.now().toString(36)}`
  const kwList = Array.from(
    new Set(
      [cleanName.toLowerCase(), ...(Array.isArray(keywords) ? keywords : String(keywords || '').split(/[,，\s]+/))]
        .map((x) => String(x || '').trim().toLowerCase())
        .filter(Boolean)
    )
  )
  const rpList = repoPath && String(repoPath).trim() ? [String(repoPath).trim()] : []
  const existing = store.projects.find((p) => p.id === id)
  if (existing) {
    existing.name = cleanName
    existing.keywords = Array.from(new Set([...(existing.keywords || []), ...kwList]))
    if (rpList[0] && !(existing.repoPaths || []).includes(rpList[0])) {
      existing.repoPaths = [...(existing.repoPaths || []), rpList[0]]
    }
  } else {
    store.projects.push({ id, name: cleanName, repoPaths: rpList, keywords: kwList })
  }
  saveProjectHubStore(store, storePath)
  return { ok: true, projectId: id }
}

/**
 * Bundle multiple cross-agent sessions of a project into ONE redacted project-level handoff pack.
 */
export async function buildProjectBundle({
  projectName,
  sessions = [],
  vaultRoot = DEFAULT_VAULT_ROOT
}) {
  const picked = Array.isArray(sessions) ? sessions.slice(0, 4) : []
  if (picked.length === 0) {
    return { ok: false, text: '', error: '请至少选择 1 条会话' }
  }
  const sections = []
  for (const s of picked) {
    if (s.source === 'memfw' && s.sessionId) {
      const pack = await buildHandoffPack(s.sessionId, vaultRoot)
      if (pack.ok && pack.text) {
        sections.push(`## [${s.app}] ${s.title}\n${pack.text.slice(0, 2200)}`)
        continue
      }
    }
    const fallback = [s.snippet || '(无正文摘要)', s.cwd ? `路径: ${s.cwd}` : ''].filter(Boolean).join('\n')
    sections.push(`## [${s.app}] ${s.title}\n${fallback}`)
  }
  const text = [
    `# 项目跨 Agent 脱敏上下文合集：${projectName || '项目'}`,
    `> 共合并 ${picked.length} 条跨 Agent 会话（${Array.from(new Set(picked.map((s) => s.app))).join(' + ')}），内容均已脱敏，请以当前仓库实际代码为准。`,
    '',
    sections.join('\n\n---\n\n')
  ].join('\n')
  return { ok: true, count: picked.length, text }
}

/**
 * Atomically apply batch triage results (assign to existing projects, create new projects, or archive non-dev items).
 */
export function applyTriageBatch({
  items = [],
  storePath = PROJECT_HUB_STORE_PATH
}) {
  const store = loadProjectHubStore(storePath)
  let assigned = 0
  let archived = 0
  let createdProjects = 0

  for (const item of items || []) {
    const key = String(item?.sessionKey || '').trim()
    if (!key) continue
    const action = String(item?.action || '').trim()
    if (action === 'archive') {
      store.overrides[key] = ARCHIVED_PROJECT_ID
      archived += 1
    } else if (action === 'assign' && item.projectId) {
      store.overrides[key] = String(item.projectId)
      assigned += 1
    } else if (action === 'new_project' && item.newProjectName) {
      const cleanName = String(item.newProjectName).trim()
      const slug =
        cleanName
          .toLowerCase()
          .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
          .replace(/^-|-$/g, '') || `proj-${Date.now().toString(36)}`
      const kws = Array.from(
        new Set(
          [cleanName.toLowerCase(), ...(Array.isArray(item.newProjectKeywords) ? item.newProjectKeywords : String(item.newProjectKeywords || '').split(/[,，\s]+/))]
            .map((x) => String(x || '').trim().toLowerCase())
            .filter(Boolean)
        )
      )
      const existing = store.projects.find((p) => p.id === slug)
      if (existing) {
        existing.keywords = Array.from(new Set([...(existing.keywords || []), ...kws]))
      } else {
        store.projects.push({ id: slug, name: cleanName, repoPaths: [], keywords: kws })
        createdProjects += 1
      }
      store.overrides[key] = slug
      assigned += 1
    }
  }

  saveProjectHubStore(store, storePath)
  return { ok: true, assigned, archived, createdProjects }
}

const NON_DEV_ARCHIVE_PATTERNS = [
  /\b(phd|essay|syllabus|lecture|reading|course|thesis|cv)\b/i,
  /(小红书|论文|课程|作业|哲学|历史|申请|简历|旅行|菜单|健身|翻译|口语|闲聊)/,
  /^antigravity\s*[·•\s-]\s*[0-9a-f]{6,}$/i
]

const OPAQUE_HEX_TITLE_RE = /^[a-z0-9_-]+\s*[·•\s-]\s*[0-9a-f]{6,}$/i

export function heuristicTriageSession(session, projects) {
  const title = String(session?.title || '').trim()
  const snippet = String(session?.snippet || '').trim()
  const hay = `${title} ${snippet} ${session?.rawProject || ''} ${session?.cwd || ''}`

  if (session?.app === 'typeless' || (session?.turnCount === 0 && !snippet)) {
    return { action: 'archive', projectId: ARCHIVED_PROJECT_ID, reason: '非代码输入或空会话' }
  }
  if (OPAQUE_HEX_TITLE_RE.test(title) && !snippet) {
    return { action: 'archive', projectId: ARCHIVED_PROJECT_ID, reason: '无标题子代理/临时会话' }
  }
  if (NON_DEV_ARCHIVE_PATTERNS.some((re) => re.test(hay))) {
    return { action: 'archive', projectId: ARCHIVED_PROJECT_ID, reason: '非开发/课程/杂项对话' }
  }

  const lower = hay.toLowerCase()
  for (const p of projects || []) {
    if (p.id === 'unassigned' || p.id === ARCHIVED_PROJECT_ID) continue
    if (lower.includes(String(p.name || '').toLowerCase())) {
      return { action: 'assign', projectId: p.id, reason: `标题关联 ${p.name}` }
    }
  }
  return { action: 'keep', projectId: 'unassigned', reason: '需人工确认归属' }
}

/**
 * AI batch triage for unassigned sessions via local StepFun bridge (step-3.5-flash) with deterministic fallback.
 */
export async function triageUnassignedSessions({
  sessions = [],
  projects = [],
  bridgeUrl = STEPFUN_BRIDGE_URL,
  fetchImpl = fetch
} = {}) {
  const realProjects = (projects || []).filter((p) => p.id !== 'unassigned' && p.id !== ARCHIVED_PROJECT_ID)
  const batch = (sessions || []).slice(0, 25)
  if (batch.length === 0) {
    return { ok: true, source: 'empty', suggestions: [] }
  }

  const validProjectIds = new Set(realProjects.map((p) => p.id))
  const buildFallback = () => ({
    ok: true,
    source: 'heuristic',
    suggestions: batch.map((s) => {
      const h = heuristicTriageSession(s, realProjects)
      return {
        sessionKey: s.key,
        title: s.title,
        app: s.app,
        action: h.action,
        projectId: h.projectId,
        newProjectName: '',
        newProjectKeywords: [],
        reason: h.reason,
        selected: h.action !== 'keep'
      }
    })
  })

  const sysPrompt = [
    'You triage cross-agent historical chat sessions for a developer using Orca Desktop.',
    'Each input session has an integer `idx`. Return one item per `idx` using one of:',
    '1. {"idx":0,"action":"assign","projectId":"<existing_id>","reason":"<=16 Chinese chars"} ONLY when title/snippet clearly matches an existing project.',
    '2. {"idx":0,"action":"new_project","newProjectName":"<short name>","newProjectKeywords":["kw1","kw2"],"reason":"<=16 Chinese chars"} for a real software engineering project not in existing projects.',
    '3. {"idx":0,"action":"archive","reason":"<=16 Chinese chars"} for non-dev chats (courses, essays, PhD, personal chat, voice dictation) OR opaque unnamed hex-ID subagent sessions with empty snippet.',
    '4. {"idx":0,"action":"keep","reason":"<=16 Chinese chars"} when genuinely uncertain.',
    'Strict rule: NEVER guess a project when title is only "<agent> · <hex>" with empty snippet — mark those as "archive".',
    'Reply ONLY with JSON: {"items":[...]}'
  ].join('\n')

  const userPayload = JSON.stringify({
    existingProjects: realProjects.map((p) => ({ id: p.id, name: p.name, keywords: (p.keywords || []).slice(0, 6) })),
    sessions: batch.map((s, idx) => ({
      idx,
      app: s.app,
      title: String(s.title || '').slice(0, 90),
      snippet: String(s.snippet || '').slice(0, 140),
      rawProject: s.rawProject || '',
      turnCount: s.turnCount ?? null
    }))
  })

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 22_000)
  try {
    const res = await fetchImpl(bridgeUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-flash',
        messages: [
          { role: 'system', content: sysPrompt },
          { role: 'user', content: userPayload }
        ],
        max_tokens: 2048,
        temperature: 0.1,
        stream: false
      }),
      signal: controller.signal
    })
    if (!res.ok) return buildFallback()
    const data = await res.json()
    const raw = String(data?.choices?.[0]?.message?.content || '')
    const match = /\{[\s\S]*\}/.exec(raw)
    if (!match) return buildFallback()
    const parsed = JSON.parse(match[0])
    const rows = Array.isArray(parsed?.items) ? parsed.items : []
    const byIdx = new Map()
    for (const r of rows) {
      if (typeof r?.idx === 'number') byIdx.set(r.idx, r)
    }

    const suggestions = batch.map((s, idx) => {
      const ai = byIdx.get(idx)
      if (!ai) {
        const h = heuristicTriageSession(s, realProjects)
        return {
          sessionKey: s.key,
          title: s.title,
          app: s.app,
          action: h.action,
          projectId: h.projectId,
          newProjectName: '',
          newProjectKeywords: [],
          reason: h.reason,
          selected: h.action !== 'keep'
        }
      }
      let action = ['assign', 'new_project', 'archive', 'keep'].includes(ai.action) ? ai.action : 'keep'
      let projectId = action === 'assign' && validProjectIds.has(ai.projectId) ? ai.projectId : action === 'archive' ? ARCHIVED_PROJECT_ID : 'unassigned'
      if (action === 'assign' && !validProjectIds.has(projectId)) {
        action = 'keep'
        projectId = 'unassigned'
      }
      const newProjectName = action === 'new_project' ? String(ai.newProjectName || '').trim().slice(0, 32) : ''
      if (action === 'new_project' && !newProjectName) action = 'keep'
      return {
        sessionKey: s.key,
        title: s.title,
        app: s.app,
        action,
        projectId,
        newProjectName,
        newProjectKeywords: Array.isArray(ai.newProjectKeywords) ? ai.newProjectKeywords.map(String).slice(0, 5) : [],
        reason: String(ai.reason || '').trim().slice(0, 32) || (action === 'archive' ? '非开发/可归档' : 'AI 推荐'),
        selected: action !== 'keep'
      }
    })
    return { ok: true, source: 'llm', suggestions }
  } catch {
    return buildFallback()
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Synthesize a readable cross-agent Markdown progress digest for a project (with offline fallback).
 */
export async function exportProjectDigest({
  projectName,
  sessions = [],
  vaultRoot = DEFAULT_VAULT_ROOT,
  bridgeUrl = STEPFUN_BRIDGE_URL,
  fetchImpl = fetch
} = {}) {
  const picked = Array.isArray(sessions) ? sessions.slice(0, 8) : []
  if (picked.length === 0) {
    return { ok: false, error: '该项目暂无可整理的过往会话' }
  }
  const agents = Array.from(new Set(picked.map((s) => s.app).filter(Boolean)))
  const rawEntries = []
  for (const s of picked) {
    let detail = s.snippet || ''
    if (!detail && s.source === 'memfw' && s.sessionId && rawEntries.length < 4) {
      try {
        const pack = await buildHandoffPack(s.sessionId, vaultRoot)
        if (pack.ok && pack.text) detail = pack.text.slice(0, 700)
      } catch {
        // ignore
      }
    }
    rawEntries.push({
      app: s.app || 'agent',
      title: s.title || s.sessionId,
      updatedAt: s.updatedAt || '',
      detail: String(detail || '').replace(/\s+/g, ' ').slice(0, 600)
    })
  }

  const fallbackMd = [
    `# ${projectName} — 跨 Agent 过往任务总览`,
    `> 覆盖 ${picked.length} 条会话 · 涉及 Agent：${agents.join(' / ')} · 生成时间：${new Date().toISOString().slice(0, 16).replace('T', ' ')}`,
    '',
    '## 过往任务清单',
    ...rawEntries.map((e) => `- **[${e.app}] ${e.title}**${e.updatedAt ? ` (${String(e.updatedAt).slice(0, 10)})` : ''}${e.detail ? `\n  ${e.detail.slice(0, 220)}` : ''}`)
  ].join('\n')

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 22_000)
  try {
    const res = await fetchImpl(bridgeUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-flash',
        messages: [
          {
            role: 'system',
            content:
              '你是资深技术项目经理。请把以下跨多个 AI Agent 的脱敏历史任务记录整理成一份简洁、高密度的中文 Markdown 进度复盘总览，包含三个小节：### 已完成与里程碑、### 关键架构决策与踩坑、### 待跟进事项。不要编造未出现的事实，控制在 500 字以内。'
          },
          {
            role: 'user',
            content: JSON.stringify({ projectName, agents, entries: rawEntries })
          }
        ],
        max_tokens: 2048,
        temperature: 0.2,
        stream: false
      }),
      signal: controller.signal
    })
    if (!res.ok) {
      return { ok: true, source: 'fallback', projectName, sessionCount: picked.length, agents, markdown: fallbackMd }
    }
    const data = await res.json()
    const content = String(data?.choices?.[0]?.message?.content || '').trim()
    if (!content || content.length < 40) {
      return { ok: true, source: 'fallback', projectName, sessionCount: picked.length, agents, markdown: fallbackMd }
    }
    const markdown = [
      `# ${projectName} — 跨 Agent 过往任务总览`,
      `> 覆盖 ${picked.length} 条会话 · 涉及 Agent：${agents.join(' / ')} · 内容已脱敏`,
      '',
      content
    ].join('\n')
    return { ok: true, source: 'llm', projectName, sessionCount: picked.length, agents, markdown }
  } catch {
    return { ok: true, source: 'fallback', projectName, sessionCount: picked.length, agents, markdown: fallbackMd }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Persist a generated project digest into memfw long-term memory (`memfw add --apply`).
 */
export async function saveDigestToMemfw({
  projectName,
  markdown,
  vaultRoot = DEFAULT_VAULT_ROOT,
  memfwAddRunner = null
} = {}) {
  const rawBody = String(markdown || '').trim()
  if (!rawBody) return { ok: false, error: '总览正文为空' }
  const cleanProject = String(projectName || 'Project').trim().slice(0, 60)
  const title = `[项目总览] ${cleanProject}`
  const body = rawBody.includes('- format: conductor-memfw-v1')
    ? rawBody.slice(0, 12_000)
    : [
        `## 结论与事实\n${rawBody}`,
        `## 元数据\n- format: conductor-memfw-v1\n- type: project\n- scope: ${cleanProject}\n- source: project-hub`
      ]
        .join('\n\n')
        .slice(0, 12_000)
  try {
    if (typeof memfwAddRunner === 'function') {
      await memfwAddRunner({ title, body, type: 'project', epistemic: 'fact', vaultRoot })
    } else {
      const { memfwBin } = resolveMemfwBinaries()
      if (!memfwBin || !fs.existsSync(vaultRoot)) {
        return { ok: false, error: 'memfw 不可用或 fleet-vault 不存在' }
      }
      await execFileAsync(
        memfwBin,
        [
          'add',
          '-r',
          vaultRoot,
          '--title',
          title,
          '--body',
          body,
          '--type',
          'project',
          '--epistemic',
          'fact',
          '--apply'
        ],
        { timeout: 15_000, maxBuffer: 1024 * 1024 }
      )
    }
    return { ok: true, title, type: 'project' }
  } catch (err) {
    return { ok: false, error: String(err?.stderr || err?.message || err).slice(0, 180) }
  }
}

function isInternalDotDir(p) {
  const rel = path.relative(os.homedir(), p)
  if (!rel || rel.startsWith('..')) return false
  const firstSeg = rel.split(path.sep)[0]
  return firstSeg === '.local' || firstSeg === '.blurt' || firstSeg === '.conductor'
}

/**
 * Resolve the cleanest filesystem target to mount a Project Hub item into Orca's left sidebar.
 * - Prefers a real Git repo in `repoPaths` (never mutates its working tree).
 * - Falls back to a clean managed topic folder `~/Orca-Projects/<id>/` (avoids watching ~/.local venvs).
 */
export function resolveSidebarMountTarget(project, { projectsRoot = DEFAULT_ORCA_PROJECTS_DIR } = {}) {
  const candidates = (project?.repoPaths || []).map((p) => String(p || '').trim()).filter(Boolean)
  // 1. Prefer an existing real Git repository
  for (const p of candidates) {
    try {
      if (fs.existsSync(p) && fs.statSync(p).isDirectory() && fs.existsSync(path.join(p, '.git'))) {
        return { targetPath: p, kind: 'git', managed: false }
      }
    } catch {
      // ignore
    }
  }
  // 2. Otherwise prefer an existing non-internal user directory (not ~/.local, ~/.blurt, ~/conductor-wt)
  for (const p of candidates) {
    try {
      if (
        p !== os.homedir() &&
        !isInternalDotDir(p) &&
        path.basename(p) !== 'conductor-wt' &&
        fs.existsSync(p) &&
        fs.statSync(p).isDirectory()
      ) {
        return { targetPath: p, kind: 'folder', managed: false }
      }
    } catch {
      // ignore
    }
  }
  // 3. Managed topic workspace folder under ~/Orca-Projects/<id>
  const slug =
    String(project?.id || project?.name || 'project')
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
      .replace(/^-|-$/g, '') || 'project'
  return {
    targetPath: path.join(projectsRoot, slug),
    kind: 'folder',
    managed: true
  }
}

/**
 * Write synced cross-agent context docs inside a managed ~/Orca-Projects/<slug>/ folder
 * so any Orca native agent opened there immediately inherits historical context.
 */
function syncManagedTopicFolderDocs({ targetPath, project, sessions = [], briefsDir = DEFAULT_BRIEFS_DIR }) {
  fs.mkdirSync(targetPath, { recursive: true })

  // 1. Sync rolling PROJECT_BRIEF.md if Conductor already synthesized one
  const briefSrc = path.join(briefsDir, `${project.id}.md`)
  const briefDst = path.join(targetPath, 'PROJECT_BRIEF.md')
  if (fs.existsSync(briefSrc)) {
    fs.copyFileSync(briefSrc, briefDst)
  } else if (!fs.existsSync(briefDst)) {
    fs.writeFileSync(
      briefDst,
      `# ${project.name} — 跨 Agent 项目简报\n\n> 该目录由 Orca 工具箱自动挂载到左侧项目栏。可在 Conductor 面板点击「更新简报」自动同步最新跨端讨论。\n`,
      'utf8'
    )
  }

  // 2. Write HISTORY_DIGEST.md with cross-agent session index
  const agents = Array.from(new Set((sessions || []).map((s) => s.app).filter(Boolean)))
  const historyLines = [
    `# ${project.name} — 跨 Agent 过往任务索引`,
    `> 同步时间：${new Date().toISOString().slice(0, 16).replace('T', ' ')} · 已归类会话：${sessions.length} 条${agents.length ? ` · 涉及 Agent：${agents.join(' / ')}` : ''}`,
    '',
    ...(sessions.length > 0
      ? sessions.slice(0, 30).map((s) => {
          const dt = s.updatedAt ? ` (${String(s.updatedAt).slice(0, 10)})` : ''
          const snip = s.snippet ? `\n  - ${String(s.snippet).replace(/\s+/g, ' ').slice(0, 200)}` : ''
          return `- **[${s.app}] ${s.title}**${dt}${snip}`
        })
      : ['- 暂无已归类历史会话（可在右侧「工具箱 → 按项目聚合」归入会话后再次同步）'])
  ]
  fs.writeFileSync(path.join(targetPath, 'HISTORY_DIGEST.md'), historyLines.join('\n') + '\n', 'utf8')

  // 3. Create lightweight AGENTS.md once (never overwrite user edits)
  const agentsPath = path.join(targetPath, 'AGENTS.md')
  if (!fs.existsSync(agentsPath)) {
    const relatedPaths = (project.repoPaths || []).filter((p) => p && p !== targetPath)
    const agentsMd = [
      `# ${project.name}`,
      '',
      '这是一个由 **Conductor / Orca 工具箱**挂载的跨 Agent 项目工作区。',
      '',
      '## 开场必读上下文',
      '1. 先阅读同目录下的 `PROJECT_BRIEF.md`（滚动跨 Agent 简报）与 `HISTORY_DIGEST.md`（过往任务索引）。',
      '2. 如需更细历史细节，用 `memfw` 检索该项目关键词：' + ((project.keywords || []).slice(0, 8).join(', ') || project.name) + '。',
      ...(relatedPaths.length > 0 ? ['', '## 关联本地路径', ...relatedPaths.map((p) => `- \`${p}\``)] : [])
    ].join('\n')
    fs.writeFileSync(agentsPath, agentsMd + '\n', 'utf8')
  }
}

/**
 * Mount a single Project Hub project onto Orca's native left-hand「项目」sidebar.
 */
export async function mountProjectToOrcaSidebar({
  project,
  sessions = [],
  projectsRoot = DEFAULT_ORCA_PROJECTS_DIR,
  briefsDir = DEFAULT_BRIEFS_DIR,
  storePath = PROJECT_HUB_STORE_PATH,
  orcaRunner = null
} = {}) {
  if (!project || !project.id || project.id === 'unassigned' || project.id === ARCHIVED_PROJECT_ID) {
    throw new Error('仅支持将真实项目挂载到 Orca 左侧项目栏')
  }

  const runOrca =
    typeof orcaRunner === 'function'
      ? orcaRunner
      : async (args) => {
          const { stdout } = await execFileAsync(ORCA_BIN, [...args, '--json'], {
            timeout: 12_000,
            maxBuffer: 1024 * 1024
          })
          return JSON.parse(String(stdout || '{}').trim() || '{}')
        }

  const { targetPath, kind, managed } = resolveSidebarMountTarget(project, { projectsRoot })
  if (managed) {
    syncManagedTopicFolderDocs({ targetPath, project, sessions, briefsDir })
  }

  let registered = false
  let error = null
  try {
    await runOrca(['repo', 'add', '--path', targetPath, '--kind', kind])
    registered = true
  } catch (err) {
    error = String(err?.stderr || err?.message || err).slice(0, 180)
  }

  // Ensure it is visible (not hidden in Orca's "已隐藏的项目") and shows external worktrees if git
  try {
    await runOrca(['repo', 'unhide', '--repo', `path:${targetPath}`])
    registered = true
  } catch {
    // ignore if already visible or not yet registered
  }
  if (kind === 'git') {
    await runOrca(['repo', 'set', '--repo', `path:${targetPath}`, '--external-worktree-visibility', 'show']).catch(() => {})
  }

  // Persist mounted targetPath into ~/.conductor/project-hub.json so UI reflects mounted state
  const store = loadProjectHubStore(storePath)
  const existing = store.projects.find((p) => p.id === project.id)
  if (existing) {
    if (!(existing.repoPaths || []).some((rp) => normalizePath(rp) === normalizePath(targetPath))) {
      existing.repoPaths = [...(existing.repoPaths || []), targetPath]
    }
  } else {
    store.projects.push({
      id: project.id,
      name: project.name,
      repoPaths: [targetPath],
      keywords: project.keywords || [project.name.toLowerCase()]
    })
  }
  saveProjectHubStore(store, storePath)

  return {
    ok: registered,
    projectId: project.id,
    name: project.name,
    targetPath,
    kind,
    managed,
    error: registered ? null : error
  }
}

/**
 * Mount all active real projects (with sessions or explicit paths) onto Orca's left sidebar.
 */
export async function syncAllProjectsToOrcaSidebar({
  projects = [],
  projectsRoot = DEFAULT_ORCA_PROJECTS_DIR,
  briefsDir = DEFAULT_BRIEFS_DIR,
  storePath = PROJECT_HUB_STORE_PATH,
  orcaRunner = null
} = {}) {
  const targets = (projects || []).filter(
    (p) => p.id !== 'unassigned' && p.id !== ARCHIVED_PROJECT_ID && (p.sessionCount > 0 || (p.repoPaths || []).length > 0)
  )
  const results = []
  for (const p of targets) {
    const r = await mountProjectToOrcaSidebar({
      project: p,
      sessions: p.sessions || [],
      projectsRoot,
      briefsDir,
      storePath,
      orcaRunner
    })
    results.push(r)
  }
  return {
    ok: results.every((r) => r.ok),
    mountedCount: results.filter((r) => r.ok).length,
    total: results.length,
    results
  }
}
