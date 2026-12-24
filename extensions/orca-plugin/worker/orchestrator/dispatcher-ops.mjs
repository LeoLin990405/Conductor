/**
 * dispatcher-ops.mjs — Freehand Pure Dispatcher v2 Compiler, In-Process Ops,
 * Thread Memory Workspace, Command Spec/Rewriter & Raw-Shell Guardrails.
 *
 * Key responsibilities:
 *   1. `compileStructuredDispatchToBash(act, { scratchDir })`: safely compiles
 *      structured `dispatch_worker` / `dispatch_fleet` primitives into single-quoted
 *      `sa-worker` / `sa-fleet` commands with ZERO shell injection risk.
 *   2. `executeInProcessDispatcherOp(act, ctx)`: executes `board` (`brief|list|put|
 *      list_artifacts|read_artifact`) and `memory` (`read|append|replace|search_memfw`)
 *      purely in-process with ZERO `/bin/sh` spawn, atomic 0600 writes, and strict
 *      symlink/path-traversal containment inside `scratchDir`.
 *   3. `isBlockedRawShellFallback(act, { allowOrchestratorRead })`: rejects legacy raw
 *      shell commands outside the sanctioned `sa-*` dispatcher CLIs and guides the Brain
 *      toward the matching Pure Dispatcher v2 primitive.
 *   4. Backwards-compatible `validateDispatcherCommand`, `parseSaWorkerCommandSpec`,
 *      `rewriteSaWorkerCommand`, `classifyBashStep`, `sanitizeFreehandShellCommand`,
 *      and thread workspace/memory file helpers.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  compileBlackboardBrief,
  readSessionBlackboard,
  recallHydratedMemories,
  upsertBlackboardEntry,
  validateMcpProfileNames,
  validateSkillNames
} from '../knowledge/index.mjs'
import { MAX_ADAPTIVE_TIMEOUT_SEC } from './freehand-protocol.mjs'

export const DEFAULT_THREADS_DIR = path.join(os.homedir(), '.conductor', 'threads')

const MAX_MEMORY_READ_CHARS = 14000
const MAX_MEMORY_WRITE_CHARS = 64000

const ALLOWED_WORKER_ROLES = new Set(['research', 'architect', 'implement', 'review', 'debug'])
const ALLOWED_WORKER_MODES = new Set(['plan', 'build'])
const ALLOWED_WORKER_EFFORTS = new Set(['low', 'medium', 'high', 'max'])
const ALLOWED_WORKER_TIERS = new Set(['fast', 'balanced', 'deep'])
const MAX_PARALLEL_COUNT = 1024
const SAFE_IDENT_RE = /^[a-zA-Z0-9._-]+$/
const SAFE_MODEL_RE = /^[a-zA-Z0-9._:/@+-]{1,160}$/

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

function atomicWritePrivateFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 })
    try {
      fs.chmodSync(tmp, 0o600)
    } catch {
      // ignore on platforms without chmod
    }
    fs.renameSync(tmp, filePath)
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp)
    } catch {
      // ignore cleanup error
    }
    throw err
  }
}

export function ensureThreadWorkspace(threadId, threadsBaseDir = DEFAULT_THREADS_DIR) {
  const safeId = String(threadId || 'default').replace(/[^a-zA-Z0-9._-]/g, '_')
  const dir = path.join(threadsBaseDir, safeId)
  const scratchDir = path.join(dir, 'scratch')
  const memoryFile = path.join(dir, 'memory.md')
  const rosterFile = path.join(scratchDir, 'roster.json')
  fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 })
  if (!fs.existsSync(memoryFile)) {
    fs.writeFileSync(memoryFile, '', { encoding: 'utf8', mode: 0o600 })
    try {
      fs.chmodSync(memoryFile, 0o600)
    } catch {
      // ignore on platforms without chmod
    }
  }
  return { dir, scratchDir, memoryFile, rosterFile }
}

export function statThreadMemoryFile(threadId, threadsBaseDir = DEFAULT_THREADS_DIR) {
  const safeId = String(threadId || 'default').replace(/[^a-zA-Z0-9._-]/g, '_')
  const memoryFile = path.join(threadsBaseDir, safeId, 'memory.md')
  try {
    const st = fs.statSync(memoryFile)
    return { path: memoryFile, bytes: st.size || 0 }
  } catch {
    return { path: memoryFile, bytes: 0 }
  }
}

export function readThreadMemoryFile(threadId, threadsBaseDir = DEFAULT_THREADS_DIR) {
  const { memoryFile } = ensureThreadWorkspace(threadId, threadsBaseDir)
  try {
    const raw = fs.readFileSync(memoryFile, 'utf8')
    const bytes = Buffer.byteLength(raw, 'utf8')
    const lines = raw ? raw.split(/\r?\n/).length : 0
    return {
      path: memoryFile,
      content: raw.length > MAX_MEMORY_READ_CHARS ? raw.slice(-MAX_MEMORY_READ_CHARS) : raw,
      bytes,
      lines
    }
  } catch {
    return { path: memoryFile, content: '', bytes: 0, lines: 0 }
  }
}

export function writeThreadMemoryFile(threadId, content, threadsBaseDir = DEFAULT_THREADS_DIR) {
  const { memoryFile } = ensureThreadWorkspace(threadId, threadsBaseDir)
  const clean = String(content ?? '').slice(0, MAX_MEMORY_WRITE_CHARS)
  atomicWritePrivateFile(memoryFile, clean)
  const bytes = Buffer.byteLength(clean, 'utf8')
  const lines = clean ? clean.split(/\r?\n/).length : 0
  return { ok: true, path: memoryFile, bytes, lines }
}

export function clearThreadMemoryFile(threadId, threadsBaseDir = DEFAULT_THREADS_DIR) {
  return writeThreadMemoryFile(threadId, '', threadsBaseDir)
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

    const withMemory = Boolean(act.withMemory)
    const parts = ['sa-worker', '--agent', agent, '--role', role]
    if (mode) parts.push('--mode', mode)
    if (effort) parts.push('--effort', effort)
    if (tier) parts.push('--tier', tier)
    if (model) parts.push('--model', shellSingleQuote(model))
    if (context) parts.push('--context', context)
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

function resolveContainedScratchArtifact(rawRelPath, scratchDir) {
  if (!scratchDir) {
    return { ok: false, error: 'scratchDir is not configured' }
  }
  let raw = String(rawRelPath || '').trim()
  if (!raw) return { ok: false, error: 'artifact path is required' }
  if (raw.includes('\0') || /[\r\n]/.test(raw)) {
    return { ok: false, error: 'artifact path contains illegal control characters' }
  }
  raw = raw.replace(/^\$(?:SA_SCRATCH_DIR|\{SA_SCRATCH_DIR\})\/?/, '')
  if (raw.startsWith('~')) {
    return { ok: false, error: `Refused home-relative artifact path: ${rawRelPath}` }
  }

  const resolvedScratch = path.resolve(scratchDir)
  if (!fs.existsSync(resolvedScratch)) {
    return { ok: false, error: 'scratchDir does not exist' }
  }
  const realScratch = fs.realpathSync(resolvedScratch)

  let relFromScratch = raw
  if (path.isAbsolute(raw)) {
    const absCandidate = path.resolve(raw)
    if (!absCandidate.startsWith(`${resolvedScratch}${path.sep}`) && !absCandidate.startsWith(`${realScratch}${path.sep}`)) {
      return { ok: false, error: `Refused artifact path outside scratchDir: ${rawRelPath}` }
    }
    const basePrefix = absCandidate.startsWith(`${realScratch}${path.sep}`) ? realScratch : resolvedScratch
    relFromScratch = path.relative(basePrefix, absCandidate)
  }

  const segments = relFromScratch.replace(/\\/g, '/').split('/').filter((seg) => seg !== '' && seg !== '.')
  if (segments.length === 0 || segments.some((seg) => seg === '..')) {
    return { ok: false, error: `Refused path traversal in artifact path: ${rawRelPath}` }
  }

  // Walk every component with lstatSync to reject any symlink component along the path
  let cursor = realScratch
  for (const seg of segments) {
    cursor = path.join(cursor, seg)
    let st
    try {
      st = fs.lstatSync(cursor)
    } catch {
      return { ok: false, error: `Artifact not found: ${segments.join('/')}` }
    }
    if (st.isSymbolicLink()) {
      return { ok: false, error: `Refused symbolic link inside scratchDir: ${segments.join('/')}` }
    }
  }

  const finalStat = fs.lstatSync(cursor)
  if (!finalStat.isFile()) {
    return { ok: false, error: `Artifact is not a regular file: ${segments.join('/')}` }
  }
  const realTarget = fs.realpathSync(cursor)
  if (!realTarget.startsWith(`${realScratch}${path.sep}`)) {
    return { ok: false, error: `Refused artifact escaping scratchDir: ${rawRelPath}` }
  }

  return {
    ok: true,
    relPath: segments.join('/'),
    absPath: realTarget,
    size: finalStat.size
  }
}

function listScratchArtifactsSafe(scratchDir, maxFiles = 120) {
  if (!scratchDir || !fs.existsSync(scratchDir)) return []
  const realScratch = fs.realpathSync(path.resolve(scratchDir))
  const found = []
  const walk = (dir, relPrefix) => {
    if (found.length >= maxFiles) return
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    } catch {
      return
    }
    for (const entry of entries) {
      if (found.length >= maxFiles) break
      if (entry.name.startsWith('.sa-meta-')) continue
      const full = path.join(dir, entry.name)
      let st
      try {
        st = fs.lstatSync(full)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) continue
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
      if (st.isDirectory()) {
        walk(full, rel)
      } else if (st.isFile()) {
        found.push({ path: rel, bytes: st.size, mtimeMs: Math.round(st.mtimeMs || 0) })
      }
    }
  }
  walk(realScratch, '')
  return found
}

/**
 * Pure Dispatcher v2 In-Process Executor (ZERO `/bin/sh` spawn):
 * Executes `board` (`brief|list|put|list_artifacts|read_artifact`) and
 * `memory` (`read|append|replace|search_memfw`) natively in Node.js.
 */
