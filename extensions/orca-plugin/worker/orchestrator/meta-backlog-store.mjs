/**
 * worker/orchestrator/meta-backlog-store.mjs — Stateless CAS Meta Backlog Store (3FS Pillar 1)
 *
 * Pure leaf module (ONLY `node:*` imports; zero sibling orchestrator imports) maintaining
 * a durable, symlink-safe, 0600 atomic CAS-versioned Goal + Chunk DAG store at
 * `<scratchDir>/meta-backlog.json`.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const META_BACKLOG_SCHEMA_VERSION = 1
export const META_BACKLOG_FILENAME = 'meta-backlog.json'

const DEFAULT_MAX_ITERATIONS = 24
const DEFAULT_MAX_WALL_CLOCK_MS = 4 * 60 * 60 * 1000
const DEFAULT_QUOTA_FLOOR_PCT = 15
const DEFAULT_CHUNK_MAX_RETRIES = 2
const DEFAULT_LEASE_TTL_MS = 30 * 60 * 1000
const MAX_L0_SUMMARY_CHARS = 600

const LOADED_EPOCH_SYM = Symbol('metaBacklogLoadedEpoch')
const GOAL_STATUSES = new Set(['active', 'completed', 'paused', 'failed'])
const ORACLE_STATUSES = new Set(['pending', 'pass', 'fail'])
const CHUNK_STATUSES = new Set(['pending', 'leased', 'verify', 'committed', 'done', 'failed', 'blocked'])
const TERMINAL_OR_DONE_STATUSES = new Set(['committed', 'done'])
const PLAN_ONLY_ROLES = new Set(['research', 'review', 'architect'])

const VALID_CHUNK_TRANSITIONS = Object.freeze({
  pending: new Set(['leased', 'blocked', 'failed']),
  leased: new Set(['verify', 'committed', 'done', 'pending', 'failed', 'blocked']),
  verify: new Set(['committed', 'done', 'pending', 'failed', 'blocked']),
  committed: new Set(['done', 'verify', 'failed']),
  failed: new Set(['pending', 'blocked']),
  blocked: new Set(['pending']),
  done: new Set()
})

const READ_ONLY_PREFIX_RE =
  /^(?:请)?(?:帮我)?(?:查一下|看看|看一下|解释|说明|总结|列一下|搜索|查找|读一下|问一下|what\s+is|what\s+are|how\s+does|how\s+do|why\s+is|where\s+is|explain|show\s+me|list\s+|read\s+|check\s+|inspect\s+|search\s+|find\s+)/i
const READ_ONLY_CONSTRAINT_RE =
  /(?:只读|禁止改代码|不要修改(?:任何)?(?:代码|文件)|read[\s-]*only|do\s+not\s+modify)/i
const CONTINUOUS_GOAL_RE =
  /(?:持续迭代|自主迭代|连续推进|一直做到|直到(?:全部)?(?:通过|全绿|绿|完成|达标)|端到端|全链路|分阶段|多阶段|不要停|别停下来|automate\s+end[- ]to[- ]end|continuous(?:ly)?|iteratively|end[- ]to[- ]end|multi[- ]?(?:step|phase|wave)|until\s+(?:all\s+)?(?:tests?\s+pass|green|done|complete)|milestone|roadmap|epic)/i
const ENGINEERING_VERB_RE =
  /(?:实现|开发|重构|修复|迁移|编写|新增|接入|部署|改造|集成|补齐|打通|上线|发布|implement|build|refactor|fix|migrate|create|wire|integrate|ship|release|upgrade|redesign|add\s+tests?)/i
const PHASE_DESIGN_RE = /(?:调研|分析|设计|架构|拆解|规划|spec|design|architect|investigate|audit|plan)/i
const PHASE_BUILD_RE = /(?:实现|开发|编码|重构|修复|改造|新增|编写|接入|implement|build|code|refactor|fix|wire|migrate)/i
const PHASE_VERIFY_RE = /(?:测试|单测|验证|复核|审查|合并|上线|发布|回归|test|verify|review|merge|ship|ci|lint|oracle)/i
const STEP_LINE_RE = /^\s*(?:(?:\d{1,2}|[一二三四五六七八九十]+)[.)、:：]|[-*•]\s+|(?:step|phase|stage|p)\s*\d+[:.)\s])/i
const ORACLE_CMD_RE = /`((?:npm\s+(?:test|run\s+[\w:.-]+)|node\s+--test[^\n`]*|pytest[^\n`]*|cargo\s+test[^\n`]*|go\s+test[^\n`]*))`/i

function clampInt(raw, fallback, minVal, maxVal) {
  const n = Number(raw)
  return Number.isFinite(n) ? Math.max(minVal, Math.min(maxVal, Math.floor(n))) : fallback
}

function normalizeRelPath(raw) {
  return String(raw || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
}

function uniqStrings(list, transform = (s) => String(s || '').trim()) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const out = []
  for (const item of list) {
    const val = transform(item)
    if (val && !seen.has(val)) {
      seen.add(val)
      out.push(val)
    }
  }
  return out
}

function tagLoadedEpoch(backlog, epoch) {
  if (!backlog || typeof backlog !== 'object') return backlog
  Object.defineProperty(backlog, LOADED_EPOCH_SYM, { value: epoch, writable: true, enumerable: false, configurable: true })
  return backlog
}

function makeError(message, code, extra = {}) {
  const err = new Error(message)
  err.code = code
  return Object.assign(err, extra)
}

function verifyScratchDirContainment(scratchDir, { createIfMissing = false } = {}) {
  if (typeof scratchDir !== 'string' || !scratchDir.trim()) {
    throw makeError('scratchDir must be a non-empty path', 'ERR_INVALID_SCRATCH_DIR')
  }
  const absDir = path.resolve(scratchDir.trim())
  const inspectDir = () => {
    try {
      const lst = fs.lstatSync(absDir)
      if (lst.isSymbolicLink()) throw makeError(`Refusing symlinked scratch directory: ${absDir}`, 'ERR_SYMLINK_REFUSED')
      if (!lst.isDirectory()) throw makeError(`scratchDir is not a directory: ${absDir}`, 'ERR_INVALID_SCRATCH_DIR')
      return true
    } catch (err) {
      if (err?.code === 'ENOENT') return false
      throw err
    }
  }

  if (!inspectDir()) {
    if (!createIfMissing) return null
    fs.mkdirSync(absDir, { recursive: true, mode: 0o700 })
    inspectDir()
  }

  const realDir = fs.realpathSync(absDir)
  const targetPath = path.join(realDir, META_BACKLOG_FILENAME)
  if (path.dirname(targetPath) !== realDir) {
    throw makeError('Meta backlog path escaped scratchDir containment', 'ERR_PATH_CONTAINMENT')
  }

  try {
    const lst = fs.lstatSync(targetPath)
    if (lst.isSymbolicLink()) throw makeError(`Refusing symlinked meta-backlog file: ${targetPath}`, 'ERR_SYMLINK_REFUSED')
    if (!lst.isFile()) throw makeError(`meta-backlog path is not a regular file: ${targetPath}`, 'ERR_INVALID_BACKLOG_FILE')
    if (path.dirname(fs.realpathSync(targetPath)) !== realDir) {
      throw makeError('Meta backlog realpath escaped scratchDir containment', 'ERR_PATH_CONTAINMENT')
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err
  }
  return { realDir, targetPath }
}

function normalizeOracle(raw, idx) {
  const st = String(raw?.status || 'pending').trim().toLowerCase()
  return {
    id: String(raw?.id || `oracle-${idx + 1}`).trim(),
    cmd: String(raw?.cmd || '').trim().slice(0, 400),
    description: String(raw?.description || raw?.cmd || `Oracle ${idx + 1}`).trim().slice(0, 240),
    status: ORACLE_STATUSES.has(st) ? st : 'pending',
    lastCheckedAt: Number.isFinite(Number(raw?.lastCheckedAt)) ? Number(raw.lastCheckedAt) : null
  }
}

function normalizeLease(raw) {
  if (!raw || typeof raw !== 'object') return null
  const jobId = String(raw.jobId || '').trim()
  if (!jobId) return null
  const leasedAt = Number(raw.leasedAt)
  const expiresAt = Number(raw.expiresAt)
  return {
    jobId,
    agentId: String(raw.agentId || 'worker').trim(),
    leasedAt: Number.isFinite(leasedAt) ? leasedAt : Date.now(),
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : Date.now() + DEFAULT_LEASE_TTL_MS
  }
}

function normalizeChunk(raw, existing = null) {
  const id = String(raw?.id ?? existing?.id ?? '').trim()
  if (!id) throw makeError('Chunk id is required', 'ERR_INVALID_CHUNK')
  const role = String(raw?.role ?? existing?.role ?? 'implement').trim().toLowerCase() || 'implement'
  const defMode = PLAN_ONLY_ROLES.has(role) ? 'plan' : 'build'
  const mode = String(raw?.mode ?? existing?.mode ?? defMode).trim().toLowerCase() || defMode
  const st = String(raw?.status ?? existing?.status ?? 'pending').trim().toLowerCase()
  const out = {
    id,
    title: String(raw?.title ?? existing?.title ?? id).trim().slice(0, 180),
    role,
    mode,
    brief: String(raw?.brief ?? existing?.brief ?? '').trim().slice(0, 2000),
    targetFiles: uniqStrings(raw?.targetFiles ?? existing?.targetFiles ?? [], normalizeRelPath),
    dependsOn: uniqStrings(raw?.dependsOn ?? existing?.dependsOn ?? []),
    status: CHUNK_STATUSES.has(st) ? st : 'pending',
    lease: raw?.lease !== undefined ? normalizeLease(raw.lease) : normalizeLease(existing?.lease),
    retries: clampInt(raw?.retries ?? existing?.retries, 0, 0, 50),
    maxRetries: clampInt(raw?.maxRetries ?? existing?.maxRetries, DEFAULT_CHUNK_MAX_RETRIES, 0, 10),
    commitSha: raw?.commitSha !== undefined ? (raw.commitSha ? String(raw.commitSha).trim() : null) : (existing?.commitSha || null),
    outputFile: raw?.outputFile !== undefined ? (raw.outputFile ? String(raw.outputFile).trim() : null) : (existing?.outputFile || null),
    lastError: raw?.lastError !== undefined ? (raw.lastError ? String(raw.lastError).trim().slice(0, 400) : null) : (existing?.lastError || null)
  }
  if (typeof raw?.verifyRequired === 'boolean') out.verifyRequired = raw.verifyRequired
  else if (typeof existing?.verifyRequired === 'boolean') out.verifyRequired = existing.verifyRequired
  return out
}

function normalizeBacklog(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'object') throw makeError('Backlog payload must be an object', 'ERR_INVALID_BACKLOG')
  const st = String(raw.status || 'active').trim().toLowerCase()
  const out = {
    schemaVersion: META_BACKLOG_SCHEMA_VERSION,
    goalId: String(raw.goalId || `goal_${nowMs.toString(36)}_${crypto.randomBytes(2).toString('hex')}`).trim(),
    objective: String(raw.objective || '').trim().slice(0, 500),
    status: GOAL_STATUSES.has(st) ? st : 'active',
    metaEpoch: Math.max(0, Math.floor(Number(raw.metaEpoch) || 0)),
    mainHead: String(raw.mainHead || '').trim(),
    createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : nowMs,
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : nowMs,
    iteration: clampInt(raw.iteration, 0, 0, 1000),
    maxIterations: clampInt(raw.maxIterations, DEFAULT_MAX_ITERATIONS, 1, 200),
    maxWallClockMs: clampInt(raw.maxWallClockMs, DEFAULT_MAX_WALL_CLOCK_MS, 10_000, 24 * 60 * 60 * 1000),
    quotaFloorPct: clampInt(raw.quotaFloorPct, DEFAULT_QUOTA_FLOOR_PCT, 0, 99),
    oracles: Array.isArray(raw.oracles) ? raw.oracles.map((o, idx) => normalizeOracle(o, idx)) : [],
    chunks: Array.isArray(raw.chunks) ? raw.chunks.map((c) => normalizeChunk(c)) : []
  }
  if (typeof raw.lastProgressFingerprint === 'string' && raw.lastProgressFingerprint) {
    out.lastProgressFingerprint = raw.lastProgressFingerprint
  }
  if (Number.isFinite(Number(raw.noProgressStreak)) && Number(raw.noProgressStreak) > 0) {
    out.noProgressStreak = Math.floor(Number(raw.noProgressStreak))
  }
  return out
}

function detectChunkCycle(chunks) {
  const byId = new Map(chunks.map((c) => [c.id, c]))
  const color = new Map()
  const stack = []
  const visit = (id) => {
    color.set(id, 1)
    stack.push(id)
    for (const dep of byId.get(id)?.dependsOn || []) {
      if (dep === id) return [id, id]
      if (!byId.has(dep)) continue
      const st = color.get(dep) || 0
      if (st === 1) return [...stack.slice(stack.indexOf(dep)), dep]
      if (st === 0) {
        const found = visit(dep)
        if (found) return found
      }
    }
    stack.pop()
    color.set(id, 2)
    return null
  }
  for (const c of chunks) {
    if (!color.get(c.id)) {
      const cycle = visit(c.id)
      if (cycle) return cycle
    }
  }
  return null
}

/**
 * Load `<scratchDir>/meta-backlog.json` with symlink refusal and realpath containment.
 */
