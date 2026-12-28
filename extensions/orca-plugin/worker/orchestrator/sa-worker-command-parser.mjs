/**
 * sa-worker-command-parser.mjs — Structured Dispatch Compiler & `sa-worker` Command Parser/Rewriter.
 *
 * Extracted from `dispatcher-ops.mjs` (Conductor v14.0 SDD decomposition):
 *   - `compileStructuredDispatchToBash(act, { scratchDir, parallelCount })`: compiles
 *     `dispatch_worker` / `dispatch_fleet` primitives into single-quoted `sa-worker` / `sa-fleet`
 *     commands with zero shell injection risk.
 *   - CLI flag tokenization, parsing (`parseSaWorkerCommandSpec`, `isSaWorkerMetaCommand`),
 *     flag rewriting (`rewriteSaWorkerCommand`), semantic title extraction, step classification,
 *     and prompt/subshell shell sanitization.
 *
 * Zero circular dependencies: `dispatcher-ops.mjs` imports and re-exports all public symbols
 * from this module.
 */

import path from 'node:path'

import {
  validateMcpProfileNames,
  validateSkillNames
} from '../knowledge/index.mjs'
import { MAX_ADAPTIVE_TIMEOUT_SEC } from './freehand-action-parser.mjs'

const ALLOWED_WORKER_ROLES = new Set(['research', 'architect', 'implement', 'review', 'debug'])
const ALLOWED_WORKER_MODES = new Set(['plan', 'build'])
const ALLOWED_WORKER_EFFORTS = new Set(['low', 'medium', 'high', 'max'])
const ALLOWED_WORKER_TIERS = new Set(['fast', 'balanced', 'deep'])
const MAX_PARALLEL_COUNT = 1024
const SAFE_IDENT_RE = /^[a-zA-Z0-9._-]+$/
const SAFE_MODEL_RE = /^[a-zA-Z0-9._:/@+-]{1,160}$/

const SA_WORKER_VALUE_FLAGS = new Set([
  '--agent', '-a', '--role', '-r', '--mode', '--effort', '--tier',
  '--model', '-m', '--context', '--subagents', '--parallel-count', '--exclude-vendor', '-x',
  '--skills', '--skill', '--skills-file', '--mcp-profile', '--mcp-config',
  '--cwd', '-C', '--timeout', '-t', '--idle-timeout', '--prompt-file', '-f',
  '--output-file', '-o'
])
const SA_WORKER_BOOL_FLAGS = new Set(['--with-memory', '--allow-mcp', '--dry-run', '--list', '-l', '--help', '-h'])