export async function executeInProcessDispatcherOp(
  act,
  {
    threadId = 'default',
    threadsBaseDir = DEFAULT_THREADS_DIR,
    scratchDir = '',
    memoryFile = '',
    memfwVaultRoot = '',
    searchMemfwFn = null
  } = {}
) {
  if (!act || typeof act !== 'object') {
    return { ok: false, op: '', output: '', summary: '无效调度操作', error: 'Action must be an object' }
  }

  const action = String(act.action || '').trim().toLowerCase()
  const op = String(act.op || '').trim().toLowerCase()
  const effThreadId = String(threadId || 'default').trim() || 'default'
  const effBaseDir = threadsBaseDir || DEFAULT_THREADS_DIR

  if (action === 'board') {
    const resolvedScratch = scratchDir || ensureThreadWorkspace(effThreadId, effBaseDir).scratchDir

    if (op === 'brief') {
      const limit = Math.max(240, Math.min(32000, Number(act.limit) || 4000))
      const brief = compileBlackboardBrief({
        threadId: effThreadId,
        baseDir: effBaseDir,
        maxChars: limit
      })
      if (!brief.entryCount) {
        return {
          ok: true,
          op: 'brief',
          output: '(session blackboard is empty)',
          summary: '黑板为空 (0 条)'
        }
      }
      return {
        ok: true,
        op: 'brief',
        output: brief.text,
        summary: `读取黑板摘要 (${brief.entryCount} 条${brief.staleCount ? `, ${brief.staleCount} 过期` : ''})`
      }
    }

    if (op === 'list') {
      const board = readSessionBlackboard(effThreadId, { baseDir: effBaseDir })
      const kindFilter = String(act.kind || '').trim().toLowerCase()
      const filtered = kindFilter
        ? board.entries.filter((e) => String(e.kind || '').toLowerCase() === kindFilter)
        : board.entries
      if (filtered.length === 0) {
        return {
          ok: true,
          op: 'list',
          output: kindFilter ? `(no blackboard entries of kind=${kindFilter})` : '(session blackboard is empty)',
          summary: '黑板列表为空 (0 条)'
        }
      }
      const limit = Math.max(200, Math.min(32000, Number(act.limit) || 4000))
      const offset = Math.max(0, Math.floor(Number(act.offset) || 0))
      const text = filtered
        .map((e) => {
          const p = Array.isArray(e.paths) && e.paths.length > 0 ? ` [${e.paths.join(', ')}]` : ''
          return `- [${e.status}][${e.kind}] ${e.key}${p}: ${e.summary}`
        })
        .join('\n')
      const sliced = text.slice(offset, offset + limit)
      return {
        ok: true,
        op: 'list',
        output: sliced,
        summary: `列出黑板条目 (${filtered.length} 条)`
      }
    }

    if (op === 'put') {
      const key = String(act.key || '').trim()
      if (!key) {
        return {
          ok: false,
          op: 'put',
          output: '',
          summary: '写入黑板失败',
          error: 'board put requires a non-empty key'
        }
      }
      const valueStr =
        typeof act.value === 'string'
          ? act.value
          : act.value !== undefined && act.value !== null
            ? JSON.stringify(act.value)
            : ''
      const summaryText =
        String(act.summary || '').trim() ||
        valueStr.split(/\r?\n/).find((l) => l.trim())?.trim() ||
        key
      const detailText = String(act.detail || valueStr || '').trim()
      const res = upsertBlackboardEntry(
        effThreadId,
        {
          kind: act.kind || 'finding',
          key,
          summary: summaryText.slice(0, 320),
          detail: detailText.slice(0, 4000),
          paths: Array.isArray(act.paths) ? act.paths : [],
          status: act.status || 'active',
          author: 'supervisor'
        },
        { baseDir: effBaseDir }
      )
      return {
        ok: true,
        op: 'put',
        output: `Saved [${res.entry.kind}] ${res.entry.key} (total=${res.totalCount})`,
        summary: `写入黑板 [${res.entry.kind}] ${res.entry.key}`,
        mutatedBoard: true
      }
    }

    if (op === 'list_artifacts') {
      const files = listScratchArtifactsSafe(resolvedScratch)
      if (files.length === 0) {
        return {
          ok: true,
          op: 'list_artifacts',
          output: '(no scratch artifacts)',
          summary: '暂存目录为空 (0 个文件)'
        }
      }
      const lines = files.map((f) => `- ${f.path} (${f.bytes}B)`)
      return {
        ok: true,
        op: 'list_artifacts',
        output: lines.join('\n'),
        summary: `列出暂存产物 (${files.length} 个)`
      }
    }

    if (op === 'read_artifact') {
      const resolved = resolveContainedScratchArtifact(act.path, resolvedScratch)
      if (!resolved.ok) {
        return {
          ok: false,
          op: 'read_artifact',
          output: '',
          summary: '读取产物被拒',
          error: resolved.error
        }
      }
      const raw = fs.readFileSync(resolved.absPath, 'utf8')
      const offset = Math.max(0, Math.floor(Number(act.offset) || 0))
      const limit = Math.max(1, Math.min(32000, Math.floor(Number(act.limit) || 16000)))
      if (raw.length > 0 && offset >= raw.length) {
        return {
          ok: true,
          op: 'read_artifact',
          output: `[EOF — offset=${offset} 已达文件末尾 (${raw.length} chars)，全文已读完，无需再次读取]`,
          summary: `读取产物 ${resolved.relPath} (0/${raw.length} chars, EOF)`
        }
      }
      const slice = raw.slice(offset, offset + limit)
      const hasMore = offset + slice.length < raw.length
      const suffix = hasMore
        ? `\n\n...[truncated; nextOffset=${offset + slice.length}, totalChars=${raw.length}]`
        : raw.length > 0
          ? `\n\n[EOF — 已读完全文 (${raw.length}/${raw.length} chars)，无需再次读取]`
          : ''
      return {
        ok: true,
        op: 'read_artifact',
        output: `${slice}${suffix}`,
        summary: `读取产物 ${resolved.relPath} (${slice.length}/${raw.length} chars)`
      }
    }

    return {
      ok: false,
      op,
      output: '',
      summary: '不支持的 board 操作',
      error: `Unsupported board op "${op}" (expected brief|list|put|list_artifacts|read_artifact)`
    }
  }

  if (action === 'memory') {
    const resolvedMemoryFile = memoryFile || ensureThreadWorkspace(effThreadId, effBaseDir).memoryFile

    if (op === 'read') {
      let raw = ''
      try {
        if (fs.existsSync(resolvedMemoryFile)) {
          raw = fs.readFileSync(resolvedMemoryFile, 'utf8')
        }
      } catch (err) {
        return {
          ok: false,
          op: 'read',
          output: '',
          summary: '读取线程记忆失败',
          error: err instanceof Error ? err.message : String(err)
        }
      }
      const bytes = Buffer.byteLength(raw, 'utf8')
      const lines = raw ? raw.split(/\r?\n/).length : 0
      const content = raw.length > MAX_MEMORY_READ_CHARS ? raw.slice(-MAX_MEMORY_READ_CHARS) : raw
      return {
        ok: true,
        op: 'read',
        output: content || '(memory.md is empty)',
        summary: `读取线程记忆 (${bytes}B, ${lines}L)`
      }
    }

    if (op === 'append') {
      const incoming = String(act.content ?? '')
      if (!incoming.trim()) {
        return {
          ok: false,
          op: 'append',
          output: '',
          summary: '追加线程记忆失败',
          error: 'memory append requires non-empty content'
        }
      }
      let existing = ''
      try {
        if (fs.existsSync(resolvedMemoryFile)) {
          existing = fs.readFileSync(resolvedMemoryFile, 'utf8')
        }
      } catch {
        existing = ''
      }
      const combined = existing
        ? `${existing.endsWith('\n') ? existing : `${existing}\n`}${incoming}`
        : incoming
      const clean = combined.slice(-MAX_MEMORY_WRITE_CHARS)
      atomicWritePrivateFile(resolvedMemoryFile, clean)
      const bytes = Buffer.byteLength(clean, 'utf8')
      const lines = clean ? clean.split(/\r?\n/).length : 0
      return {
        ok: true,
        op: 'append',
        output: `Appended to memory.md (total=${bytes}B, ${lines}L)`,
        summary: `追加线程记忆 (${bytes}B, ${lines}L)`,
        mutatedMemory: true
      }
    }

    if (op === 'replace') {
      const clean = String(act.content ?? '').slice(0, MAX_MEMORY_WRITE_CHARS)
      atomicWritePrivateFile(resolvedMemoryFile, clean)
      const bytes = Buffer.byteLength(clean, 'utf8')
      const lines = clean ? clean.split(/\r?\n/).length : 0
      return {
        ok: true,
        op: 'replace',
        output: `Replaced memory.md (total=${bytes}B, ${lines}L)`,
        summary: `更新线程记忆 (${bytes}B, ${lines}L)`,
        mutatedMemory: true
      }
    }

    if (op === 'search_memfw') {
      const query = String(act.query || '').trim()
      if (!query) {
        return {
          ok: false,
          op: 'search_memfw',
          output: '',
          summary: '检索 memfw 失败',
          error: 'memory search_memfw requires a non-empty query'
        }
      }
      const limit = Math.max(1, Math.min(20, Math.floor(Number(act.limit) || 6)))
      try {
        const res =
          typeof searchMemfwFn === 'function'
            ? await searchMemfwFn({ query, limit, vaultRoot: memfwVaultRoot || undefined })
            : await recallHydratedMemories({
                query,
                limit,
                ...(memfwVaultRoot ? { vaultRoot: memfwVaultRoot } : {})
              })
        const items = Array.isArray(res?.items) ? res.items : []
        const count = typeof res?.count === 'number' ? res.count : items.length
        const block =
          typeof res?.block === 'string' && res.block.trim()
            ? res.block.trim()
            : items.length > 0
              ? items.map((it) => `- **${it.title || it.id}**: ${it.excerpt || it.body || ''}`).join('\n')
              : '(no matching memfw memories)'
        if (res && res.ok === false && res.error) {
          return {
            ok: false,
            op: 'search_memfw',
            output: '',
            summary: '检索 memfw 失败',
            error: String(res.error)
          }
        }
        return {
          ok: true,
          op: 'search_memfw',
          output: block,
          summary: `检索 memfw 记忆 (${count} 条)`
        }
      } catch (err) {
        return {
          ok: false,
          op: 'search_memfw',
          output: '',
          summary: '检索 memfw 异常',
          error: err instanceof Error ? err.message : String(err)
        }
      }
    }

    return {
      ok: false,
      op,
      output: '',
      summary: '不支持的 memory 操作',
      error: `Unsupported memory op "${op}" (expected read|append|replace|search_memfw)`
    }
  }

  return {
    ok: false,
    op,
    output: '',
    summary: '不支持的内置操作',
    error: `Unsupported in-process dispatcher action: ${action}`
  }
}

