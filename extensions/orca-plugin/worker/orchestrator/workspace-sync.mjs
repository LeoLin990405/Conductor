/**
 * worker/orchestrator/workspace-sync.mjs — Workspace Custom-Editor Opener, Status Bar,
 * Orca Context Sync & Skill Hub Pack Sync Helpers (extracted from worker/main.mjs in v12.0)
 */

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import {
  addSkillPack,
  listSkillHubSkills,
  loadSkillHubRegistry
} from '../knowledge/index.mjs'

const execFileAsync = promisify(execFile)

// ── Workbench Custom-Editor Opener ───────────────────────────────────────────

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

export function workspaceMatchesId(row, targetId) {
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

export function sanitizeErrorText(text) {
  return String(text || '')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/(?:sk|api|token|key|secret)[-_a-z0-9]*\s*[:=]\s*['"]?[A-Za-z0-9._~+/=-]{8,}['"]?/gi, '[REDACTED]')
    .slice(0, 320)
}

export function normalizePath(p) {
  if (!p || typeof p !== 'string') return ''
  return p.replace(/\\/g, '/').replace(/\/+$/, '')
}

export function computeStatusBarPayload(state) {
  const sa = state?.superAgentStatus || {}
  const attention = Number(sa.attentionCount || 0)
  const needsAnswer = Number(sa.needsAnswerCount || 0)
  const needsReview = Number(sa.needsReviewCount || 0)
  const running = Number(sa.runningWorkers || sa.activeCount || 0)
  const queued = Number(sa.queuedTasks || 0)
  const failedBlurt = Number(sa.failedBlurtCount || 0)

  if (sa.breakerTripped) {
    return {
      id: 'cond-status',
      text: 'Super 熔断!',
      icon: 'alert-triangle',
      tone: 'danger',
      tooltip: `Super-Agent 熔断暂停：${sa.breakerReason || '全部可用模型触及红线'}`,
      visible: true
    }
  }

  if (attention > 0) {
    const parts = []
    if (needsAnswer > 0) parts.push(`${needsAnswer} 需拍板`)
    if (needsReview > 0) parts.push(`${needsReview} 待审阅`)
    return {
      id: 'cond-status',
      text: running > 0 ? `Super ${running}跑·${attention}待决` : `Super ${attention}待决`,
      icon: 'bell',
      tone: 'warning',
      tooltip: `DSH Super-Agent：${parts.join(' / ') || `${attention} 项需处理`}（点击打开工作台）`,
      visible: true
    }
  }

  if (sa.autoPaused) {
    return {
      id: 'cond-status',
      text: 'Super 已暂停',
      icon: 'pause-circle',
      tone: 'warning',
      tooltip: '定时与 Blurt 自动调度已暂停（点击打开工作台）',
      visible: true
    }
  }

  if (running > 0 || queued > 0) {
    return {
      id: 'cond-status',
      text: queued > 0 ? `Super ${running}跑·${queued}队` : `Super ${running}跑`,
      icon: 'activity',
      tone: 'accent',
      tooltip: `DSH Super-Agent：${running} 个工单后台执行中（点击打开工作台）`,
      visible: true
    }
  }

  if (failedBlurt > 0) {
    return {
      id: 'cond-status',
      text: `Super 死信 ${failedBlurt}`,
      icon: 'alert-circle',
      tone: 'warning',
      tooltip: `Blurt #auto 有 ${failedBlurt} 条待重试（点击打开工作台）`,
      visible: true
    }
  }

  const ready = Number(sa.readyAgents || 0)
  const total = Number(sa.availableAgents || 0)
  return {
    id: 'cond-status',
    text: total > 0 ? `Super ${ready}/${total}` : 'Super-Agent',
    icon: 'layers',
    tone: 'neutral',
    tooltip: `DSH Super-Agent 就绪（${ready}/${total} 路模型可用 · 点击打开中心工作台）`,
    visible: true
  }
}

export function createInitialWorkerState() {
  return {
    ts: Date.now(),
    version: '6.0.0',
    orcaContext: {
      focusedWorkspace: null,
      activeAgentCount: 0
    },
    settings: {
      notifyOnAttention: true
    },
    superAgentStatus: {
      activeCount: 0,
      runningWorkers: 0,
      attentionCount: 0,
      needsAnswerCount: 0,
      needsReviewCount: 0,
      blockedCount: 0,
      autoPaused: false,
      breakerTripped: false,
      breakerReason: null,
      failedBlurtCount: 0,
      readyAgents: 0,
      availableAgents: 0
    }
  }
}

/**
 * Sync all installed external GitHub skill packs (skipping the local authored pack)
 * and return both per-pack sync results and the refreshed Skill Hub list.
 */
export async function syncSkillHubPacks({
  target = null,
  hubDir = undefined,
  addPackFn = addSkillPack
} = {}) {
  const cleanTarget = typeof target === 'string' && target.trim() ? target.trim().toLowerCase() : null
  const reg = loadSkillHubRegistry(hubDir)
  const packs = Object.values(reg.packs || {}).filter(
    (p) =>
      p &&
      p.packId !== 'local' &&
      p.repo &&
      (!cleanTarget ||
        String(p.packId || '').toLowerCase() === cleanTarget ||
        String(p.repo || '').toLowerCase() === cleanTarget)
  )
  const hubOpt = hubDir ? { hubDir } : {}
  const synced = []
  const failed = []
  for (const p of packs) {
    try {
      const res = await addPackFn({ repo: p.repo, ...hubOpt })
      if (res?.ok === false) {
        failed.push({ packId: p.packId, repo: p.repo, error: sanitizeErrorText(res.error || 'Sync failed') })
      } else {
        synced.push(res)
      }
    } catch (err) {
      failed.push({
        packId: p.packId,
        repo: p.repo,
        error: sanitizeErrorText(err instanceof Error ? err.message : String(err))
      })
    }
  }
  const list = listSkillHubSkills({ includeDisabled: true, ...hubOpt })
  return {
    ...list,
    ok: failed.length === 0,
    syncedCount: synced.length,
    failedCount: failed.length,
    synced,
    failed,
    list
  }
}

/**
 * Refresh `state.orcaContext` and workspace cache from Orca Host APIs (`workspace.readContext`,
 * `workspace.list`, `agents.list`).
 */
export async function refreshOrcaContext({
  eventCtx = null,
  safeHostCall,
  cachedOrcaWorkspaces,
  state
}) {
  try {
    const [ctxRes, wsListRes, agentsRes] = await Promise.all([
      eventCtx && typeof eventCtx === 'object'
        ? Promise.resolve(eventCtx)
        : safeHostCall('workspace.readContext', {}),
      safeHostCall('workspace.list', {}),
      safeHostCall('agents.list', {})
    ])

    const wsRows = Array.isArray(wsListRes)
      ? wsListRes
      : Array.isArray(wsListRes?.workspaces)
        ? wsListRes.workspaces
        : Array.isArray(wsListRes?.items)
          ? wsListRes.items
          : []
    if (wsRows.length > 0) {
      cachedOrcaWorkspaces.clear()
      for (const row of wsRows) {
        const rid = row?.workspaceId || row?.id
        if (typeof rid === 'string' && rid) {
          cachedOrcaWorkspaces.set(rid, row)
        }
      }
    }

    const ctx = ctxRes && typeof ctxRes === 'object' ? (ctxRes.workspace || ctxRes.context || ctxRes) : null
    const wsId =
      (typeof ctx?.workspaceId === 'string' && ctx.workspaceId) ||
      (typeof ctx?.id === 'string' && ctx.id) ||
      null
    const matchedRow =
      (wsId && cachedOrcaWorkspaces.get(wsId)) ||
      wsRows.find((w) => w?.focused || w?.active) ||
      wsRows[0] ||
      null

    const resolvedWsId = wsId || matchedRow?.workspaceId || matchedRow?.id || null
    const wsPath = ctx?.path || ctx?.rootPath || matchedRow?.path || matchedRow?.rootPath || null
    if (resolvedWsId || wsPath || ctx?.project || matchedRow?.project) {
      const rawBase = wsPath ? path.basename(wsPath) : null
      const cleanBase =
        rawBase && /^(main|master)$/i.test(rawBase) && wsPath
          ? path.basename(path.dirname(wsPath)) || rawBase
          : rawBase
      const rawName = ctx?.displayName || ctx?.name || matchedRow?.displayName || matchedRow?.name || null
      const rawProj = ctx?.project || ctx?.projectName || matchedRow?.project || matchedRow?.projectName || null
      const resolvedProject =
        (rawProj && !/^(main|master)$/i.test(rawProj) ? rawProj : null) ||
        cleanBase
      state.orcaContext.focusedWorkspace = {
        workspaceId: resolvedWsId,
        path: wsPath,
        project: resolvedProject,
        branch: ctx?.branch || matchedRow?.branch || null,
        displayName: rawName && !/^(main|master)$/i.test(rawName) ? rawName : resolvedProject || rawName
      }
    }

    if (agentsRes && Array.isArray(agentsRes.agents)) {
      state.orcaContext.activeAgentCount = agentsRes.agents.filter((a) => a && a.state !== 'done').length
    }
  } catch {
    // fail-open
  }
}

export function resolveWorkspaceIdForPath(cachedOrcaWorkspaces, targetPath, explicitSelector = null) {
  const cleanSel = String(explicitSelector || '').trim()
  const cleanPath = normalizePath(targetPath || '')
  if (cleanSel.startsWith('id:')) {
    const rawId = cleanSel.slice(3)
    for (const [wid, row] of cachedOrcaWorkspaces.entries()) {
      if (workspaceMatchesId(row, rawId) || wid === rawId) return wid
    }
  }
  if (cleanPath) {
    for (const [wid, row] of cachedOrcaWorkspaces.entries()) {
      const rp = normalizePath(row?.path || row?.rootPath || '')
      if (rp && rp === cleanPath) return wid
    }
  }
  return null
}

export function resolveFocusedProjectId({ explicitId = null, superAgent, state }) {
  const cleanExplicit = typeof explicitId === 'string' ? explicitId.trim() : ''
  if (cleanExplicit) return cleanExplicit
  const snap = superAgent.getSnapshot()
  const projects = Array.isArray(snap?.projects) ? snap.projects : []
  if (projects.length === 0) return null
  const focused = state.orcaContext?.focusedWorkspace || null
  const normFocusedPath = normalizePath(focused?.path || '')
  if (normFocusedPath) {
    const byPath = projects.find((p) =>
      (p?.repoPaths || []).some((rp) => {
        const nrp = normalizePath(rp)
        return nrp && (normFocusedPath === nrp || normFocusedPath.startsWith(`${nrp}/`))
      })
    )
    if (byPath?.id) return byPath.id
  }
  const focusedName = String(focused?.project || focused?.displayName || '').trim().toLowerCase()
  if (focusedName) {
    const byName = projects.find((p) => String(p?.name || '').trim().toLowerCase() === focusedName)
    if (byName?.id) return byName.id
  }
  return projects[0]?.id || null
}

export function syncSuperStatusIntoState({
  state,
  superAgent,
  autoScheduler,
  supervisorChat,
  superSnap = null,
  schedSnap = null,
  supChatSnap = null
}) {
  const ss = superSnap || superAgent.getSnapshot()
  const sc = schedSnap || autoScheduler?.getSnapshot?.()
  const chatSnap = supChatSnap || (supervisorChat ? supervisorChat.getSnapshot() : null)
  const supRunning = chatSnap ? (chatSnap.runningThreadIds?.length || 0) : 0
  const ov = chatSnap?.overview || {}
  const bgRunningJobs = Number(ov.runningJobsTotal || chatSnap?.activeJobs?.length || 0)
  const effectiveRunning = bgRunningJobs > 0 ? Math.max(bgRunningJobs, supRunning) : supRunning
  const roster = ss?.roster || []
  const availableAgents = roster.filter((a) => a.available).length
  const readyAgents = roster.filter((a) => a.available && !a.depleted).length
  state.ts = Date.now()
  state.superAgentStatus = {
    activeCount: effectiveRunning,
    runningWorkers: effectiveRunning,
    attentionCount: Number(ov.attentionCount || 0),
    needsAnswerCount: Number(ov.needsAnswerCount || 0),
    needsReviewCount: Number(ov.needsReviewCount || 0),
    blockedCount: Number(ov.blockedCount || 0),
    autoPaused: Boolean(ss.policy?.autoPaused),
    breakerTripped: Boolean(ss.circuitBreaker?.tripped),
    breakerReason: ss.circuitBreaker?.reason || null,
    failedBlurtCount: (sc?.failedBlurtItems || []).length,
    readyAgents,
    availableAgents
  }
}

export async function openSuperWorkbenchForRuntime({
  orca,
  state,
  cachedOrcaWorkspaces,
  supervisorChat,
  refreshOrcaContextFn,
  safeHostCall,
  safePanelPost,
  threadId = null,
  workspaceId = null,
  worktreePath = null,
  newThread = false
}) {
  await refreshOrcaContextFn()
  let resolvedWorkspaceId = workspaceId || null
  let resolvedTargetPath = worktreePath ? normalizePath(worktreePath) : null
  if (!resolvedWorkspaceId && threadId) {
    const snap = supervisorChat.getSnapshot(threadId)
    const matched =
      (snap?.threads || []).find((t) => t.id === threadId) ||
      (snap?.activeThread?.id === threadId ? snap.activeThread : null)
    if (matched) {
      resolvedTargetPath = resolvedTargetPath || normalizePath(matched.worktreePath || '')
      resolvedWorkspaceId = resolveWorkspaceIdForPath(
        cachedOrcaWorkspaces,
        matched.worktreePath,
        matched.worktreeSelector
      )
    }
  } else if (!resolvedWorkspaceId && resolvedTargetPath) {
    resolvedWorkspaceId = resolveWorkspaceIdForPath(cachedOrcaWorkspaces, resolvedTargetPath, null)
  }

  const res = await openWorkspaceCustomEditor({
    orca,
    targetWorkspaceId: resolvedWorkspaceId || null,
    fileName: 'super-agent.superagent',
    homeRelativePath: '.conductor/super-agent.superagent',
    defaultContent: {
      kind: 'conductor-super-agent',
      version: 6,
      _readme: 'Conductor Super-Agent 工作台入口文件。请切回右上角「钢笔尖」图形工作台视图（无需手动编辑本文件）。',
      _shortcuts: { openWorkbench: 'Cmd+Alt+S / Ctrl+Alt+S' },
      _tip: '已写入 .git/info/exclude，不会污染 git status。'
    }
  })
  if (res.opened) {
    await refreshOrcaContextFn().catch(() => {})
    const openedWsId =
      res.workspaceId || resolvedWorkspaceId || state.orcaContext?.focusedWorkspace?.workspaceId || null
    const cachedRow = openedWsId ? cachedOrcaWorkspaces.get(openedWsId) : null
    const derivedFromDoc =
      typeof res.path === 'string' && /[/\\]\.orca[/\\][^/\\]+$/.test(res.path)
        ? path.dirname(path.dirname(res.path))
        : null
    const openedWsPath = normalizePath(
      cachedRow?.path ||
        cachedRow?.rootPath ||
        derivedFromDoc ||
        resolvedTargetPath ||
        state.orcaContext?.focusedWorkspace?.path ||
        ''
    )
    const isHomeFallback =
      Boolean(res.fallbackToHome) || !openedWsPath || openedWsPath === normalizePath(os.homedir())

    let selectId = threadId || null
    if (newThread && !selectId) {
      try {
        const initialSel = openedWsId ? `id:${openedWsId}` : openedWsPath ? `path:${openedWsPath}` : 'active'
        const created = supervisorChat.makeNewThread({ worktreeSelector: initialSel })
        selectId = created?.id || null
        safePanelPost('supervisor:update', supervisorChat.getSnapshot(selectId))
      } catch {
        // ignore
      }
    } else if (!selectId && !isHomeFallback) {
      // Project-scoped binding: select this project's latest thread, or start a clean empty thread
      // locked to this project so opening Project B NEVER displays Project A's chat history.
      try {
        const existing = supervisorChat.findThreadForWorkspace({
          workspaceId: openedWsId,
          workspacePath: openedWsPath
        })
        if (existing?.id) {
          selectId = existing.id
        } else {
          const initialSel = openedWsId ? `id:${openedWsId}` : `path:${openedWsPath}`
          const created = supervisorChat.makeNewThread({ worktreeSelector: initialSel })
          selectId = created?.id || null
          safePanelPost('supervisor:update', supervisorChat.getSnapshot(selectId))
        }
      } catch {
        // ignore
      }
    }
    if (selectId) {
      const selectPayload = {
        threadId: selectId,
        targetWorkspaceId: openedWsId || null,
        targetWorktreePath: openedWsPath || null
      }
      safePanelPost('supervisor:selectThread', selectPayload)
      setTimeout(() => safePanelPost('supervisor:selectThread', selectPayload), 300)
    }
    return {
      ...res,
      threadId: selectId,
      targetWorkspaceId: openedWsId || null,
      targetWorktreePath: openedWsPath || null
    }
  }
  await safeHostCall('notifications.show', {
    title: '打开 Super-Agent 工作台失败',
    body: res.error || '未能通过 Orca 打开工作台，请检查当前工作区是否有效'
  })
  return res
}
