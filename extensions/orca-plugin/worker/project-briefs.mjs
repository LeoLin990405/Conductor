import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const PROJECT_HUB_STORE_PATH = path.join(os.homedir(), '.conductor', 'project-hub.json')
export const PROJECT_BRIEFS_DIR = path.join(os.homedir(), '.conductor', 'project-briefs')
export const DEFAULT_MEMFW_VAULT = path.join(os.homedir(), '.local', 'share', 'memfw', 'fleet-vault')
export const DEEPSEEK_PLANNER_URL = 'http://127.0.0.1:8093/deepseek/v1/chat/completions'
export const DEEPSEEK_PLANNER_MODEL = 'deepseek-flash' // local 8093 bridge alias (not an Orca ACP tuple ID)
export const STEPFUN_BRIDGE_URL = DEEPSEEK_PLANNER_URL
export const ORCA_BIN = '/opt/homebrew/bin/orca'

const DEFAULT_PATH = Array.from(
  new Set([
    path.join(os.homedir(), '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    ...(process.env.PATH ? process.env.PATH.split(':') : []),
    '/usr/bin',
    '/bin'
  ].filter(Boolean))
).join(':')

const FALLBACK_PROJECTS = [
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
    keywords: ['orca', 'mimo', 'qwen-code', 'acp', 'agent-toolkit', 'stepfun']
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
    keywords: ['memfw', 'fleet-vault', 'handoff', '交接包']
  }
]

function normalizePath(p) {
  return String(p || '').replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
}