const ORCH_PATH_MARKER = '__SA_ORCH_PATH__'

/**
 * Strip single/double quoted string bodies while keeping `__SA_ORCH_PATH__` whenever
 * the quoted literal mentions `$SA_MEMORY_FILE`, `$SA_SCRATCH_DIR`, `$SA_ROSTER_JSON`,
 * or `/.conductor/threads/`. Handles POSIX backslash escapes outside quotes (`\'`, `\"`, `\\`)
 * so single-quoted strings with escaped apostrophes (`'a'\''b'`) never break quote balance.
 */
function stripQuotedLiteralsForPolicy(cmd) {
  let out = ''
  let i = 0
  let unbalancedQuote = null
  const orchPathRe = /\$SA_(?:MEMORY_FILE|SCRATCH_DIR|ROSTER_JSON)|\$\{SA_(?:MEMORY_FILE|SCRATCH_DIR|ROSTER_JSON)\}|\/\.conductor\/threads\//
  while (i < cmd.length) {
    const ch = cmd[i]
    if (ch === '\\' && i + 1 < cmd.length) {
      out += ch + cmd[i + 1]
      i += 2
      continue
    }
    if (ch === "'") {
      let inner = ''
      i += 1
      let closed = false
      while (i < cmd.length) {
        if (cmd[i] === "'") {
          closed = true
          i += 1
          break
        }
        inner += cmd[i]
        i += 1
      }
      if (!closed) unbalancedQuote = "'"
      out += orchPathRe.test(inner) ? `"${ORCH_PATH_MARKER}"` : "''"
    } else if (ch === '"') {
      let inner = ''
      i += 1
      let closed = false
      while (i < cmd.length) {
        if (cmd[i] === '\\' && i + 1 < cmd.length) {
          inner += cmd[i + 1]
          i += 2
          continue
        }
        if (cmd[i] === '"') {
          closed = true
          i += 1
          break
        }
        inner += cmd[i]
        i += 1
      }
      if (!closed) unbalancedQuote = '"'
      out += orchPathRe.test(inner) ? `"${ORCH_PATH_MARKER}"` : '""'
    } else {
      out += ch
      i += 1
    }
  }
  return { skeleton: out, unbalancedQuote }
}

