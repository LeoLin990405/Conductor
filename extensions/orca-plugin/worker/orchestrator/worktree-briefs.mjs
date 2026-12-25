import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  DEFAULT_MEMFW_VAULT,
  PROJECT_BRIEFS_DIR,
  PROJECT_HUB_STORE_PATH,
  listProjectsWithBriefs,
  matchProjectForWorktreePath,
  readProjectBrief,
  refreshProjectBrief,
  registerLocalFolderProject,
  resolveMemfwBin
} from '../knowledge/index.mjs'
import { getBlockedFleetHosts, getFleetHosts, parseModelIdentity } from '../runtime/index.mjs'
import { ORCA_BIN, ORCA_DEFAULT_PATH, probeLocalQwenReachable } from './roster-quota.mjs'

const execFileAsync = promisify(execFile)

export async function runOrcaJson(args, { timeoutMs = 20_000 } = {}) {
  let stdout = ''
  let stderr = ''
  try {
    const out = await execFileAsync(ORCA_BIN, [...args, '--json'], {
      env: { ...process.env, PATH: ORCA_DEFAULT_PATH },
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024
    })
    stdout = out.stdout
    stderr = out.stderr
  } catch (err) {
    // orca --json writes structured { ok: false, error: { code, message } } to stdout with exit code 1
    const rawOut = String(err?.stdout || '').trim()
    if (rawOut) {
      try {
        const parsedErr = JSON.parse(rawOut)
        if (parsedErr?.error?.message) {
          const clean = new Error(parsedErr.error.message)
          if (parsedErr.error.code) clean.code = parsedErr.error.code
          throw clean
        }
      } catch (inner) {
        if (inner && inner !== err && inner.code) throw inner
        if (inner && inner.message && !inner.message.includes('JSON')) throw inner
      }
    }
    const fallbackMsg = String(err?.stderr || err?.message || err).trim()
    throw new Error(fallbackMsg.slice(0, 320))
  }
  const text = String(stdout || '').trim()
  if (!text) {
    throw new Error(String(stderr || 'Empty output from orca CLI').trim())
  }
  const parsed = JSON.parse(text)
  if (parsed?.ok === false) {
    const clean = new Error(parsed?.error?.message || JSON.stringify(parsed?.error || parsed))
    if (parsed?.error?.code) clean.code = parsed.error.code
    throw clean
  }
  return parsed?.result ?? parsed
}

const GENERIC_WT_NAMES = new Set(['~', 'main', 'master', 'tmp', 'private', 'home', 'default'])

/**
 * Extract the repository name from a Git remote URL (HTTPS, SSH, or SCP-style).
 */
export function parseGitRemoteRepoName(remoteUrl) {
  const raw = String(remoteUrl || '').trim().replace(/\/+$/, '')
  if (!raw) return null
  const withoutGit = raw.replace(/\.git$/i, '')
  const seg = withoutGit.split(/[/:]/).filter(Boolean).pop() || ''
  if (!seg || seg === '.' || seg === '..') return null
  return seg
}

/**
 * Synchronously read the Git remote repository name (`origin`, or first remote)
 * from `<dirPath>/.git/config` — supporting both standard repos and linked worktrees.
 */