export function shellSingleQuote(value) {
  const s = String(value ?? '')
  return `'${s.replace(/'/g, `'\\''`)}'`
}

function unquotePosixSingle(str) {
  const s = String(str || '')
  if (s.length >= 2 && s[0] === "'" && s[s.length - 1] === "'") {
    return s.slice(1, -1).replace(/'\\''/g, "'")
  }
  return s
}

function normalizeStructuredTimeout(rawT) {
  if (rawT === undefined || rawT === null || rawT === '' || String(rawT).trim().toLowerCase() === 'auto') {
    return null
  }
  const n = Number(rawT)
  if (!Number.isFinite(n)) return null
  if (n === 0) return 0
  return Math.max(5, Math.min(MAX_ADAPTIVE_TIMEOUT_SEC, Math.round(n)))
}

function resolveSafeScratchOutputPath(rawOutputFile, scratchDir) {
  let raw = String(rawOutputFile || '').trim()
  if (!raw) return { ok: true, value: '' }
  if (raw.includes('\0') || /[\r\n]/.test(raw)) {
    return { ok: false, error: 'outputFile contains control characters or NUL bytes' }
  }
  // Normalize optional $SA_SCRATCH_DIR/ prefix
  raw = raw.replace(/^\$(?:SA_SCRATCH_DIR|\{SA_SCRATCH_DIR\})\/?/, '')
  const normalizedPosix = raw.replace(/\\/g, '/')
  if (normalizedPosix.split('/').includes('..')) {
    return { ok: false, error: `outputFile path traversal rejected: ${rawOutputFile}` }
  }

  if (scratchDir) {
    const resolvedScratch = path.resolve(scratchDir)
    const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(resolvedScratch, raw)
    if (candidate === resolvedScratch || !candidate.startsWith(`${resolvedScratch}${path.sep}`)) {
      return { ok: false, error: `outputFile must reside inside scratchDir: ${rawOutputFile}` }
    }
    return { ok: true, value: candidate }
  }

  if (path.isAbsolute(raw)) {
    return { ok: false, error: `outputFile must be relative when scratchDir is unspecified: ${rawOutputFile}` }
  }
  const cleanRel = normalizedPosix.replace(/^\/+/, '')
  if (!cleanRel || !/^[a-zA-Z0-9._/-]+$/.test(cleanRel)) {
    return { ok: false, error: `outputFile contains unsafe characters: ${rawOutputFile}` }
  }
  return { ok: true, value: `$SA_SCRATCH_DIR/${cleanRel}`, isEnvPath: true }
}

/**
 * Pure Dispatcher v2 Compiler:
 * Safely compiles a structured `dispatch_worker` or `dispatch_fleet` action into a
 * clean, single-quoted `sa-worker` or `sa-fleet` command with ZERO shell injection risk.
 */
export function compileStructuredDispatchToBash(act, { scratchDir = '', parallelCount: explicitParallelCount = null } = {}) {
  const fail = (error) => ({
    ok: false,
    command: '',
    timeoutSec: null,
    label: '',
    role: '',
    isWorker: false,
    isFleet: false,
    structuredSpec: null,
    error
  })

  if (!act || typeof act !== 'object') {
    return fail('Structured dispatch action must be an object')
  }

  const action = String(act.action || '').trim().toLowerCase()
  const label = typeof act.label === 'string' ? act.label.trim().slice(0, 72) : ''
  const timeoutSec = normalizeStructuredTimeout(act.timeoutSec ?? act.timeout_s)

  if (action === 'dispatch_worker') {
    const hasOwn = (k) => Object.prototype.hasOwnProperty.call(act, k) && act[k] !== undefined

    if (typeof act.brief !== 'string' || !act.brief.trim()) {
      return fail('dispatch_worker requires a non-empty string brief')
    }
    const brief = act.brief.trim()
    if (brief.includes('\0')) return fail('dispatch_worker brief must not contain NUL bytes')

    let role = 'implement'
    if (hasOwn('role')) {
      if (typeof act.role !== 'string') {
        return fail(`Invalid dispatch_worker role "${String(act.role)}" (allowed: research, architect, implement, review, debug)`)
      }
      const normRole = act.role.trim().toLowerCase()
      if (!ALLOWED_WORKER_ROLES.has(normRole)) {
        return fail(`Invalid dispatch_worker role "${act.role}" (allowed: research, architect, implement, review, debug)`)
      }
      role = normRole
    }

    let agent = 'auto'
    if (hasOwn('agent')) {
      if (typeof act.agent !== 'string' || !act.agent.trim()) {
        return fail(`Invalid dispatch_worker agent identifier: ${String(act.agent)}`)
      }
      agent = act.agent.trim()
      if (!SAFE_IDENT_RE.test(agent)) {
        return fail(`Invalid dispatch_worker agent identifier: ${agent}`)
      }
    }

    let mode = ''
    if (hasOwn('mode')) {
      if (typeof act.mode !== 'string') {
        return fail(`Invalid dispatch_worker mode "${String(act.mode)}" (allowed: plan, build)`)
      }
      mode = act.mode.trim().toLowerCase()
      if (mode && !ALLOWED_WORKER_MODES.has(mode)) {
        return fail(`Invalid dispatch_worker mode "${act.mode}" (allowed: plan, build)`)
      }
    }

    let effort = ''
    if (hasOwn('effort')) {
      if (typeof act.effort !== 'string') {
        return fail(`Invalid dispatch_worker effort "${String(act.effort)}" (allowed: low, medium, high, max)`)
      }
      effort = act.effort.trim().toLowerCase()
      if (effort && !ALLOWED_WORKER_EFFORTS.has(effort)) {
        return fail(`Invalid dispatch_worker effort "${act.effort}" (allowed: low, medium, high, max)`)
      }
    }

    const model = String(act.model || '').trim()
    if (model && (!SAFE_MODEL_RE.test(model) || /[\r\n\0]/.test(model))) {
      return fail(`Invalid dispatch_worker model identifier: ${model}`)
    }

    const context = String(act.context || '').trim()
    if (context && !SAFE_IDENT_RE.test(context)) {
      return fail(`Invalid dispatch_worker context preset: ${context}`)
    }

    let tier = ''
    if (hasOwn('tier')) {
      if (typeof act.tier !== 'string') {
        return fail(`Invalid dispatch_worker tier "${String(act.tier)}" (allowed: fast, balanced, deep)`)
      }
      tier = act.tier.trim().toLowerCase()
      if (tier && !ALLOWED_WORKER_TIERS.has(tier)) {
        return fail(`Invalid dispatch_worker tier "${act.tier}" (allowed: fast, balanced, deep)`)
      }
    }

    const rawExclude = Array.isArray(act.excludeVendors)
      ? act.excludeVendors
      : typeof act.excludeVendors === 'string' && act.excludeVendors.trim()
        ? act.excludeVendors.split(/[,;\s]+/)
        : []
    const excludeVendors = []
    const seenEx = new Set()
    for (const v of rawExclude) {
      const norm = String(v || '').trim().toLowerCase()
      if (!norm) continue
      if (!SAFE_IDENT_RE.test(norm)) {
        return fail(`Invalid dispatch_worker excludeVendors entry: ${norm}`)
      }
      if (!seenEx.has(norm)) {
        seenEx.add(norm)
        excludeVendors.push(norm)
      }
    }

    const outResolved = resolveSafeScratchOutputPath(act.outputFile, scratchDir)
    if (!outResolved.ok) return fail(outResolved.error)

    let skills = []
    if (hasOwn('skills')) {
      const skCheck = validateSkillNames(act.skills)
      if (!skCheck.ok) {
        return fail(`Invalid dispatch_worker skills: ${skCheck.error}`)
      }
      skills = skCheck.skills || []
    }

    let mcps = []
    if (hasOwn('mcps')) {
      const mcpCheck = validateMcpProfileNames(act.mcps)
      if (!mcpCheck.ok) {
        return fail(`Invalid dispatch_worker mcps: ${mcpCheck.error}`)
      }
      mcps = mcpCheck.mcps || []
    }

    let subagents = null
    if (hasOwn('subagents')) {
      if (typeof act.subagents === 'number') {
        if (Number.isInteger(act.subagents) && act.subagents >= 0 && act.subagents <= 6) {
          subagents = String(act.subagents)
        } else {
          return fail(`Invalid dispatch_worker subagents "${act.subagents}" (allowed: auto, max, or integer 0..6)`)
        }
      } else if (typeof act.subagents === 'string') {
        const subStr = act.subagents.trim().toLowerCase()
        if (subStr === 'auto' || subStr === 'max') {
          subagents = subStr
        } else if (/^\d+$/.test(subStr)) {
          const parsed = Number(subStr)
          if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 6) {
            subagents = String(parsed)
          } else {
            return fail(`Invalid dispatch_worker subagents "${act.subagents}" (allowed: auto, max, or integer 0..6)`)
          }
        } else {
          return fail(`Invalid dispatch_worker subagents "${act.subagents}" (allowed: auto, max, or integer 0..6)`)
        }
      } else {
        return fail(`Invalid dispatch_worker subagents "${String(act.subagents)}" (allowed: auto, max, or integer 0..6)`)
      }
    }

    const toValidParallelCount = (val) => {
      if (val === undefined || val === null || typeof val === 'boolean') return null
      if (typeof val === 'string' && val.trim() === '') return null
      const n = Number(val)
      if (!Number.isFinite(n)) return null
      const floored = Math.floor(n)
      return floored > 1 ? Math.min(MAX_PARALLEL_COUNT, floored) : null
    }
    const batchCount = toValidParallelCount(act._batchSize)
    const overrideCount = toValidParallelCount(explicitParallelCount)
    const parallelCount =
      batchCount !== null && overrideCount !== null
        ? Math.max(batchCount, overrideCount)
        : overrideCount ?? batchCount

    const rawSlashCmd = act.slashCommand ?? act.slash_command
    let slashCmd = ''
    if (rawSlashCmd !== undefined && rawSlashCmd !== null && String(rawSlashCmd).trim() !== '') {
      if (typeof rawSlashCmd !== 'string') return fail('Invalid dispatch_worker slash_command (must be a string)')
      const normSlash = rawSlashCmd.trim().toLowerCase()
      if (!/^\/[a-zA-Z][a-zA-Z0-9_:-]{0,31}$/.test(normSlash)) {
        return fail(`Invalid dispatch_worker slash_command "${rawSlashCmd}"`)
      }
      if (['/login', '/logout', '/clear', '/model', '/exit', '/quit', '/help', '/settings', '/config', '/auth', '/theme'].includes(normSlash)) {
        return fail(`Interactive slash command "${normSlash}" is blocked in headless worker dispatch`)
      }
      slashCmd = normSlash
    }

    const withMemory = Boolean(act.withMemory)
    const parts = ['sa-worker', '--agent', agent, '--role', role]
    if (mode) parts.push('--mode', mode)
    if (effort) parts.push('--effort', effort)
    if (tier) parts.push('--tier', tier)
    if (model) parts.push('--model', shellSingleQuote(model))
    if (context) parts.push('--context', context)
    if (slashCmd) parts.push('--slash-cmd', shellSingleQuote(slashCmd))
    if (subagents !== null) parts.push('--subagents', subagents)
    if (parallelCount !== null) parts.push('--parallel-count', String(parallelCount))
    for (const ex of excludeVendors) {
      parts.push('--exclude-vendor', ex)
    }
    if (skills.length > 0) {
      parts.push('--skills', shellSingleQuote(skills.join(',')))
    }
    if (mcps.length > 0) {
      parts.push('--mcp-profile', shellSingleQuote(mcps.join(',')))
    }
    if (outResolved.value) {
      parts.push('--output-file', outResolved.isEnvPath ? `"${outResolved.value}"` : shellSingleQuote(outResolved.value))
    }
    if (withMemory) parts.push('--with-memory')
    parts.push('--', shellSingleQuote(brief))

    const command = parts.join(' ')
    return {
      ok: true,
      command,
      timeoutSec,
      label,
      role,
      isWorker: true,
      isFleet: false,
      structuredSpec: {
        action: 'dispatch_worker',
        role,
        agent,
        mode: mode || null,
        effort: effort || null,
        tier: tier || null,
        model: model || null,
        context: context || null,
        ...(subagents !== null ? { subagents } : {}),
        ...(parallelCount !== null ? { parallelCount } : {}),
        ...(skills.length > 0 ? { skills } : {}),
        ...(mcps.length > 0 ? { mcps } : {}),
        excludeVendors,
        outputFile: outResolved.value || null,
        withMemory,
        brief,
        label,
        timeoutSec
      }
    }
  }

  if (action === 'dispatch_fleet') {
    const isList = Boolean(act.list)
    const remoteCmd = String(act.command ?? '').trim()
    if (!isList && !remoteCmd) {
      return fail('dispatch_fleet requires a non-empty command (or list: true)')
    }
    if (remoteCmd.includes('\0')) {
      return fail('dispatch_fleet command must not contain NUL bytes')
    }

    const host = String(act.host || '').trim()
    if (host && !SAFE_IDENT_RE.test(host)) {
      return fail(`Invalid dispatch_fleet host identifier: ${host}`)
    }

    const rawHosts = Array.isArray(act.hosts)
      ? act.hosts
      : typeof act.hosts === 'string' && act.hosts.trim()
        ? act.hosts.split(/[,;\s]+/)
        : []
    const hosts = []
    const seenHosts = new Set()
    for (const h of rawHosts) {
      const clean = String(h || '').trim()
      if (!clean) continue
      if (!SAFE_IDENT_RE.test(clean)) {
        return fail(`Invalid dispatch_fleet hosts entry: ${clean}`)
      }
      if (!seenHosts.has(clean)) {
        seenHosts.add(clean)
        hosts.push(clean)
      }
    }

    const ego = Boolean(act.ego)
    const parts = ['sa-fleet']
    if (isList) {
      parts.push('--list')
    } else {
      if (hosts.length > 0) parts.push('--hosts', hosts.join(','))
      else if (host) parts.push('--host', host)
      if (ego) parts.push('--ego')
      parts.push('--', shellSingleQuote(remoteCmd))
    }

    const command = parts.join(' ')
    return {
      ok: true,
      command,
      timeoutSec,
      label,
      role: 'fleet',
      isWorker: false,
      isFleet: true,
      structuredSpec: {
        action: 'dispatch_fleet',
        host: host || null,
        hosts,
        ego,
        list: isList,
        command: remoteCmd,
        label,
        timeoutSec
      }
    }
  }

  return fail(`Unsupported structured dispatch action: ${act.action}`)
}

function stripShellTokenQuotes(tok) {
  const s = String(tok || '')
  if (s.length >= 2 && s[0] === "'" && s[s.length - 1] === "'") {
    return unquotePosixSingle(s)
  }
  if (s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"') {
    return s.slice(1, -1).replace(/\\(["\\$`])/g, '$1')
  }
  return s
}

