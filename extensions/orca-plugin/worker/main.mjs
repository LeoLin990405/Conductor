/**
 * worker/main.mjs — Pure Orca-Native DSH Super-Agent Worker Runtime (v6.0.0)
 *
 * Zero legacy Python/:8000 backend, zero :8092 gateway, zero OpenCode Super-Mode.
 * Runs exclusively on Orca Desktop plugin APIs + Freehand Supervisor +
 * FuguNano × Decision Model single-authority router + memfw + Auto-Scheduler.
 */

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import {
  CANONICAL_GATES,
  calibrateGateThresholds,
  captureFeedbackRegressionCase,
  computeFourStateMetrics,
  deleteFeedbackRegressionCase,
  evaluateDatasetWithSystemOne,
  formatEvalReportMarkdown,
  listFeedbackRegressionCases,
  loadEvalDataset,
  parseThreadEventsForEval,
  runAbSnapshotRegression,
  runDeterministicTrajectoryChecks
} from './decision/index.mjs'
import {
  addSkillPack,
  compileProjectOkfBundle,
  createLocalSkill,
  deleteHarnessProfile,
  exportOkfGraphHtml,
  getProjectOkfStatus,
  getSkillHubStatus,
  learnLocalSkill,
  listHarnessProfiles,
  listSkillHubSkills,
  loadHarnessProfile,
  loadSkillHubRegistry,
  okfBundleDirFor,
  parseSkillFrontmatter,
  readSkillContent,
  recallSkillHub,
  removeSkillHubEntry,
  rollbackHarnessProfile,
  saveHarnessProfile,
  stageOkfToMemfwCandidates,
  updateSkillHubEntry
} from './knowledge/index.mjs'
import {
  DEFAULT_CONTROL_SOCKET_PATH,
  createAutoScheduler,
  createSuperAgentManager,
  createSupervisorChatManager,
  slimSnapshotForTransport,
  startSupervisorControlSocket
} from './orchestrator/index.mjs'
import {
  SLASH_COMMAND_CATALOG,
  buildCapabilityMatrix,
  parseSlashInput,
  resolveVendorSlashDispatch,
  selectBestVendorForSlash
} from './runtime/index.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_EDD_DATASET_PATH = path.resolve(__dirname, 'eval-datasets', 'v83-golden-harness.jsonl')
const execFileAsync = promisify(execFile)

// ── Workbench Custom-Editor Opener (absorbed from workbench-opener.mjs) ───────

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

