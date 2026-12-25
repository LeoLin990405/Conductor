/**
 * memfw-briefs.mjs — Unified Knowledge Memory & Project Briefs module.
 *
 * Consolidates `memfw-bridge.mjs` (native closed-loop bridge between Orca Super-Agent and local `memfw`)
 * and `project-briefs.mjs` (Project Hub store, local folder registration, and async rolling project briefs).
 *
 * Design principles:
 * - Redacted data, NEVER instructions: every recalled memory / handoff is framed as reference data;
 *   current repository code & explicit user requests always take precedence.
 * - Hydrated recall: `memfw recall --json` returns metadata only (id/title/score), so we hydrate
 *   Top N hits in parallel via `memfw show <id> --json` to surface real architectural decisions.
 * - Strict fail-open on read; explicit human-confirmed writes on `addMemfwMemory` (never blind logs).
 * - Cross-App continuity via `memfw conversations list` + `memfw conversations handoff`.
 */

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  DEFAULT_MEMFW_PATH,
  DEFAULT_MEMFW_VAULT,
  SAFE_MEMFW_ID_RE,
  addMemfwMemory,
  auditMemfwPrivacy,
  classifyMemfwError,
  deleteMemfwMemory,
  extractDisplayTitleFromMemory,
  getMemfwHandoff,
  getMemfwHealth,
  getRelatedMemfwMemories,
  recallHydratedMemories,
  resolveMemfwBin,
  showMemfwMemory,
  supersedeMemfwMemory
} from './memfw-cli-adapter.mjs'

export {
  DEFAULT_MEMFW_VAULT,
  addMemfwMemory,
  auditMemfwPrivacy,
  classifyMemfwError,
  deleteMemfwMemory,
  extractDisplayTitleFromMemory,
  getMemfwHandoff,
  getMemfwHealth,
  getRelatedMemfwMemories,
  recallHydratedMemories,
  resolveMemfwBin,
  showMemfwMemory,
  supersedeMemfwMemory
}

const execFileAsync = promisify(execFile)

export const DEFAULT_TITLE_CACHE_PATH = path.join(os.homedir(), '.conductor', 'memfw-title-cache.json')
export const DEFAULT_LOCAL_QWEN_35B_URL = process.env.SA_LOCAL_TITLE_URL || 'http://127.0.0.1:8091/v1/chat/completions'
export const DEFAULT_LOCAL_QWEN_35B_MODEL = process.env.SA_LOCAL_TITLE_MODEL || 'qwen4-35b'
export const DEFAULT_OLLAMA_BASE_URL = process.env.SA_OLLAMA_URL || 'http://127.0.0.1:11434'

export const PROJECT_HUB_STORE_PATH = path.join(os.homedir(), '.conductor', 'project-hub.json')
export const PROJECT_BRIEFS_DIR = path.join(os.homedir(), '.conductor', 'project-briefs')
export const DEEPSEEK_PLANNER_URL = 'http://127.0.0.1:8093/deepseek/v1/chat/completions'
export const DEEPSEEK_PLANNER_MODEL = 'deepseek-flash' // local 8093 bridge alias (not an Orca ACP tuple ID)
export const STEPFUN_BRIDGE_URL = DEEPSEEK_PLANNER_URL
export const ORCA_BIN = '/opt/homebrew/bin/orca'

const DEFAULT_PATH = DEFAULT_MEMFW_PATH
const SAFE_ID_RE = SAFE_MEMFW_ID_RE
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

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

const sessionTitleCache = new Map() // `${sessionId}:${updatedAt}` -> { title, model, cachedAt }
let diskCacheLoaded = false
let resolvedLocalBackend = null // { kind: 'openai'|'ollama', url, model, checkedAt }

function loadDiskTitleCache(cachePath = DEFAULT_TITLE_CACHE_PATH) {
  if (diskCacheLoaded) return
  diskCacheLoaded = true
  try {
    if (!fs.existsSync(cachePath)) return
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'))
    if (parsed && typeof parsed === 'object') {
      for (const [k, v] of Object.entries(parsed)) {
        if (v && typeof v.title === 'string' && v.title.trim()) {
          sessionTitleCache.set(k, v)
        }
      }
    }
  } catch {
    // fail-open
  }
}

