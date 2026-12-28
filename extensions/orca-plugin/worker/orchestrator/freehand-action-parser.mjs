/**
 * freehand-action-parser.mjs — Pure Dispatcher v2 Action Parser, Validators & Stream Extractor.
 *
 * Extracted from `freehand-protocol.mjs` (Conductor v14.0 SDD decomposition):
 *   - Strict closed-enum & type validators for `dispatch_worker`, `dispatch_batch`,
 *     `dispatch_pipeline`, `dispatch_planner`, `subagents`, `skills`, and `mcps`.
 *   - JSON / NDJSON / JSON-array / DeepSeek DSML XML action parsing & parallel batch tagging.
 *   - Malformed protocol detection (`looksLikeMalformedProtocolOutput`) and incremental SSE
 *     reply/planning envelope extractor (`extractPartialReplyStream`).
 *
 * Zero circular dependencies: `freehand-protocol.mjs` imports and re-exports all public symbols
 * from this module.
 */

import {
  validateMcpProfileNames,
  validateSkillNames
} from '../knowledge/index.mjs'
import { buildPlannerWorkerBrief, generateExecutionPlanId } from './plan-compiler.mjs'
import { MAX_PIPELINE_WAVES, VALID_WAVE_ADVANCE_MODES } from './wave-pipeline.mjs'

export const MAX_ADAPTIVE_TIMEOUT_SEC = 7200
export const MAX_DISPATCH_BATCH_WORKERS = 8

const VALID_WORKER_ROLES = new Set(['research', 'architect', 'implement', 'review', 'debug'])
const VALID_WORKER_MODES = new Set(['plan', 'build'])
const VALID_WORKER_EFFORTS = new Set(['low', 'medium', 'high', 'max'])
const VALID_WORKER_TIERS = new Set(['fast', 'balanced', 'deep'])
const VALID_WAKEUP_POLICIES = new Set(['each', 'barrier'])
const VALID_BOARD_OPS = new Set(['brief', 'list', 'put', 'list_artifacts', 'read_artifact'])
const VALID_MEMORY_OPS = new Set(['read', 'append', 'replace', 'search_memfw', 'search_lancedb'])
const VALID_HOMELAB_OPS = new Set(['overview', 'fleet', 'alerts', 'nas', 'lancedb', 'call'])

function hasExplicitProp(obj, key) {
  return Boolean(obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined)
}

function formatDiagnosticValue(raw) {
  if (typeof raw === 'string') return JSON.stringify(raw)
  try {
    const serialized = JSON.stringify(raw)
    return serialized !== undefined ? serialized : String(raw)
  } catch {
    return String(raw)
  }
}

function normalizeTimeoutSec(rawT) {
  if (rawT === undefined || rawT === null || rawT === '' || String(rawT).trim().toLowerCase() === 'auto') {
    return null
  }
  const num = Number(rawT)
  if (!Number.isFinite(num)) return null
  if (num === 0) return 0
  return Math.max(5, Math.min(MAX_ADAPTIVE_TIMEOUT_SEC, Math.round(num)))
}

function normalizeStringList(raw, { lowercase = false, max = 16 } = {}) {
  let items = []
  if (Array.isArray(raw)) {
    items = raw
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return []
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (Array.isArray(parsed)) items = parsed
        else items = trimmed.split(/[,;\s]+/)
      } catch {
        items = trimmed.split(/[,;\s]+/)
      }
    } else {
      items = trimmed.split(/[,;\s]+/)
    }
  }
  const seen = new Set()
  const out = []
  for (const item of items) {
    let clean = String(item ?? '').trim()
    if (lowercase) clean = clean.toLowerCase()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= max) break
  }
  return out
}

function parseBoolParam(val) {
  if (typeof val === 'boolean') return val
  if (typeof val === 'number') return val !== 0
  const s = String(val ?? '').trim().toLowerCase()
  return s === 'true' || s === '1' || s === 'yes'
}

function extractRawSubagents(obj) {
  if (!obj || typeof obj !== 'object') return undefined
  if (Object.prototype.hasOwnProperty.call(obj, 'subagents') && obj.subagents !== undefined) {
    return obj.subagents
  }
  if (Object.prototype.hasOwnProperty.call(obj, 'maxSubagents') && obj.maxSubagents !== undefined) {
    return obj.maxSubagents
  }
  if (Object.prototype.hasOwnProperty.call(obj, 'max_subagents') && obj.max_subagents !== undefined) {
    return obj.max_subagents
  }
  return undefined
}

function validateSubagentsParam(raw) {
  if (raw === undefined) {
    return { ok: true, value: undefined }
  }
  if (typeof raw === 'number') {
    if (Number.isInteger(raw) && raw >= 0 && raw <= 6) {
      return { ok: true, value: raw }
    }
    return {
      ok: false,
      error: `invalid subagents "${String(raw)}" (allowed: auto, max, or integer 0..6)`
    }
  }
  if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase()
    if (s === 'auto' || s === 'max') {
      return { ok: true, value: s }
    }
    if (/^\d+$/.test(s)) {
      const n = Number(s)
      if (Number.isInteger(n) && n >= 0 && n <= 6) {
        return { ok: true, value: n }
      }
    }
    return {
      ok: false,
      error: `invalid subagents "${raw}" (allowed: auto, max, or integer 0..6)`
    }
  }
  let display
  try {
    display = JSON.stringify(raw)
  } catch {
    display = String(raw)
  }
  return {
    ok: false,
    error: `invalid subagents "${display}" (allowed: auto, max, or integer 0..6)`
  }
}