function scanSaWorkerLeadingTokens(raw) {
  let i = raw.indexOf('sa-worker') + 'sa-worker'.length
  const flags = []

  const readToken = (str, start) => {
    let idx = start
    while (idx < str.length && /\s/.test(str[idx])) idx += 1
    if (idx >= str.length) return null
    const tokStart = idx
    const ch = str[idx]
    if (ch === '"' || ch === "'") {
      const quote = ch
      idx += 1
      while (idx < str.length && str[idx] !== quote) {
        if (quote === '"' && str[idx] === '\\' && idx + 1 < str.length) idx += 2
        else idx += 1
      }
      if (idx < str.length) idx += 1
      return { token: str.slice(tokStart, idx), next: idx, quoted: true, start: tokStart }
    }
    while (idx < str.length && !/\s/.test(str[idx])) idx += 1
    return { token: str.slice(tokStart, idx), next: idx, quoted: false, start: tokStart }
  }

  let tailStart = raw.length
  while (i < raw.length) {
    const t = readToken(raw, i)
    if (!t) break
    if (t.token === '--') {
      tailStart = t.start
      break
    }
    if (!t.quoted && SA_WORKER_VALUE_FLAGS.has(t.token)) {
      const val = readToken(raw, t.next)
      if (!val) {
        tailStart = t.start
        break
      }
      flags.push([t.token, val.token])
      i = val.next
      continue
    }
    if (!t.quoted && SA_WORKER_BOOL_FLAGS.has(t.token)) {
      flags.push([t.token, null])
      i = t.next
      continue
    }
    if (!t.quoted && t.token.startsWith('--') && t.token.includes('=')) {
      const eq = t.token.indexOf('=')
      const k = t.token.slice(0, eq)
      const v = t.token.slice(eq + 1)
      if (SA_WORKER_VALUE_FLAGS.has(k)) {
        flags.push([k, v])
        i = t.next
        continue
      }
    }
    tailStart = t.start
    break
  }

  return { flags, tailStart }
}