export function loadMetaBacklog(scratchDir) {
  const loc = verifyScratchDirContainment(scratchDir, { createIfMissing: false })
  if (!loc || !fs.existsSync(loc.targetPath)) return null
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(loc.targetPath, 'utf8'))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Number(parsed.schemaVersion) !== META_BACKLOG_SCHEMA_VERSION) {
    return null
  }
  const normalized = normalizeBacklog(parsed)
  return tagLoadedEpoch(normalized, normalized.metaEpoch)
}

/**
 * Atomically persist `backlog` to `<scratchDir>/meta-backlog.json` (0600, symlink-safe temp+rename)
 * enforcing Compare-And-Swap (CAS) on monotonic `metaEpoch`.
 */
export function saveMetaBacklog(scratchDir, backlog, opts = {}) {
  const nowMs = Number.isFinite(Number(opts?.nowMs)) ? Number(opts.nowMs) : Date.now()
  const loc = verifyScratchDirContainment(scratchDir, { createIfMissing: true })
  const existing = loadMetaBacklog(scratchDir)
  const diskEpoch = existing ? existing.metaEpoch : 0
  const incomingEpoch = Math.max(0, Math.floor(Number(backlog?.metaEpoch) || 0))
  const loadedEpoch = backlog && typeof backlog === 'object' ? backlog[LOADED_EPOCH_SYM] : undefined

  if (existing && !opts?.force) {
    if (opts?.expectedEpoch !== undefined && opts?.expectedEpoch !== null) {
      if (diskEpoch !== Number(opts.expectedEpoch)) {
        throw makeError(`CAS metaEpoch conflict: expected ${opts.expectedEpoch}, disk has ${diskEpoch}`, 'ERR_META_EPOCH_CONFLICT', {
          expectedEpoch: Number(opts.expectedEpoch),
          actualEpoch: diskEpoch
        })
      }
    } else if (loadedEpoch !== undefined) {
      if (diskEpoch !== loadedEpoch) {
        throw makeError(`CAS metaEpoch conflict: loaded epoch ${loadedEpoch} != disk ${diskEpoch}`, 'ERR_META_EPOCH_CONFLICT', {
          expectedEpoch: loadedEpoch,
          actualEpoch: diskEpoch
        })
      }
    } else if (incomingEpoch < diskEpoch) {
      throw makeError(`CAS metaEpoch conflict: incoming epoch ${incomingEpoch} < disk ${diskEpoch}`, 'ERR_META_EPOCH_CONFLICT', {
        expectedEpoch: incomingEpoch,
        actualEpoch: diskEpoch
      })
    }
  }

  const normalized = normalizeBacklog(backlog, nowMs)
  const cycle = detectChunkCycle(normalized.chunks)
  if (cycle) throw makeError(`Chunk DAG cycle detected: ${cycle.join(' -> ')}`, 'ERR_CHUNK_DAG_CYCLE', { cycle })

  const nextEpoch = existing ? (incomingEpoch > diskEpoch ? incomingEpoch : diskEpoch + 1) : Math.max(1, incomingEpoch || 1)
  normalized.metaEpoch = nextEpoch
  normalized.updatedAt = nowMs

  const tmpPath = path.join(loc.realDir, `.${META_BACKLOG_FILENAME}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`)
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(normalized, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    if (process.platform !== 'win32') fs.chmodSync(tmpPath, 0o600)
    verifyScratchDirContainment(scratchDir, { createIfMissing: false })
    fs.renameSync(tmpPath, loc.targetPath)
  } catch (err) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath) } catch { /* ignore */ }
    throw err
  }

  if (backlog && typeof backlog === 'object') {
    backlog.metaEpoch = nextEpoch
    backlog.updatedAt = nowMs
    tagLoadedEpoch(backlog, nextEpoch)
  }
  return tagLoadedEpoch(normalized, nextEpoch)
}