function validateDispatchWorkerFields(raw, { requireBrief = true, prefix = 'dispatch_worker' } = {}) {
  const errors = []
  const fields = {}

  if (requireBrief) {
    if (hasExplicitProp(raw, 'brief')) {
      if (typeof raw.brief !== 'string' || !raw.brief.trim()) {
        errors.push(`${prefix}: invalid "brief" ${formatDiagnosticValue(raw.brief)} (must be a non-empty string)`)
      } else {
        fields.brief = raw.brief.trim()
      }
    } else if (hasExplicitProp(raw, 'prompt')) {
      if (typeof raw.prompt !== 'string' || !raw.prompt.trim()) {
        errors.push(`${prefix}: invalid "brief" ${formatDiagnosticValue(raw.prompt)} (must be a non-empty string)`)
      } else {
        fields.brief = raw.prompt.trim()
      }
    } else if (hasExplicitProp(raw, 'task')) {
      if (typeof raw.task !== 'string' || !raw.task.trim()) {
        errors.push(`${prefix}: invalid "brief" ${formatDiagnosticValue(raw.task)} (must be a non-empty string)`)
      } else {
        fields.brief = raw.task.trim()
      }
    } else {
      errors.push(`${prefix}: missing required non-empty "brief"`)
    }
  }

  if (hasExplicitProp(raw, 'role')) {
    if (typeof raw.role !== 'string') {
      errors.push(`${prefix}: invalid "role" ${formatDiagnosticValue(raw.role)} (allowed: research, architect, implement, review, debug)`)
    } else {
      const normRole = raw.role.trim().toLowerCase()
      if (!VALID_WORKER_ROLES.has(normRole)) {
        errors.push(`${prefix}: invalid "role" ${formatDiagnosticValue(raw.role)} (allowed: research, architect, implement, review, debug)`)
      } else {
        fields.role = normRole
      }
    }
  }

  if (hasExplicitProp(raw, 'mode')) {
    if (typeof raw.mode !== 'string') {
      errors.push(`${prefix}: invalid "mode" ${formatDiagnosticValue(raw.mode)} (allowed: plan, build)`)
    } else {
      const normMode = raw.mode.trim().toLowerCase()
      if (!VALID_WORKER_MODES.has(normMode)) {
        errors.push(`${prefix}: invalid "mode" ${formatDiagnosticValue(raw.mode)} (allowed: plan, build)`)
      } else {
        fields.mode = normMode
      }
    }
  }

  if (hasExplicitProp(raw, 'effort')) {
    if (typeof raw.effort !== 'string') {
      errors.push(`${prefix}: invalid "effort" ${formatDiagnosticValue(raw.effort)} (allowed: low, medium, high, max)`)
    } else {
      const normEffort = raw.effort.trim().toLowerCase()
      if (!VALID_WORKER_EFFORTS.has(normEffort)) {
        errors.push(`${prefix}: invalid "effort" ${formatDiagnosticValue(raw.effort)} (allowed: low, medium, high, max)`)
      } else {
        fields.effort = normEffort
      }
    }
  }

  if (hasExplicitProp(raw, 'tier')) {
    if (typeof raw.tier !== 'string') {
      errors.push(`${prefix}: invalid "tier" ${formatDiagnosticValue(raw.tier)} (allowed: fast, balanced, deep)`)
    } else {
      const normTier = raw.tier.trim().toLowerCase()
      if (!VALID_WORKER_TIERS.has(normTier)) {
        errors.push(`${prefix}: invalid "tier" ${formatDiagnosticValue(raw.tier)} (allowed: fast, balanced, deep)`)
      } else {
        fields.tier = normTier
      }
    }
  }

  if (hasExplicitProp(raw, 'agent')) {
    if (typeof raw.agent !== 'string' || !raw.agent.trim()) {
      errors.push(`${prefix}: invalid "agent" ${formatDiagnosticValue(raw.agent)} (must be a non-empty string)`)
    } else {
      fields.agent = raw.agent.trim()
    }
  }

  const subCheck = validateSubagentsParam(extractRawSubagents(raw))
  if (!subCheck.ok) {
    errors.push(`${prefix}: ${subCheck.error}`)
  } else if (subCheck.value !== undefined) {
    fields.subagents = subCheck.value
  }

  if (hasExplicitProp(raw, 'skills')) {
    const skCheck = validateSkillNames(raw.skills)
    if (!skCheck.ok) {
      for (const e of skCheck.errors || [skCheck.error]) {
        errors.push(`${prefix}: ${e}`)
      }
    } else if (skCheck.skills !== undefined) {
      fields.skills = skCheck.skills
    }
  }

  if (hasExplicitProp(raw, 'mcps')) {
    const mcpCheck = validateMcpProfileNames(raw.mcps)
    if (!mcpCheck.ok) {
      for (const e of mcpCheck.errors || [mcpCheck.error]) {
        errors.push(`${prefix}: ${e}`)
      }
    } else if (mcpCheck.mcps !== undefined) {
      fields.mcps = mcpCheck.mcps
    }
  }

  return { ok: errors.length === 0, errors, fields }
}

function attachParseDiagnostics(actions, structuredErrors = [], batchErrors = []) {
  const out = Array.isArray(actions) ? actions : []
  const sErrs = Array.isArray(structuredErrors) ? structuredErrors : []
  const bErrs = Array.isArray(batchErrors) ? batchErrors : []
  Object.defineProperty(out, 'structuredErrors', {
    value: sErrs,
    enumerable: false,
    configurable: true
  })
  Object.defineProperty(out, 'batchErrors', {
    value: bErrs,
    enumerable: false,
    configurable: true
  })
  return out
}