export function readGitRemoteRepoName(dirPath) {
  const target = String(dirPath || '').trim()
  if (!target) return null
  try {
    const dotGit = path.join(target, '.git')
    if (!fs.existsSync(dotGit)) return null
    const st = fs.statSync(dotGit)
    let configPath = null
    if (st.isDirectory()) {
      configPath = path.join(dotGit, 'config')
    } else if (st.isFile()) {
      const content = fs.readFileSync(dotGit, 'utf8')
      const m = content.match(/^gitdir:\s*(.+)$/m)
      if (m) {
        const gitDir = path.resolve(target, m[1].trim())
        const commonDirFile = path.join(gitDir, 'commondir')
        if (fs.existsSync(commonDirFile)) {
          const commonRel = fs.readFileSync(commonDirFile, 'utf8').trim()
          configPath = path.join(path.resolve(gitDir, commonRel), 'config')
        } else {
          configPath = path.join(gitDir, 'config')
        }
      }
    }
    if (!configPath || !fs.existsSync(configPath)) return null
    const cfg = fs.readFileSync(configPath, 'utf8')
    let currentRemote = null
    let originUrl = null
    let firstRemoteUrl = null
    for (const line of cfg.split(/\r?\n/)) {
      const sec = line.match(/^\s*\[\s*remote\s+"([^"]+)"\s*\]/)
      if (sec) {
        currentRemote = sec[1]
        continue
      }
      if (/^\s*\[/.test(line)) {
        currentRemote = null
        continue
      }
      if (currentRemote) {
        const urlMatch = line.match(/^\s*url\s*=\s*(.+)$/)
        if (urlMatch) {
          const url = urlMatch[1].trim()
          if (!firstRemoteUrl) firstRemoteUrl = url
          if (currentRemote === 'origin') {
            originUrl = url
            break
          }
        }
      }
    }
    const pickedUrl = originUrl || firstRemoteUrl
    const repoName = parseGitRemoteRepoName(pickedUrl)
    return repoName ? { repoName, remoteUrl: pickedUrl } : null
  } catch {
    return null
  }
}

/**
 * Format a human-honest worktree display name: when a local folder name diverges
 * from its actual Git remote repo name (e.g. folder `my-checkout` -> `Conductor-dev.git`),
 * surface the true repo name first so the UI never misleads the user.
 */
export function formatWorktreeDisplayName({ path: wtPath = '', rawName = '', branch = '', remoteRepoName = null } = {}) {
  const base = path.basename(String(wtPath || '').trim())
  const cleanRaw = String(rawName || '').trim()
  const cleanBranch = String(branch || '').trim()
  const cleanRemote = String(remoteRepoName || '').trim()
  const diverged = Boolean(cleanRemote && base && cleanRemote.toLowerCase() !== base.toLowerCase())
  const repoLabel = diverged ? `${cleanRemote} (目录: ${base})` : cleanRemote || base

  if (cleanRaw && !['main', 'master'].includes(cleanRaw.toLowerCase()) && cleanRaw.toLowerCase() !== base.toLowerCase()) {
    if (repoLabel) {
      const lowRaw = cleanRaw.toLowerCase()
      const lowRepo = (cleanRemote || base).toLowerCase()
      const alreadyHasRepo =
        lowRaw === lowRepo ||
        lowRaw.startsWith(`${lowRepo} `) ||
        lowRaw.startsWith(`${lowRepo}·`) ||
        lowRaw.startsWith(`${lowRepo}/`) ||
        lowRaw.includes(`(${lowRepo})`)
      return alreadyHasRepo && !diverged ? cleanRaw : `${repoLabel} · ${cleanRaw}`
    }
    return cleanRaw
  }
  const suffix = cleanRaw || cleanBranch
  if (repoLabel && suffix && suffix.toLowerCase() !== repoLabel.toLowerCase() && suffix.toLowerCase() !== base.toLowerCase()) {
    return `${repoLabel} · ${suffix}`
  }
  return repoLabel || cleanRaw || ''
}

/**
 * Resolve a concrete Orca --worktree selector (id:... or path:...) so `orca agent launch`
 * never fails with `No Orca workspace contains the current directory: /` when launched from a plugin worker.
 */
export function resolveTargetWorktreeSelector({
  selector = 'active',
  goal = '',
  worktrees = [],
  focusedWorkspace = null
} = {}) {
  const clean = String(selector || '').trim()
  if (clean && clean !== 'active' && clean !== 'current') {
    return clean
  }
  const list = Array.isArray(worktrees) ? worktrees : []
  const homeDir = os.homedir()
  const isRealProjectWt = (w) => {
    const p = String(w?.path || '').trim()
    if (!p || p === homeDir || p === '/tmp' || p === '/private/tmp') return false
    return true
  }
  const realList = list.filter(isRealProjectWt)

  // 1. If the user's goal explicitly names a registered project/repo name (e.g. "conductor", "memfw"), match it directly
  const goalLower = String(goal || '').toLowerCase()
  if (goalLower && realList.length > 0) {
    const candidates = []
    for (const w of realList) {
      const base = path.basename(String(w.path || '')).trim()
      const remoteName = String(w.remoteRepoName || '').trim()
      let bestScore = 0
      if (remoteName && remoteName.length >= 2 && !GENERIC_WT_NAMES.has(remoteName.toLowerCase())) {
        const escapedRemote = remoteName.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        if (new RegExp(`(^|[^a-z0-9_-])${escapedRemote}($|[^a-z0-9_-])`, 'i').test(goalLower)) {
          bestScore = Math.max(bestScore, remoteName.length + 25 + (w.isMain ? 10 : 0))
        }
      }
      if (base && base.length >= 2 && !GENERIC_WT_NAMES.has(base.toLowerCase())) {
        const escaped = base.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        if (new RegExp(`(^|[^a-z0-9_-])${escaped}($|[^a-z0-9_-])`, 'i').test(goalLower)) {
          // If this folder's true Git remote repo has a DIFFERENT name, penalize folder-name-only matches
          const mismatchPenalty = remoteName && remoteName.toLowerCase() !== base.toLowerCase() ? -15 : 0
          bestScore = Math.max(bestScore, base.length + mismatchPenalty + (w.isMain ? 10 : 0))
        }
      }
      if (bestScore > 0) {
        candidates.push({ w, score: bestScore })
      }
    }
    if (candidates.length > 0) {
      candidates.sort((a, b) => b.score - a.score)
      const best = candidates[0].w
      return best.id ? `id:${best.id}` : `path:${best.path}`
    }
  }

  // 2. Focused workspace tracked by Orca host (match by id, exact path, or normalized repo basename)
  const focusedId = String(focusedWorkspace?.workspaceId || '').trim()
  const focusedPath = String(focusedWorkspace?.path || '').trim()
  if (focusedId) {
    const byId = realList.find((w) => w.id === focusedId)
    if (byId) return byId.id ? `id:${byId.id}` : `path:${byId.path}`
  }
  if (focusedPath && focusedPath !== '/' && focusedPath !== homeDir) {
    const cleanFocused = focusedPath.replace(/\/+$/, '')
    const hit = list.find((w) => String(w.path || '').replace(/\/+$/, '') === cleanFocused)
    if (hit?.id) return `id:${hit.id}`
    return `path:${cleanFocused}`
  }
  const focusedName = String(focusedWorkspace?.project || focusedWorkspace?.displayName || '').trim().toLowerCase()
  if (focusedName && !GENERIC_WT_NAMES.has(focusedName) && focusedName !== '~') {
    const hit = realList.find((w) => {
      const base = path.basename(String(w.path || '')).toLowerCase()
      const dn = String(w.displayName || '').toLowerCase()
      return base === focusedName || dn === focusedName || dn.startsWith(`${focusedName} `)
    })
    if (hit) return hit.id ? `id:${hit.id}` : `path:${hit.path}`
  }

  // 3. Fallback to first real project worktree
  if (realList.length > 0) {
    const first = realList[0]
    return first.id ? `id:${first.id}` : `path:${first.path}`
  }
  if (list.length > 0) {
    return list[0].id ? `id:${list[0].id}` : `path:${list[0].path}`
  }
  return null
}

/**
 * Extract unique GitHub PR or Issue URLs from an agent's output for Orca workspace reference linking.
 */
export function extractReferenceUrls(text) {
  const raw = String(text || '')
  const re = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:pull|issues)\/\d+/g
  const hits = raw.match(re) || []
  return Array.from(new Set(hits)).slice(0, 5)
}

export function extractPrNumber(prRefs) {
  for (const ref of prRefs || []) {
    const m = /\/pull\/(\d+)\b|#(\d+)\b/.exec(String(ref || ''))
    if (m) return Number(m[1] || m[2])
  }
  return null
}

/**
 * Build CLI arguments for `orca worktree set` so Orca's native left sidebar displays
 * human-readable names, board status, summary comments, PR links, and unread dots.
 */