const SANCTIONED_DISPATCHER_CLIS = new Set([
  'sa-worker',
  'sa-fleet',
  'sa-mem',
  'sa-skill-hub',
  'sa-verify',
  'sa-harness-profile'
])
const DISPATCHER_VERBS = new Set([...SANCTIONED_DISPATCHER_CLIS, 'wait', 'true', 'false'])
const MEMORY_SCRATCH_VERBS = new Set(['cat', 'head', 'tail', 'wc', 'printf', 'echo', 'tee', 'rm', 'ls', 'sed', 'mkdir', 'stat', 'grep', 'rg', 'awk', 'sort', 'uniq', 'cut'])
const READONLY_ORCH_VERBS = new Set(['cat', 'head', 'tail', 'wc', 'ls', 'stat', 'grep', 'rg'])
const READONLY_SCRATCH_SEARCH_VERBS = new Set(['rg', 'grep', 'awk', 'sed'])
const PIPE_FILTER_VERBS = new Set(['head', 'tail', 'wc', 'sort', 'uniq', 'grep', 'rg', 'cut', 'awk', 'sed', 'tr', 'cat'])

function splitCommandSegments(skeleton) {
  const sepRe = /(&&|\|\||;|\||\n|(?<![><&])&(?![>&]))/g
  const parts = skeleton.split(sepRe)
  const segments = []
  let prevSep = ''
  for (let i = 0; i < parts.length; i += 1) {
    if (i % 2 === 1) {
      prevSep = parts[i]
      continue
    }
    const cleanSeg = parts[i].replace(/^[({\s]+|[)}\s]+$/g, '').trim()
    if (cleanSeg) segments.push({ seg: cleanSeg, afterPipe: prevSep === '|' })
  }
  return segments
}