function classifyMultiStepGoalText(userText, thread = null, semanticGoalKind = null) {
  const text = String(userText || '').trim()
  if (!text) return { isGoal: false, reason: 'too_short' }
  if (thread?.readOnly === true) return { isGoal: false, reason: 'read_only_constraint' }

  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const stepLines = lines.filter((l) => STEP_LINE_RE.test(l))

  if (semanticGoalKind === 'read_only_task') return { isGoal: false, reason: 'semantic_read_only_task' }
  if (semanticGoalKind === 'simple_request') return { isGoal: false, reason: 'semantic_simple_request' }
  if (semanticGoalKind === 'multi_step_goal') return { isGoal: true, reason: 'semantic_multi_step_goal', stepLines }

  if (text.length < 12) return { isGoal: false, reason: 'too_short' }
  if (READ_ONLY_CONSTRAINT_RE.test(text)) return { isGoal: false, reason: 'read_only_constraint' }
  const hasContinuous = CONTINUOUS_GOAL_RE.test(text)
  const hasEngVerb = ENGINEERING_VERB_RE.test(text)
  const phaseHits = [PHASE_DESIGN_RE.test(text), PHASE_BUILD_RE.test(text), PHASE_VERIFY_RE.test(text)].filter(Boolean).length

  if (lines.length === 1 && !hasContinuous && phaseHits < 2) {
    if (READ_ONLY_PREFIX_RE.test(text)) return { isGoal: false, reason: 'read_only_lookup' }
    if (/[?？]\s*$/.test(text) && !hasEngVerb) return { isGoal: false, reason: 'trivial_question' }
    return { isGoal: false, reason: hasEngVerb ? 'single_step_request' : 'no_engineering_action' }
  }
  if (READ_ONLY_PREFIX_RE.test(text) && !hasEngVerb && !hasContinuous) return { isGoal: false, reason: 'read_only_lookup' }
  if (hasContinuous && (hasEngVerb || phaseHits >= 2 || stepLines.length >= 2)) {
    return { isGoal: true, reason: 'continuous_engineering_goal', stepLines }
  }
  if (stepLines.length >= 2 && (hasEngVerb || phaseHits >= 2)) {
    return { isGoal: true, reason: 'enumerated_multistep_goal', stepLines }
  }
  if (phaseHits >= 2 && hasEngVerb) return { isGoal: true, reason: 'multi_phase_engineering_goal', stepLines }
  return { isGoal: false, reason: 'not_multistep_goal' }
}

