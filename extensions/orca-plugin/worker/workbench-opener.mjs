import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const EXCLUDE_MARKER = '.orca/'
const EXCLUDE_COMMENT = '# Orca local plugin workbenches (auto-added, never committed)'

function isLocalHost(hostId) {
  return !hostId || hostId === 'local'
}

function normalizePosixRelPath(relPath) {
  return String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .split('/')
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .join('/')
}

function normalizeWorkspaceList(raw) {
  if (!raw) return []
  if (Array.isArray(raw)) return raw
  if (Array.isArray(raw.workspaces)) return raw.workspaces
  if (Array.isArray(raw.items)) return raw.items
  if (raw.value && Array.isArray(raw.value.workspaces)) return raw.value.workspaces
  return []
}

function workspaceMatchesId(row, targetId) {
  if (!row || !targetId) return false
  const rid = String(row.id || row.workspaceId || '')
  const tid = String(targetId)
  if (!rid) return false
  if (rid === tid) return true
  if (rid === `identity:${tid}` || tid === `identity:${rid}`) return true
  if (rid.endsWith(`::${tid}`) || tid.endsWith(`::${rid}`)) return true
  return false
}

/**
 * Append `.orca/` to a Git repo/worktree's local-only `info/exclude` file so local
 * custom-editor anchor files never pollute `.gitignore` or `git status`.
 * Works for both main repositories and linked Git worktrees via `rev-parse --git-path`.
 */
export async function ensureLocalGitExclude(
  workspacePath,
  entry = EXCLUDE_MARKER,
  { execFileFn = execFileAsync, fsMod = fs } = {}
) {
  if (!workspacePath) return { applied: false, reason: 'no_path' }
  try {
    const { stdout } = await execFileFn(
      'git',
      ['-C', workspacePath, 'rev-parse', '--git-path', 'info/exclude'],
      { timeout: 2000, windowsHide: true }
    )
    const raw = String(stdout || '').trim()
    if (!raw) return { applied: false, reason: 'not_git' }
    const excludePath = path.resolve(workspacePath, raw)
    fsMod.mkdirSync(path.dirname(excludePath), { recursive: true })
    let existing = ''
    try {
      existing = fsMod.readFileSync(excludePath, 'utf8')
    } catch {
      existing = ''
    }
    const bare = entry.replace(/\/+$/, '')
    const hasEntry = existing
      .split(/\r?\n/)
      .map((line) => line.trim())
      .some((line) => line === entry || line === bare || line === `/${entry}` || line === `/${bare}`)
    if (hasEntry) {
      return { applied: true, alreadyPresent: true, excludePath }
    }
    const prefix = existing && !existing.endsWith('\n') ? '\n' : ''
    const block = `${prefix}${existing ? '\n' : ''}${EXCLUDE_COMMENT}\n${entry}\n`
    fsMod.appendFileSync(excludePath, block, 'utf8')
    return { applied: true, alreadyPresent: false, excludePath }
  } catch {
    return { applied: false, reason: 'not_git_or_failed' }
  }
}

export function resolveWorkbenchTarget({
  workspaces = [],
  focusedContext = null,
  targetWorkspaceId = null,
  fileName,
  homeRelativePath,
  homeDir = os.homedir(),
  pathExists = (p) => fs.existsSync(p)
}) {
  const resolvedHome = path.resolve(homeDir)
  const isHomeDir = (p) => Boolean(p) && path.resolve(String(p)) === resolvedHome

  const localRows = workspaces.filter(
    (w) => w && isLocalHost(w.hostId) && w.path && pathExists(w.path)
  )
  const homeWorkspace =
    localRows.find((w) => isHomeDir(w.path) && w.kind === 'folder') ||
    localRows.find((w) => isHomeDir(w.path)) ||
    null

  let candidate = null
  if (targetWorkspaceId) {
    candidate = workspaces.find((w) => workspaceMatchesId(w, targetWorkspaceId)) || null
  }
  if (!candidate && focusedContext && typeof focusedContext === 'object') {
    const ctx = focusedContext.workspace || focusedContext.context || focusedContext
    const ctxId = ctx?.workspaceId || ctx?.id || null
    const ctxPath = ctx?.path || ctx?.rootPath || null
    if (ctxId) {
      candidate = workspaces.find((w) => workspaceMatchesId(w, ctxId)) || null
    }
    if (!candidate && ctxPath) {
      candidate = localRows.find((w) => path.resolve(w.path) === path.resolve(ctxPath)) || null
    }
  }
  if (!candidate) {
    candidate = workspaces.find((w) => w?.focused || w?.active) || homeWorkspace || localRows[0] || null
  }

  if (!candidate) return null

  const candidateId = candidate.id || candidate.workspaceId
  const candidateLocal =
    isLocalHost(candidate.hostId) && Boolean(candidate.path) && pathExists(candidate.path)

  if (candidateLocal) {
    if (isHomeDir(candidate.path)) {
      const relativePath = normalizePosixRelPath(homeRelativePath)
      return {
        workspaceId: candidateId,
        workspacePath: candidate.path,
        relativePath,
        absolutePath: path.join(candidate.path, ...relativePath.split('/')),
        needsGitExclude: false,
        fallbackToHome: false
      }
    }
    const relativePath = normalizePosixRelPath(`.orca/${fileName}`)
    return {
      workspaceId: candidateId,
      workspacePath: candidate.path,
      relativePath,
      absolutePath: path.join(candidate.path, ...relativePath.split('/')),
      needsGitExclude: true,
      fallbackToHome: false
    }
  }

  // Remote SSH/runtime workspace cannot be seeded via local fs; fall back to local `~` folder workspace.
  const fallback = homeWorkspace || localRows[0] || null
  if (!fallback) return null
  const fallbackId = fallback.id || fallback.workspaceId
  const isFallbackHome = isHomeDir(fallback.path)
  const relativePath = normalizePosixRelPath(
    isFallbackHome ? homeRelativePath : `.orca/${fileName}`
  )
  return {
    workspaceId: fallbackId,
    workspacePath: fallback.path,
    relativePath,
    absolutePath: path.join(fallback.path, ...relativePath.split('/')),
    needsGitExclude: !isFallbackHome,
    fallbackToHome: true
  }
}