function unescapeXmlEntities(str) {
  return String(str || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

const DSML_PREFIX_RE = /(?:[｜|]\s*)+DSML(?:\s*[｜|])+/i

/**
 * Detect raw/broken protocol output (malformed JSON or leaked DSML/XML tool tags)
 * so the supervisor loop triggers a format-correction retry instead of leaking raw
 * protocol syntax into the user-facing chat bubble.
 */
export function looksLikeMalformedProtocolOutput(raw) {
  const s = String(raw || '').trim()
  if (!s) return false
  if (/"action"\s*:/.test(s) || s.startsWith('{')) return true
  if (DSML_PREFIX_RE.test(s)) return true
  if (/<\s*\/?\s*(?:(?:[｜|]\s*)+DSML(?:\s*[｜|])+\s*)?(?:calls|invoke|parameter|function_calls)\b/i.test(s)) return true
  return false
}

function normalizeFreehandActionObject(obj) {
  if (!obj || typeof obj !== 'object') return null
  const rawAction = String(obj.action || '').trim().toLowerCase()

  if (rawAction === 'dispatch_worker') {
    const validated = validateDispatchWorkerFields(obj, { requireBrief: true, prefix: 'dispatch_worker' })
    if (!validated.ok) return null
    const brief = validated.fields.brief
    const role = validated.fields.role ?? 'implement'
    const mode = validated.fields.mode ?? ''
    const effort = validated.fields.effort ?? ''
    const agent = validated.fields.agent ?? 'auto'
    const model = String(obj.model || '').trim()
    const context = String(obj.context || '').trim()
    const tier = validated.fields.tier ?? ''
    const excludeVendors = normalizeStringList(
      obj.excludeVendors ?? obj.exclude_vendors ?? obj.excludeVendor ?? obj.exclude_vendor ?? [],
      { lowercase: true }
    )
    const outputFile = String(obj.outputFile ?? obj.output_file ?? '').trim()
    const withMemory = parseBoolParam(obj.withMemory ?? obj.with_memory ?? false)
    const timeoutSec = normalizeTimeoutSec(obj.timeoutSec ?? obj.timeout_s)
    const subagents = validated.fields.subagents
    const skills = validated.fields.skills
    const mcps = validated.fields.mcps
    const rawSlash = obj.slash_command ?? obj.slashCommand
    const slashCommand = typeof rawSlash === 'string' && /^\/[a-zA-Z][a-zA-Z0-9_:-]{0,31}$/.test(rawSlash.trim())
      ? rawSlash.trim().toLowerCase()
      : ''
    const label = typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim().slice(0, 72) : ''
    return {
      action: 'dispatch_worker',
      role,
      label,
      brief,
      mode,
      effort,
      agent,
      model,
      ...(context ? { context } : {}),
      ...(tier ? { tier } : {}),
      ...(subagents !== undefined ? { subagents } : {}),
      ...(skills !== undefined ? { skills } : {}),
      ...(mcps !== undefined ? { mcps } : {}),
      ...(slashCommand ? { slashCommand } : {}),
      excludeVendors,
      outputFile,
      withMemory,
      timeoutSec
    }
  }

  if (rawAction === 'dispatch_fleet') {
    const command = String(obj.command ?? '').trim()
    const list = parseBoolParam(obj.list ?? false) || String(obj.op || '').trim().toLowerCase() === 'list'
    if (!command && !list) return null
    const host = String(obj.host || '').trim()
    const hosts = normalizeStringList(obj.hosts ?? [], { lowercase: false, max: 32 })
    const ego = parseBoolParam(obj.ego ?? false)
    const timeoutSec = normalizeTimeoutSec(obj.timeoutSec ?? obj.timeout_s)
    const label = typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim().slice(0, 72) : ''
    return {
      action: 'dispatch_fleet',
      host,
      hosts,
      label,
      command,
      ego,
      ...(list ? { list: true } : {}),
      timeoutSec
    }
  }

  if (rawAction === 'board') {
    const op = String(obj.op || '').trim().toLowerCase()
    if (!VALID_BOARD_OPS.has(op)) return null
    const rawValue = obj.value
    const value =
      typeof rawValue === 'string'
        ? rawValue
        : rawValue !== undefined && rawValue !== null
          ? JSON.stringify(rawValue)
          : ''
    const rawOffset = Number(obj.offset ?? 0)
    const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0
    const rawLimit = Number(obj.limit ?? 4000)
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.max(1, Math.min(32000, Math.floor(rawLimit))) : 4000
    const paths = normalizeStringList(obj.paths ?? [], { lowercase: false, max: 32 })
    return {
      action: 'board',
      op,
      kind: String(obj.kind || '').trim(),
      key: String(obj.key || '').trim(),
      value,
      ...(typeof obj.summary === 'string' && obj.summary.trim() ? { summary: obj.summary.trim() } : {}),
      ...(typeof obj.detail === 'string' && obj.detail.trim() ? { detail: obj.detail.trim() } : {}),
      ...(paths.length > 0 ? { paths } : {}),
      ...(typeof obj.status === 'string' && obj.status.trim() ? { status: obj.status.trim().toLowerCase() } : {}),
      path: String(obj.path ?? obj.file ?? '').trim(),
      offset,
      limit
    }
  }

  if (rawAction === 'memory') {
    const op = String(obj.op || '').trim().toLowerCase()
    if (!VALID_MEMORY_OPS.has(op)) return null
    const rawLimit = Number(obj.limit ?? 6)
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.max(1, Math.min(20, Math.floor(rawLimit))) : 6
    const rawDomain = String(obj.domain || '').trim().toLowerCase()
    const domain = rawDomain === 'memory' || rawDomain === 'knowledge' || rawDomain === 'all' ? rawDomain : ''
    return {
      action: 'memory',
      op,
      content: typeof obj.content === 'string' ? obj.content : '',
      query: String(obj.query || '').trim(),
      ...(domain ? { domain } : {}),
      limit
    }
  }

  if (rawAction === 'homelab') {
    const op = String(obj.op || '').trim().toLowerCase()
    if (!VALID_HOMELAB_OPS.has(op)) return null
    if (op === 'call') {
      const tool = typeof obj.tool === 'string' ? obj.tool.trim() : ''
      if (!tool) return null
      const args = obj.args && typeof obj.args === 'object' && !Array.isArray(obj.args) ? obj.args : {}
      return { action: 'homelab', op, tool, args }
    }
    return { action: 'homelab', op }
  }

  if (rawAction === 'bash' && typeof obj.command === 'string' && obj.command.trim()) {
    return {
      action: 'bash',
      command: obj.command.trim(),
      timeoutSec: normalizeTimeoutSec(obj.timeout_s ?? obj.timeoutSec),
      label: typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim().slice(0, 72) : ''
    }
  }

  if (rawAction === 'reply' && typeof obj.content === 'string') {
    const rawProposals = Array.isArray(obj.memoryProposals)
      ? obj.memoryProposals
      : Array.isArray(obj.memory_proposals)
        ? obj.memory_proposals
        : null
    const memoryProposals = rawProposals
      ? rawProposals
          .filter((p) => p && typeof p === 'object' && typeof p.title === 'string' && typeof (p.body ?? p.content) === 'string')
          .slice(0, 6)
          .map((p) => ({
            ...(typeof p.destination === 'string' && p.destination.trim() ? { destination: p.destination.trim().slice(0, 16) } : {}),
            title: String(p.title || '').trim().slice(0, 120),
            body: String(p.body ?? p.content ?? '').trim().slice(0, 6000),
            type: typeof p.type === 'string' ? p.type.trim().slice(0, 24) : 'decision',
            privacy: typeof p.privacy === 'string' ? p.privacy.trim().slice(0, 16) : '',
            ...(typeof p.cue === 'string' && p.cue.trim() ? { cue: p.cue.trim().slice(0, 260) } : {}),
            ...(typeof p.evidence === 'string' && p.evidence.trim() ? { evidence: p.evidence.trim().slice(0, 500) } : {}),
            ...(typeof p.domain === 'string' && p.domain.trim() ? { domain: p.domain.trim().slice(0, 64) } : {}),
            ...(typeof p.skillName === 'string' && p.skillName.trim() ? { skillName: p.skillName.trim().slice(0, 64) } : {}),
            reason: typeof p.reason === 'string' ? p.reason.trim().slice(0, 220) : ''
          }))
          .filter((p) => p.title.length >= 2 && p.body.length >= 6)
      : []
    return {
      action: 'reply',
      content: obj.content.trim(),
      ...(memoryProposals.length > 0 ? { memoryProposals } : {})
    }
  }

  if (rawAction === 'ask' && typeof obj.question === 'string' && obj.question.trim()) {
    let options = []
    if (Array.isArray(obj.options)) {
      options = obj.options.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 6)
    } else if (typeof obj.options === 'string' && obj.options.trim()) {
      try {
        const parsedOpts = JSON.parse(obj.options)
        if (Array.isArray(parsedOpts)) options = parsedOpts.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 6)
      } catch {
        options = obj.options.split(/\r?\n|\|/).map((x) => x.replace(/^[-*•\d.)\s]+/, '').trim()).filter(Boolean).slice(0, 6)
      }
    }
    return {
      action: 'ask',
      question: obj.question.trim(),
      options,
      context: typeof obj.context === 'string' ? obj.context.trim().slice(0, 800) : ''
    }
  }

  return null
}