export function buildWorktreeSetArgs({
  selector,
  status = null,
  displayName = null,
  comment = null,
  prNumber = null,
  unread = false
} = {}) {
  const sel = String(selector || '').trim()
  if (!sel || sel === 'active') return null
  const args = ['worktree', 'set', '--worktree', sel]
  if (displayName && String(displayName).trim()) {
    args.push('--display-name', String(displayName).trim().slice(0, 42))
  }
  if (status && ['todo', 'in-progress', 'in-review', 'completed'].includes(status)) {
    args.push('--workspace-status', status)
  }
  if (comment && String(comment).trim()) {
    args.push('--comment', String(comment).trim().slice(0, 180))
  }
  if (Number.isInteger(prNumber) && prNumber > 0) {
    args.push('--pr', String(prNumber))
  }
  if (unread) {
    args.push('--unread')
  }
  return args.length > 4 ? args : null
}

/**
 * Capture a compact git status + diff stat snapshot from a worktree path (strictly fail-open).
 */
export async function captureWorktreeDiffStat(worktreePath, { timeoutMs = 4500 } = {}) {
  const dir = String(worktreePath || '').trim()
  if (!dir || !fs.existsSync(dir)) return null
  try {
    const [{ stdout: statusOut }, { stdout: diffOut }] = await Promise.all([
      execFileAsync('git', ['-C', dir, 'status', '--short'], { timeout: timeoutMs, maxBuffer: 512 * 1024 }),
      execFileAsync('git', ['-C', dir, 'diff', '--stat', 'HEAD'], { timeout: timeoutMs, maxBuffer: 512 * 1024 })
    ])
    const statusLines = String(statusOut || '').trim().split('\n').filter(Boolean).slice(0, 12)
    const diffLines = String(diffOut || '').trim().split('\n').filter(Boolean).slice(-12)
    if (statusLines.length === 0 && diffLines.length === 0) return null
    const parts = []
    if (diffLines.length > 0) parts.push(diffLines.join('\n'))
    else if (statusLines.length > 0) parts.push(statusLines.join('\n'))
    return parts.join('\n').slice(0, 900)
  } catch {
    return null
  }
}

export function findWorktreeBySelector(worktrees = [], selector = '') {
  if (!Array.isArray(worktrees) || !selector) return null
  return (
    worktrees.find((w) => `id:${w.id}` === selector || w.id === selector || w.path === selector) || null
  )
}

export function resolveWorktreePath({ task = null, mission = null, worktrees = [] } = {}) {
  if (task?.isolatedWorktreePath) return task.isolatedWorktreePath
  const sel = mission?.worktreeSelector
  if (sel?.startsWith('path:')) return sel.slice(5)
  if (sel?.startsWith('id:')) return worktrees.find((w) => w.id === sel.slice(3))?.path || null
  return worktrees[0]?.path || null
}

const CORE_MODEL_PROBE_AGENTS = Object.freeze(['claude', 'codex', 'grok', 'dsh', 'pi', 'omp', 'antigravity'])
const SKIP_DYNAMIC_MODEL_PROBE_AGENTS = new Set(['opencode'])
const DEFAULT_ZCODE_FALLBACK_MODELS = Object.freeze(['zai/glm-5.4', 'zai/glm-5.3', 'zai/glm-5.1', 'zai/glm-4.7'])

/**
 * Best-effort read-only probe of local `~/.zcode/v2/provider_config.json` (reads ONLY
 * non-secret `modelId` strings, refuses symlinks) merged with known Z.AI GLM models so
 * ZCode (`glm-53`) always has live model suggestions even when `orca agent models --agent zcode`
 * reports unsupported.
 */
export function probeZcodeLocalModels({
  configPath = path.join(os.homedir(), '.zcode', 'v2', 'provider_config.json'),
  fallbackModels = DEFAULT_ZCODE_FALLBACK_MODELS
} = {}) {
  const discovered = []
  const seen = new Set()
  const pushModel = (rawId, isDefault = false) => {
    const clean = String(rawId || '').trim()
    if (!clean || !/^[a-zA-Z0-9._:/-]{2,80}$/.test(clean)) return
    const normalized = clean.includes('/') ? clean.toLowerCase() : `zai/${clean.toLowerCase()}`
    if (seen.has(normalized)) return
    seen.add(normalized)
    const shortLabel = normalized.includes('/') ? normalized.split('/').slice(1).join('/') : normalized
    discovered.push({
      id: normalized,
      label: isDefault ? `${shortLabel} (本地默认)` : shortLabel,
      isDefault: Boolean(isDefault),
      provider: normalized.split('/')[0],
      model: shortLabel,
      efforts: ['low', 'high', 'max']
    })
  }
  try {
    if (configPath && fs.existsSync(configPath)) {
      const st = fs.lstatSync(configPath)
      if (!st.isSymbolicLink() && st.isFile() && st.size <= 512 * 1024) {
        const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'))
        const walk = (node, depth = 0) => {
          if (!node || typeof node !== 'object' || depth > 5) return
          if (Array.isArray(node)) {
            for (const item of node) walk(item, depth + 1)
            return
          }
          for (const [k, v] of Object.entries(node)) {
            if (/key|token|secret|pass|auth|cookie/i.test(k)) continue
            if (typeof v === 'string' && /^model(?:id|name)?$/i.test(k)) {
              pushModel(v, discovered.length === 0)
            } else if (v && typeof v === 'object') {
              walk(v, depth + 1)
            }
          }
        }
        walk(parsed)
      }
    }
  } catch {
    // non-fatal: fall through to static Z.AI models
  }
  for (const fb of Array.isArray(fallbackModels) ? fallbackModels : []) {
    pushModel(fb, discovered.length === 0)
  }
  return discovered.slice(0, 12)
}

const DEFAULT_QWEN_FALLBACK_MODELS = Object.freeze([
  'qwen3.8-max',
  'qwen4-max',
  'qwen3.7-plus',
  'qwen3.6-plus',
  'qwen3.5-plus'
])

/**
 * Best-effort read-only probe of local `~/.qwen/settings.json` (reads ONLY non-secret
 * `model.name` and `modelProviders.openai[].id`, refuses symlinks, never reads keys/envKeys)
 * so Qwen Code (`qwen-code`) always reflects the user's real configured default & models.
 */