function extractSegmentVerb(seg) {
  const tokens = seg.split(/\s+/).filter(Boolean)
  let idx = 0
  while (idx < tokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]) || /^[({]+$/.test(tokens[idx]))) {
    idx += 1
  }
  const verbRaw = (tokens[idx] || '').replace(/^[({]+|[)}]+$/g, '')
  return { verb: path.basename(verbRaw), tokens, idx }
}

/**
 * Pure Dispatcher v2 Raw-Shell Fallback Guard:
 * Rejects legacy `{"action":"bash"}` commands that are not sanctioned dispatcher CLIs
 * (`sa-worker`, `sa-fleet`, `sa-mem`, `sa-skill-hub`, `sa-verify`, `sa-harness-profile`),
 * guiding the Brain to use `board`, `memory`, `dispatch_worker`, or `dispatch_fleet`.
 */
export function isBlockedRawShellFallback(act, { allowOrchestratorRead = false } = {}) {
  if (!act || typeof act !== 'object' || String(act.action || '').toLowerCase() !== 'bash') {
    return { blocked: false, reason: '', suggestedPrimitive: null }
  }
  const raw = String(act.command || '').trim()
  if (!raw) {
    return {
      blocked: true,
      reason: '空的 bash 命令已拦截；请使用结构化原语 `dispatch_worker`、`dispatch_fleet`、`board` 或 `memory`。',
      suggestedPrimitive: 'dispatch_worker'
    }
  }

  const suggestForCommand = (cmdText, verb) => {
    if (/\$SA_MEMORY_FILE|\$\{SA_MEMORY_FILE\}|\bmemory\.md\b/.test(cmdText)) {
      return {
        suggestedPrimitive: 'memory',
        reason: `Pure Dispatcher v2 禁止用 raw shell (\`${verb}\`) 操作记忆文件；请改用内置原语 \`{"action":"memory","op":"read|append|replace|search_memfw"}\`。`
      }
    }
    if (/\$SA_SCRATCH_DIR|\$\{SA_SCRATCH_DIR\}|\bblackboard\.json\b|\.sa-blackboard-brief\.md/.test(cmdText)) {
      return {
        suggestedPrimitive: 'board',
        reason: `Pure Dispatcher v2 禁止用 raw shell (\`${verb}\`) 操作黑板或暂存文件；请改用内置原语 \`{"action":"board","op":"brief|list|put|list_artifacts|read_artifact"}\`。`
      }
    }
    if (verb === 'ssh' || verb === 'scp' || verb === 'tailscale' || verb === 'fleet-ego' || verb === 'ego-browser') {
      return {
        suggestedPrimitive: 'dispatch_fleet',
        reason: `Pure Dispatcher v2 禁止直接运行 \`${verb}\`；请改用结构化原语 \`{"action":"dispatch_fleet","host":"<node>","command":"..."}\`。`
      }
    }
    return {
      suggestedPrimitive: 'dispatch_worker',
      reason: `Pure Dispatcher v2 禁止直接运行 raw shell (\`${verb}\`)；请改用结构化原语 \`{"action":"dispatch_worker","role":"research|architect|implement|review|debug","brief":"..."}\` 派发给专业 Worker。`
    }
  }

  const { skeleton, unbalancedQuote } = stripQuotedLiteralsForPolicy(raw)
  if (unbalancedQuote) {
    return {
      blocked: true,
      reason: `raw bash 命令存在未闭合引号 (${unbalancedQuote})；请直接改用结构化原语 \`dispatch_worker\` / \`dispatch_fleet\` 以彻底避免 shell 转义错误。`,
      suggestedPrimitive: 'dispatch_worker'
    }
  }

  const segments = splitCommandSegments(skeleton)
  if (segments.length === 0) {
    return {
      blocked: true,
      reason: '空的 bash 命令已拦截；请使用结构化原语。',
      suggestedPrimitive: 'dispatch_worker'
    }
  }

  const hasSanctionedCli = segments.some(({ seg }) => SANCTIONED_DISPATCHER_CLIS.has(extractSegmentVerb(seg).verb))
  const isBgWait = /(?:^|[\s;(&])wait(?:\s|$|[;)])/.test(skeleton) && /(?<![><&])&(?![>&])/.test(skeleton)

  for (const { seg, afterPipe } of segments) {
    const { verb } = extractSegmentVerb(seg)
    if (!verb) continue
    if (SANCTIONED_DISPATCHER_CLIS.has(verb)) continue
    if (hasSanctionedCli && isBgWait && (verb === 'wait' || verb === 'true' || verb === 'false')) continue

    if (allowOrchestratorRead) {
      const hasMutation = /[<>]/.test(seg) || seg.includes('..') || raw.includes('..')
      const targetsOrch =
        seg.includes(ORCH_PATH_MARKER) ||
        /\$SA_(?:MEMORY_FILE|SCRATCH_DIR|ROSTER_JSON)|\$\{SA_(?:MEMORY_FILE|SCRATCH_DIR|ROSTER_JSON)\}|\/\.conductor\/threads\//.test(seg)
      if (!hasMutation && READONLY_ORCH_VERBS.has(verb) && targetsOrch) {
        const policyCheck = validateDispatcherCommand(raw)
        if (policyCheck.ok) continue
      }
      if (!hasMutation && afterPipe && PIPE_FILTER_VERBS.has(verb) && validateDispatcherCommand(raw).ok) {
        continue
      }
    }

    const suggestion = suggestForCommand(raw, verb)
    return {
      blocked: true,
      reason: suggestion.reason,
      suggestedPrimitive: suggestion.suggestedPrimitive
    }
  }

  return { blocked: false, reason: '', suggestedPrimitive: null }
}