function parseWorkersArray(raw) {
  if (Array.isArray(raw)) return raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (Array.isArray(parsed)) return parsed
      } catch {
        return null
      }
    }
  }
  return null
}

function expandWorkerListWithBatchRules(rawWorkers, containerObj, { prefix, defaultWakeupPolicy = 'each' }) {
  const errors = []
  if (!Array.isArray(rawWorkers) || rawWorkers.length === 0) {
    errors.push(`${prefix}: "workers" must be a non-empty array`)
    return { ok: false, workers: [], wakeupPolicy: defaultWakeupPolicy, errors }
  }
  if (rawWorkers.length > MAX_DISPATCH_BATCH_WORKERS) {
    errors.push(
      `${prefix}: workers count (${rawWorkers.length}) exceeds maximum of ${MAX_DISPATCH_BATCH_WORKERS}; split into smaller batches`
    )
  }

  const batchFieldCheck = validateDispatchWorkerFields(containerObj, { requireBrief: false, prefix })
  if (!batchFieldCheck.ok) {
    errors.push(...batchFieldCheck.errors)
  }

  let wakeupPolicy = defaultWakeupPolicy
  if (hasExplicitProp(containerObj, 'wakeupPolicy')) {
    if (typeof containerObj.wakeupPolicy !== 'string') {
      errors.push(`${prefix}: invalid "wakeupPolicy" ${formatDiagnosticValue(containerObj.wakeupPolicy)} (allowed: each, barrier)`)
    } else {
      const normPolicy = containerObj.wakeupPolicy.trim().toLowerCase()
      if (!VALID_WAKEUP_POLICIES.has(normPolicy)) {
        errors.push(`${prefix}: invalid "wakeupPolicy" ${formatDiagnosticValue(containerObj.wakeupPolicy)} (allowed: each, barrier)`)
      } else {
        wakeupPolicy = normPolicy
      }
    }
  }

  const inherited = { ...batchFieldCheck.fields }
  for (const key of ['model', 'context', 'excludeVendors', 'exclude_vendors', 'withMemory', 'with_memory', 'timeoutSec', 'timeout_s']) {
    if (containerObj[key] !== undefined && containerObj[key] !== null && containerObj[key] !== '') {
      inherited[key] = containerObj[key]
    }
  }

  const expanded = []
  for (let i = 0; i < rawWorkers.length; i += 1) {
    const item = rawWorkers[i]
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push(`${prefix}: workers[${i}]: worker entry must be a JSON object`)
      continue
    }
    const itemCheck = validateDispatchWorkerFields(item, {
      requireBrief: true,
      prefix: `${prefix}: workers[${i}]`
    })
    if (!itemCheck.ok) {
      errors.push(...itemCheck.errors)
      continue
    }
    const merged = { ...inherited, ...item, ...itemCheck.fields, action: 'dispatch_worker' }
    delete merged.maxSubagents
    delete merged.max_subagents
    if (itemCheck.fields.subagents !== undefined) {
      merged.subagents = itemCheck.fields.subagents
    } else if (batchFieldCheck.fields.subagents !== undefined) {
      merged.subagents = batchFieldCheck.fields.subagents
    } else {
      delete merged.subagents
    }
    if (itemCheck.fields.skills !== undefined) {
      merged.skills = itemCheck.fields.skills
    } else if (batchFieldCheck.fields.skills !== undefined) {
      merged.skills = batchFieldCheck.fields.skills
    } else {
      delete merged.skills
    }
    if (itemCheck.fields.mcps !== undefined) {
      merged.mcps = itemCheck.fields.mcps
    } else if (batchFieldCheck.fields.mcps !== undefined) {
      merged.mcps = batchFieldCheck.fields.mcps
    } else {
      delete merged.mcps
    }
    const normalized = normalizeFreehandActionObject(merged)
    if (!normalized) {
      errors.push(`${prefix}: workers[${i}]: invalid worker entry`)
      continue
    }
    expanded.push(normalized)
  }

  if (errors.length > 0) {
    return { ok: false, workers: [], wakeupPolicy, errors }
  }
  return { ok: true, workers: expanded, wakeupPolicy, errors: [] }
}

function validateRawWaveMetadata(rawW, { prefix }) {
  const errors = []
  for (const labelKey of ['label', 'title']) {
    if (hasExplicitProp(rawW, labelKey) && typeof rawW[labelKey] !== 'string') {
      errors.push(`${prefix}: "${labelKey}" must be a string (got ${formatDiagnosticValue(rawW[labelKey])})`)
    }
  }
  for (const hintKey of ['goalHint', 'goal', 'brief', 'instruction']) {
    if (hasExplicitProp(rawW, hintKey) && typeof rawW[hintKey] !== 'string') {
      errors.push(`${prefix}: "${hintKey}" must be a string (got ${formatDiagnosticValue(rawW[hintKey])})`)
    }
  }
  const explicitLabel = (typeof rawW.label === 'string' ? rawW.label : typeof rawW.title === 'string' ? rawW.title : '').trim()
  const goalHint = (
    typeof rawW.goalHint === 'string'
      ? rawW.goalHint
      : typeof rawW.goal === 'string'
        ? rawW.goal
        : typeof rawW.brief === 'string'
          ? rawW.brief
          : typeof rawW.instruction === 'string'
            ? rawW.instruction
            : ''
  ).trim()
  return { ok: errors.length === 0, explicitLabel, goalHint, errors }
}