/**
 * Open a plugin custom editor directly via Orca's Host API (`workspace.open` + `editor.open`).
 * Satisfies Orca's strict workspace-relative path contract while keeping Git repos clean.
 */
export async function openWorkspaceCustomEditor({
  orca,
  targetWorkspaceId = null,
  fileName,
  homeRelativePath,
  defaultContent,
  homeDir = os.homedir(),
  fsMod = fs,
  execFileFn = execFileAsync,
  delayMs = 50
}) {
  if (!orca?.host?.call) {
    return { ok: false, opened: false, error: 'Orca Host API 不可用' }
  }

  const callOptional = async (method, params) => {
    try {
      if (typeof orca.host.has === 'function' && !orca.host.has(method)) return null
      return await orca.host.call(method, params)
    } catch {
      return null
    }
  }

  const [wsListRaw, focusedCtx] = await Promise.all([
    callOptional('workspace.list', {}),
    callOptional('workspace.readContext', {})
  ])
  const workspaces = normalizeWorkspaceList(wsListRaw)

  const target = resolveWorkbenchTarget({
    workspaces,
    focusedContext: focusedCtx,
    targetWorkspaceId,
    fileName,
    homeRelativePath,
    homeDir,
    pathExists: (p) => {
      try {
        return fsMod.existsSync(p)
      } catch {
        return false
      }
    }
  })

  if (!target) {
    return {
      ok: false,
      opened: false,
      error: '未找到可用的本地工作区，请先在 Orca 中添加一个本地项目或目录'
    }
  }

  try {
    if (target.needsGitExclude) {
      await ensureLocalGitExclude(target.workspacePath, EXCLUDE_MARKER, { execFileFn, fsMod })
    }
    fsMod.mkdirSync(path.dirname(target.absolutePath), { recursive: true })
    if (!fsMod.existsSync(target.absolutePath)) {
      const content = typeof defaultContent === 'string'
        ? defaultContent
        : `${JSON.stringify(defaultContent, null, 2)}\n`
      fsMod.writeFileSync(target.absolutePath, content, 'utf8')
    }
  } catch (err) {
    return {
      ok: false,
      opened: false,
      workspaceId: target.workspaceId,
      path: target.absolutePath,
      relativePath: target.relativePath,
      error: `创建工作台入口文件失败：${err?.message || err}`
    }
  }

  // Bring the target workspace onto the main screen (exits Tasks/Plugins view or switches project).
  await callOptional('workspace.open', { workspaceId: target.workspaceId })
  if (delayMs > 0) {
    await new Promise((r) => setTimeout(r, delayMs))
  }

  let lastErr = null
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await orca.host.call('editor.open', {
        workspaceId: target.workspaceId,
        path: target.relativePath
      })
      if (res?.opened !== false) {
        return {
          ok: true,
          opened: true,
          workspaceId: target.workspaceId,
          path: target.absolutePath,
          relativePath: target.relativePath,
          fallbackToHome: target.fallbackToHome
        }
      }
      lastErr = 'editor.open 返回 opened=false'
    } catch (err) {
      lastErr = err?.message || String(err)
    }
    if (attempt === 0 && delayMs > 0) {
      await new Promise((r) => setTimeout(r, Math.max(100, delayMs * 2)))
    }
  }

  return {
    ok: false,
    opened: false,
    workspaceId: target.workspaceId,
    path: target.absolutePath,
    relativePath: target.relativePath,
    fallbackToHome: target.fallbackToHome,
    error: lastErr || '打开工作台失败'
  }
}