const SA_WORKER_VALUE_FLAGS = new Set([
  '--agent', '-a', '--role', '-r', '--mode', '--effort', '--tier',
  '--model', '-m', '--context', '--subagents', '--parallel-count', '--exclude-vendor', '-x',
  '--skills', '--skill', '--skills-file', '--mcp-profile', '--mcp-config',
  '--cwd', '-C', '--timeout', '-t', '--idle-timeout', '--prompt-file', '-f',
  '--output-file', '-o'
])
const SA_WORKER_BOOL_FLAGS = new Set(['--with-memory', '--allow-mcp', '--dry-run', '--list', '-l', '--help', '-h'])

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
  let briefPreview = ''
  const dq = tail.match(/^"((?:[^"\\]|\\.)*)"/)
  if (dq) {
    briefPreview = dq[1].replace(/\\"/g, '"').replace(/\\n/g, ' ').trim().slice(0, 140)
  } else if (tail.startsWith("'") && tail.endsWith("'")) {
    briefPreview = unquotePosixSingle(tail).replace(/\s+/g, ' ').trim().slice(0, 140)
  } else if (tail) {
    briefPreview = tail.replace(/\s+/g, ' ').trim().slice(0, 140)
  }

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
 * Pure-Dispatcher Guardrail (backwards-compatible with all existing tests):
 * blocks direct repo reading/editing while allowing sanctioned dispatcher CLIs
 * and orchestrator `$SA_MEMORY_FILE` / `$SA_SCRATCH_DIR` commands.
 */
export function validateDispatcherCommand(command, { memoryFile = '', scratchDir = '' } = {}) {
  const raw = String(command || '').trim()
  if (!raw) return { ok: false, reason: '命令不能为空' }

  const targetsOrchestratorFile = (text) => {
    if (text.includes(ORCH_PATH_MARKER)) return true
    if (/\$SA_(?:MEMORY_FILE|SCRATCH_DIR|ROSTER_JSON)|\$\{SA_(?:MEMORY_FILE|SCRATCH_DIR|ROSTER_JSON)\}/.test(text)) {
      return true
    }
    if (memoryFile && text.includes(memoryFile)) return true
    if (scratchDir && text.includes(scratchDir)) return true
    if (/\/\.conductor\/threads\//.test(text)) return true
    return false
  }

  const allLines = raw.split(/\r?\n/)
  const firstLine = allLines[0].trim()
  if (
    /^(?:cat|tee)\s+(?:<<-?\s*['"]?[A-Za-z_][A-Za-z0-9_]*['"]?\s*>>?|>>?\s*)/.test(firstLine) &&
    targetsOrchestratorFile(firstLine) &&
    !firstLine.includes('..') &&
    !/&&|\|\||[;|`]|\$\(/.test(firstLine)
  ) {
    const heredocMatch = firstLine.match(/<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/)
    if (heredocMatch) {
      const stripTabs = heredocMatch[1] === '-'
      const delim = heredocMatch[3]
      let closeIdx = -1
      for (let li = 1; li < allLines.length; li += 1) {
        const candidate = stripTabs ? allLines[li].replace(/^\t+/, '') : allLines[li]
        if (candidate === delim) {
          closeIdx = li
          break
        }
      }
      if (closeIdx >= 0) {
        const trailing = allLines.slice(closeIdx + 1).join('\n').trim()
        if (!trailing) return { ok: true }
        return validateDispatcherCommand(trailing, { memoryFile, scratchDir })
      }
    } else if (allLines.length === 1) {
      return { ok: true }
    }
  }

  const { skeleton, unbalancedQuote } = stripQuotedLiteralsForPolicy(raw)
  if (unbalancedQuote && /(?:^|\s)sa-worker(?:\s|$)/.test(skeleton)) {
    return {
      ok: false,
      blockedVerb: 'syntax',
      reason: `\`sa-worker\` 命令存在未闭合的引号（${unbalancedQuote}），请检查并补齐引号后再派发；如需并行派发多个 worker，请输出多行独立 JSON action（不要把多条 sa-worker 拼进同一条 bash）。`
    }
  }

  const segments = splitCommandSegments(skeleton)
  if (segments.length === 0) return { ok: false, reason: '命令不能为空' }

  const isExplicitBgSubshell =
    /(?:^|[\s;(&])wait(?:\s|$|[;)])/.test(skeleton) && /(?<![><&])&(?![>&])/.test(skeleton)
  let saWorkerCount = 0
  let inScratchDir = false
  let prevSegAllowed = false

  for (const { seg, afterPipe } of segments) {
    const { verb, tokens, idx } = extractSegmentVerb(seg)
    if (!verb) continue

    if (verb === 'sa-worker') {
      saWorkerCount += 1
      if (saWorkerCount > 1 && !isExplicitBgSubshell) {
        return {
          ok: false,
          blockedVerb: 'sa-worker-multi',
          reason: '禁止把多条 `sa-worker` 拼进同一条 bash 命令里（易触发引号错位和调度失真）。如需并行多开，请按协议输出多行独立 JSON（每行一个 `{"action":"dispatch_worker",...}`），系统会自动并行调度与隔离。'
        }
      }
      prevSegAllowed = true
      continue
    }

    if (DISPATCHER_VERBS.has(verb)) {
      prevSegAllowed = true
      continue
    }

    if (verb === 'cd' && targetsOrchestratorFile(seg) && !seg.includes('..')) {
      inScratchDir = true
      prevSegAllowed = true
      continue
    }

    if (verb === 'echo' || verb === 'printf') {
      const hasRedirect = /[<>]/.test(seg)
      if (!hasRedirect || (targetsOrchestratorFile(seg) && !seg.includes('..'))) {
        prevSegAllowed = true
        continue
      }
    }

    if (afterPipe && prevSegAllowed && PIPE_FILTER_VERBS.has(verb) && !seg.includes('..')) {
      const hasAbsOutside = /(?:^|\s)\/(?!dev\/null\b)/.test(seg) && !targetsOrchestratorFile(seg)
      if (!hasAbsOutside) {
        prevSegAllowed = true
        continue
      }
    }

    if (MEMORY_SCRATCH_VERBS.has(verb) && !seg.includes('..')) {
      const targetsScratch = targetsOrchestratorFile(seg)
      const safeRelativeInScratch = inScratchDir && !/(?:^|\s)(?:\/|~\/)/.test(seg)
      if (targetsScratch || safeRelativeInScratch) {
        if (READONLY_SCRATCH_SEARCH_VERBS.has(verb)) {
          const hasUnsafePathArg = (() => {
            if (raw.includes('..')) return true
            for (let ti = idx + 1; ti < tokens.length; ti += 1) {
              const tok = tokens[ti]
              if (!tok || tok.startsWith('-')) continue
              if (tok === `""` || tok === `''` || tok === `"${ORCH_PATH_MARKER}"`) continue
              if (targetsOrchestratorFile(tok)) continue
              if (/^\/dev\/null$/.test(tok)) continue
              if (/^(?:\/|~\/)/.test(tok)) return true
              if (!inScratchDir && /[\\/]/.test(tok)) return true
            }
            return false
          })()
          const hasMutatingFlag =
            (verb === 'sed' && (/(?:^|\s)-(?:[a-zA-Z]*i|--in-place\b)/.test(seg) || /[>]/.test(seg))) ||
            (verb === 'awk' &&
              (/[>]/.test(seg) ||
                /\bawk\b[^;\n|]*?(?:>|>>|\bsystem\s*\(|\bgetline\b)/i.test(raw)))
          if (!hasUnsafePathArg && !hasMutatingFlag) {
            prevSegAllowed = true
            continue
          }
        } else {
          prevSegAllowed = true
          continue
        }
      }
    }

    if (saWorkerCount >= 1 && (/[^\x00-\x7F]/.test(verb) || /[：。，！？]/.test(verb))) {
      return {
        ok: false,
        blockedVerb: 'syntax',
        reason: `\`sa-worker\` 的 prompt 参数疑似包含未转义的英文双引号，导致引号提前闭合并在「${verb.slice(0, 18)}」处被 shell 误拆成独立命令。请改用结构化原语 \`dispatch_worker\`，或避免在双引号内直接使用未转义的 \`"\`。`
      }
    }

    return {
      ok: false,
      blockedVerb: verb,
      reason: `Super-Agent 是纯调度者，禁止直接运行 \`${verb}\` 读取或修改代码仓库。请通过 \`dispatch_worker\` / \`sa-worker --agent auto --role research|architect|implement|review|debug "<任务要求>"\` 派发给专业 Agent 执行（或通过 \`dispatch_fleet\` / \`sa-fleet\` 派发给远端机队主机）。`
    }
  }

  return { ok: true }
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