function validateSubsequentPipelineWaves(rawSubsequentWaves, { prefix, startIndex = 1 }) {
  const errors = []
  const waves = []
  if (!Array.isArray(rawSubsequentWaves)) {
    errors.push(`${prefix}: subsequent waves must be an array`)
    return { ok: false, waves: [], errors }
  }
  for (let i = 0; i < rawSubsequentWaves.length; i += 1) {
    const waveIdx = startIndex + i
    const rawW = rawSubsequentWaves[i]
    const wPrefix = `${prefix}: waves[${waveIdx}]`
    if (!rawW || typeof rawW !== 'object' || Array.isArray(rawW)) {
      errors.push(`${wPrefix}: wave entry must be a JSON object`)
      continue
    }
    let advanceMode = 'brain'
    if (hasExplicitProp(rawW, 'advanceMode')) {
      if (typeof rawW.advanceMode !== 'string' || !VALID_WAVE_ADVANCE_MODES.has(rawW.advanceMode.trim().toLowerCase())) {
        errors.push(`${wPrefix}: invalid "advanceMode" ${formatDiagnosticValue(rawW.advanceMode)} (allowed: brain, auto)`)
        continue
      }
      advanceMode = rawW.advanceMode.trim().toLowerCase()
    }
    const metaRes = validateRawWaveMetadata(rawW, { prefix: wPrefix })
    if (!metaRes.ok) {
      errors.push(...metaRes.errors)
      continue
    }
    const { explicitLabel, goalHint } = metaRes
    const hasWorkersProp = hasExplicitProp(rawW, 'workers')
    let normalizedWorkers = []
    let wakeupPolicy = 'barrier'

    if (hasWorkersProp) {
      const parsedW = parseWorkersArray(rawW.workers)
      if (!parsedW || parsedW.length === 0) {
        errors.push(`${wPrefix}: "workers" must be a non-empty array of valid worker objects`)
        continue
      }
      const defaultWp = parsedW.length >= 2 ? 'barrier' : 'each'
      const res = expandWorkerListWithBatchRules(parsedW, rawW, { prefix: wPrefix, defaultWakeupPolicy: defaultWp })
      if (!res.ok) {
        errors.push(...res.errors)
        continue
      }
      normalizedWorkers = res.workers
      wakeupPolicy = res.wakeupPolicy
    } else if (advanceMode === 'auto') {
      errors.push(`${wPrefix}: advanceMode="auto" requires a non-empty "workers" array`)
      continue
    } else if (!goalHint) {
      errors.push(`${wPrefix}: brain-guided wave requires a non-empty "goalHint" (or valid "workers")`)
      continue
    }

    if (hasExplicitProp(rawW, 'wakeupPolicy') && !hasWorkersProp) {
      if (typeof rawW.wakeupPolicy !== 'string' || !VALID_WAKEUP_POLICIES.has(rawW.wakeupPolicy.trim().toLowerCase())) {
        errors.push(`${wPrefix}: invalid "wakeupPolicy" ${formatDiagnosticValue(rawW.wakeupPolicy)} (allowed: each, barrier)`)
        continue
      }
      wakeupPolicy = rawW.wakeupPolicy.trim().toLowerCase()
    }

    const label = explicitLabel || `Wave ${waveIdx + 1}`
    waves.push({
      label,
      advanceMode,
      wakeupPolicy,
      goalHint,
      workers: normalizedWorkers
    })
  }
  return { ok: errors.length === 0, waves, errors }
}