function buildInitialChunksFromText(objective, stepLines) {
  if (Array.isArray(stepLines) && stepLines.length >= 2) {
    return stepLines.slice(0, 8).map((line, idx) => {
      const title = line.replace(STEP_LINE_RE, '').trim().slice(0, 140) || `Step ${idx + 1}`
      let role = 'implement'
      let mode = 'build'
      if (!PHASE_BUILD_RE.test(title)) {
        if (/(?:审查|复核|review|audit)/i.test(title)) { role = 'review'; mode = 'plan' }
        else if (/(?:调研|分析|排查|research|investigate|inspect)/i.test(title)) { role = 'research'; mode = 'plan' }
        else if (/(?:架构|设计|规划|spec|design|architect)/i.test(title)) { role = 'architect'; mode = 'plan' }
      }
      return { id: `chunk-${idx + 1}`, title, role, mode, brief: title, targetFiles: [], dependsOn: [], status: 'pending' }
    })
  }
  return [{ id: 'chunk-1', title: objective.slice(0, 140), role: 'implement', mode: 'build', brief: objective, targetFiles: [], dependsOn: [], status: 'pending' }]
}

/**
 * Detect whether a user message represents a continuous multi-step engineering goal.
 * Optional `semanticGoalKind` (`'multi_step_goal' | 'read_only_task' | 'simple_request'`)
 * lets callers supply a SystemOne classification while keeping deterministic fallback sync.
 */