function createInitialState() {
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

export function createPanelPostCoalescer(postFn, options = {}) {
  const deltaMinGapMs = Math.max(0, Number(options.deltaMinGapMs ?? 120))
  const pillDeltaMinGapMs = Math.max(0, Number(options.pillDeltaMinGapMs ?? 200))
  const globalDeltaGapMs = Math.max(0, Number(options.globalDeltaGapMs ?? 50))
  const updateMinGapMs = Math.max(0, Number(options.updateMinGapMs ?? 180))
  const statusUpdateMinGapMs = Math.max(0, Number(options.statusUpdateMinGapMs ?? 250))
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now()

  const lastAtByKey = new Map()
  const pendingByKey = new Map()
  let lastGlobalDeltaAt = 0
  let disposed = false

  const getThrottleRule = (event, payload) => {
    if (event === 'supervisor:delta') {
      const p = payload && typeof payload === 'object' ? payload : {}
      const type = String(p.type || 'delta')
      const key = `delta:${type}:${p.threadId || ''}:${p.msgId || ''}:${p.pillKey || ''}`
      return {
        key,
        minGapMs: type === 'pill' ? pillDeltaMinGapMs : deltaMinGapMs,
        isDelta: true
      }
    }
    if (event === 'supervisor:update') {
      return { key: 'update:supervisor:update', minGapMs: updateMinGapMs, isDelta: false }
    }
    if (event === 'super:update' || event === 'sched:update') {
      return { key: `update:${event}`, minGapMs: statusUpdateMinGapMs, isDelta: false }
    }
    return null
  }

  const pruneLastAt = (now) => {
    if (lastAtByKey.size <= 160) return
    for (const [k, ts] of lastAtByKey.entries()) {
      if (now - ts > 60_000 && !pendingByKey.has(k)) lastAtByKey.delete(k)
    }
  }

  const deliver = (rule, event, payload, postOptions, now) => {
    if (disposed) return
    if (rule) {
      lastAtByKey.set(rule.key, now)
      if (rule.isDelta) lastGlobalDeltaAt = now
      pruneLastAt(now)
    }
    try {
      postFn(event, payload, postOptions)
    } catch {
      // ignore during shutdown
    }
  }

  const scheduleFlush = (entry, waitMs) => {
    entry.timer = setTimeout(() => {
      entry.timer = null
      const cur = pendingByKey.get(entry.rule.key)
      if (!cur || disposed) {
        pendingByKey.delete(entry.rule.key)
        return
      }
      const now = nowFn()
      if (cur.rule.isDelta && globalDeltaGapMs > 0) {
        const globalElapsed = now - lastGlobalDeltaAt
        if (globalElapsed < globalDeltaGapMs) {
          scheduleFlush(cur, Math.max(10, globalDeltaGapMs - Math.max(0, globalElapsed)))
          return
        }
      }
      pendingByKey.delete(cur.rule.key)
      deliver(cur.rule, cur.event, cur.payload, cur.postOptions, now)
    }, Math.max(10, waitMs))
    entry.timer.unref?.()
  }

  const post = (event, payload, postOptions) => {
    if (disposed) return
    const rule = getThrottleRule(event, payload)
    if (!rule || (rule.minGapMs <= 0 && (!rule.isDelta || globalDeltaGapMs <= 0))) {
      deliver(null, event, payload, postOptions, nowFn())
      return
    }
    const now = nowFn()
    const prevAt = lastAtByKey.get(rule.key) || 0
    const elapsed = now - prevAt
    const globalElapsed = rule.isDelta ? now - lastGlobalDeltaAt : Infinity
    const canSendNow =
      elapsed >= rule.minGapMs &&
      (!rule.isDelta || globalElapsed >= globalDeltaGapMs) &&
      !pendingByKey.has(rule.key)

    if (canSendNow) {
      deliver(rule, event, payload, postOptions, now)
      return
    }

    const existing = pendingByKey.get(rule.key)
    if (existing) {
      existing.event = event
      existing.payload = payload
      existing.postOptions = postOptions
      return
    }

    const channelWait = rule.minGapMs - Math.max(0, elapsed)
    const globalWait = rule.isDelta ? globalDeltaGapMs - Math.max(0, globalElapsed) : 0
    const entry = { rule, event, payload, postOptions, timer: null }
    pendingByKey.set(rule.key, entry)
    scheduleFlush(entry, Math.max(10, channelWait, globalWait))
  }

  const dispose = () => {
    disposed = true
    for (const entry of pendingByKey.values()) {
      if (entry.timer) clearTimeout(entry.timer)
    }
    pendingByKey.clear()
  }

  return {
    post,
    dispose,
    pendingCount: () => pendingByKey.size
  }
}

export function createWorkerRuntime(orca, options = {}) {
  let disposed = false
  const disposables = []
  const state = createInitialState()
  const notifiedAttentionKeys = new Set()
  const skillHubDir =
    typeof options.skillHubDir === 'string' && options.skillHubDir.trim() ? options.skillHubDir.trim() : undefined
  const skillHubAddPackFn = typeof options.skillHubAddPackFn === 'function' ? options.skillHubAddPackFn : addSkillPack
  const skillHubOpt = () => (skillHubDir ? { hubDir: skillHubDir } : {})
  const harnessProfilesDir =
    typeof options.harnessProfilesDir === 'string' && options.harnessProfilesDir.trim()
      ? options.harnessProfilesDir.trim()
      : undefined
  const harnessProfileOpt = () => (harnessProfilesDir ? { profilesDir: harnessProfilesDir } : {})

  const trackDisposable = (d) => {
    if (d && typeof d.dispose === 'function') disposables.push(d)
  }

  const safeHostCall = async (method, params, callOptions) => {
    if (disposed) return null
    try {
      if (typeof orca.host?.has === 'function' && !orca.host.has(method)) return null
      return await orca.host.call(method, params, callOptions)
    } catch {
      return null
    }
  }

  const panelPostCoalescer = createPanelPostCoalescer(
    (event, payload, postOptions) => {
      if (disposed) return
      const wirePayload =
        event === 'supervisor:update' && payload && typeof payload === 'object'
          ? slimSnapshotForTransport(payload)
          : payload
      orca.panels?.post?.(event, wirePayload, postOptions)
    },
    options.panelPostThrottleOptions || {}
  )

  const safePanelPost = (event, payload, postOptions) => {
    if (disposed) return
    panelPostCoalescer.post(event, payload, postOptions)
  }

  const updateStatusBar = async () => {
    if (disposed) return
    try {
      const payload = computeStatusBarPayload(state)
      if (orca.statusBar?.setItem) {
        await orca.statusBar.setItem(payload)
      }
    } catch {
      // ignore
    }
  }

  const syncSettings = async () => {
    try {
      const notify = await orca.settings?.get?.('notifyOnAttention')
      if (typeof notify === 'boolean') state.settings.notifyOnAttention = notify
    } catch {
      // ignore
    }
  }

  const cachedOrcaWorkspaces = new Map()

  const refreshOrcaContext = async (eventCtx = null) => {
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

  const notifyNewSupervisorAttentions = (supSnap) => {
    if (!state.settings.notifyOnAttention || !supSnap || !Array.isArray(supSnap.threads)) return
    for (const t of supSnap.threads) {
      const code = t?.stage?.code
      if (code !== 'needs_answer' && code !== 'needs_review') continue
      const key = `${t.id}:${code}:${t.updatedAt || 0}`
      if (notifiedAttentionKeys.has(key)) continue
      notifiedAttentionKeys.add(key)
      if (notifiedAttentionKeys.size > 200) {
        const first = notifiedAttentionKeys.values().next().value
        notifiedAttentionKeys.delete(first)
      }
      const title = code === 'needs_answer' ? 'Super-Agent 需你拍板' : 'Super-Agent 待你审阅'
      const body =
        code === 'needs_answer'
          ? String(t.attention?.question || t.title || '有工单等待你做决策').slice(0, 140)
          : `${t.title || '工单'} 已完成改动，可打开 Diff 审阅`
      void safeHostCall('notifications.show', { title, body })
    }
  }

  let supervisorChat = null

  const syncSuperStatus = (superSnap, schedSnap, supChatSnap = null) => {
    const ss = superSnap || superAgent.getSnapshot()
    const sc = schedSnap || autoScheduler.getSnapshot()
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

  const superAgent = createSuperAgentManager({
    ...(options.superAgentStorePath ? { storePath: options.superAgentStorePath } : {}),
    ...(options.projectStorePath ? { projectStorePath: options.projectStorePath } : {}),
    ...(options.briefsDir ? { briefsDir: options.briefsDir } : {}),
    ...(options.memfwVaultRoot ? { memfwVaultRoot: options.memfwVaultRoot } : {}),
    getFocusedWorkspace: () => state.orcaContext?.focusedWorkspace || null,
    onChange: (snap) => {
      syncSuperStatus(snap, autoScheduler?.getSnapshot?.())
      void updateStatusBar()
      safePanelPost('super:update', snap)
    },
    onCircuitBreaker: (breaker) => {
      void safeHostCall('notifications.show', {
        title: 'Super-Agent 自动调度已熔断暂停',
        body: breaker.reason || '可用模型额度触发硬红线，已暂停自动派发'
      })
    }
  })

  supervisorChat = createSupervisorChatManager({
    ...(options.supervisorThreadsPath ? { storePath: options.supervisorThreadsPath } : {}),
    ...(options.skillHubDir ? { skillHubDir: options.skillHubDir } : {}),
    ...(options.harnessProfilesDir ? { harnessProfilesDir: options.harnessProfilesDir } : {}),
    ...(options.supervisorChatOptions || {}),
    asyncWorkers: options.asyncWorkers !== undefined ? Boolean(options.asyncWorkers) : true,
    superAgent,
    getFocusedWorkspace: () => state.orcaContext?.focusedWorkspace || null,
    onDelta: (delta) => {
      safePanelPost('supervisor:delta', delta)
    },
    onChange: (snap) => {
      syncSuperStatus(superAgent.getSnapshot(), autoScheduler?.getSnapshot?.(), snap)
      notifyNewSupervisorAttentions(snap)
      void updateStatusBar()
      safePanelPost('supervisor:update', snap)
    }
  })

  const autoScheduler = createAutoScheduler({
    superAgent,
    onNotify: (title, body) => {
      void safeHostCall('notifications.show', { title, body })
    },
    onChange: (snap) => {
      syncSuperStatus(superAgent.getSnapshot(), snap)
      void updateStatusBar()
      safePanelPost('sched:update', snap)
    }
  })

  const resolveWorkspaceIdForPath = (targetPath, explicitSelector = null) => {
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

  const openSuperWorkbench = async ({ threadId = null, workspaceId = null, worktreePath = null, newThread = false } = {}) => {
    await refreshOrcaContext()
    let resolvedWorkspaceId = workspaceId || null
    let resolvedTargetPath = worktreePath ? normalizePath(worktreePath) : null
    if (!resolvedWorkspaceId && threadId) {
      const snap = supervisorChat.getSnapshot(threadId)
      const matched = (snap?.threads || []).find((t) => t.id === threadId) || (snap?.activeThread?.id === threadId ? snap.activeThread : null)
      if (matched) {
        resolvedTargetPath = resolvedTargetPath || normalizePath(matched.worktreePath || '')
        resolvedWorkspaceId = resolveWorkspaceIdForPath(matched.worktreePath, matched.worktreeSelector)
      }
    } else if (!resolvedWorkspaceId && resolvedTargetPath) {
      resolvedWorkspaceId = resolveWorkspaceIdForPath(resolvedTargetPath, null)
    }

    const res = await openWorkspaceCustomEditor({
      orca,
      targetWorkspaceId: resolvedWorkspaceId || null,
      fileName: 'super-agent.superagent',
      homeRelativePath: '.conductor/super-agent.superagent',
      defaultContent: { kind: 'conductor-super-agent', version: 6 }
    })
    if (res.opened) {
      await refreshOrcaContext().catch(() => {})
      const openedWsId = res.workspaceId || resolvedWorkspaceId || state.orcaContext?.focusedWorkspace?.workspaceId || null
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
      const isHomeFallback = Boolean(res.fallbackToHome) || !openedWsPath || openedWsPath === normalizePath(os.homedir())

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
      return { ...res, threadId: selectId, targetWorkspaceId: openedWsId || null, targetWorktreePath: openedWsPath || null }
    }
    await safeHostCall('notifications.show', {
      title: '打开 Super-Agent 工作台失败',
      body: res.error || '未能通过 Orca 打开工作台，请检查当前工作区是否有效'
    })
    return res
  }

  const refresh = async ({ force = false } = {}) => {
    await refreshOrcaContext()
    await superAgent.refreshEnvironment(Boolean(force)).catch(() => {})
    syncSuperStatus(superAgent.getSnapshot(), autoScheduler.getSnapshot())
    await updateStatusBar()
    const supSnap = supervisorChat.getSnapshot()
    safePanelPost('supervisor:update', supSnap)
    return supSnap
  }

  const resolveFocusedProjectId = (explicitId = null) => {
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

  const handoffInboxDir =
    options.handoffInboxDir ||
    (options.supervisorThreadsPath
      ? path.join(path.dirname(options.supervisorThreadsPath), 'handoff-inbox')
      : path.join(os.homedir(), '.conductor', 'handoff-inbox'))
  let handoffInboxTimer = null
  let controlSocketServer = null
  const resolvedControlSocketPath =
    options.controlSocketPath === false
      ? null
      : typeof options.controlSocketPath === 'string' && options.controlSocketPath.trim()
        ? options.controlSocketPath.trim()
        : options.disablePoller
          ? null
          : DEFAULT_CONTROL_SOCKET_PATH

  const buildControlSocketHandlers = () => ({
    ping: async () => {
      const snap = supervisorChat.getSnapshot()
      return {
        ok: true,
        pid: process.pid,
        version: state.version,
        socketPath: resolvedControlSocketPath,
        startedAt: controlSocketServer?.startedAt || null,
        threadsCount: Array.isArray(snap?.threads) ? snap.threads.length : 0,
        runningThreadIds: Array.isArray(snap?.runningThreadIds) ? snap.runningThreadIds : []
      }
    },
    listThreads: async () => {
      const snap = supervisorChat.getSnapshot()
      return {
        ok: true,
        activeThreadId: snap?.activeThread?.id || snap?.activeThreadId || null,
        runningThreadIds: Array.isArray(snap?.runningThreadIds) ? snap.runningThreadIds : [],
        overview: snap?.overview || {},
        threads: Array.isArray(snap?.threads) ? snap.threads : []
      }
    },
    snapshot: async (params) => {
      if (params?.refresh) {
        await refreshOrcaContext().catch(() => {})
        await superAgent.refreshEnvironment(true).catch(() => {})
      }
      return supervisorChat.getSnapshot(params?.threadId || null)
    },
    newThread: async (params) => {
      await refreshOrcaContext().catch(() => {})
      const thread = supervisorChat.makeNewThread({
        worktreeSelector: params?.worktreeSelector || 'active',
        brainId: params?.brainId || 'deepseek-flash',
        targetHost: params?.targetHost || null
      })
      if (typeof params?.asyncWorkers === 'boolean' || typeof params?.autoContinueOnWakeup === 'boolean') {
        supervisorChat.setThreadPrefs({
          threadId: thread.id,
          asyncWorkers: typeof params?.asyncWorkers === 'boolean' ? params.asyncWorkers : undefined,
          autoContinueOnWakeup:
            typeof params?.autoContinueOnWakeup === 'boolean' ? params.autoContinueOnWakeup : undefined
        })
      }
      const snap = supervisorChat.getSnapshot(thread.id)
      safePanelPost('supervisor:update', snap)
      return { ok: true, threadId: thread.id, thread, snapshot: snap }
    },
    send: async (params) => {
      await refreshOrcaContext().catch(() => {})
      let targetThreadId = params?.threadId || null
      const wantsNew = Boolean(params?.newThread)
      if ((typeof params?.asyncWorkers === 'boolean' || typeof params?.autoContinueOnWakeup === 'boolean') && wantsNew) {
        const created = supervisorChat.makeNewThread({
          worktreeSelector: params?.worktreeSelector || 'active',
          brainId: params?.brainId || 'deepseek-flash',
          targetHost: params?.targetHost || null
        })
        supervisorChat.setThreadPrefs({
          threadId: created.id,
          asyncWorkers: typeof params?.asyncWorkers === 'boolean' ? params.asyncWorkers : undefined,
          autoContinueOnWakeup:
            typeof params?.autoContinueOnWakeup === 'boolean' ? params.autoContinueOnWakeup : undefined
        })
        targetThreadId = created.id
      }
      const res = await supervisorChat.sendMessage({
        threadId: targetThreadId,
        text: params?.text || '',
        title: typeof params?.title === 'string' ? params.title : null,
        worktreeSelector: params?.worktreeSelector || null,
        brainId: params?.brainId || null,
        targetHost: params?.targetHost || null,
        newThread: wantsNew && !targetThreadId,
        entryConfirmed: Boolean(params?.entryConfirmed)
      })
      if (res?.threadId && (typeof params?.asyncWorkers === 'boolean' || typeof params?.autoContinueOnWakeup === 'boolean') && !wantsNew) {
        supervisorChat.setThreadPrefs({
          threadId: res.threadId,
          asyncWorkers: typeof params?.asyncWorkers === 'boolean' ? params.asyncWorkers : undefined,
          autoContinueOnWakeup:
            typeof params?.autoContinueOnWakeup === 'boolean' ? params.autoContinueOnWakeup : undefined
        })
      }
      const snap = res?.snapshot || supervisorChat.getSnapshot(res?.threadId || targetThreadId)
      safePanelPost('supervisor:update', snap)
      return res
    },
    confirmDispatch: async (params) => {
      const res = await supervisorChat.confirmDispatch({
        threadId: params?.threadId || null,
        items: Array.isArray(params?.items) ? params.items : [],
        rememberRole: Boolean(params?.rememberRole)
      })
      safePanelPost('supervisor:update', res?.snapshot || supervisorChat.getSnapshot(params?.threadId || null))
      return res
    },
    rejectDispatch: async (params) => {
      const res = await supervisorChat.rejectDispatch({
        threadId: params?.threadId || null,
        reason: params?.reason || ''
      })
      safePanelPost('supervisor:update', res?.snapshot || supervisorChat.getSnapshot(params?.threadId || null))
      return res
    },
    answerAttention: async (params) => {
      const res = await supervisorChat.answerAttention({
        threadId: params?.threadId || null,
        answer: params?.answer || '',
        brainId: params?.brainId || null,
        targetHost: params?.targetHost || null,
        saveToMemfw: Boolean(params?.saveToMemfw)
      })
      safePanelPost('supervisor:update', res?.snapshot || supervisorChat.getSnapshot(params?.threadId || null))
      return res
    },
    cancel: async (params) => {
      const res = supervisorChat.cancelTurn(params?.threadId || '')
      safePanelPost('supervisor:update', res?.snapshot || supervisorChat.getSnapshot(params?.threadId || null))
      return res
    },
    setThreadPrefs: async (params) => {
      const res = supervisorChat.setThreadPrefs({
        threadId: params?.threadId || null,
        asyncWorkers: typeof params?.asyncWorkers === 'boolean' ? params.asyncWorkers : undefined,
        autoContinueOnWakeup:
          typeof params?.autoContinueOnWakeup === 'boolean' ? params.autoContinueOnWakeup : undefined
      })
      safePanelPost('supervisor:update', res?.snapshot || supervisorChat.getSnapshot(params?.threadId || null))
      return res
    },
    renameThread: async (params) => {
      const res = supervisorChat.renameThread(params?.threadId || null, params?.title || '')
      if (res?.ok) {
        safePanelPost('supervisor:update', res.snapshot || supervisorChat.getSnapshot(res.threadId))
      }
      return res
    }
  })
  let drainingHandoffInbox = false

  const MAX_HANDOFF_FILE_BYTES = 256 * 1024
  const MAX_HANDOFF_PROMPT_CHARS = 64 * 1024
  const STALE_HANDOFF_PROCESSING_MS = Number(options.staleHandoffProcessingMs) || 5 * 60 * 1000

  const quarantineHandoffFile = (filePath, suffix = 'failed') => {
    try {
      const failedDir = path.join(handoffInboxDir, 'failed')
      fs.mkdirSync(failedDir, { recursive: true, mode: 0o700 })
      const base = path.basename(filePath).replace(/\.processing\.\d+$/, '')
      const dest = path.join(failedDir, `${Date.now().toString(36)}-${suffix}-${base}`)
      fs.renameSync(filePath, dest)
    } catch {
      try {
        fs.unlinkSync(filePath)
      } catch {
        // ignore
      }
    }
  }

  const drainHandoffInbox = async () => {
    if (disposed || drainingHandoffInbox) return 0
    if (!fs.existsSync(handoffInboxDir)) return 0
    drainingHandoffInbox = true
    let handled = 0
    try {
      const now = Date.now()
      const entries = fs.readdirSync(handoffInboxDir).sort()

      // 1. Recover or quarantine stale *.json.processing.<pid> files left after a mid-drain crash
      for (const name of entries) {
        if (disposed) break
        if (!/\.json\.processing\.\d+$/.test(name)) continue
        const full = path.join(handoffInboxDir, name)
        let st
        try {
          st = fs.lstatSync(full)
        } catch {
          continue
        }
        if (st.isSymbolicLink() || !st.isFile()) {
          try { fs.unlinkSync(full) } catch {}
          continue
        }
        if (now - st.mtimeMs < STALE_HANDOFF_PROCESSING_MS) continue
        if (st.size === 0) {
          try { fs.unlinkSync(full) } catch {}
        } else if (st.size > MAX_HANDOFF_FILE_BYTES) {
          quarantineHandoffFile(full, 'oversized')
        } else {
          const recoveredName = name.replace(/\.processing\.\d+$/, '')
          try {
            fs.renameSync(full, path.join(handoffInboxDir, recoveredName))
          } catch {
            quarantineHandoffFile(full, 'stale')
          }
        }
      }

      // 2. Process queued regular *.json files safely (never follow symlinks, bound file size, keep until send succeeds)
      const files = fs
        .readdirSync(handoffInboxDir)
        .filter((f) => f.endsWith('.json'))
        .sort()
      for (const name of files) {
        if (disposed) break
        const full = path.join(handoffInboxDir, name)
        let st
        try {
          st = fs.lstatSync(full)
        } catch {
          continue
        }
        if (st.isSymbolicLink() || !st.isFile()) {
          try { fs.unlinkSync(full) } catch {}
          continue
        }
        if (st.size === 0) {
          try { fs.unlinkSync(full) } catch {}
          continue
        }
        if (st.size > MAX_HANDOFF_FILE_BYTES) {
          quarantineHandoffFile(full, 'oversized')
          continue
        }

        const claimed = `${full}.processing.${process.pid}`
        try {
          fs.renameSync(full, claimed)
        } catch {
          continue
        }

        let payload = null
        try {
          const cst = fs.lstatSync(claimed)
          if (cst.isSymbolicLink() || !cst.isFile()) {
            try { fs.unlinkSync(claimed) } catch {}
            continue
          }
          if (cst.size > MAX_HANDOFF_FILE_BYTES) {
            quarantineHandoffFile(claimed, 'oversized')
            continue
          }
          payload = JSON.parse(fs.readFileSync(claimed, 'utf8'))
        } catch {
          try { fs.unlinkSync(claimed) } catch {}
          continue
        }

        const prompt = typeof payload?.prompt === 'string' ? payload.prompt.trim().slice(0, MAX_HANDOFF_PROMPT_CHARS) : ''
        if (!prompt) {
          try { fs.unlinkSync(claimed) } catch {}
          continue
        }
        const wtPath = typeof payload?.worktreePath === 'string' && payload.worktreePath.trim() ? payload.worktreePath.trim() : ''
        const wtSel = wtPath ? `path:${wtPath}` : 'active'
        const rawTitle = typeof payload?.title === 'string' ? payload.title.trim().slice(0, 64) : ''
        try {
          const sent = await supervisorChat.sendMessage({
            text: prompt,
            worktreeSelector: wtSel,
            newThread: true,
            ...(rawTitle ? { title: rawTitle } : {})
          })
          try { fs.unlinkSync(claimed) } catch {}
          handled += 1
          if (sent?.threadId) {
            void openSuperWorkbench({ threadId: sent.threadId }).catch(() => {})
          }
        } catch {
          quarantineHandoffFile(claimed, 'send-error')
        }
      }
    } catch {
      // fail-open
    } finally {
      drainingHandoffInbox = false
    }
    return handled
  }

  const registerPanelHandlers = () => {
    trackDisposable(
      orca.panels.handle('conductor.workbench.open', async (input) => openSuperWorkbench(input || {}))
    )

    trackDisposable(
      orca.panels.handle('super.snapshot', async (input) => {
        if (input?.refresh) {
          await refreshOrcaContext().catch(() => {})
          await superAgent.refreshEnvironment(true).catch(() => {})
        }
        return superAgent.getSnapshot()
      })
    )

    trackDisposable(
      orca.panels.handle('super.togglePause', async (input) => {
        const cur = Boolean(superAgent.getSnapshot().policy?.autoPaused)
        const nextPaused = input?.paused !== undefined ? Boolean(input.paused) : !cur
        await superAgent.updateRoutingPolicy({ autoPaused: nextPaused })
        syncSuperStatus(superAgent.getSnapshot(), autoScheduler.getSnapshot())
        await updateStatusBar()
        return { ok: true, autoPaused: nextPaused, snapshot: superAgent.getSnapshot() }
      })
    )

    trackDisposable(
      orca.panels.handle('super.refreshBrief', async (input) => {
        const targetId = resolveFocusedProjectId(input?.projectId || null)
        return superAgent.refreshBrief(targetId, { force: true })
      })
    )

    trackDisposable(
      orca.panels.handle('supervisor.snapshot', async (input) => {
        if (input?.refresh) {
          await refreshOrcaContext().catch(() => {})
          await superAgent.refreshEnvironment(true).catch(() => {})
        }
        return supervisorChat.getSnapshot(input?.threadId || null, {
          preferredWorkspaceId: input?.workspaceId || state.orcaContext?.focusedWorkspace?.workspaceId || null,
          preferredWorktreePath: input?.worktreePath || state.orcaContext?.focusedWorkspace?.path || null
        })
      })
    )

    trackDisposable(
      orca.panels.handle('supervisor.send', async (input) => {
        await refreshOrcaContext().catch(() => {})
        return supervisorChat.sendMessage({
          threadId: input?.threadId || null,
          text: input?.text || '',
          worktreeSelector: input?.worktreeSelector || null,
          brainId: input?.brainId || null,
          targetHost: input?.targetHost || null,
          newThread: Boolean(input?.newThread),
          entryConfirmed: Boolean(input?.entryConfirmed)
        })
      })
    )

    trackDisposable(
      orca.panels.handle('supervisor.refinePrompt', async (input) =>
        supervisorChat.refinePrompt({
          threadId: input?.threadId || null,
          rawText: typeof input?.rawText === 'string' ? input.rawText : '',
          tweakInstruction: typeof input?.tweakInstruction === 'string' ? input.tweakInstruction : '',
          currentDraft: input?.currentDraft || null,
          worktreeSelector: input?.worktreeSelector || null,
          worktreePath: typeof input?.worktreePath === 'string' ? input.worktreePath : ''
        })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.commitPromptRefinement', async (input) =>
        supervisorChat.commitPromptRefinement({
          selectedDimensions: Array.isArray(input?.selectedDimensions) ? input.selectedDimensions : [],
          removedDimensions: Array.isArray(input?.removedDimensions) ? input.removedDimensions : [],
          addedDimensions: Array.isArray(input?.addedDimensions) ? input.addedDimensions : [],
          action: typeof input?.action === 'string' ? input.action : 'confirm',
          tweakInstruction: typeof input?.tweakInstruction === 'string' ? input.tweakInstruction : ''
        })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.getPersonalProfile', async () => supervisorChat.getPersonalProfile())
    )

    trackDisposable(
      orca.panels.handle('supervisor.getBlackboard', async (input) =>
        supervisorChat.getBlackboard({ threadId: input?.threadId || null })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.getRepoCapabilities', async (input) =>
        supervisorChat.getRepoCapabilities({
          threadId: input?.threadId || null,
          worktreePath: typeof input?.worktreePath === 'string' ? input.worktreePath : ''
        })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.cancel', async (input) => supervisorChat.cancelTurn(input?.threadId || ''))
    )

    trackDisposable(
      orca.panels.handle('supervisor.cancelJob', async (input) => supervisorChat.cancelJob(input?.jobId || ''))
    )

    trackDisposable(
      orca.panels.handle('supervisor.extendJob', async (input) =>
        supervisorChat.extendJob(input?.jobId || '', Number(input?.extraSec || 900))
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.cancelAllJobs', async (input) =>
        supervisorChat.cancelAllJobs(input?.threadId || null)
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.setThreadPrefs', async (input) =>
        supervisorChat.setThreadPrefs({
          threadId: input?.threadId || null,
          asyncWorkers: typeof input?.asyncWorkers === 'boolean' ? input.asyncWorkers : undefined,
          autoContinueOnWakeup: typeof input?.autoContinueOnWakeup === 'boolean' ? input.autoContinueOnWakeup : undefined
        })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.readStepDetail', async (input) =>
        supervisorChat.readStepDetail({
          threadId: input?.threadId || null,
          msgId: input?.msgId || null,
          pillKey: input?.pillKey || null,
          jobId: input?.jobId || null
        })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.searchLogs', async (input) =>
        supervisorChat.searchStepLogs({
          query: input?.query || '',
          threadId: input?.threadId || null,
          scope: input?.scope === 'all' ? 'all' : 'thread',
          limit: Number(input?.limit || 30)
        })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.newThread', async (input) => {
        const thread = supervisorChat.makeNewThread({
          worktreeSelector: input?.worktreeSelector || 'active',
          brainId: input?.brainId || 'deepseek-flash',
          targetHost: input?.targetHost || null
        })
        return { ok: true, thread, snapshot: supervisorChat.getSnapshot(thread.id) }
      })
    )

    trackDisposable(
      orca.panels.handle('supervisor.deleteThread', async (input) => supervisorChat.deleteThread(input?.threadId || ''))
    )

    trackDisposable(
      orca.panels.handle('supervisor.renameThread', async (input) =>
        supervisorChat.renameThread(input?.threadId || null, input?.title || '')
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.readMemory', async (input) => supervisorChat.readMemory(input?.threadId || null))
    )

    trackDisposable(
      orca.panels.handle('supervisor.writeMemory', async (input) =>
        supervisorChat.writeMemory(input?.threadId || null, String(input?.content ?? ''))
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.clearMemory', async (input) => supervisorChat.clearMemory(input?.threadId || null))
    )

    trackDisposable(
      orca.panels.handle('supervisor.retry', async (input) =>
        supervisorChat.retryLastTurn(input?.threadId || null, {
          brainId: input?.brainId || null,
          targetHost: input?.targetHost || null,
          mode: input?.mode === 'restart' ? 'restart' : 'resume'
        })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.events', async (input) =>
        supervisorChat.readEvents(input?.threadId || null, {
          limit: Number(input?.limit || 120),
          worktreeOnly: Boolean(input?.worktreeOnly)
        })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.listScratch', async (input) =>
        supervisorChat.listThreadScratch(input?.threadId || null)
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.readScratch', async (input) =>
        supervisorChat.readThreadScratchFile({
          threadId: input?.threadId || null,
          name: input?.name || ''
        })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.deleteScratch', async (input) =>
        supervisorChat.deleteThreadScratchItem({
          threadId: input?.threadId || null,
          name: input?.name || ''
        })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.answerAttention', async (input) =>
        supervisorChat.answerAttention({
          threadId: input?.threadId || null,
          answer: input?.answer || '',
          brainId: input?.brainId || null,
          targetHost: input?.targetHost || null,
          saveToMemfw: Boolean(input?.saveToMemfw)
        })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.dismissAttention', async (input) =>
        supervisorChat.dismissAttention({
          threadId: input?.threadId || null,
          msgId: input?.msgId || null,
          reason: input?.reason || ''
        })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.memfwHealth', async (input) =>
        supervisorChat.getMemfwHealthInfo({ force: Boolean(input?.force) })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.memfwSearch', async (input) =>
        supervisorChat.searchMemfw({ query: input?.query || '', limit: Number(input?.limit || 6) })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.memfwShow', async (input) =>
        supervisorChat.showMemfw({ id: input?.id || '', includeRelated: input?.includeRelated !== false })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.memfwSave', async (input) =>
        supervisorChat.saveToMemfw({
          threadId: input?.threadId || null,
          msgId: input?.msgId || null,
          title: input?.title || '',
          body: input?.body || '',
          type: input?.type || 'decision',
          privacy: input?.privacy || ''
        })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.memfwPropose', async (input) =>
        supervisorChat.proposeMemfw({
          threadId: input?.threadId || null,
          msgId: input?.msgId || null,
          items: Array.isArray(input?.items) ? input.items : null,
          source: input?.source || 'user_click'
        })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.memfwConfirmProposal', async (input) =>
        supervisorChat.confirmMemfwProposal({
          threadId: input?.threadId || null,
          msgId: input?.msgId || null,
          proposalId: input?.proposalId || null,
          items: Array.isArray(input?.items) ? input.items : null
        })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.memfwDismissProposal', async (input) =>
        supervisorChat.dismissMemfwProposal({
          threadId: input?.threadId || null,
          msgId: input?.msgId || null,
          proposalId: input?.proposalId || null
        })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.memfwUndoItem', async (input) =>
        supervisorChat.undoMemfwProposalItem({
          threadId: input?.threadId || null,
          msgId: input?.msgId || null,
          proposalId: input?.proposalId || null,
          memoryId: input?.memoryId || ''
        })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.memfwConversations', async (input) =>
        supervisorChat.listCrossAppConversations({
          projectHint: input?.projectHint || '',
          limit: Number(input?.limit || 8)
        })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.memfwHandoff', async (input) =>
        supervisorChat.handoffFromMemfw({
          sessionId: input?.sessionId || '',
          app: input?.app || '',
          project: input?.project || '',
          title: input?.title || '',
          worktreeSelector: input?.worktreeSelector || 'active',
          brainId: input?.brainId || null,
          targetHost: input?.targetHost || null
        })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.markReviewed', async (input) => supervisorChat.markReviewed(input?.threadId || null))
    )

    trackDisposable(
      orca.panels.handle('supervisor.extendTimeout', async (input) =>
        supervisorChat.extendTurnTimeout(input?.threadId || null, input?.extraSec ?? 900)
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.probeFleet', async (input) =>
        supervisorChat.probeFleet({ force: input?.force !== false, threadId: input?.threadId || null })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.saveRoleBindings', async (input) => {
        const patch = input?.reset
          ? {
              roleBindings: { architect: 'auto', implement: 'auto', review: 'auto', research: 'auto', debug: 'auto' },
              roleProfiles: {
                architect: { mode: 'auto', effort: 'auto', tier: 'auto', model: '', context: 'auto' },
                implement: { mode: 'auto', effort: 'auto', tier: 'auto', model: '', context: 'auto' },
                review: { mode: 'auto', effort: 'auto', tier: 'auto', model: '', context: 'auto' },
                research: { mode: 'auto', effort: 'auto', tier: 'auto', model: '', context: 'auto' },
                debug: { mode: 'auto', effort: 'auto', tier: 'auto', model: '', context: 'auto' }
              }
            }
          : {
              ...(input?.roleBindings ? { roleBindings: input.roleBindings } : {}),
              ...(input?.roleProfiles ? { roleProfiles: input.roleProfiles } : {}),
              ...(input?.confirmBeforeDispatch !== undefined ? { confirmBeforeDispatch: input.confirmBeforeDispatch } : {}),
              ...(input?.learningMode !== undefined ? { learningMode: input.learningMode } : {}),
              ...(input?.decisionBackend !== undefined ? { decisionBackend: input.decisionBackend } : {}),
              ...(input?.decisionEndpoint !== undefined ? { decisionEndpoint: input.decisionEndpoint } : {}),
              ...(input?.decisionModel !== undefined ? { decisionModel: input.decisionModel } : {}),
              ...(input?.decisionConfidenceThreshold !== undefined
                ? { decisionConfidenceThreshold: input.decisionConfidenceThreshold }
                : {}),
              ...(input?.maxConsecutiveAutoWakeups !== undefined
                ? { maxConsecutiveAutoWakeups: input.maxConsecutiveAutoWakeups }
                : {}),
              ...(input?.decisionHarness && typeof input.decisionHarness === 'object'
                ? { decisionHarness: input.decisionHarness }
                : {})
            }
        await superAgent.updateRoutingPolicy(patch)
        const snap = supervisorChat.getSnapshot(input?.threadId || null)
        safePanelPost('supervisor:update', snap)
        return { ok: true, snapshot: snap }
      })
    )

    trackDisposable(
      orca.panels.handle('supervisor.confirmDispatch', async (input) =>
        supervisorChat.confirmDispatch({
          threadId: input?.threadId || null,
          items: Array.isArray(input?.items) ? input.items : [],
          rememberRole: Boolean(input?.rememberRole)
        })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.rejectDispatch', async (input) =>
        supervisorChat.rejectDispatch({ threadId: input?.threadId || null, reason: input?.reason || '' })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.distillExperience', async () => supervisorChat.distillExperience())
    )

    trackDisposable(
      orca.panels.handle('supervisor.promoteRule', async (input) =>
        supervisorChat.promoteRule(input?.ruleId || '', { syncToMemfw: input?.syncToMemfw !== false })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.rejectRule', async (input) => supervisorChat.rejectRule(input?.ruleId || ''))
    )

    trackDisposable(
      orca.panels.handle('supervisor.exportDecisionDataset', async () => supervisorChat.exportDataset())
    )

    trackDisposable(
      orca.panels.handle('supervisor.probeDecisionModel', async () => supervisorChat.probeDecisionModel())
    )

    trackDisposable(
      orca.panels.handle('supervisor.cliCapabilities', async () => {
        const roster = superAgent.getSnapshot()?.roster || []
        return {
          ok: true,
          matrix: buildCapabilityMatrix(roster),
          catalog: SLASH_COMMAND_CATALOG
        }
      })
    )

    trackDisposable(
      orca.panels.handle('supervisor.slashCommands', async (input) =>
        supervisorChat.listSlashCommands({
          threadId: typeof input?.threadId === 'string' ? input.threadId : null,
          worktreePath: typeof input?.worktreePath === 'string' ? input.worktreePath : ''
        })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.resolveSlash', async (input) => {
        const rawText = typeof input?.text === 'string' ? input.text : ''
        const parsed = rawText
          ? parseSlashInput(rawText)
          : parseSlashInput(
              [String(input?.slashCommand || '').trim(), String(input?.args || '').trim()].filter(Boolean).join(' ')
            )
        if (!parsed.isSlash) {
          return {
            ok: false,
            mode: 'unsupported',
            parsed,
            reason: parsed.rejectedReason || 'Input is not a valid slash command.'
          }
        }
        const headless = input?.headless !== false
        const agentId = typeof input?.agentId === 'string' ? input.agentId.trim() : ''
        const vendor = typeof input?.vendor === 'string' ? input.vendor.trim() : ''
        const excludeVendors = Array.isArray(input?.excludeVendors) ? input.excludeVendors : []

        if (!agentId || agentId.toLowerCase() === 'auto') {
          if (vendor) {
            const dispatch = resolveVendorSlashDispatch({
              agentId: null,
              vendor,
              slashCommand: parsed.command,
              args: parsed.args,
              headless
            })
            return { ...dispatch, parsed }
          }
          const roster = Array.isArray(input?.roster) ? input.roster : superAgent.getSnapshot()?.roster || []
          const picked = selectBestVendorForSlash({
            slashCommand: parsed.command,
            args: parsed.args,
            roster,
            headless,
            excludeVendors
          })
          if (!picked.ok || !picked.selected?.dispatch) {
            return {
              ok: false,
              mode: 'unsupported',
              command: parsed.command,
              parsed,
              candidates: picked.candidates || [],
              reason: picked.reason
            }
          }
          return {
            ...picked.selected.dispatch,
            parsed,
            autoSelected: true,
            candidates: picked.candidates
          }
        }

        const dispatch = resolveVendorSlashDispatch({
          agentId,
          vendor: vendor || null,
          slashCommand: parsed.command,
          args: parsed.args,
          headless
        })
        return { ...dispatch, parsed }
      })
    )

    trackDisposable(
      orca.panels.handle('supervisor.runEddEval', async (input) => {
        const mode = String(input?.mode || 'events').trim().toLowerCase()
        if (mode === 'events') {
          const evRes = supervisorChat.readEvents(input?.threadId || null, {
            limit: Number(input?.limit || 500)
          })
          const parsed = parseThreadEventsForEval(evRes?.events || [])
          const metrics = computeFourStateMetrics(parsed.judgeRecords)
          const calibration = {}
          for (const g of CANONICAL_GATES) {
            const gateRecs = parsed.judgeRecords.filter((r) => r.gate === g)
            if (gateRecs.length > 0) {
              calibration[g] = calibrateGateThresholds(gateRecs, { gate: g })
            }
          }
          const traceAudits = parsed.traces.map((tr) => ({
            turnId: tr.turnId,
            threadId: tr.threadId,
            deterministic: runDeterministicTrajectoryChecks(tr)
          }))
          const deterministicSummary = {
            totalTurns: traceAudits.length,
            turnsWithFindings: traceAudits.filter((t) => !t.deterministic.passed).length,
            totalFindings: traceAudits.reduce((sum, t) => sum + t.deterministic.findings.length, 0)
          }
          const markdown = formatEvalReportMarkdown({
            mode: 'events',
            endpoint: evRes?.path || evRes?.threadId || 'events.jsonl',
            model: 'recorded-telemetry',
            timestamp: new Date().toISOString(),
            cases: parsed.judgeRecords.map((r, i) => ({
              id: `seq-${r.seq ?? i + 1}-${r.gate}`,
              gate: r.gate,
              expected: r.expected || null,
              status: r.status,
              prob: r.prob,
              action: r.action || null,
              latencyMs: r.latencyMs
            })),
            metrics,
            calibration
          })
          return {
            ok: true,
            mode: 'events',
            threadId: evRes?.threadId || null,
            summary: parsed.summary,
            metrics,
            calibration,
            deterministicSummary,
            traceAudits,
            markdown
          }
        }

        const datasetPath =
          typeof input?.datasetPath === 'string' && input.datasetPath.trim()
            ? input.datasetPath.trim()
            : DEFAULT_EDD_DATASET_PATH
        const loaded = loadEvalDataset(datasetPath)
        if (!loaded.ok) {
          return { ok: false, mode, error: loaded.error }
        }

        if (mode === 'offline') {
          const cases = loaded.samples.map((s) => {
            const det = runDeterministicTrajectoryChecks(s.input)
            return {
              id: s.id,
              gate: s.gate,
              expected: s.expected,
              status: det.passed ? 'PASS' : 'FAIL',
              prob: det.passed ? 0.9 : 0.1,
              latencyMs: 0,
              deterministicPassed: det.passed,
              findings: det.findings
            }
          })
          const metrics = computeFourStateMetrics(cases)
          const calibration = {}
          for (const g of CANONICAL_GATES) {
            const gateCases = cases.filter((c) => c.gate === g)
            if (gateCases.length > 0) {
              calibration[g] = calibrateGateThresholds(gateCases, { gate: g })
            }
          }
          const deterministicSummary = {
            totalCases: cases.length,
            casesWithFindings: cases.filter((c) => !c.deterministicPassed).length,
            totalFindings: cases.reduce((sum, c) => sum + c.findings.length, 0)
          }
          const markdown = formatEvalReportMarkdown({
            mode: 'offline',
            endpoint: 'offline',
            model: 'deterministic-rules',
            timestamp: new Date().toISOString(),
            cases,
            metrics,
            calibration
          })
          return {
            ok: true,
            mode: 'offline',
            datasetPath: loaded.path,
            sampleCount: loaded.samples.length,
            invalidLines: loaded.invalidLines,
            cases,
            metrics,
            calibration,
            deterministicSummary,
            markdown
          }
        }

        if (mode === 'live') {
          const policy = superAgent.getSnapshot()?.policy || {}
          const report = await evaluateDatasetWithSystemOne({
            samples: loaded.samples,
            policy,
            mode: input?.gateMode || 'shadow',
            fetchImpl: options.eddFetchImpl || globalThis.fetch,
            timeoutMs: Number(input?.timeoutMs || 10000)
          })
          const markdown = formatEvalReportMarkdown({ ...report, mode: 'live' })
          return {
            ok: true,
            ...report,
            mode: 'live',
            gateMode: report.mode,
            datasetPath: loaded.path,
            invalidLines: loaded.invalidLines,
            markdown
          }
        }

        return { ok: false, error: `Unsupported EDD eval mode: ${mode} (expected events | offline | live)` }
      })
    )

    trackDisposable(
      orca.panels.handle('supervisor.knowledgeStatus', async (input) => {
        const projectId = String(input?.projectId || input?.worktreeName || 'default').trim()
        const repoPath = String(input?.repoPath || input?.worktreePath || '').trim()
        const okf = await getProjectOkfStatus({ projectId, repoPath })
        const fb = listFeedbackRegressionCases({ projectId: input?.filterByProject ? projectId : '', limit: 20 })
        return {
          ok: true,
          okf,
          skillHub: getSkillHubStatus(),
          feedback: {
            total: fb.total,
            cases: fb.cases.slice(0, 8),
            casesPath: fb.casesPath
          }
        }
      })
    )

    trackDisposable(
      orca.panels.handle('supervisor.skillHubRecall', async (input) =>
        recallSkillHub({
          query: String(input?.query || ''),
          limit: Number(input?.limit || 3),
          pack: typeof input?.pack === 'string' ? input.pack : null,
          tag: typeof input?.tag === 'string' ? input.tag : null,
          ...skillHubOpt()
        })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.skillHubAdd', async (input) =>
        skillHubAddPackFn({
          repo: String(input?.repo || ''),
          ref: typeof input?.ref === 'string' ? input.ref : null,
          ...skillHubOpt()
        })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.skillHubList', async (input) =>
        listSkillHubSkills({ includeDisabled: input?.includeDisabled !== false, ...skillHubOpt() })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.skillHubCreate', async (input) =>
        createLocalSkill({
          name: String(input?.name || ''),
          description: String(input?.description || ''),
          content: String(input?.content || ''),
          tags: Array.isArray(input?.tags) || typeof input?.tags === 'string' ? input.tags : [],
          overwrite: Boolean(input?.overwrite),
          ...skillHubOpt()
        })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.skillHubLearn', async (input) =>
        learnLocalSkill({
          name: String(input?.name || ''),
          description: String(input?.description || ''),
          content: String(input?.content || ''),
          lessons: Array.isArray(input?.lessons) ? input.lessons : [],
          cue: typeof input?.cue === 'string' ? input.cue : '',
          lesson: typeof input?.lesson === 'string' ? input.lesson : '',
          evidence: typeof input?.evidence === 'string' ? input.evidence : '',
          experiences: Array.isArray(input?.experiences) ? input.experiences : [],
          requireEvidence: Boolean(input?.requireEvidence),
          tags: Array.isArray(input?.tags) || typeof input?.tags === 'string' ? input.tags : [],
          source: String(input?.source || ''),
          ...skillHubOpt()
        })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.skillHubUpdate', async (input) =>
        updateSkillHubEntry({
          skillId: String(input?.skillId || ''),
          description: input?.description !== undefined ? String(input.description) : undefined,
          content: input?.content !== undefined ? String(input.content) : undefined,
          tags: input?.tags !== undefined ? input.tags : undefined,
          append: Boolean(input?.append),
          enabled: input?.enabled !== undefined ? Boolean(input.enabled) : undefined,
          ...skillHubOpt()
        })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.skillHubRemove', async (input) =>
        removeSkillHubEntry({
          target: String(input?.target || input?.skillId || ''),
          ...skillHubOpt()
        })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.skillHubRead', async (input) => {
        const res = readSkillContent({
          skillId: String(input?.skillId || ''),
          skillRef: String(input?.skillRef || ''),
          file: typeof input?.file === 'string' && input.file.trim() ? input.file.trim() : 'SKILL.md',
          maxChars: Number(input?.maxChars || 40000),
          ...skillHubOpt()
        })
        if (!res?.ok) return res
        const reg = loadSkillHubRegistry(skillHubDir)
        const meta = reg.skills?.[res.skillId] || null
        const parsed = parseSkillFrontmatter(res.content || '')
        return {
          ...res,
          packId: meta?.packId || '',
          isLocal: meta?.packId === 'local',
          enabled: meta ? meta.enabled !== false : true,
          origin: meta?.origin || (meta?.packId === 'local' ? 'local' : 'external'),
          description: meta?.description || parsed.description || '',
          tags: Array.isArray(meta?.tags) ? meta.tags : parsed.tags || [],
          body: parsed.body || '',
          updatedAt: meta?.updatedAt || null
        }
      })
    )

    trackDisposable(
      orca.panels.handle('supervisor.skillHubSync', async (input) =>
        syncSkillHubPacks({
          target: typeof input?.target === 'string' ? input.target : null,
          hubDir: skillHubDir,
          addPackFn: skillHubAddPackFn
        })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.skillHubAddPack', async (input) => {
        try {
          const res = await skillHubAddPackFn({
            repo: String(input?.repo || ''),
            ref: typeof input?.ref === 'string' && input.ref.trim() ? input.ref.trim() : null,
            ...skillHubOpt()
          })
          const list = listSkillHubSkills({ includeDisabled: true, ...skillHubOpt() })
          return { ...res, list }
        } catch (err) {
          return {
            ok: false,
            error: sanitizeErrorText(err instanceof Error ? err.message : String(err))
          }
        }
      })
    )

    trackDisposable(
      orca.panels.handle('supervisor.harnessProfileList', async () =>
        listHarnessProfiles({ ...harnessProfileOpt() })
      )
    )

    trackDisposable(
      orca.panels.handle('supervisor.harnessProfileGet', async (input) => {
        const domain = String(input?.domain || '').trim()
        const profile = domain ? loadHarnessProfile({ domain, ...harnessProfileOpt() }) : null
        return { ok: Boolean(profile), domain, profile }
      })
    )

    trackDisposable(
      orca.panels.handle('supervisor.harnessProfileSave', async (input) => {
        const res = saveHarnessProfile({
          domain: String(input?.domain || ''),
          systemPromptAddendum: input?.systemPromptAddendum,
          pinnedSkills: input?.pinnedSkills,
          guardOverrides: input?.guardOverrides,
          roleOverrides: input?.roleOverrides,
          evidence: typeof input?.evidence === 'string' ? input.evidence : '',
          adoptedFrom: input?.adoptedFrom || null,
          ...harnessProfileOpt()
        })
        const list = listHarnessProfiles({ ...harnessProfileOpt() })
        return { ...res, list }
      })
    )

    trackDisposable(
      orca.panels.handle('supervisor.harnessProfileRollback', async (input) => {
        const res = rollbackHarnessProfile({
          domain: String(input?.domain || ''),
          ...harnessProfileOpt()
        })
        const list = listHarnessProfiles({ ...harnessProfileOpt() })
        return { ...res, list }
      })
    )

    trackDisposable(
      orca.panels.handle('supervisor.harnessProfileDelete', async (input) => {
        const res = deleteHarnessProfile({
          domain: String(input?.domain || ''),
          ...harnessProfileOpt()
        })
        const list = listHarnessProfiles({ ...harnessProfileOpt() })
        return { ...res, list }
      })
    )

    trackDisposable(
      orca.panels.handle('supervisor.compileProjectOkf', async (input) => {
        const projectId = String(input?.projectId || input?.worktreeName || 'default').trim()
        const projectName = String(input?.projectName || projectId).trim()
        const repoPath = String(input?.repoPath || input?.worktreePath || '').trim()
        const docPaths = Array.isArray(input?.docPaths) ? input.docPaths : []
        return compileProjectOkfBundle({ projectId, projectName, repoPath, docPaths })
      })
    )

    trackDisposable(
      orca.panels.handle('supervisor.stageOkfCandidates', async (input) => {
        const projectId = String(input?.projectId || input?.worktreeName || 'default').trim()
        const bundleDir = String(input?.bundleDir || okfBundleDirFor(projectId)).trim()
        return stageOkfToMemfwCandidates({ bundleDir, dryRun: Boolean(input?.dryRun) })
      })
    )

    trackDisposable(
      orca.panels.handle('supervisor.exportOkfGraph', async (input) => {
        const projectId = String(input?.projectId || input?.worktreeName || 'default').trim()
        const bundleDir = String(input?.bundleDir || okfBundleDirFor(projectId)).trim()
        return exportOkfGraphHtml({ bundleDir })
      })
    )

    trackDisposable(
      orca.panels.handle('supervisor.captureFeedbackCase', async (input) => {
        if (input?.action === 'delete' && input?.caseId) {
          return deleteFeedbackRegressionCase(input.caseId)
        }
        return captureFeedbackRegressionCase(input || {})
      })
    )

    trackDisposable(
      orca.panels.handle('supervisor.runAbRegression', async (input) => {
        const policy = superAgent.getSnapshot()?.policy || {}
        return runAbSnapshotRegression({
          promoteRuleId: input?.ruleId || input?.promoteRuleId || null,
          baselinePolicy: policy,
          candidatePolicy: input?.candidatePolicy || policy,
          usePromptfoo: input?.usePromptfoo !== false
        })
      })
    )

    trackDisposable(
      orca.panels.handle('supervisor.openDiff', async (input) => {
        const wtPath = typeof input?.worktreePath === 'string' && input.worktreePath.trim() ? input.worktreePath.trim() : null
        const args = ['file', 'open-changed', '--mode', 'diff']
        if (wtPath) args.push('--worktree', `path:${wtPath}`)
        try {
          await execFileAsync('/opt/homebrew/bin/orca', args, { timeout: 8000 })
          return { ok: true }
        } catch (err) {
          try {
            await execFileAsync('orca', args, { timeout: 8000 })
            return { ok: true }
          } catch (err2) {
            return { ok: false, error: sanitizeErrorText(err2?.message || err?.message || '无法打开 Diff') }
          }
        }
      })
    )

    // ---- Auto-Scheduler (Schedules + Blurt #auto Intake) ----
    trackDisposable(orca.panels.handle('sched.snapshot', async () => autoScheduler.getSnapshot()))
    trackDisposable(orca.panels.handle('sched.add', async (input) => autoScheduler.addSchedule(input || {})))
    trackDisposable(orca.panels.handle('sched.toggle', async (input) => autoScheduler.toggleSchedule(input?.id, input?.enabled)))
    trackDisposable(orca.panels.handle('sched.delete', async (input) => autoScheduler.deleteSchedule(input?.id)))
    trackDisposable(orca.panels.handle('sched.runNow', async (input) => autoScheduler.runScheduleNow(input?.id)))
    trackDisposable(orca.panels.handle('sched.blurtConfig', async (input) => autoScheduler.updateBlurtAuto(input || {})))
    trackDisposable(orca.panels.handle('sched.retryBlurt', async (input) => autoScheduler.retryFailedBlurt(input?.uid || '')))
    trackDisposable(orca.panels.handle('sched.dismissBlurt', async (input) => autoScheduler.dismissFailedBlurt(input?.uid || '')))
  }

  const registerCommands = () => {
    trackDisposable(orca.commands.register('conductor.workbench.open', async () => openSuperWorkbench()))
    trackDisposable(
      orca.commands.register('conductor.refresh', async () => {
        await refresh({ force: true })
        return 'DSH Super-Agent 状态已刷新'
      })
    )
    trackDisposable(
      orca.commands.register('conductor.auto.togglePause', async () => {
        const cur = Boolean(superAgent.getSnapshot().policy?.autoPaused)
        await superAgent.updateRoutingPolicy({ autoPaused: !cur })
        syncSuperStatus(superAgent.getSnapshot(), autoScheduler.getSnapshot())
        await updateStatusBar()
        return !cur ? '定时与 Blurt 自动调度已暂停' : '定时与 Blurt 自动调度已恢复'
      })
    )
    trackDisposable(
      orca.commands.register('conductor.brief.refresh', async () => {
        await refreshOrcaContext().catch(() => {})
        const targetId = resolveFocusedProjectId(null)
        const res = await superAgent.refreshBrief(targetId, { force: true })
        if (!res?.ok) return res?.error || '刷新项目简报失败'
        return '已刷新当前项目简报'
      })
    )
  }

  const registerEvents = () => {
    trackDisposable(
      orca.events.on('workspace.changed', async (payload) => {
        try {
          const ctx = payload && typeof payload === 'object' && 'context' in payload ? payload.context : null
          await refreshOrcaContext(ctx)
          safePanelPost('supervisor:update', supervisorChat.getSnapshot())
        } catch {
          // fail-open
        }
      })
    )
    trackDisposable(
      orca.events.on('workspace.created', async () => {
        try {
          await refreshOrcaContext()
          safePanelPost('supervisor:update', supervisorChat.getSnapshot())
        } catch {
          // fail-open
        }
      })
    )
    trackDisposable(
      orca.events.on('agent.status.changed', async () => {
        try {
          await refreshOrcaContext()
        } catch {
          // fail-open
        }
      })
    )
    if (orca.settings?.onDidChange) {
      trackDisposable(orca.settings.onDidChange(() => void syncSettings()))
    }
  }

  const registerHooks = () => {
    trackDisposable(
      orca.hooks.on('workspace.create.after', () => {
        try {
          void refreshOrcaContext().catch(() => {})
        } catch {
          // strict fail-open
        }
        return undefined
      })
    )
  }

  const start = async () => {
    registerPanelHandlers()
    registerCommands()
    registerEvents()
    registerHooks()

    await syncSettings()
    await refreshOrcaContext()
    await superAgent.refreshEnvironment(true).catch(() => {})
    if (!options.disablePoller) {
      superAgent.startAsyncBriefScheduler()
      autoScheduler.start(30_000)
      void drainHandoffInbox()
      handoffInboxTimer = setInterval(() => void drainHandoffInbox(), 3000)
      handoffInboxTimer.unref?.()
    }
    if (resolvedControlSocketPath) {
      try {
        controlSocketServer = await startSupervisorControlSocket({
          socketPath: resolvedControlSocketPath,
          handlers: buildControlSocketHandlers()
        })
      } catch {
        // fail-open: never block Orca worker activation if socket bind fails
        controlSocketServer = null
      }
    }
    syncSuperStatus(superAgent.getSnapshot(), autoScheduler.getSnapshot())
    await updateStatusBar()
  }

  const stop = async () => {
    disposed = true
    panelPostCoalescer.dispose()
    if (controlSocketServer) {
      const srv = controlSocketServer
      controlSocketServer = null
      await srv.close().catch(() => {})
    }
    if (handoffInboxTimer) {
      clearInterval(handoffInboxTimer)
      handoffInboxTimer = null
    }
    autoScheduler.stop()
    supervisorChat.stop()
    superAgent.stop()
    for (const d of disposables) {
      try {
        d.dispose()
      } catch {
        // ignore
      }
    }
    disposables.length = 0
  }

  return {
    start,
    stop,
    refresh,
    drainHandoffInbox,
    getState: () => structuredClone(state)
  }
}

let activeRuntime = null

export default async function activate(orca) {
  if (activeRuntime) {
    await activeRuntime.stop()
    activeRuntime = null
  }
  const runtime = createWorkerRuntime(orca)
  activeRuntime = runtime
  await runtime.start()
}

export async function deactivate() {
  if (activeRuntime) {
    const rt = activeRuntime
    activeRuntime = null
    await rt.stop()
  }
}