function safeSlug(id) {
  return String(id || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-').replace(/^-|-$/g, '') || 'project'
}

export function resolveMemfwBin() {
  const link = path.join(os.homedir(), '.local', 'bin', 'memfw')
  try {
    const real = fs.realpathSync(link)
    if (fs.existsSync(real)) return real
  } catch {
    // ignore
  }
  return fs.existsSync(link) ? link : null
}

export function loadProjectStore(storePath = PROJECT_HUB_STORE_PATH) {
  try {
    if (fs.existsSync(storePath)) {
      const raw = JSON.parse(fs.readFileSync(storePath, 'utf8'))
      const projects = Array.isArray(raw?.projects) && raw.projects.length > 0 ? raw.projects : FALLBACK_PROJECTS
      const overrides = raw?.overrides && typeof raw.overrides === 'object' ? raw.overrides : {}
      return { projects, overrides }
    }
  } catch {
    // fallback
  }
  return {
    projects: FALLBACK_PROJECTS.map((p) => ({ ...p, repoPaths: [...p.repoPaths], keywords: [...p.keywords] })),
    overrides: {}
  }
}

export function saveProjectStore(store, storePath = PROJECT_HUB_STORE_PATH) {
  fs.mkdirSync(path.dirname(storePath), { recursive: true })
  const tmp = `${storePath}.${process.pid}.tmp`
  fs.writeFileSync(
    tmp,
    JSON.stringify({ updatedAt: Date.now(), projects: store.projects, overrides: store.overrides }, null, 2) + '\n',
    'utf8'
  )
  fs.renameSync(tmp, storePath)
}

export function briefPathFor(projectId, briefsDir = PROJECT_BRIEFS_DIR) {
  return path.join(briefsDir, `${safeSlug(projectId)}.md`)
}

/**
 * Read a project's latest async rolling brief (<1ms, strictly local disk).
 */
export function readProjectBrief(projectId, briefsDir = PROJECT_BRIEFS_DIR) {
  if (!projectId) return null
  const filePath = briefPathFor(projectId, briefsDir)
  try {
    if (!fs.existsSync(filePath)) return null
    const st = fs.statSync(filePath)
    const raw = fs.readFileSync(filePath, 'utf8')
    const metaMatch = /^<!--\s*brief-meta:(\{[^\n]+\})\s*-->\n?/.exec(raw)
    let meta = {}
    let content = raw
    if (metaMatch) {
      try {
        meta = JSON.parse(metaMatch[1])
      } catch {
        // ignore
      }
      content = raw.slice(metaMatch[0].length)
    }
    return {
      projectId,
      path: filePath,
      updatedAt: meta.updatedAt || st.mtimeMs,
      sessionCount: meta.sessionCount || 0,
      sourceSessionIds: Array.isArray(meta.sourceSessionIds) ? meta.sourceSessionIds : [],
      agents: Array.isArray(meta.agents) ? meta.agents : [],
      content: content.trim()
    }
  } catch {
    return null
  }
}

export function listProjectsWithBriefs({
  storePath = PROJECT_HUB_STORE_PATH,
  briefsDir = PROJECT_BRIEFS_DIR
} = {}) {
  const { projects } = loadProjectStore(storePath)
  return projects.map((p) => {
    const brief = readProjectBrief(p.id, briefsDir)
    return {
      id: p.id,
      name: p.name,
      repoPaths: p.repoPaths || [],
      keywords: p.keywords || [],
      hasBrief: Boolean(brief?.content),
      briefUpdatedAt: brief?.updatedAt || null,
      briefSessionCount: brief?.sessionCount || 0,
      briefAgents: brief?.agents || []
    }
  })
}

export function matchProjectForWorktreePath(worktreePath, storePath = PROJECT_HUB_STORE_PATH) {
  const norm = normalizePath(worktreePath)
  if (!norm) return null
  const { projects } = loadProjectStore(storePath)
  for (const p of projects) {
    for (const rp of p.repoPaths || []) {
      const nrp = normalizePath(rp)
      if (nrp && (norm === nrp || norm.startsWith(`${nrp}/`))) {
        return p
      }
    }
  }
  return null
}

/**
 * Register a local directory (even non-GitHub or non-Git!) into both Orca (`orca repo add`) and Project Hub.
 */
export async function registerLocalFolderProject({
  dirPath,
  name = '',
  keywords = '',
  registerInOrca = true,
  storePath = PROJECT_HUB_STORE_PATH,
  execRunner = execFileAsync
} = {}) {
  const expanded = String(dirPath || '').trim().replace(/^~(?=\/|$)/, os.homedir())
  if (!expanded) throw new Error('请输入本地目录路径')
  const resolved = path.resolve(expanded)
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`目录不存在：${resolved}`)
  }

  const isGit = fs.existsSync(path.join(resolved, '.git'))
  const kind = isGit ? 'git' : 'folder'
  let orcaRegistered = false
  let orcaNote = ''

  if (registerInOrca) {
    try {
      await execRunner(ORCA_BIN, ['repo', 'add', '--path', resolved, '--kind', kind, '--json'], {
        env: { ...process.env, PATH: DEFAULT_PATH },
        timeout: 12_000,
        maxBuffer: 1024 * 1024
      })
      orcaRegistered = true
      if (isGit) {
        await execRunner(
          ORCA_BIN,
          ['repo', 'set', '--repo', `path:${resolved}`, '--external-worktree-visibility', 'show', '--json'],
          { env: { ...process.env, PATH: DEFAULT_PATH }, timeout: 8000 }
        ).catch(() => {})
      }
    } catch (err) {
      orcaNote = String(err?.stderr || err?.message || err).slice(0, 140)
    }
  }

  const cleanName = String(name || '').trim() || path.basename(resolved)
  const id = safeSlug(cleanName)
  const kwList = Array.from(
    new Set(
      [cleanName.toLowerCase(), path.basename(resolved).toLowerCase(), ...String(keywords || '').split(/[,，\s]+/)]
        .map((x) => x.trim().toLowerCase())
        .filter(Boolean)
    )
  )

  const store = loadProjectStore(storePath)
  const existing = store.projects.find((p) => p.id === id)
  if (existing) {
    existing.name = cleanName
    existing.repoPaths = Array.from(new Set([...(existing.repoPaths || []), resolved]))
    existing.keywords = Array.from(new Set([...(existing.keywords || []), ...kwList]))
  } else {
    store.projects.push({
      id,
      name: cleanName,
      repoPaths: [resolved],
      keywords: kwList
    })
  }
  saveProjectStore(store, storePath)

  return {
    ok: true,
    projectId: id,
    name: cleanName,
    path: resolved,
    kind,
    orcaRegistered,
    orcaNote
  }
}

function matchSessionToProject(session, project, overrides = {}) {
  const key = `memfw:${session.session_id || session.id || ''}`
  if (overrides[key]) return overrides[key] === project.id

  const rawProj = normalizePath(session.project || '')
  for (const rp of project.repoPaths || []) {
    const base = path.basename(normalizePath(rp))
    if (rawProj && base && rawProj === base && base !== 'default-workspace') return true
  }
  const haystack = `${session.title || ''} ${session.summary || ''} ${session.project || ''}`.toLowerCase()
  for (const kw of project.keywords || []) {
    const clean = String(kw || '').trim().toLowerCase()
    if (clean && haystack.includes(clean)) return true
  }
  return false
}

/**
 * Detect low-signal / headless-subagent handoffs (e.g. `(no user message)` with only tool-turn headers).
 */