function expandFreehandActionObject(obj, { nextBatchGroupId = null } = {}) {
  const empty = { actions: [], structuredErrors: [], batchErrors: [] }
  if (!obj || typeof obj !== 'object') return empty
  const rawAction = String(obj.action || '').trim().toLowerCase()
  const hasWorkersProp =
    Object.prototype.hasOwnProperty.call(obj, 'workers') &&
    obj.workers !== undefined &&
    obj.workers !== null
  const isPipelineAction = rawAction === 'dispatch_pipeline'
  const isPlannerAction = rawAction === 'dispatch_planner'
  const isBatchAction = rawAction === 'dispatch_batch' || (rawAction === 'dispatch_worker' && hasWorkersProp)

  if (isPlannerAction) {
    const errors = []
    const goal = typeof obj.goal === 'string' && obj.goal.trim()
      ? obj.goal.trim()
      : typeof obj.brief === 'string' && obj.brief.trim()
        ? obj.brief.trim()
        : ''
    if (!goal) {
      errors.push('dispatch_planner: missing required non-empty "goal"')
      return { actions: [], structuredErrors: errors, batchErrors: [...errors] }
    }
    const title = (typeof obj.title === 'string' ? obj.title : typeof obj.label === 'string' ? obj.label : '').trim() || '独立规划方案'
    const constraints = Array.isArray(obj.constraints)
      ? obj.constraints.map((c) => String(c ?? '').trim()).filter(Boolean).slice(0, 12)
      : []
    const effortRaw = typeof obj.effort === 'string' ? obj.effort.trim().toLowerCase() : 'high'
    const effort = VALID_WORKER_EFFORTS.has(effortRaw) ? effortRaw : 'high'
    const agent = typeof obj.agent === 'string' && obj.agent.trim() ? obj.agent.trim() : 'auto'
    const planReview = obj.planReview === undefined ? true : parseBoolParam(obj.planReview)
    const planId = generateExecutionPlanId()
    const outputFile = `exec-${planId}.md`
    const brief = buildPlannerWorkerBrief({ planId, goal, title, constraints })
    const plannerSpec = { planId, goal, title, constraints, planReview, effort, agent, outputFile }
    return {
      actions: [
        {
          action: 'dispatch_worker',
          role: 'architect',
          mode: 'plan',
          effort,
          label: `规划方案：${title}`.slice(0, 64),
          brief,
          agent,
          subagents: 'auto',
          outputFile,
          _plannerSpec: plannerSpec
        }
      ],
      structuredErrors: [],
      batchErrors: []
    }
  }

  if (isPipelineAction) {
    const errors = []
    if (!Array.isArray(obj.waves) || obj.waves.length === 0) {
      errors.push('dispatch_pipeline: "waves" must be a non-empty array')
      return { actions: [], structuredErrors: errors, batchErrors: [...errors] }
    }
    if (obj.waves.length > MAX_PIPELINE_WAVES) {
      errors.push(`dispatch_pipeline: waves count (${obj.waves.length}) exceeds maximum of ${MAX_PIPELINE_WAVES}`)
      return { actions: [], structuredErrors: errors, batchErrors: [...errors] }
    }
    const rawWave0 = obj.waves[0]
    if (!rawWave0 || typeof rawWave0 !== 'object' || Array.isArray(rawWave0)) {
      errors.push('dispatch_pipeline: waves[0] must be a JSON object')
      return { actions: [], structuredErrors: errors, batchErrors: [...errors] }
    }
    for (const topKey of ['title', 'label']) {
      if (hasExplicitProp(obj, topKey) && typeof obj[topKey] !== 'string') {
        errors.push(`dispatch_pipeline: "${topKey}" must be a string (got ${formatDiagnosticValue(obj[topKey])})`)
      }
    }
    const w0Meta = validateRawWaveMetadata(rawWave0, { prefix: 'dispatch_pipeline: waves[0]' })
    if (!w0Meta.ok) {
      errors.push(...w0Meta.errors)
    }
    const rawW0Workers = parseWorkersArray(rawWave0.workers)
    const defaultW0Policy = Array.isArray(rawW0Workers) && rawW0Workers.length >= 2 ? 'barrier' : 'each'
    const w0Res = expandWorkerListWithBatchRules(rawW0Workers, rawWave0, {
      prefix: 'dispatch_pipeline: waves[0]',
      defaultWakeupPolicy: defaultW0Policy
    })
    if (!w0Res.ok) {
      errors.push(...w0Res.errors)
    }

    const subRes =
      obj.waves.length > 1
        ? validateSubsequentPipelineWaves(obj.waves.slice(1), { prefix: 'dispatch_pipeline', startIndex: 1 })
        : { ok: true, waves: [], errors: [] }
    if (!subRes.ok) {
      errors.push(...subRes.errors)
    }
    if (errors.length > 0) {
      return { actions: [], structuredErrors: errors, batchErrors: [...errors] }
    }

    const wave0Entry = {
      label: w0Meta.explicitLabel || 'Wave 1',
      advanceMode: 'auto',
      wakeupPolicy: w0Res.wakeupPolicy,
      goalHint: w0Meta.goalHint,
      workers: w0Res.workers
    }
    const topTitle = (typeof obj.title === 'string' ? obj.title : typeof obj.label === 'string' ? obj.label : '').trim()
    const pipelinePlan = {
      title: topTitle || wave0Entry.label || '多波次流水线',
      waves: [wave0Entry, ...subRes.waves]
    }
    const batchSize = w0Res.workers.length
    const batchGroupId = typeof nextBatchGroupId === 'function' ? nextBatchGroupId() : 'bg_0'
    const tagged = w0Res.workers.map((w, idx) => ({
      ...w,
      _batchSize: batchSize,
      _batchIndex: idx,
      _batchGroupId: batchGroupId,
      ...(w0Res.wakeupPolicy === 'barrier' ? { _wakeupPolicy: 'barrier' } : {}),
      ...(idx === 0 ? { _pipelinePlan: pipelinePlan } : {})
    }))
    return { actions: tagged, structuredErrors: [], batchErrors: [] }
  }

  if (isBatchAction) {
    const rawWorkers = parseWorkersArray(obj.workers)
    if (!rawWorkers) {
      const err = `${rawAction}: "workers" must be a non-empty array`
      return { actions: [], structuredErrors: [err], batchErrors: [err] }
    }
    const batchRes = expandWorkerListWithBatchRules(rawWorkers, obj, {
      prefix: rawAction,
      defaultWakeupPolicy: 'each'
    })
    const errors = [...batchRes.errors]

    let pipelinePlan = null
    if (hasExplicitProp(obj, 'nextWaves') && obj.nextWaves !== null) {
      if (!Array.isArray(obj.nextWaves) || obj.nextWaves.length === 0) {
        errors.push(`${rawAction}: "nextWaves" must be a non-empty array when provided`)
      } else if (obj.nextWaves.length + 1 > MAX_PIPELINE_WAVES) {
        errors.push(`${rawAction}: total waves (${obj.nextWaves.length + 1}) exceeds maximum of ${MAX_PIPELINE_WAVES}`)
      } else {
        const subRes = validateSubsequentPipelineWaves(obj.nextWaves, { prefix: rawAction, startIndex: 1 })
        if (!subRes.ok) {
          errors.push(...subRes.errors)
        } else if (batchRes.ok) {
          pipelinePlan = {
            title: String(obj.title || obj.label || '多波次任务').trim() || '多波次任务',
            waves: [
              {
                label: String(obj.label || 'Wave 1').trim() || 'Wave 1',
                advanceMode: 'auto',
                wakeupPolicy: batchRes.wakeupPolicy,
                goalHint: '',
                workers: batchRes.workers
              },
              ...subRes.waves
            ]
          }
        }
      }
    }

    if (errors.length > 0) {
      return { actions: [], structuredErrors: errors, batchErrors: [...errors] }
    }

    const batchSize = batchRes.workers.length
    const batchGroupId = typeof nextBatchGroupId === 'function' ? nextBatchGroupId() : 'bg_0'
    const tagged = batchRes.workers.map((w, idx) => ({
      ...w,
      _batchSize: batchSize,
      _batchIndex: idx,
      _batchGroupId: batchGroupId,
      ...(batchRes.wakeupPolicy === 'barrier' ? { _wakeupPolicy: 'barrier' } : {}),
      ...(pipelinePlan && idx === 0 ? { _pipelinePlan: pipelinePlan } : {})
    }))
    return { actions: tagged, structuredErrors: [], batchErrors: [] }
  }

  if (rawAction === 'dispatch_worker') {
    const check = validateDispatchWorkerFields(obj, { requireBrief: true, prefix: 'dispatch_worker' })
    if (!check.ok) {
      return { actions: [], structuredErrors: check.errors, batchErrors: [] }
    }
    const normalized = normalizeFreehandActionObject(obj)
    return normalized ? { actions: [normalized], structuredErrors: [], batchErrors: [] } : empty
  }

  const normalized = normalizeFreehandActionObject(obj)
  return normalized ? { actions: [normalized], structuredErrors: [], batchErrors: [] } : empty
}

function tagParallelWorkerBatch(actions) {
  const workerIndices = []
  for (let i = 0; i < actions.length; i += 1) {
    if (actions[i]?.action === 'dispatch_worker') workerIndices.push(i)
  }
  if (workerIndices.length <= 1) return actions
  const total = workerIndices.length
  const orderByIndex = new Map(workerIndices.map((actionIdx, order) => [actionIdx, order]))
  return actions.map((act, idx) => {
    if (act?.action !== 'dispatch_worker') return act
    return {
      ...act,
      _batchSize: total,
      _batchIndex: orderByIndex.get(idx) ?? 0,
      ...(act._batchGroupId !== undefined ? { _batchGroupId: act._batchGroupId } : {})
    }
  })
}