export function probeQwenLocalModels({
  configPath = path.join(os.homedir(), '.qwen', 'settings.json'),
  fallbackModels = DEFAULT_QWEN_FALLBACK_MODELS
} = {}) {
  const discovered = []
  const seen = new Set()
  const pushModel = (rawId, isDefault = false) => {
    const clean = String(rawId || '').trim()
    if (!clean || !/^[a-zA-Z0-9._:/-]{2,80}$/.test(clean)) return
    const key = clean.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    discovered.push({
      id: clean,
      label: isDefault ? `${clean} (本地默认)` : clean,
      isDefault: Boolean(isDefault),
      model: clean,
      efforts: []
    })
  }
  try {
    if (configPath && fs.existsSync(configPath)) {
      const st = fs.lstatSync(configPath)
      if (!st.isSymbolicLink() && st.isFile() && st.size <= 512 * 1024) {
        const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'))
        const defaultName =
          typeof parsed?.model === 'string'
            ? parsed.model
            : parsed?.model && typeof parsed.model === 'object'
              ? parsed.model.name || parsed.model.id || ''
              : ''
        if (defaultName) pushModel(defaultName, true)
        const providers = parsed?.modelProviders && typeof parsed.modelProviders === 'object' ? parsed.modelProviders : {}
        for (const list of Object.values(providers)) {
          if (!Array.isArray(list)) continue
          for (const entry of list) {
            if (!entry || typeof entry !== 'object') continue
            const mid = typeof entry.id === 'string' ? entry.id.trim() : ''
            if (mid && /^qwen/i.test(mid)) {
              pushModel(mid, discovered.length === 0)
            }
          }
        }
      }
    }
  } catch {
    // non-fatal: fall through to static Qwen fallback list
  }
  for (const fb of Array.isArray(fallbackModels) ? fallbackModels : []) {
    pushModel(fb, discovered.length === 0)
  }
  return discovered.slice(0, 12)
}

/**
 * Probe installed Orca ACP agent models (dynamically merging `orca agent installed` IDs
 * so newly installed vendor CLIs are discovered automatically) + optional local `pi --list-models`
 * + local `~/.zcode` config models.
 */
export async function probeInstalledAgentModels({
  orcaRunner = runOrcaJson,
  prevModels = {},
  installedAgents = null
} = {}) {
  const dynamicList = Array.isArray(installedAgents)
    ? installedAgents
        .map((id) => String(id || '').trim().toLowerCase())
        .filter((id) => id && /^[a-z0-9._-]{1,48}$/.test(id) && !SKIP_DYNAMIC_MODEL_PROBE_AGENTS.has(id))
    : []
  const probeAgents = Array.from(new Set([...CORE_MODEL_PROBE_AGENTS, ...dynamicList])).slice(0, 16)
  const modelResults = await Promise.allSettled(
    probeAgents.map((aid) => orcaRunner(['agent', 'models', '--agent', aid], { timeoutMs: 8000 }))
  )
  const nextMap = { ...prevModels }
  for (let i = 0; i < probeAgents.length; i += 1) {
    const aid = probeAgents[i]
    const res = modelResults[i]
    if (res.status === 'fulfilled' && Array.isArray(res.value?.models) && res.value.models.length > 0) {
      nextMap[aid] = res.value.models.slice(0, 20).map((m) => {
        const identity = parseModelIdentity(m?.id)
        return {
          id: m.id,
          label: m.label || m.id,
          isDefault: Boolean(m.isDefault),
          ...(identity?.provider ? { provider: identity.provider } : {}),
          ...(identity?.model ? { model: identity.model } : {}),
          efforts: Array.isArray(m.efforts) ? m.efforts.map((e) => e?.value || e).filter(Boolean) : []
        }
      })
    }
  }
  // Enrich `zcode` when `orca agent models --agent zcode` is unsupported
  if (!Array.isArray(nextMap.zcode) || nextMap.zcode.length === 0) {
    const zcodeModels = probeZcodeLocalModels()
    if (zcodeModels.length > 0) nextMap.zcode = zcodeModels
  }
  // Enrich `qwen-code` from local `~/.qwen/settings.json` (orca agent models does not list qwen-code)
  if (!Array.isArray(nextMap['qwen-code']) || nextMap['qwen-code'].length === 0) {
    const qwenModels = probeQwenLocalModels()
    if (qwenModels.length > 0) nextMap['qwen-code'] = qwenModels
  }
  // Best-effort `pi --list-models` enrichment (merges any models not already returned by `orca agent models --agent pi`)
  try {
    const { stdout } = await execFileAsync('pi', ['--list-models'], {
      timeout: 3000,
      env: { ...process.env, PATH: ORCA_DEFAULT_PATH }
    })
    const piModels = []
    for (const line of String(stdout || '').split(/\r?\n/).slice(1)) {
      const cols = line.trim().split(/\s+/)
      if (cols.length >= 2 && cols[0] && cols[1] && !cols[0].startsWith('-')) {
        piModels.push({
          id: `${cols[0]}/${cols[1]}`,
          label: `${cols[1]}${cols[2] ? ` (${cols[2]})` : ''}`,
          efforts: cols[4] === 'yes' ? ['low', 'medium', 'high', 'xhigh', 'max'] : []
        })
      }
    }
    if (piModels.length > 0) {
      const existing = Array.isArray(nextMap.pi) ? nextMap.pi : []
      const seenPi = new Set(existing.map((m) => m?.id).filter(Boolean))
      const merged = [...existing]
      for (const m of piModels) {
        if (!seenPi.has(m.id)) {
          seenPi.add(m.id)
          merged.push(m)
        }
      }
      nextMap.pi = merged.slice(0, 20)
    }
  } catch {
    // ignore if pi unavailable
  }
  return nextMap
}

/**
 * Discover installed agents, OpenCode models, Orca repos/worktrees (pruning hidden repos and dead paths),
 * and local Qwen reachability.
 */