/**
 * True when `command` is a pure metadata/help invocation of `sa-worker`
 * (`--help`, `-h`, `--list`).
 */
export function isSaWorkerMetaCommand(command) {
  const raw = String(command || '').trim()
  if (!/^\s*sa-worker(?:\s|$)/.test(raw)) return false
  const { flags } = scanSaWorkerLeadingTokens(raw)
  return flags.some(([k]) => k === '--list' || k === '--help' || k === '-h')
}

/**
 * Parse a standalone `sa-worker ...` shell command into structured options + briefPreview.
 */
export function parseSaWorkerCommandSpec(command) {
  const raw = String(command || '').trim()
  if (!/(?:^|[\s({]|&&|\|\||;)sa-worker(?:\s|$)/.test(raw)) return null
  if (isSaWorkerMetaCommand(raw)) return null
  if (!/^\s*sa-worker\s+/.test(raw)) return null

  const { flags, tailStart } = scanSaWorkerLeadingTokens(raw)
  const getFlagVal = (...names) => {
    for (let idx = flags.length - 1; idx >= 0; idx -= 1) {
      const [k, v] = flags[idx]
      if (names.includes(k) && v !== null) {
        const clean = stripShellTokenQuotes(v).trim()
        if (clean) return clean
      }
    }
    return null
  }

  const role = (getFlagVal('--role', '-r') || 'implement').toLowerCase()
  const agent = getFlagVal('--agent', '-a') || 'auto'
  const mode = getFlagVal('--mode') || null
  const effort = getFlagVal('--effort') || null
  const tier = getFlagVal('--tier') || null
  const model = getFlagVal('--model', '-m') || null
  const context = getFlagVal('--context') || null
  const subagents = getFlagVal('--subagents') || null
  const rawParallelCount = getFlagVal('--parallel-count')
  const parallelCount =
    rawParallelCount && Number.isFinite(Number(rawParallelCount)) && Math.floor(Number(rawParallelCount)) > 0
      ? Math.floor(Number(rawParallelCount))
      : null
  const outputFile = getFlagVal('--output-file', '-o') || null
  const excludeVendors = []
  const seenExcluded = new Set()
  const skills = []
  const seenSkills = new Set()
  const mcps = []
  const seenMcps = new Set()
  for (const [k, v] of flags) {
    if ((k === '--exclude-vendor' || k === '-x') && v !== null) {
      const clean = stripShellTokenQuotes(v).trim()
      for (const part of clean.split(/[,;\s]+/)) {
        const norm = part.trim().toLowerCase()
        if (norm && !seenExcluded.has(norm)) {
          seenExcluded.add(norm)
          excludeVendors.push(norm)
        }
      }
    } else if ((k === '--skills' || k === '--skill') && v !== null) {
      const clean = stripShellTokenQuotes(v).trim()
      for (const part of clean.split(',')) {
        const item = part.trim()
        if (item && !seenSkills.has(item)) {
          seenSkills.add(item)
          skills.push(item)
        }
      }
    } else if (k === '--mcp-profile' && v !== null) {
      const clean = stripShellTokenQuotes(v).trim()
      for (const part of clean.split(',')) {
        const item = part.trim()
        if (item && !seenMcps.has(item)) {
          seenMcps.add(item)
          mcps.push(item)
        }
      }
    }
  }
  const excludeVendor = excludeVendors.length > 0 ? excludeVendors.join(',') : null

  const tail = raw.slice(tailStart).replace(/^--\s+/, '').trim()
  let prompt = ''
  const dq = tail.match(/^"((?:[^"\\]|\\.)*)"/)
  if (dq) {
    prompt = dq[1].replace(/\\"/g, '"').replace(/\\n/g, '\n').trim()
  } else if (tail.startsWith("'") && tail.endsWith("'")) {
    prompt = unquotePosixSingle(tail).trim()
  } else if (tail) {
    prompt = tail.trim()
  }
  const briefPreview = prompt.replace(/\s+/g, ' ').trim().slice(0, 140)

  return {
    role,
    agent,
    mode,
    effort,
    tier,
    model,
    context,
    ...(subagents ? { subagents } : {}),
    ...(parallelCount !== null ? { parallelCount } : {}),
    ...(skills.length > 0 ? { skills } : {}),
    ...(mcps.length > 0 ? { mcps } : {}),
    outputFile,
    excludeVendor,
    excludeVendors,
    prompt,
    briefPreview
  }
}

/**
 * Safely rewrite `--agent`, `--model`, `--mode`, `--effort`, `--context`, `--exclude-vendor`
 * flags on a standalone `sa-worker ...` command while leaving its prompt payload untouched.
 */
export function rewriteSaWorkerCommand(command, overrides = {}) {
  const raw = String(command || '').trim()
  if (!/^\s*sa-worker\s+/.test(raw)) return raw

  const { flags, tailStart } = scanSaWorkerLeadingTokens(raw)

  const dropKeys = new Set()
  const additions = []
  const applyFlag = (longFlag, shortFlag, value, { allowAuto = false } = {}) => {
    if (value === undefined || value === null) return
    dropKeys.add(longFlag)
    if (shortFlag) dropKeys.add(shortFlag)
    const v = String(value).trim()
    if (!v || (!allowAuto && v === 'auto')) return
    additions.push([longFlag, v])
  }

  if (overrides.agentId !== undefined) applyFlag('--agent', '-a', overrides.agentId, { allowAuto: true })
  if (overrides.model !== undefined) {
    applyFlag('--model', '-m', overrides.model)
    if (String(overrides.model || '').trim()) dropKeys.add('--tier')
  }
  if (overrides.mode !== undefined) applyFlag('--mode', null, overrides.mode)
  if (overrides.effort !== undefined) applyFlag('--effort', null, overrides.effort)
  if (overrides.context !== undefined) applyFlag('--context', null, overrides.context)

  if (Array.isArray(overrides.excludeVendors) && overrides.excludeVendors.length > 0) {
    const existingExcluded = new Set()
    for (const [k, v] of flags) {
      if ((k === '--exclude-vendor' || k === '-x') && v !== null) {
        const clean = stripShellTokenQuotes(v).trim()
        for (const part of clean.split(/[,;\s]+/)) {
          const norm = part.trim().toLowerCase()
          if (norm) existingExcluded.add(norm)
        }
      }
    }
    for (const rawEx of overrides.excludeVendors) {
      for (const part of String(rawEx || '').split(/[,;\s]+/)) {
        const norm = part.trim().toLowerCase()
        if (norm && !existingExcluded.has(norm)) {
          existingExcluded.add(norm)
          additions.push(['--exclude-vendor', norm])
        }
      }
    }
  }

  const kept = flags.filter(([k]) => !dropKeys.has(k))
  const finalFlags = [...kept, ...additions]
    .map(([k, v]) => {
      if (v === null) return k
      const safe = String(v).trim()
      const alreadySingleQuoted = /^'[^']*'$/.test(safe)
      const alreadySafeDoubleQuoted = /^"[^"`\\]*(?:\\.[^"`\\]*)*"$/.test(safe) && !/\$\(/.test(safe)
      const safeEnvPath =
        /^\$(?:SA_(?:SCRATCH_DIR|MEMORY_FILE|ROSTER_JSON)|\{SA_(?:SCRATCH_DIR|MEMORY_FILE|ROSTER_JSON)\})(?:\/[a-zA-Z0-9._-]+)*$/.test(
          safe
        )
      const quoted =
        alreadySingleQuoted || alreadySafeDoubleQuoted
          ? safe
          : safeEnvPath
            ? `"${safe}"`
            : /^[a-zA-Z0-9._:/-]+$/.test(safe)
              ? safe
              : shellSingleQuote(safe)
      return `${k} ${quoted}`
    })
    .join(' ')
  const tail = raw.slice(tailStart).trim()
  return ['sa-worker', finalFlags, tail].filter(Boolean).join(' ')
}