/**
 * Parse one or more DeepSeek-1214 native DSML (`<｜DSML｜invoke name="...">...`)
 * or generic XML `<invoke name="...">` tool calls across all 6 Pure Dispatcher v2
 * primitives plus legacy `bash`/`shell`/`run_shell`.
 */
function parseDsmlToolCalls(txt) {
  const invokeRe =
    /<\s*(?:(?:[｜|]\s*)+DSML(?:\s*[｜|])+\s*)?invoke\s+name=["']?([a-zA-Z0-9_-]+)["']?[^>]*>([\s\S]*?)<\/\s*(?:(?:[｜|]\s*)+DSML(?:\s*[｜|])+\s*)?invoke\s*>/gi
  const results = []
  const structuredErrors = []
  const batchErrors = []
  let batchGroupCounter = 0
  const nextBatchGroupId = () => `bg_${batchGroupCounter++}`
  let invokeMatch
  while ((invokeMatch = invokeRe.exec(txt)) !== null) {
    let fnName = String(invokeMatch[1] || '').trim().toLowerCase()
    const body = invokeMatch[2] || ''
    // Handle DeepSeek-1214 mutated DSML: `<invoke name="action" string="true">bash</parameter>`
    if (fnName === 'action') {
      const lead = body.match(/^\s*([a-zA-Z0-9_-]+)\s*<\s*\/\s*(?:(?:[｜|]\s*)+DSML(?:\s*[｜|])+\s*)?(?:parameter|invoke)\s*>/i)
      if (lead?.[1]) {
        fnName = lead[1].trim().toLowerCase()
      }
    }
    const params = {}
    const paramRe =
      /<\s*(?:(?:[｜|]\s*)+DSML(?:\s*[｜|])+\s*)?parameter\s+name=["']?([a-zA-Z0-9_-]+)["']?[^>]*>([\s\S]*?)<\/\s*(?:(?:[｜|]\s*)+DSML(?:\s*[｜|])+\s*)?parameter\s*>/gi
    let m
    while ((m = paramRe.exec(body)) !== null) {
      params[m[1]] = unescapeXmlEntities(m[2]).trim()
    }
    if (fnName === 'action' && typeof params.action === 'string' && params.action.trim()) {
      fnName = params.action.trim().toLowerCase()
    }
    if (fnName === 'shell' || fnName === 'run_shell') fnName = 'bash'
    if (params.memoryProposals && typeof params.memoryProposals === 'string') {
      try {
        params.memoryProposals = JSON.parse(params.memoryProposals)
      } catch {
        // leave raw
      }
    }
    if (params.workers && typeof params.workers === 'string') {
      try {
        params.workers = JSON.parse(params.workers)
      } catch {
        // leave raw
      }
    }
    if (params.skills && typeof params.skills === 'string') {
      try {
        params.skills = JSON.parse(params.skills)
      } catch {
        // leave raw
      }
    }
    if (params.mcps && typeof params.mcps === 'string') {
      try {
        params.mcps = JSON.parse(params.mcps)
      } catch {
        // leave raw
      }
    }
    const expanded = expandFreehandActionObject({ ...params, action: fnName }, { nextBatchGroupId })
    if (expanded.structuredErrors.length > 0) structuredErrors.push(...expanded.structuredErrors)
    if (expanded.batchErrors.length > 0) batchErrors.push(...expanded.batchErrors)
    if (expanded.actions.length > 0) results.push(...expanded.actions)
  }
  if (structuredErrors.length > 0) {
    return attachParseDiagnostics([], structuredErrors, batchErrors)
  }
  return attachParseDiagnostics(tagParallelWorkerBatch(results), [], [])
}

/**
 * Extract all balanced top-level JSON objects from text (supports back-to-back NDJSON
 * tool calls, JSON arrays of objects, and multiple fenced ```json blocks).
 */
export function extractTopLevelJsonObjects(rawText) {
  const src = String(rawText || '')
  const objects = []
  let depth = 0
  let inString = false
  let escape = false
  let start = -1

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]
    if (inString) {
      if (escape) {
        escape = false
      } else if (ch === '\\') {
        escape = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"' && depth > 0) {
      inString = true
      continue
    }
    if (ch === '{') {
      if (depth === 0) start = i
      depth += 1
    } else if (ch === '}') {
      if (depth > 0) {
        depth -= 1
        if (depth === 0 && start >= 0) {
          const slice = src.slice(start, i + 1)
          try {
            const parsed = JSON.parse(slice)
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              objects.push(parsed)
            }
          } catch {
            // ignore malformed fragment and continue scanning
          }
          start = -1
        }
      }
    }
  }
  return objects
}

function decodePartialJsonString(trimmed, startQuote) {
  let out = ''
  let i = startQuote + 1
  while (i < trimmed.length) {
    const ch = trimmed[i]
    if (ch === '\\') {
      if (i + 1 >= trimmed.length) break
      const nxt = trimmed[i + 1]
      if (nxt === 'n') {
        out += '\n'
        i += 2
      } else if (nxt === 'r') {
        out += '\r'
        i += 2
      } else if (nxt === 't') {
        out += '\t'
        i += 2
      } else if (nxt === '"' || nxt === '\\' || nxt === '/') {
        out += nxt
        i += 2
      } else if (nxt === 'u') {
        if (i + 5 >= trimmed.length) break
        const hex = trimmed.slice(i + 2, i + 6)
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16))
          i += 6
        } else {
          i += 2
        }
      } else {
        out += nxt
        i += 2
      }
    } else if (ch === '"') {
      break
    } else {
      out += ch
      i += 1
    }
  }
  return out
}

/**
 * Incrementally extract readable reply text or planning status from a partially
 * streamed JSON/DSML envelope across all 6 Pure Dispatcher v2 primitives + legacy `bash`.
 */