export function isLowSignalHandoff(text) {
  const raw = String(text || '').trim()
  if (!raw) return true
  const stripped = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => {
      if (!line) return false
      if (line.startsWith('#') || line.startsWith('>')) return false
      if (line.startsWith('[system]') || line.startsWith('- turns:')) return false
      if (/^\*\*(assistant|user|system)\*\*/i.test(line)) return false
      if (line === '(no user message)') return false
      return true
    })
    .join(' ')
  if (raw.includes('(no user message)') && stripped.length < 180) return true
  return stripped.length < 80
}

async function synthesizeBriefWithLlm({ projectName, rawSections, bridgeUrl = DEEPSEEK_PLANNER_URL }) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 24_000)
  try {
    const res = await fetch(bridgeUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: DEEPSEEK_PLANNER_MODEL,
        messages: [
          {
            role: 'system',
            content:
              '你是跨 Agent 项目简报整理器。请把多段已脱敏的记忆与原生 Agent 对话摘要浓缩成一份给下一位开发 Agent 阅读的精炼中文简报（严格 ≤700 字），按 4 个小节输出：【当前进展】【关键决策】【未完成/待办】【涉及路径】。只陈述输入中已有的事实，忽略空对话，不要编造。'
          },
          {
            role: 'user',
            content: `项目：${projectName}\n\n${rawSections.join('\n\n---\n\n').slice(0, 5200)}`
          }
        ],
        max_tokens: 2048,
        temperature: 0.2,
        stream: false
      }),
      signal: controller.signal
    })
    if (!res.ok) return null
    const data = await res.json()
    const text = String(data?.choices?.[0]?.message?.content || '').trim()
    return text || null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Asynchronously refresh one project's rolling redacted brief from memfw native-agent conversations.
 * Idempotent: skips regeneration if the matched session IDs have not changed unless `force: true`.
 */