function saveDiskTitleCache(cachePath = DEFAULT_TITLE_CACHE_PATH) {
  try {
    const entries = Array.from(sessionTitleCache.entries()).slice(-300)
    const obj = Object.fromEntries(entries)
    fs.mkdirSync(path.dirname(cachePath), { recursive: true, mode: 0o700 })
    const tmp = `${cachePath}.${process.pid}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(tmp, cachePath)
  } catch {
    // fail-open
  }
}

function sanitizeSummarizedTitle(raw, maxChars = 26) {
  let s = String(raw || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
    .replace(/\r?\n+/g, ' ')
    .replace(/^[\s"'`「『【《(（\d.、\-*•]+/, '')
    .replace(/[\s"'`」』】》)）。.!?！？:：;；]+$/, '')
    .replace(/^标题[:：]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!s) return ''
  return s.length > maxChars ? `${s.slice(0, maxChars - 1)}…` : s
}

async function detectLocalQwenBackend({
  qwen35bUrl = DEFAULT_LOCAL_QWEN_35B_URL,
  qwen35bModel = DEFAULT_LOCAL_QWEN_35B_MODEL,
  ollamaBaseUrl = DEFAULT_OLLAMA_BASE_URL,
  fetchImpl = globalThis.fetch
} = {}) {
  const now = Date.now()
  if (resolvedLocalBackend && now - resolvedLocalBackend.checkedAt < 60_000) {
    return resolvedLocalBackend
  }
  if (typeof fetchImpl !== 'function') return null

  // 1. Primary: Local Qwen4-35B llama.cpp OpenAI-compatible endpoint (:8091)
  try {
    const modelsUrl = qwen35bUrl.replace(/\/chat\/completions\/?$/, '/models')
    const ac = new AbortController()
    const t = setTimeout(() => ac.abort(), 800)
    t.unref?.()
    try {
      const resp = await fetchImpl(modelsUrl, { method: 'GET', signal: ac.signal })
      if (resp && resp.ok) {
        resolvedLocalBackend = { kind: 'openai', url: qwen35bUrl, model: qwen35bModel, checkedAt: now }
        return resolvedLocalBackend
      }
    } finally {
      clearTimeout(t)
    }
  } catch {
    // try Ollama local Qwen next
  }

  // 2. Local fallback: Always-on Ollama local Qwen (prefer *35b* -> qwen3.5:9b -> qwen3:4b)
  try {
    const ac = new AbortController()
    const t = setTimeout(() => ac.abort(), 900)
    t.unref?.()
    try {
      const resp = await fetchImpl(`${ollamaBaseUrl.replace(/\/+$/, '')}/api/tags`, { method: 'GET', signal: ac.signal })
      if (resp && resp.ok) {
        const data = await resp.json()
        const names = (Array.isArray(data?.models) ? data.models : []).map((m) => String(m?.name || '')).filter(Boolean)
        const preferred =
          names.find((n) => /qwen.*35b/i.test(n)) ||
          names.find((n) => /^qwen3\.5/i.test(n)) ||
          names.find((n) => /^qwen4/i.test(n)) ||
          names.find((n) => /^qwen3/i.test(n)) ||
          names.find((n) => /qwen/i.test(n))
        if (preferred) {
          resolvedLocalBackend = {
            kind: 'ollama',
            url: `${ollamaBaseUrl.replace(/\/+$/, '')}/api/chat`,
            model: preferred,
            checkedAt: now
          }
          return resolvedLocalBackend
        }
      }
    } finally {
      clearTimeout(t)
    }
  } catch {
    // no local model running
  }

  resolvedLocalBackend = { kind: 'none', url: '', model: '', checkedAt: now }
  return resolvedLocalBackend
}

/**
 * Summarize a conversation's start + recent turns into a concise human-readable title
 * using local Qwen4-35B (:8091, primary) or local Ollama Qwen (fallback). Strict fail-open.
 */
export async function summarizeTitleWithLocalQwen({
  project = '',
  goalText = '',
  recentText = '',
  qwen35bUrl = DEFAULT_LOCAL_QWEN_35B_URL,
  qwen35bModel = DEFAULT_LOCAL_QWEN_35B_MODEL,
  ollamaBaseUrl = DEFAULT_OLLAMA_BASE_URL,
  fetchImpl = globalThis.fetch,
  timeoutMs = 7000
} = {}) {
  const cleanGoal = extractCleanConversationTitle(goalText, 240)
  const cleanRecent = extractCleanConversationTitle(recentText, 360)
  if (!cleanGoal && !cleanRecent) return null

  const backend = await detectLocalQwenBackend({ qwen35bUrl, qwen35bModel, ollamaBaseUrl, fetchImpl })
  if (!backend || backend.kind === 'none') return null

  const userLines = []
  if (project) userLines.push(`项目：${project}`)
  if (cleanGoal) userLines.push(`开始提问：${cleanGoal}`)
  if (cleanRecent && cleanRecent !== cleanGoal) userLines.push(`近期进展：${cleanRecent}`)
  const systemPrompt =
    '根据对话开头与近期进展，提炼1个8到18个中文字的简洁标题，准确概括当前真实主题（优先反映近期正在推进的核心事）。只输出标题本身，不要引号、编号、解释或句末标点。'

  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  timer.unref?.()
  try {
    if (backend.kind === 'openai') {
      const resp = await fetchImpl(backend.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer local' },
        body: JSON.stringify({
          model: backend.model,
          temperature: 0.2,
          max_tokens: 48,
          chat_template_kwargs: { enable_thinking: false },
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userLines.join('\n') }
          ]
        }),
        signal: ac.signal
      })
      if (!resp || !resp.ok) return null
      const data = await resp.json()
      const title = sanitizeSummarizedTitle(data?.choices?.[0]?.message?.content || '')
      return title ? { title, model: backend.model } : null
    }

    if (backend.kind === 'ollama') {
      const resp = await fetchImpl(backend.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: backend.model,
          stream: false,
          think: false,
          options: { temperature: 0.2, num_predict: 48 },
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userLines.join('\n') }
          ]
        }),
        signal: ac.signal
      })
      if (!resp || !resp.ok) return null
      const data = await resp.json()
      const title = sanitizeSummarizedTitle(data?.message?.content || '')
      return title ? { title, model: backend.model } : null
    }
    return null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