export function detectContinuousGoalRequest(text, thread = null, semanticGoalKind = null) {
  const res = classifyMultiStepGoalText(text, thread, semanticGoalKind)
  return { isGoal: res.isGoal, reason: res.reason }
}

/**
 * Detect whether an active backlog has already hit a hard exhaustion ceiling
 * (`maxIterations` or `maxWallClockMs`) and should be retired instead of staying
 * permanently latched in `halt_circuit_breaker`.
 */
export function isMetaBacklogExhausted(backlog, nowMs = Date.now()) {
  if (!backlog || typeof backlog !== 'object' || backlog.status !== 'active') return false
  const iter = Number(backlog.iteration || 0)
  const maxIter = Math.max(1, Number(backlog.maxIterations ?? DEFAULT_MAX_ITERATIONS))
  if (iter >= maxIter) return true
  const createdAt = Number(backlog.createdAt || nowMs)
  const maxWall = Number(backlog.maxWallClockMs ?? DEFAULT_MAX_WALL_CLOCK_MS)
  if (Number.isFinite(maxWall) && maxWall > 0 && nowMs - createdAt >= maxWall) return true
  return false
}

/**
 * Detect multi-step / iterative / continuous engineering goals (even without `dispatch_planner`)
 * and initialize or update `<scratchDir>/meta-backlog.json`. Never hijacks trivial/read-only queries.
 */