/**
 * Extract a concise semantic Chinese/English title (<= 26 chars) from a `sa-worker` command's
 * prompt payload when the Brain omitted `"label"`.
 */
export function extractSaWorkerSemanticTitle(command) {
  const raw = String(command || '').trim()
  if (!/(?:^|[\s({]|&&|\|\||;|(?<![><&])&(?![>&]))sa-worker(?:\s|$)/.test(raw)) return ''
  try {
    const { tailStart } = scanSaWorkerLeadingTokens(raw)
    const rawTail = raw.slice(tailStart).trim().replace(/^--\s+/, '').trim()
    const body = stripShellTokenQuotes(rawTail).trim()
    if (!body) return ''
    const firstLine =
      body
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.length > 0) || ''
    let clean = firstLine
      .replace(/^#+\s*/, '')
      .replace(/^(?:只做一件事|任务|目标|需求|背景|请帮我|请你|请先|请|你现在|现在|严格只读|只读|注意)[：:\s，,]+/u, '')
      .replace(/^(?:只做一件事|任务|目标|请)[：:\s，,]+/u, '')
      .replace(/\[只读[^\]]*\]\s*/g, '')
      .replace(/`([^`]{1,36})`/g, '$1')
      .replace(/\s+/g, ' ')
      .trim()
    const sentMatch = clean.match(/^(.{6,28}?)[。！？；;.\n]/)
    if (sentMatch) clean = sentMatch[1].trim()
    if (clean.length > 26) clean = `${clean.slice(0, 25)}…`
    return clean.length >= 4 ? clean : ''
  } catch {
    return ''
  }
}

/**
 * Derive a crisp 1-line UI label and icon kind from a bash command.
 */
export function classifyBashStep(command, explicitLabel = '') {
  const cmd = String(command || '').trim()
  const isWorkerMeta = isSaWorkerMetaCommand(cmd)
  const isWorker = !isWorkerMeta && /(?:^|[\s({]|&&|\|\||;|(?<![><&])&(?![>&]))sa-worker(?:\s|$)/.test(cmd)
  const isFleet = /(?:^|[\s({]|&&|\|\||;|(?<![><&])&(?![>&]))sa-fleet(?:\s|$)/.test(cmd)
  const isMem = /(?:^|[\s({]|&&|\|\||;|(?<![><&])&(?![>&]))sa-mem(?:\s|$)/.test(cmd)
  if (isMem) {
    const subMatch = cmd.match(/sa-mem\s+([a-z]+)/i)
    const sub = subMatch ? subMatch[1].toLowerCase() : 'search'
    const fallbackTitle =
      sub === 'show'
        ? '读取 memfw 长期记忆全文'
        : sub === 'handoff'
          ? '拉取跨 App 会话交接包'
          : sub === 'propose'
            ? '暂存 memfw 记忆提案'
            : '检索 memfw 长期记忆'
    return {
      isWorker: false,
      isFleet: false,
      isMem: true,
      title: explicitLabel || fallbackTitle,
      agentLabel: 'memfw'
    }
  }
  if (isFleet) {
    const hostsMatch = cmd.match(/--hosts\s+([a-zA-Z0-9._,-]+)/)
    const hostMatch = cmd.match(/--host\s+([a-zA-Z0-9._-]+)/)
    const isEgo = /(?:^|\s)--ego(?:\s|$)/.test(cmd)
    const isList = /(?:^|\s)--list(?:\s|$)/.test(cmd)
    const target = hostsMatch ? hostsMatch[1] : hostMatch ? hostMatch[1] : ''
    const agentLabel = isList
      ? 'sa-fleet'
      : isEgo
        ? `机队 Ego${target ? ` · ${target}` : ''}`
        : `机队${target ? ` · ${target}` : ''}`
    if (explicitLabel) {
      return { isWorker: false, isFleet: true, title: explicitLabel, agentLabel }
    }
    if (isList) {
      return { isWorker: false, isFleet: true, title: '查看机队节点列表', agentLabel: 'sa-fleet' }
    }
    return {
      isWorker: false,
      isFleet: true,
      title: isEgo ? `远端浏览器 (${target || '默认主机'})` : `机队派发 (${target || '默认主机'})`,
      agentLabel
    }
  }
  if (explicitLabel) {
    return {
      isWorker,
      isFleet: false,
      title: explicitLabel,
      agentLabel: isWorker ? 'sa-worker' : 'Shell'
    }
  }
  if (isWorker) {
    const m = cmd.match(/--agent\s+([a-zA-Z0-9._-]+)/)
    const agent = m ? m[1] : 'auto'
    const semantic = extractSaWorkerSemanticTitle(cmd)
    return {
      isWorker: true,
      isFleet: false,
      title: semantic || `派发 ${agent === 'auto' ? 'Worker' : agent} 执行任务`,
      agentLabel: agent === 'auto' ? 'sa-worker (自动)' : `sa-worker · ${agent}`
    }
  }
  const firstLine = cmd.split(/\r?\n/)[0].trim()
  return {
    isWorker: false,
    isFleet: false,
    title: `$ ${firstLine.length > 56 ? `${firstLine.slice(0, 56)}…` : firstLine}`,
    agentLabel: 'Shell'
  }
}

/**
 * Neutralize unescaped backticks and `$(...)` inside the double-quoted prompt
 * argument of a standalone `sa-worker ... "..."` command.
 */
export function protectSaWorkerShellPrompt(command) {
  const raw = String(command || '')
  if (!/^\s*sa-worker\s+/.test(raw)) return raw
  const { tailStart } = scanSaWorkerLeadingTokens(raw)
  if (tailStart <= 0 || tailStart >= raw.length) return raw
  const prefix = raw.slice(0, tailStart)
  const tailRaw = raw.slice(tailStart)
  const leadingWs = tailRaw.match(/^\s*/)?.[0] || ''
  const trailingWs = tailRaw.match(/\s*$/)?.[0] || ''
  const tail = tailRaw.trim()
  if (!tail.startsWith('"') || !tail.endsWith('"') || tail.length < 2) return raw

  const inner = tail.slice(1, -1)
  let out = ''
  let changed = false
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]
    if (ch === '\\' && i + 1 < inner.length) {
      out += ch + inner[i + 1]
      i += 1
      continue
    }
    if (ch === '`') {
      out += '\\`'
      changed = true
      continue
    }
    if (ch === '$' && inner[i + 1] === '(') {
      out += '\\$('
      i += 1
      changed = true
      continue
    }
    out += ch
  }
  if (!changed) return raw
  return `${prefix}${leadingWs}"${out}"${trailingWs}`
}