export async function discoverOrcaEnvironment({
  orcaRunner = runOrcaJson,
  cachedAgentModels = {},
  lastModelProbeAt = 0,
  force = false,
  now = Date.now()
} = {}) {
  const isLiveHost = orcaRunner === runOrcaJson
  const [instRes, ocRes, wtRes, repoRes, localQwenRes] = await Promise.allSettled([
    orcaRunner(['agent', 'installed'], { timeoutMs: 8000 }),
    orcaRunner(['agent', 'models', '--agent', 'opencode'], { timeoutMs: 12000 }),
    orcaRunner(['worktree', 'list'], { timeoutMs: 8000 }),
    orcaRunner(['repo', 'list'], { timeoutMs: 8000 }),
    isLiveHost ? probeLocalQwenReachable() : Promise.resolve(null)
  ])

  const result = {
    discoveredAt: now,
    hasLocalQwen: false,
    localQwenReachable: null,
    hasInstalled: false,
    installed: null,
    hasOcModels: false,
    ocModels: null,
    agentModels: cachedAgentModels,
    lastModelProbeAt,
    hasWorktrees: false,
    worktrees: []
  }

  if (localQwenRes.status === 'fulfilled' && typeof localQwenRes.value === 'boolean') {
    result.hasLocalQwen = true
    result.localQwenReachable = localQwenRes.value
  }
  if (instRes.status === 'fulfilled' && Array.isArray(instRes.value?.agents)) {
    result.hasInstalled = true
    result.installed = instRes.value.agents.map((a) => a.id)
  }
  if (ocRes.status === 'fulfilled' && Array.isArray(ocRes.value?.models)) {
    result.hasOcModels = true
    result.ocModels = ocRes.value.models.map((m) => m.id)
  }
  if (force || lastModelProbeAt === 0 || now - lastModelProbeAt > 5 * 60_000) {
    result.lastModelProbeAt = now
    result.agentModels = await probeInstalledAgentModels({
      orcaRunner,
      prevModels: cachedAgentModels,
      installedAgents: result.installed
    })
  }

  const hiddenRepoIds = new Set()
  const hiddenRepoPaths = new Set()
  const repoNameById = new Map()
  if (repoRes.status === 'fulfilled' && Array.isArray(repoRes.value?.repos)) {
    for (const r of repoRes.value.repos) {
      if (!r || typeof r !== 'object') continue
      if (r.id && r.displayName) repoNameById.set(r.id, String(r.displayName).trim())
      if (r.hiddenAt) {
        if (r.id) hiddenRepoIds.add(r.id)
        if (r.path) hiddenRepoPaths.add(r.path)
      }
    }
  }
  if (wtRes.status === 'fulfilled' && Array.isArray(wtRes.value?.worktrees)) {
    const activeList = wtRes.value.worktrees.filter(
      (w) =>
        !w.isArchived &&
        !(w.repoId && hiddenRepoIds.has(w.repoId)) &&
        !(w.path && hiddenRepoPaths.has(w.path))
    )
    // On live hosts where real paths exist on disk, prune moved/deleted ghost worktrees;
    // keep synthetic mock paths intact in isolated unit tests.
    const hasRealDiskPaths = activeList.some((w) => w.path && fs.existsSync(w.path))
    const liveList = hasRealDiskPaths
      ? activeList.filter((w) => !w.path || fs.existsSync(w.path))
      : activeList
    result.hasWorktrees = true
    result.worktrees = liveList.map((w) => {
      const base = path.basename(w.path || '')
      const rawName = String(w.displayName || '').trim()
      const remoteInfo = w.path ? readGitRemoteRepoName(w.path) : null
      const remoteRepoName = remoteInfo?.repoName || (w.repoId ? repoNameById.get(w.repoId) || null : null)
      const prettyName =
        formatWorktreeDisplayName({
          path: w.path,
          rawName,
          branch: w.branch || '',
          remoteRepoName
        }) || base || w.id
      return {
        id: w.id,
        repoId: w.repoId || null,
        path: w.path,
        displayName: prettyName,
        folderName: base,
        remoteRepoName,
        branch: w.branch || '',
        isMain: Boolean(w.isMainWorktree)
      }
    })
  }
  return result
}

/**
 * Parallel worktree isolation: for secondary root steps in `parallel` strategy, create a dedicated
 * Orca child worktree (strictly fail-open: falls back to shared mission worktree on error).
 */
export async function ensureIsolatedParallelWorktree({
  mission,
  task,
  agent,
  cachedWorktrees = [],
  policy,
  orcaRunner = runOrcaJson
} = {}) {
  if (
    agent?.kind === 'direct-bridge' ||
    mission?.strategy !== 'parallel' ||
    policy?.isolateParallelWorktrees === false ||
    task?.dependsOn?.length !== 0 ||
    task?.isolatedWorktreePath ||
    task?.worktreeSelector
  ) {
    return null
  }
  const rootTasks = mission.tasks.filter((t) => t.dependsOn.length === 0)
  const rootIndex = rootTasks.findIndex((t) => t.key === task.key)
  if (rootIndex <= 0) return null

  const wtMatch = mission.worktreeSelector?.startsWith('id:')
    ? cachedWorktrees.find((w) => w.id === mission.worktreeSelector.slice(3))
    : cachedWorktrees[0]
  if (!wtMatch?.path) return null

  try {
    const wtName = `sa-${mission.id.slice(-6)}-${task.key}`.replace(/[^a-zA-Z0-9_-]/g, '-')
    const createArgs = ['worktree', 'create', '--repo', `path:${wtMatch.path}`, '--name', wtName, '--setup', 'skip']
    if (wtMatch.id) {
      createArgs.push('--parent-worktree', `id:${wtMatch.id}`)
    } else {
      createArgs.push('--no-parent')
    }
    const created = await orcaRunner(createArgs, { timeoutMs: 20_000 })
    const wt = created?.worktree || created?.result?.worktree || created
    if (wt?.id || wt?.path) {
      task.isolatedWorktreePath = wt.path || null
      task.worktreeSelector = wt.id ? `id:${wt.id}` : `path:${wt.path}`
      task.isIsolatedChildWorktree = true
      return task.worktreeSelector
    }
  } catch {
    // Strictly fail-open: fall back to shared mission worktree
  }
  return null
}