export async function refreshProjectBrief(
  projectId,
  {
    force = false,
    vaultRoot = DEFAULT_MEMFW_VAULT,
    storePath = PROJECT_HUB_STORE_PATH,
    briefsDir = PROJECT_BRIEFS_DIR,
    bridgeUrl = DEEPSEEK_PLANNER_URL,
    useLlm = true,
    memfwSessionsProvider = null,
    handoffProvider = null
  } = {}
) {
  const store = loadProjectStore(storePath)
  const project = store.projects.find((p) => p.id === projectId)
  if (!project) return { ok: false, error: `未找到项目 ${projectId}` }

  let sessions = []
  if (typeof memfwSessionsProvider === 'function') {
    sessions = await memfwSessionsProvider()
  } else {
    const bin = resolveMemfwBin()
    if (!bin || !fs.existsSync(vaultRoot)) {
      return { ok: false, error: 'memfw 不可用或 vault 不存在' }
    }
    try {
      const { stdout } = await execFileAsync(bin, ['conversations', 'list', '-r', vaultRoot, '--limit', '80'], {
        env: { ...process.env, PATH: DEFAULT_PATH },
        timeout: 12_000,
        maxBuffer: 2 * 1024 * 1024
      })
      const parsed = JSON.parse(String(stdout || '[]').trim() || '[]')
      sessions = Array.isArray(parsed) ? parsed : parsed?.sessions || parsed?.items || []
    } catch (err) {
      return { ok: false, error: String(err?.message || err).slice(0, 160) }
    }
  }

  let matched = sessions
    .filter((s) => s && (s.session_id || s.id) && matchSessionToProject(s, project, store.overrides))
    .slice(0, 3)

  // Fallback: full-text `memfw conversations search` finds cwd-less / untitled sessions discussing this project
  if (matched.length < 2 && typeof memfwSessionsProvider !== 'function') {
    const bin = resolveMemfwBin()
    const query = project.keywords?.[0] || project.name
    if (bin && query && fs.existsSync(vaultRoot)) {
      try {
        const { stdout } = await execFileAsync(
          bin,
          ['conversations', 'search', query, '-r', vaultRoot, '--limit', '6'],
          { env: { ...process.env, PATH: DEFAULT_PATH }, timeout: 30_000, maxBuffer: 2 * 1024 * 1024 }
        )
        const parsed = JSON.parse(String(stdout || '[]').trim() || '[]')
        const hits = Array.isArray(parsed) ? parsed : parsed?.results || parsed?.hits || parsed?.turns || []
        const seenIds = new Set(matched.map((x) => String(x.session_id || x.id)))
        for (const h of hits) {
          const sid = String(h?.session_id || h?.sessionId || '').trim()
          if (!sid || seenIds.has(sid)) continue
          seenIds.add(sid)
          matched.push({
            session_id: sid,
            app: h.app || h.source || 'agent',
            title: h.title || h.session_title || `${h.app || 'agent'} · ${sid.slice(0, 8)}`
          })
          if (matched.length >= 6) break
        }
      } catch {
        // fail-open
      }
    }
  }

  if (matched.length === 0) {
    return { ok: true, skipped: true, reason: 'no_matching_sessions', projectId }
  }

  const sessionIds = matched.map((s) => String(s.session_id || s.id))
  const agents = Array.from(new Set(matched.map((s) => String(s.app || s.source || 'agent'))))
  const existing = readProjectBrief(projectId, briefsDir)
  if (
    !force &&
    existing &&
    JSON.stringify(existing.sourceSessionIds) === JSON.stringify(sessionIds)
  ) {
    return { ok: true, skipped: true, reason: 'up_to_date', brief: existing }
  }

  // Also pull top curated long-term memories from `memfw recall` for this project (high-signal anchor!)
  const rawSections = []
  const bin = resolveMemfwBin()
  if (typeof memfwSessionsProvider !== 'function' && bin && fs.existsSync(vaultRoot)) {
    const query = project.keywords?.[0] || project.name
    try {
      const { stdout } = await execFileAsync(
        bin,
        ['recall', query, '-r', vaultRoot, '-n', '4', '--json'],
        { env: { ...process.env, PATH: DEFAULT_PATH }, timeout: 10_000, maxBuffer: 1024 * 1024 }
      )
      const parsed = JSON.parse(String(stdout || '{}').trim() || '{}')
      const hits = Array.isArray(parsed?.results) ? parsed.results : []
      if (hits.length > 0) {
        // Hydrate top 3 recall hits via `memfw show <id>` so the brief contains real decisions, not just IDs
        const hydrated = await Promise.all(
          hits.slice(0, 3).map(async (h) => {
            const id = String(h?.id || h?.memory_id || '').trim()
            let snippet = String(h.snippet || h.summary || h.content || '').replace(/\s+/g, ' ').trim()
            if (!snippet && id) {
              try {
                const { stdout: bodyOut } = await execFileAsync(
                  bin,
                  ['show', id, '-r', vaultRoot],
                  { env: { ...process.env, PATH: DEFAULT_PATH }, timeout: 5000, maxBuffer: 512 * 1024 }
                )
                snippet = String(bodyOut || '')
                  .replace(/^---[\s\S]*?---\s*/, '')
                  .replace(/\s+/g, ' ')
                  .trim()
                  .slice(0, 480)
              } catch {
                // keep metadata only
              }
            }
            return `- **${h.title || id}**: ${snippet || '(见记忆条目)'}`
          })
        )
        rawSections.push(`## [memfw 长期记忆] ${project.name}\n${hydrated.join('\n')}`)
      }
    } catch {
      // fail-open
    }
  }

  // Pull up to 3 high-signal redacted conversation handoffs (skip headless/empty subagent runs)
  let validHandoffCount = 0
  for (const s of matched) {
    if (validHandoffCount >= 3) break
    const sid = String(s.session_id || s.id)
    const app = String(s.app || s.source || 'agent')
    const title = String(s.title || sid.slice(0, 10))
    let text = ''
    try {
      if (typeof handoffProvider === 'function') {
        text = await handoffProvider(sid)
      } else if (bin) {
        const { stdout } = await execFileAsync(bin, ['conversations', 'handoff', sid, '-r', vaultRoot], {
          env: { ...process.env, PATH: DEFAULT_PATH },
          timeout: 12_000,
          maxBuffer: 2 * 1024 * 1024
        })
        text = String(stdout || '').trim()
      }
    } catch {
      // skip failed individual handoff
    }
    if (text && !isLowSignalHandoff(text)) {
      rawSections.push(`## [${app}] ${title}\n${text.slice(0, 1600)}`)
      validHandoffCount += 1
    }
  }

  if (rawSections.length === 0) {
    return { ok: false, error: '匹配的会话均为空/低信息量，未能生成简报' }
  }

  let body = null
  if (useLlm) {
    body = await synthesizeBriefWithLlm({ projectName: project.name, rawSections, bridgeUrl })
  }
  if (!body) {
    body = `# ${project.name} · 异步跨 Agent 简报\n\n${rawSections.join('\n\n---\n\n')}`.slice(0, 1800)
  }

  const meta = {
    projectId: project.id,
    updatedAt: Date.now(),
    sessionCount: rawSections.length,
    sourceSessionIds: sessionIds,
    agents
  }
  fs.mkdirSync(briefsDir, { recursive: true })
  const outPath = briefPathFor(project.id, briefsDir)
  const tmp = `${outPath}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `<!-- brief-meta:${JSON.stringify(meta)} -->\n${body}\n`, 'utf8')
  fs.renameSync(tmp, outPath)

  return {
    ok: true,
    skipped: false,
    brief: readProjectBrief(project.id, briefsDir)
  }
}