export function extractPartialReplyStream(rawAccum) {
  const s = String(rawAccum || '')
  const trimmed = s.trimStart()
  if (!trimmed) return { phase: 'thinking', content: '' }

  // Suppress any raw DSML / XML tool-call markup anywhere in the stream
  const dsmlIdx = trimmed.search(
    /<\s*\/?\s*(?:(?:[｜|]\s*)+DSML(?:\s*[｜|])+\s*)?(?:calls|invoke|parameter|function_calls)\b|(?:[｜|]\s*)+DSML(?:\s*[｜|])+/i
  )
  if (dsmlIdx >= 0) {
    const tail = trimmed.slice(dsmlIdx)
    const isDispatchInvoke = /<\s*(?:(?:[｜|]\s*)+DSML(?:\s*[｜|])+\s*)?invoke\s+name=["']?(?:dispatch_worker|dispatch_batch|dispatch_pipeline|dispatch_planner|dispatch_fleet|bash|shell|run_shell|action)["']?/i.test(tail)
    return { phase: isDispatchInvoke ? 'planning_bash' : 'thinking', content: '' }
  }
  const partialDsmlIdx = trimmed.search(/<\s*(?:[｜|]+\s*(?:D(?:S(?:M(?:L)?)?)?)?|(?:\/?\s*)?(?:invoke|calls|function_calls)\b)/i)
  if (partialDsmlIdx >= 0) {
    const safePrefix = trimmed.slice(0, partialDsmlIdx).trimEnd()
    return safePrefix ? { phase: 'reply', content: safePrefix } : { phase: 'thinking', content: '' }
  }

  const looksLikeJsonFence =
    /^```(?:json)?\s*$/i.test(trimmed) ||
    /^```(?:json)?\s*\n\s*\{/i.test(trimmed) ||
    /^```(?:json)?\s*\{/i.test(trimmed)
  const looksLikeProtocolEnvelope = trimmed.startsWith('{') || looksLikeJsonFence

  if (!looksLikeProtocolEnvelope && !trimmed.startsWith('<')) {
    return { phase: 'reply', content: trimmed }
  }

  const actionMatch = trimmed.match(/"action"\s*:\s*"([a-zA-Z_]+)"/)
  const action = actionMatch ? actionMatch[1].toLowerCase() : null

  if (
    action === 'bash' ||
    action === 'dispatch_worker' ||
    action === 'dispatch_batch' ||
    action === 'dispatch_pipeline' ||
    action === 'dispatch_planner' ||
    action === 'dispatch_fleet'
  ) {
    const labelMatch = trimmed.match(/"label"\s*:\s*"((?:[^"\\]|\\.)*)"/)
    let label = ''
    if (labelMatch) {
      try { label = JSON.parse(`"${labelMatch[1]}"`) } catch { label = labelMatch[1] }
    }
    return { phase: 'planning_bash', content: label }
  }

  if (action === 'board' || action === 'memory' || action === 'homelab') {
    return { phase: 'thinking', content: '' }
  }

  if (action === 'ask') {
    const qIdx = trimmed.search(/"question"\s*:\s*"/)
    if (qIdx >= 0) {
      const startQuote = trimmed.indexOf('"', trimmed.indexOf(':', qIdx))
      if (startQuote >= 0) {
        return { phase: 'asking', content: decodePartialJsonString(trimmed, startQuote) }
      }
    }
    return { phase: 'thinking', content: '' }
  }

  // Support both {"action":"reply","content":"..."} and key-reordered {"content":"...","action":"reply"},
  // while never misclassifying `memory` / `board` / `dispatch_worker` / `bash` payloads as reply prose.
  if (
    action === 'reply' ||
    (!action && /"content"\s*:\s*"/.test(trimmed) && !/"(?:command|brief|workers|op|query)"\s*:/.test(trimmed))
  ) {
    const contentIdx = trimmed.search(/"content"\s*:\s*"/)
    if (contentIdx >= 0) {
      const startQuote = trimmed.indexOf('"', trimmed.indexOf(':', contentIdx))
      if (startQuote >= 0) {
        const out = decodePartialJsonString(trimmed, startQuote)
        if (out) return { phase: 'reply', content: out }
      }
    }
  }
  return { phase: 'thinking', content: '' }
}

/**
 * Parse one or more Freehand step decisions (supports all 6 Pure Dispatcher v2 primitives,
 * legacy `bash`, back-to-back NDJSON multi-action calls, JSON arrays, DeepSeek DSML XML
 * tool calls, and natural prose fallback).
 */
export function parseFreehandActions(rawText) {
  const txt = String(rawText || '').trim()
  if (!txt) return attachParseDiagnostics([], [], [])

  // 1. DeepSeek-1214 native DSML / XML invoke tool calls
  if (txt.includes('DSML') || /<invoke\s+name=/i.test(txt)) {
    const dsmlCalls = parseDsmlToolCalls(txt)
    if (dsmlCalls.length > 0 || dsmlCalls.structuredErrors?.length > 0) return dsmlCalls
  }

  // 2. Balanced JSON objects (handles single object, back-to-back objects, JSON arrays, fenced blocks, dispatch_batch)
  const objs = extractTopLevelJsonObjects(txt)
  const collectedActions = []
  const structuredErrors = []
  const batchErrors = []
  let batchGroupCounter = 0
  const nextBatchGroupId = () => `bg_${batchGroupCounter++}`
  for (const obj of objs) {
    const expanded = expandFreehandActionObject(obj, { nextBatchGroupId })
    if (expanded.structuredErrors.length > 0) structuredErrors.push(...expanded.structuredErrors)
    if (expanded.batchErrors.length > 0) batchErrors.push(...expanded.batchErrors)
    if (expanded.actions.length > 0) collectedActions.push(...expanded.actions)
  }
  if (structuredErrors.length > 0) {
    return attachParseDiagnostics([], structuredErrors, batchErrors)
  }
  const actions = tagParallelWorkerBatch(collectedActions)
  if (actions.length > 0) return attachParseDiagnostics(actions, [], [])

  // 2b. Unwrap {"action":"reply","content":"..."} when strict JSON.parse failed due to literal
  // unescaped newlines or max_tokens truncation (never leak raw protocol JSON to the user).
  if (/"action"\s*:\s*"reply"/.test(txt) && /"content"\s*:\s*"/.test(txt)) {
    const partial = extractPartialReplyStream(txt)
    if (partial?.phase === 'reply' && partial.content && partial.content.trim()) {
      return attachParseDiagnostics([{ action: 'reply', content: partial.content.trim() }], [], [])
    }
  }

  // 3. Natural prose fallback (never swallow malformed protocol JSON or leaked DSML/XML as a finished reply)
  if (
    !txt.startsWith('{') &&
    !txt.startsWith('[') &&
    !/"action"\s*:\s*"(?:dispatch_worker|dispatch_batch|dispatch_pipeline|dispatch_planner|dispatch_fleet|board|memory|homelab|bash|ask|reply)"/.test(txt) &&
    !looksLikeMalformedProtocolOutput(txt)
  ) {
    return attachParseDiagnostics([{ action: 'reply', content: txt }], [], [])
  }
  return attachParseDiagnostics([], [], [])
}

/**
 * Parse a single Freehand step decision (backward-compatible wrapper around parseFreehandActions).
 */
export function parseFreehandAction(rawText) {
  const actions = parseFreehandActions(rawText)
  return actions.length > 0 ? actions[0] : null
}