/**
 * Fail-open helper to update Orca's native left-sidebar worktree metadata.
 */
export function syncWorktreeSidebarStatus({
  orcaRunner = runOrcaJson,
  selector,
  status = null,
  displayName = null,
  comment = null,
  prNumber = null,
  unread = false
} = {}) {
  const setArgs = buildWorktreeSetArgs({ selector, status, displayName, comment, prNumber, unread })
  if (setArgs) {
    orcaRunner(setArgs, { timeoutMs: 6000 }).catch(() => {})
  }
}

/**
 * Update Orca left-sidebar worktree status, PR link, summary comment, and unread dot on mission settlement.
 */
export function settleMissionWorktreeSidebars({ mission, orcaRunner = runOrcaJson } = {}) {
  const agentsUsed = Array.from(new Set((mission?.tasks || []).map((t) => t.agentLabel).filter(Boolean))).join(' + ')
  const prNumber = extractPrNumber(mission?.prRefs)
  const selectors = Array.from(
    new Set(
      [mission?.worktreeSelector, ...(mission?.tasks || []).map((t) => t.worktreeSelector)].filter(
        (s) => s && s !== 'active'
      )
    )
  )
  for (const sel of selectors) {
    syncWorktreeSidebarStatus({
      orcaRunner,
      selector: sel,
      status: mission.status === 'done' ? 'in-review' : 'in-progress',
      comment:
        mission.status === 'done'
          ? `✅ Super-Agent 已完成 (${agentsUsed || '多智能体'}): ${mission.goal}`
          : `⚠️ Super-Agent 执行中断 (${agentsUsed || '多智能体'}): ${mission.goal}`,
      prNumber,
      unread: true
    })
  }
}

/**
 * Capture git diff stat (for non-review steps) and attach discovered GitHub PR/Issue URLs to Orca worktree.
 */
export async function captureAndAttachWorktreeArtifacts({
  mission,
  task,
  cachedWorktrees = [],
  diffCapturer = captureWorktreeDiffStat,
  orcaRunner = runOrcaJson
} = {}) {
  if (task.role !== 'review' && typeof diffCapturer === 'function') {
    const wtPath = resolveWorktreePath({ task, mission, worktrees: cachedWorktrees })
    if (wtPath) {
      try {
        const diffStat = await diffCapturer(wtPath)
        if (diffStat) task.diffStat = diffStat
      } catch {
        // fail-open
      }
    }
  }
  const refUrls = extractReferenceUrls(task.lastMessage)
  if (refUrls.length > 0) {
    task.referenceUrls = refUrls
    const refWtSel = task.worktreeSelector || mission.worktreeSelector
    for (const url of refUrls.slice(0, 2)) {
      const refArgs = ['reference', 'add', url]
      if (refWtSel && refWtSel !== 'active') refArgs.push('--worktree', refWtSel)
      await orcaRunner(refArgs, { timeoutMs: 6000 }).catch(() => {})
    }
  }
}

/**
 * Fetch top relevant redacted long-term memories from memfw (strict fail-open).
 */
export async function fetchMemfwRecall({
  query,
  vaultRoot = DEFAULT_MEMFW_VAULT,
  limit = 3,
  timeoutMs = 4500,
  memfwRunner = null
} = {}) {
  const q = String(query || '').trim().slice(0, 180)
  if (!q) return { ok: false, count: 0, block: '', titles: [] }
  try {
    let data = null
    if (typeof memfwRunner === 'function') {
      data = await memfwRunner(q, { vaultRoot, limit, timeoutMs })
    } else {
      const bin = resolveMemfwBin()
      if (!bin || !fs.existsSync(vaultRoot)) return { ok: false, count: 0, block: '', titles: [] }
      const { stdout } = await execFileAsync(bin, ['recall', q, '-r', vaultRoot, '-n', String(limit), '--json'], {
        env: { ...process.env, PATH: ORCA_DEFAULT_PATH },
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024
      })
      const trimmed = String(stdout || '').trim()
      if (!trimmed) return { ok: false, count: 0, block: '', titles: [] }
      data = JSON.parse(trimmed)
    }
    const hits = Array.isArray(data?.results) ? data.results.slice(0, limit) : []
    if (hits.length === 0) return { ok: true, count: 0, block: '', titles: [] }
    const titles = []
    const lines = []
    for (const h of hits) {
      const title = String(h?.title || h?.id || 'memory').trim()
      const snippet = String(h?.snippet || h?.summary || h?.content || '').trim().replace(/\s+/g, ' ').slice(0, 320)
      titles.push(title)
      lines.push(`- **${title}**：${snippet}`)
    }
    const block = `### memfw 相关长期记忆（已脱敏，供参考，以当前仓库为准）\n${lines.join('\n')}`.slice(0, 1400)
    return { ok: true, count: hits.length, block, titles }
  } catch {
    return { ok: false, count: 0, block: '', titles: [] }
  }
}

/**
 * Attach pre-computed async Project Brief (<1ms disk read) and memfw long-term memory recall to a mission.
 */
export async function attachMissionContext({
  mission,
  fallbackProjectId = null,
  cachedWorktrees = [],
  projectStorePath = PROJECT_HUB_STORE_PATH,
  briefsDir = PROJECT_BRIEFS_DIR,
  memfwVaultRoot = DEFAULT_MEMFW_VAULT,
  memfwRunner = null
} = {}) {
  const wt = findWorktreeBySelector(cachedWorktrees, mission.worktreeSelector)
  const targetProjId =
    mission.projectId ||
    fallbackProjectId ||
    (wt?.path ? matchProjectForWorktreePath(wt.path, projectStorePath)?.id : null)
  if (targetProjId) {
    mission.projectId = targetProjId
    const brief = readProjectBrief(targetProjId, briefsDir)
    if (brief?.content) {
      mission.projectBrief = {
        projectId: targetProjId,
        sessionCount: brief.sessionCount,
        updatedAt: brief.updatedAt,
        content: brief.content
      }
    }
  }
  if (!mission.memfwContext) {
    const recalled = await fetchMemfwRecall({
      query: mission.goal,
      vaultRoot: memfwVaultRoot,
      limit: 3,
      memfwRunner
    })
    if (recalled.count > 0) {
      mission.memfwContext = {
        count: recalled.count,
        titles: recalled.titles,
        block: recalled.block
      }
    }
  }
}