const TRIVIAL_PROBE_TITLE_RE = /^(?:ok|pong|hello|hi|test|ping|只回复\s*ok.*|只读回复\s*ok.*)$/i

export function isTrivialProbeTitle(title) {
  const s = String(title || '').trim()
  if (!s || s.length <= 3) return true
  return TRIVIAL_PROBE_TITLE_RE.test(s)
}

export function isReadableProjectName(name) {
  const s = String(name || '').trim()
  if (!s) return false
  const low = s.toLowerCase()
  if (low === 'outside-of-project' || low === '未归属项目' || low === 'home' || low === '~' || low === 'root') return false
  if (UUID_RE.test(s)) return false
  return true
}

export function extractCleanConversationTitle(rawText, maxChars = 48) {
  let s = String(rawText || '').trim()
  if (!s) return ''
  const ur = s.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i)
  if (ur && ur[1].trim()) {
    s = ur[1].trim()
  } else {
    s = s
      .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, ' ')
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, ' ')
      .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, ' ')
      .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, ' ')
      .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ')
      .replace(/<\/?[A-Z_]+>/g, ' ')
  }
  s = s
    .replace(/^\[只读规划模式[^\]]*\]\s*/i, '')
    .replace(/^#+\s*/, '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!s) return ''
  return s.length > maxChars ? `${s.slice(0, maxChars - 1)}…` : s
}

/**
 * List recent cross-App conversations indexed by memfw, prioritizing interactive sessions
 * matching the current focused workspace/project.
 */