export function autoSeedGoalBacklog({
  thread = null,
  userText = '',
  scratchDir = '',
  mainHead = '',
  nowMs = Date.now(),
  maxIterations = DEFAULT_MAX_ITERATIONS,
  maxWallClockMs = DEFAULT_MAX_WALL_CLOCK_MS,
  quotaFloorPct = DEFAULT_QUOTA_FLOOR_PCT,
  oracles = null,
  chunks = null,
  semanticGoalKind = null
} = {}) {
  const existing = scratchDir ? loadMetaBacklog(scratchDir) : (thread?.metaBacklog || null)
  const cls = classifyMultiStepGoalText(userText, thread, semanticGoalKind)

  if (existing && existing.status === 'active') {
    const exhausted = isMetaBacklogExhausted(existing, nowMs)
    if (!exhausted) {
      const cleanHead = String(mainHead || '').trim()
      const updated = Boolean(cleanHead && cleanHead !== existing.mainHead)
      if (updated) existing.mainHead = cleanHead
      const saved = updated && scratchDir ? saveMetaBacklog(scratchDir, existing, { nowMs }) : existing
      if (thread && typeof thread === 'object') thread.metaBacklog = saved
      return { seeded: false, updated, backlog: saved, reason: 'existing_active_backlog' }
    }
    // Exhausted legacy backlog: retire it cleanly so it stops permanently latching
    // `halt_circuit_breaker` on unrelated follow-up turns or blocking new multi-step goals.
    const term = evaluateGoalTerminationContract({ backlog: existing, nowMs })
    existing.status = term.remainingCount === 0 ? 'completed' : 'failed'
    const retired = scratchDir ? saveMetaBacklog(scratchDir, existing, { nowMs, force: true }) : existing
    if (thread && typeof thread === 'object') thread.metaBacklog = retired
    if (!cls.isGoal) {
      return { seeded: false, updated: true, retired: true, backlog: retired, reason: 'retired_exhausted_backlog' }
    }
  }

  if (!cls.isGoal) return { seeded: false, updated: false, backlog: existing || null, reason: cls.reason }

  const cleanText = String(userText || '').trim()
  const objective = (cleanText.split(/\r?\n/).find((l) => l.trim()) || cleanText).trim().slice(0, 400)
  const oracleMatch = cleanText.match(ORACLE_CMD_RE)
  const fresh = normalizeBacklog({
    schemaVersion: META_BACKLOG_SCHEMA_VERSION,
    goalId: `goal_${nowMs.toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
    objective,
    status: 'active',
    metaEpoch: existing ? existing.metaEpoch + 1 : 1,
    mainHead: String(mainHead || '').trim(),
    createdAt: nowMs,
    updatedAt: nowMs,
    iteration: 0,
    maxIterations,
    maxWallClockMs,
    quotaFloorPct,
    oracles: Array.isArray(oracles)
      ? oracles
      : oracleMatch?.[1]
        ? [{ id: 'oracle-1', cmd: oracleMatch[1].trim(), description: 'Requested verification command', status: 'pending', lastCheckedAt: null }]
        : [],
    chunks: Array.isArray(chunks) && chunks.length > 0 ? chunks : buildInitialChunksFromText(objective, cls.stepLines)
  }, nowMs)

  const saved = scratchDir ? saveMetaBacklog(scratchDir, fresh, { nowMs, force: Boolean(existing) }) : fresh
  if (thread && typeof thread === 'object') thread.metaBacklog = saved
  return { seeded: true, updated: false, backlog: saved, reason: cls.reason }
}

/**
 * Idempotently add/update chunks in `backlog.chunks` with transactional DAG cycle rejection.
 */
export function upsertChunksToBacklog(backlog, chunks = [], { nowMs = Date.now() } = {}) {
  if (!backlog || typeof backlog !== 'object') throw makeError('backlog object is required', 'ERR_INVALID_BACKLOG')
  const nextList = (Array.isArray(backlog.chunks) ? backlog.chunks : []).map((c) => normalizeChunk(c))
  const indexById = new Map(nextList.map((c, idx) => [c.id, idx]))
  const added = []
  const updated = []
  const unchanged = []

  for (const raw of Array.isArray(chunks) ? chunks : []) {
    const id = String(raw?.id || '').trim()
    if (!id) throw makeError('Chunk id is required for upsert', 'ERR_INVALID_CHUNK')
    if (indexById.has(id)) {
      const idx = indexById.get(id)
      const merged = normalizeChunk(raw, nextList[idx])
      if (JSON.stringify(nextList[idx]) === JSON.stringify(merged)) {
        unchanged.push(id)
      } else {
        nextList[idx] = merged
        updated.push(id)
      }
    } else {
      indexById.set(id, nextList.length)
      nextList.push(normalizeChunk(raw, null))
      added.push(id)
    }
  }

  const cycle = detectChunkCycle(nextList)
  if (cycle) throw makeError(`Chunk DAG cycle rejected: ${cycle.join(' -> ')}`, 'ERR_CHUNK_DAG_CYCLE', { cycle })

  backlog.chunks = nextList
  if (added.length > 0 || updated.length > 0) {
    backlog.metaEpoch = (Number(backlog.metaEpoch) || 0) + 1
    backlog.updatedAt = nowMs
  }
  return { backlog, added, updated, unchanged }
}

/**
 * Enforce valid chunk state transitions, increment `metaEpoch`, and update lease/commitSha.
 */
export function transitionChunkState(backlog, chunkId, nextStatus, meta = {}) {
  if (!backlog || typeof backlog !== 'object' || !Array.isArray(backlog.chunks)) {
    throw makeError('backlog with chunks array is required', 'ERR_INVALID_BACKLOG')
  }
  const cleanId = String(chunkId || '').trim()
  const chunk = backlog.chunks.find((c) => c.id === cleanId)
  if (!chunk) throw makeError(`Chunk not found: ${cleanId}`, 'ERR_CHUNK_NOT_FOUND', { chunkId: cleanId })

  const targetStatus = String(nextStatus || '').trim().toLowerCase()
  if (!CHUNK_STATUSES.has(targetStatus)) {
    throw makeError(`Invalid chunk status: ${nextStatus}`, 'ERR_INVALID_CHUNK_STATUS', { nextStatus })
  }
  const prevStatus = String(chunk.status || 'pending').trim().toLowerCase()
  if (!VALID_CHUNK_TRANSITIONS[prevStatus]?.has(targetStatus)) {
    throw makeError(`Invalid chunk transition for ${cleanId}: ${prevStatus} -> ${targetStatus}`, 'ERR_INVALID_CHUNK_TRANSITION', {
      chunkId: cleanId,
      prevStatus,
      nextStatus: targetStatus
    })
  }

  const nowMs = Number.isFinite(Number(meta?.nowMs)) ? Number(meta.nowMs) : Date.now()
  chunk.status = targetStatus
  if (targetStatus === 'leased') {
    const ttlMs = clampInt(meta?.ttlMs, DEFAULT_LEASE_TTL_MS, 1000, 4 * 60 * 60 * 1000)
    const src = meta?.lease && typeof meta.lease === 'object' ? meta.lease : meta
    const leasedAt = Number.isFinite(Number(src?.leasedAt)) ? Number(src.leasedAt) : nowMs
    chunk.lease = {
      jobId: String(src?.jobId || `job_${nowMs.toString(36)}`).trim(),
      agentId: String(src?.agentId || 'worker').trim(),
      leasedAt,
      expiresAt: Number.isFinite(Number(src?.expiresAt)) ? Number(src.expiresAt) : leasedAt + ttlMs
    }
  } else {
    chunk.lease = null
  }

  if (meta?.commitSha !== undefined) chunk.commitSha = meta.commitSha ? String(meta.commitSha).trim() : null
  if (meta?.outputFile !== undefined) chunk.outputFile = meta.outputFile ? String(meta.outputFile).trim() : null
  if (meta?.lastError !== undefined || meta?.error !== undefined) {
    const errVal = meta.lastError ?? meta.error
    chunk.lastError = errVal ? String(errVal).trim().slice(0, 400) : null
  } else if (TERMINAL_OR_DONE_STATUSES.has(targetStatus)) {
    chunk.lastError = null
  }
  if (meta?.incrementRetries === true) chunk.retries = (Number(chunk.retries) || 0) + 1

  backlog.metaEpoch = (Number(backlog.metaEpoch) || 0) + 1
  backlog.updatedAt = nowMs
  return { chunk, prevStatus, nextStatus: targetStatus, metaEpoch: backlog.metaEpoch }
}

/**
 * Reclaim expired leases (`expiresAt <= nowMs`) cleanly back to `pending`.
 */
export function expireStaleLeases(backlog, nowMs = Date.now()) {
  if (!backlog || !Array.isArray(backlog.chunks)) return { expiredIds: [], count: 0, metaEpoch: 0 }
  const expiredIds = []
  for (const chunk of backlog.chunks) {
    if (chunk?.status !== 'leased') continue
    const expiresAt = Number(chunk?.lease?.expiresAt)
    if (!chunk.lease || !Number.isFinite(expiresAt) || expiresAt <= nowMs) {
      transitionChunkState(backlog, chunk.id, 'pending', { nowMs, lastError: 'lease_expired' })
      expiredIds.push(chunk.id)
    }
  }
  return { expiredIds, count: expiredIds.length, metaEpoch: backlog.metaEpoch || 0 }
}

/**
 * Deterministic goal termination contract. Never stops while pending/ready/in-flight/verify
 * chunks remain OR required oracles are not pass, unless a hard safety ceiling is hit.
 */
export function evaluateGoalTerminationContract({ backlog = null, remainingQuotaPct = null, nowMs = Date.now() } = {}) {
  if (!backlog || typeof backlog !== 'object') {
    return { shouldStop: true, reason: 'no_backlog', readyCount: 0, inFlightCount: 0, remainingCount: 0, oraclesPassed: 0, oraclesTotal: 0 }
  }
  const chunks = Array.isArray(backlog.chunks) ? backlog.chunks : []
  const doneIds = new Set(chunks.filter((c) => TERMINAL_OR_DONE_STATUSES.has(c?.status)).map((c) => c.id))

  let inFlightCount = 0
  let verifyCount = 0
  let pendingCount = 0
  let readyCount = 0
  let remainingCount = 0
  for (const c of chunks) {
    if (!c) continue
    if (!TERMINAL_OR_DONE_STATUSES.has(c.status)) remainingCount += 1
    if (c.status === 'leased') inFlightCount += 1
    else if (c.status === 'verify') verifyCount += 1
    else if (c.status === 'pending') {
      pendingCount += 1
      if ((c.dependsOn || []).every((d) => doneIds.has(d))) readyCount += 1
    }
  }

  const oracles = Array.isArray(backlog.oracles) ? backlog.oracles : []
  const oraclesTotal = oracles.length
  const oraclesPassed = oracles.filter((o) => o?.status === 'pass').length
  const allOraclesPassed = oraclesTotal === 0 || oraclesPassed === oraclesTotal
  const base = { readyCount, inFlightCount, remainingCount, oraclesPassed, oraclesTotal }

  if (backlog.status === 'paused') return { shouldStop: true, reason: 'user_paused', ...base }
  if (backlog.status === 'failed') return { shouldStop: true, reason: 'goal_failed', ...base }
  if (backlog.status === 'completed') return { shouldStop: true, reason: 'goal_completed', ...base }
  if (remainingCount === 0 && allOraclesPassed) return { shouldStop: true, reason: 'goal_complete', ...base }

  if (Number(backlog.iteration || 0) >= Number(backlog.maxIterations ?? DEFAULT_MAX_ITERATIONS)) {
    return { shouldStop: true, reason: 'max_iterations_reached', ...base }
  }
  if (nowMs - Number(backlog.createdAt || nowMs) >= Number(backlog.maxWallClockMs ?? DEFAULT_MAX_WALL_CLOCK_MS)) {
    return { shouldStop: true, reason: 'max_wall_clock_reached', ...base }
  }
  if (remainingQuotaPct !== null && remainingQuotaPct !== undefined && remainingQuotaPct !== '') {
    const q = Number(remainingQuotaPct)
    if (Number.isFinite(q) && q <= Number(backlog.quotaFloorPct ?? DEFAULT_QUOTA_FLOOR_PCT)) {
      return { shouldStop: true, reason: 'quota_floor_reached', ...base }
    }
  }

  if (inFlightCount > 0) return { shouldStop: false, reason: 'chunks_in_flight', ...base }
  if (verifyCount > 0) return { shouldStop: false, reason: 'chunks_awaiting_verify', ...base }
  if (readyCount > 0) return { shouldStop: false, reason: 'ready_chunks_remaining', ...base }
  if (remainingCount > 0 || pendingCount > 0) return { shouldStop: true, reason: 'all_remaining_blocked', ...base }
  return { shouldStop: false, reason: 'oracles_not_passed', ...base }
}

/**
 * Render a compact <= 600-char L0 Meta Backlog status block for Brain & worker prompts.
 */
export function formatMetaBacklogL0Summary(backlog) {
  if (!backlog || typeof backlog !== 'object') return ''
  const chunks = Array.isArray(backlog.chunks) ? backlog.chunks : []
  const doneIds = new Set(chunks.filter((c) => TERMINAL_OR_DONE_STATUSES.has(c?.status)).map((c) => c.id))
  let ready = 0
  let leased = 0
  let verify = 0
  let blocked = 0
  for (const c of chunks) {
    if (c?.status === 'leased') leased += 1
    else if (c?.status === 'verify') verify += 1
    else if (c?.status === 'blocked' || c?.status === 'failed') blocked += 1
    else if (c?.status === 'pending' && (c.dependsOn || []).every((d) => doneIds.has(d))) ready += 1
  }
  const oracles = Array.isArray(backlog.oracles) ? backlog.oracles : []
  const oraclesPass = oracles.filter((o) => o?.status === 'pass').length
  const headTag = backlog.mainHead ? ` head=${String(backlog.mainHead).slice(0, 7)}` : ''
  const lines = [
    `[META_BACKLOG ${String(backlog.goalId || 'goal').slice(0, 24)} | ${backlog.status || 'active'} | ep=${backlog.metaEpoch || 0} | iter=${backlog.iteration || 0}/${backlog.maxIterations || DEFAULT_MAX_ITERATIONS}${headTag}]`,
    `Goal: ${String(backlog.objective || '').replace(/\s+/g, ' ').trim().slice(0, 140)}`,
    `Chunks: ${doneIds.size}/${chunks.length} done (ready=${ready} leased=${leased} verify=${verify} blocked=${blocked}) | Oracles: ${oraclesPass}/${oracles.length}`,
    ...chunks
      .filter((c) => c && !TERMINAL_OR_DONE_STATUSES.has(c.status))
      .slice(0, 3)
      .map((c) => `- [${String(c.id).slice(0, 20)}] (${c.status}/${c.role}) ${String(c.title || '').replace(/\s+/g, ' ').slice(0, 60)}`)
  ]
  const text = lines.join('\n')
  return text.length <= MAX_L0_SUMMARY_CHARS ? text : `${text.slice(0, MAX_L0_SUMMARY_CHARS - 1)}…`
}