/**
 * Archive a mission's structured outcome into memfw fleet-vault.
 */
export async function saveMissionOutcomeToMemfw({
  mission,
  memfwVaultRoot = DEFAULT_MEMFW_VAULT,
  memfwAddRunner = null
} = {}) {
  const title = `[Conductor] ${String(mission?.goal || 'Mission').slice(0, 72)}`
  const stepLines = (mission?.tasks || []).map(
    (t, i) => `### ${i + 1}. ${t.title} (${t.agentLabel} · ${t.status})\n${(t.lastMessage || '(无输出)').slice(0, 700)}`
  )
  const body = [
    `项目: ${mission?.projectId || mission?.workspaceName || 'local'}`,
    `策略: ${mission?.summary || mission?.strategy}`,
    '',
    ...stepLines
  ].join('\n\n')

  try {
    if (typeof memfwAddRunner === 'function') {
      await memfwAddRunner({ title, body, vaultRoot: memfwVaultRoot })
    } else {
      const bin = resolveMemfwBin()
      if (!bin || !fs.existsSync(memfwVaultRoot)) {
        return { ok: false, error: 'memfw 不可用或 fleet-vault 不存在' }
      }
      await execFileAsync(
        bin,
        [
          'add',
          '-r',
          memfwVaultRoot,
          '--title',
          title,
          '--body',
          body,
          '--type',
          'mission-outcome',
          '--epistemic',
          'fact',
          '--apply'
        ],
        { env: { ...process.env, PATH: ORCA_DEFAULT_PATH }, timeout: 15_000, maxBuffer: 1024 * 1024 }
      )
    }
    return { ok: true, title }
  } catch (err) {
    return { ok: false, error: String(err?.stderr || err?.message || err).slice(0, 180) }
  }
}

/**
 * Stateful project-matching and async project brief controller extracted from createSuperAgentManager.
 */
export function createProjectBriefService({
  projectStorePath = PROJECT_HUB_STORE_PATH,
  briefsDir = PROJECT_BRIEFS_DIR,
  memfwVaultRoot = DEFAULT_MEMFW_VAULT,
  refreshEnvironment = async () => {},
  persistAndNotify = () => {},
  getSnapshot = () => ({})
} = {}) {
  let briefTimer = null
  let briefRefreshingId = null

  return {
    getRefreshingId() {
      return briefRefreshingId
    },

    listProjects() {
      return listProjectsWithBriefs({ storePath: projectStorePath, briefsDir })
    },

    matchProjectIdForWorktree(wt) {
      return wt?.path ? matchProjectForWorktreePath(wt.path, projectStorePath)?.id || null : null
    },

    readBrief(projectId) {
      const brief = readProjectBrief(projectId, briefsDir)
      return { ok: Boolean(brief), brief }
    },

    async refreshBrief(projectId, { force = true } = {}) {
      if (!projectId) return { ok: false, error: '请选择目标项目' }
      briefRefreshingId = projectId
      persistAndNotify()
      try {
        const res = await refreshProjectBrief(projectId, {
          force,
          vaultRoot: memfwVaultRoot,
          storePath: projectStorePath,
          briefsDir
        })
        return { ...res, snapshot: getSnapshot() }
      } finally {
        briefRefreshingId = null
        persistAndNotify()
      }
    },

    async registerFolder({ dirPath, name, keywords }) {
      const res = await registerLocalFolderProject({
        dirPath,
        name,
        keywords,
        registerInOrca: true,
        storePath: projectStorePath
      })
      await refreshEnvironment(true).catch(() => {})
      persistAndNotify()
      return { ...res, snapshot: getSnapshot() }
    },

    startAsyncBriefScheduler() {
      if (briefTimer) return
      const runSweep = async () => {
        const projects = listProjectsWithBriefs({ storePath: projectStorePath, briefsDir }).slice(0, 6)
        for (const p of projects) {
          await refreshProjectBrief(p.id, {
            force: false,
            vaultRoot: memfwVaultRoot,
            storePath: projectStorePath,
            briefsDir
          }).catch(() => {})
        }
        persistAndNotify()
      }
      // Gentle background sweep every 15 minutes (strictly idempotent: skips unchanged projects)
      briefTimer = setInterval(() => {
        runSweep().catch(() => {})
      }, 15 * 60 * 1000)
    },

    stopAsyncBriefScheduler() {
      if (briefTimer) {
        clearInterval(briefTimer)
        briefTimer = null
      }
    }
  }
}

const BROWSER_INTENT_RE =
  /\b(ego-browser|fleet-ego|ego-lite|browser|frontend|ui|e2e|webpage|scrape|scraping|localhost:\d+|screenshot|console error|dom)\b|前端|网页|浏览器|页面验收|交互验收|抓取|抓包|截图|登录态/i

const HOMELAB_INTENT_RE =
  /\b(homelab|crossdesk|tailscale|fleet-ego|sa-fleet|homelab-status)\b|远端机|远程主机|远程桌面|软路由|锁屏|跨机|机群|巡检/i

/**
 * Build concise, intent-gated Ego-lite & CrossDesk execution guidance for Super-Agent subtasks.
 * Returns null when the task is pure local backend/code work (zero prompt bloat).
 */