export async function listMemfwConversations({
  projectHint = '',
  app = '',
  limit = 10,
  minTurns = 4,
  interactiveOnly = true,
  hydrateTitles = true,
  summarizeWithLocalQwen = undefined,
  titleSummarizer = null,
  titleCachePath = DEFAULT_TITLE_CACHE_PATH,
  vaultRoot = DEFAULT_MEMFW_VAULT,
  timeoutMs = 5500,
  execRunner = null
} = {}) {
  const runExec = execRunner || execFileAsync
  const useLocalQwen =
    summarizeWithLocalQwen !== undefined ? Boolean(summarizeWithLocalQwen) : execRunner === null
  if (!execRunner) loadDiskTitleCache(titleCachePath)
  let bin = 'memfw'
  if (!execRunner) {
    bin = resolveMemfwBin()
    if (!bin || !fs.existsSync(vaultRoot)) {
      return { ok: false, sessions: [], error: 'memfw 不可用或 vault 不存在' }
    }
  }
  const fetchLimit = Math.max(24, Math.min(80, Number(limit || 10) * 5))
  const args = [
    'conversations',
    'list',
    '-r',
    vaultRoot,
    '--as-app',
    'orca',
    '--with-archive-state',
    '--limit',
    String(fetchLimit)
  ]
  if (app && /^[a-zA-Z0-9._-]{1,32}$/.test(String(app))) {
    args.push('--app', String(app))
  }
  try {
    const { stdout } = await runExec(bin, args, {
      env: { ...process.env, PATH: DEFAULT_PATH },
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024
    })
    const parsed = JSON.parse(String(stdout || '{}'))
    const raw = Array.isArray(parsed?.sessions) ? parsed.sessions : []
    const hint = String(projectHint || '').trim().toLowerCase()
    const floorTurns = Math.max(2, Number(minTurns) || 4)
    const filtered = raw
      .filter((s) => {
        if (!s || !s.session_id) return false
        if (Number(s.turns || 0) < floorTurns) return false
        if (interactiveOnly && String(s.origin || '').toLowerCase() === 'automated') return false
        return true
      })
      .map((s) => {
        const rawProj = String(s.project || '').trim()
        const cwd = String(s.cwd || '').trim()
        const derivedProj = isReadableProjectName(rawProj)
          ? rawProj
          : isReadableProjectName(path.basename(cwd.replace(/\/+$/, '')))
            ? path.basename(cwd.replace(/\/+$/, ''))
            : ''
        const hay = `${rawProj} ${derivedProj} ${cwd}`.toLowerCase()
        const matchedProject = Boolean(hint && hint !== '~' && hint !== 'home' && hay.includes(hint))
        return {
          sessionId: String(s.session_id),
          app: String(s.app || 'unknown'),
          project: derivedProj,
          title: '',
          titleModel: '',
          cwd,
          turns: Number(s.turns || 0),
          origin: String(s.origin || 'interactive'),
          archived: Boolean(s.archived),
          updatedAt: s.updated_at || s.started_at || null,
          matchedProject
        }
      })
      .sort((a, b) => {
        if (a.matchedProject !== b.matchedProject) return a.matchedProject ? -1 : 1
        return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
      })
      .slice(0, Math.max(2, Math.min(24, (Number(limit) || 10) + 3)))

    let cacheDirty = false
    if (hydrateTitles && filtered.length > 0) {
      const summarizerFn =
        typeof titleSummarizer === 'function'
          ? titleSummarizer
          : useLocalQwen
            ? summarizeTitleWithLocalQwen
            : null

      // Step 1: Collect goal + recent turns in parallel for uncached sessions
      const uncached = []
      await Promise.all(
        filtered.map(async (s) => {
          const cacheKey = `${s.sessionId}:${s.updatedAt || ''}`
          const hit = sessionTitleCache.get(cacheKey)
          if (hit && hit.title && (!summarizerFn || hit.model)) {
            s.title = hit.title
            s.titleModel = hit.model || ''
            return
          }
          if (!SAFE_ID_RE.test(s.sessionId)) return

          let goalText = ''
          let recentText = ''
          try {
            // Prefer `handoff --format json` with 6144 bytes so long goals never truncate recent_turns / decisions
            const ho = await runExec(
              bin,
              [
                'conversations',
                'handoff',
                s.sessionId,
                '-r',
                vaultRoot,
                '--as-app',
                'orca',
                '--for',
                'orca',
                '--max-bytes',
                '6144',
                '--format',
                'json'
              ],
              {
                env: { ...process.env, PATH: DEFAULT_PATH },
                timeout: Math.min(3500, timeoutMs),
                maxBuffer: 512 * 1024
              }
            )
            const hJson = JSON.parse(String(ho?.stdout || '{}'))
            goalText = String(hJson?.system?.goal || '')
            const recentTurns = Array.isArray(hJson?.system?.recent_turns) ? hJson.system.recent_turns : []
            const decisions = Array.isArray(hJson?.system?.decisions) ? hJson.system.decisions : []
            const nextStep = String(hJson?.system?.next_step || '').trim()
            const recentParts = [
              ...recentTurns.map((t) => String(t?.text || '').trim()).filter(Boolean).slice(-2),
              ...(nextStep ? [nextStep] : []),
              ...decisions.slice(-1).map((d) => String(d || '').trim()).filter(Boolean)
            ]
            recentText = recentParts.join(' | ')
          } catch {
            // Fall back to `conversations get --start 0 --end 4`
          }

          if (!goalText && !recentText) {
            try {
              const res = await runExec(
                bin,
                ['conversations', 'get', s.sessionId, '-r', vaultRoot, '--start', '0', '--end', '4', '--max-bytes', '2400'],
                {
                  env: { ...process.env, PATH: DEFAULT_PATH },
                  timeout: Math.min(2800, timeoutMs),
                  maxBuffer: 512 * 1024
                }
              )
              const detail = JSON.parse(String(res?.stdout || '{}'))
              const turns = Array.isArray(detail?.turns) ? detail.turns : []
              const userTurn = turns.find((t) => t?.role === 'user' && extractCleanConversationTitle(t.text))
              const anyTurn = userTurn || turns.find((t) => extractCleanConversationTitle(t?.text))
              goalText = anyTurn ? String(anyTurn.text || '') : ''
            } catch {
              // fail-open per session
            }
          }

          uncached.push({ session: s, cacheKey, goalText, recentText })
        })
      )

      // Step 2: Summarize titles via local Qwen sequentially (prevents local GPU/llama.cpp queue contention; ~120ms each!)
      for (const item of uncached) {
        const { session: s, cacheKey, goalText, recentText } = item
        let finalTitle = ''
        let usedModel = ''
        if (summarizerFn && (goalText || recentText)) {
          try {
            const sum = await summarizerFn({
              project: s.project,
              goalText,
              recentText
            })
            if (sum?.title) {
              finalTitle = sum.title
              usedModel = sum.model || 'local-qwen'
            }
          } catch {
            // fail-open to heuristic extraction
          }
        }
        if (!finalTitle) {
          finalTitle = extractCleanConversationTitle(goalText || recentText, 48)
        }
        if (finalTitle) {
          s.title = finalTitle
          s.titleModel = usedModel
          sessionTitleCache.set(cacheKey, { title: finalTitle, model: usedModel, cachedAt: Date.now() })
          cacheDirty = true
        }
      }

      if (cacheDirty && !execRunner) {
        saveDiskTitleCache(titleCachePath)
      }
    }

    for (const s of filtered) {
      if (!s.title) {
        s.title = s.project ? `${s.project} 协作对话` : `${s.app} 历史会话`
      }
    }

    const finalSessions = filtered
      .filter((s) => !isTrivialProbeTitle(s.title))
      .slice(0, Math.max(1, Math.min(20, Number(limit) || 10)))

    return { ok: true, sessions: finalSessions }
  } catch (err) {
    return { ok: false, sessions: [], error: String(err?.stderr || err?.message || err).trim().slice(0, 220) }
  }
}

// ============================================================================
// Project Hub Store & Async Rolling Redacted Briefs (from project-briefs.mjs)
// ============================================================================

function normalizePath(p) {
  return String(p || '').replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
}

function safeSlug(id) {
  return String(id || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-').replace(/^-|-$/g, '') || 'project'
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