/**
 * Auto-repair unclosed leading subshell parens and neutralize accidental backticks/`$(...)`
 * inside `sa-worker` double-quoted prompts.
 */
export function sanitizeFreehandShellCommand(command) {
  const raw = protectSaWorkerShellPrompt(String(command || ''))
  const trimmed = raw.trim()
  if (!trimmed.startsWith('(')) return raw

  let inSingle = false
  let inDouble = false
  let escaped = false
  let depth = 0
  const substStack = []

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]
    if (inSingle) {
      if (ch === "'") inSingle = false
      continue
    }
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false
      } else if (ch === '$' && trimmed[i + 1] === '(') {
        substStack.push(depth)
        depth += 1
        inDouble = false
        i += 1
      }
      continue
    }
    if (ch === "'") {
      inSingle = true
    } else if (ch === '"') {
      inDouble = true
    } else if (ch === '(') {
      depth += 1
    } else if (ch === ')') {
      if (depth > 0) {
        depth -= 1
        if (substStack.length > 0 && substStack[substStack.length - 1] === depth) {
          substStack.pop()
          inDouble = true
        }
      } else {
        return raw
      }
    }
  }

  if (!inSingle && !inDouble && substStack.length === 0 && depth > 0 && depth <= 3) {
    return `${trimmed}${')'.repeat(depth)}`
  }
  return raw
}