export function buildOpsRoutingGuidance(goal = '', taskPrompt = '') {
  const text = `${goal || ''}\n${taskPrompt || ''}`
  const fleetHosts = getFleetHosts()
  const blockedHosts = getBlockedFleetHosts()
  const mentionsConfiguredHost = fleetHosts.some(
    (h) => !h.isLocal && new RegExp(`\\b${h.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text)
  )
  const needsBrowser = BROWSER_INTENT_RE.test(text)
  const needsHomelab = HOMELAB_INTENT_RE.test(text) || mentionsConfiguredHost
  if (!needsBrowser && !needsHomelab) return null

  const egoNodes = fleetHosts.filter((h) => h.supportsEgo).map((h) => `\`${h.id}\`${h.role ? `(${h.role.split('·')[0].trim()})` : ''}`)
  const routerNodes = fleetHosts.filter((h) => h.os === 'router').map((h) => `\`${h.id}\``)
  const lines = ['### 执行平面与跨机路由规范（Ego-lite + CrossDesk）']
  if (needsBrowser) {
    lines.push(
      '- **浏览器统一走 Ego-lite**：网页交互与前端验收统一用 `ego-browser nodejs`（严禁触碰或关闭用户自有 TaskSpace，不用系统默认浏览器或独立 Playwright 替代）。',
      egoNodes.length > 0
        ? `- **已配置浏览器节点**：${egoNodes.join('、')}；远端节点用 \`~/bin/fleet-ego run <node>\`（若返回 \`LOCKED\` 先用 CrossDesk 解锁）。`
        : '- **浏览器节点**：通过 `~/bin/fleet-ego` 执行跨机浏览器任务（若返回 `LOCKED` 先用 CrossDesk 解锁）。'
    )
  }
  if (needsHomelab) {
    const redlines = ['严禁打印明文密码']
    if (blockedHosts.length > 0) redlines.unshift(`严禁连接已隔离主机（${blockedHosts.map((b) => `\`${b}\``).join('/')}）`)
    if (routerNodes.length > 0) redlines.push(`软路由（${routerNodes.join('/')}）仅走 Tailscale SSH`)
    lines.push(
      '- **双路协作**：命令/配置/服务/日志优先 Tailscale SSH 或 Orca `--environment`；弹窗/锁屏/桌面 GUI 核验才调 `crossdesk` MCP（Windows UIA 超时改用 `crossdesk_screenshot` + `crossdesk_action`），结束后必须 `crossdesk_disconnect`。',
      `- **安全红线**：${redlines.join('；')}。`
    )
  }
  return lines.join('\n')
}

/**
 * Assemble subtask prompt enriched with async Project Brief, memfw recall, upstream diffStat/summaries,
 * review verdict contract, and intent-gated ops routing guidance.
 */
export function buildEnrichedSubtaskPrompt(mission, task, agent) {
  let enrichedPrompt = task.prompt
  if (task.dependsOn.length === 0) {
    if (mission.projectBrief?.content) {
      enrichedPrompt = `${enrichedPrompt}\n\n---\n### 异步项目简报（来自原生 Agent 跨端讨论 · 已脱敏）\n${mission.projectBrief.content.slice(0, 1500)}`
    }
    if (mission.memfwContext?.block) {
      enrichedPrompt = `${enrichedPrompt}\n\n---\n${mission.memfwContext.block}`
    }
  }
  if (task.dependsOn.length > 0) {
    const upstreamSummaries = task.dependsOn
      .map((depKey) => mission.tasks.find((t) => t.key === depKey))
      .filter((d) => d && (d.lastMessage || d.diffStat))
      .map((d) => {
        const parts = [`### 前置步骤「${d.title}」（${d.agentLabel}）汇报：`]
        if (d.isolatedWorktreePath) parts.push(`独立 Worktree：\`${d.isolatedWorktreePath}\``)
        if (d.lastMessage) parts.push(d.lastMessage.slice(0, 2200))
        if (d.diffStat) parts.push(`\`\`\`\n${d.diffStat}\n\`\`\``)
        return parts.join('\n')
      })
    if (upstreamSummaries.length > 0) {
      enrichedPrompt = `${task.prompt}\n\n---\n${upstreamSummaries.join('\n\n')}`
    }
  }
  if (task.role === 'review' && !/VERDICT\s*:/i.test(enrichedPrompt)) {
    enrichedPrompt = `${enrichedPrompt}\n\n请在回复最后单独一行明确输出：\`VERDICT: APPROVE\`（通过）或 \`VERDICT: CHANGES_REQUESTED\`（需回炉修复，并列出必改项）。`
  }
  if (agent.kind !== 'direct-bridge') {
    const opsGuidance = buildOpsRoutingGuidance(mission.goal, task.prompt)
    if (opsGuidance && !enrichedPrompt.includes('执行平面与跨机路由规范')) {
      enrichedPrompt = `${enrichedPrompt}\n\n---\n${opsGuidance}`
    }
  }
  return enrichedPrompt
}

/**
 * Fallback reader for terminal-only Orca agents (e.g. zcode) via `orca terminal list/read --screen`.
 */
export async function readTerminalScreenFallback({ mission, task, showRes = null, orcaRunner = runOrcaJson } = {}) {
  try {
    let handle = showRes?.terminal?.handle || showRes?.handle || task.terminalHandle || null
    if (!handle) {
      const wtSel = task.worktreeSelector || mission.worktreeSelector
      const listArgs = ['terminal', 'list']
      if (wtSel && wtSel !== 'active') listArgs.push('--worktree', wtSel)
      const listRes = await orcaRunner(listArgs, { timeoutMs: 8000 })
      const terms = Array.isArray(listRes?.terminals) ? listRes.terminals : []
      const paneKey = String(showRes?.paneKey || showRes?.agent?.paneKey || '')
      const matched =
        (paneKey && terms.find((t) => paneKey.includes(t.tabId) || paneKey.includes(t.leafId))) ||
        terms.find((t) => t.agentIdentity === task.orcaAgent && !t.orphaned) ||
        terms.find((t) => t.agentIdentity === task.orcaAgent)
      handle = matched?.handle || null
    }
    if (!handle) return ''
    task.terminalHandle = handle
    const termRes = await orcaRunner(['terminal', 'read', '--terminal', handle, '--screen'], { timeoutMs: 8000 })
    const tail = termRes?.terminal?.tail || termRes?.tail
    if (Array.isArray(tail)) {
      const cleaned = tail
        .map((l) => String(l ?? '').trimEnd())
        .filter((l) => l.trim() && !/^[─━═]{8,}$/.test(l.trim()))
      return cleaned.join('\n').trim()
    }
    return String(termRes?.terminal?.text || termRes?.text || '').trim()
  } catch {
    return ''
  }
}
