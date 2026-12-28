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
  checkLanceDbHealth,
  classifyTaskMemoryAdmission,
  compileBlackboardBrief,
  enqueueMemoryCandidate,
  readSessionBlackboard,
  recallHydratedMemories,
  redactSecretTokens,
  searchLanceDb,
  upsertBlackboardEntry
} from '../knowledge/index.mjs'
import {
  callHomelabMcpTool,
  fetchHomelabSummary,
  getBlockedFleetHosts,
  isHomelabToolAllowed,
  loadHomelabEnv,
  probeFleetWithHomelabOs,
  probeNasServices
} from '../runtime/index.mjs'
import {
  classifyBashStep,
  compileStructuredDispatchToBash,
  extractSaWorkerSemanticTitle,
  isSaWorkerMetaCommand,
  parseSaWorkerCommandSpec,
  protectSaWorkerShellPrompt,
  rewriteSaWorkerCommand,
  sanitizeFreehandShellCommand,
  shellSingleQuote
} from './sa-worker-command-parser.mjs'
import {
  isBlockedRawShellFallback,
  validateDispatcherCommand
} from './shell-command-guard.mjs'

export {
  classifyBashStep,
  compileStructuredDispatchToBash,
  extractSaWorkerSemanticTitle,
  isBlockedRawShellFallback,
  isSaWorkerMetaCommand,
  parseSaWorkerCommandSpec,
  protectSaWorkerShellPrompt,
  rewriteSaWorkerCommand,
  sanitizeFreehandShellCommand,
  shellSingleQuote,
  validateDispatcherCommand
}

export const DEFAULT_THREADS_DIR = path.join(os.homedir(), '.conductor', 'threads')

const MAX_MEMORY_READ_CHARS = 14000
const MAX_MEMORY_WRITE_CHARS = 64000
const MAX_HOMELAB_OUTPUT_CHARS = 4800

function formatHomelabOutput(payload) {
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload ?? null)
  const redacted = redactSecretTokens(raw)
  if (redacted.length <= MAX_HOMELAB_OUTPUT_CHARS) return redacted
  const suffix = '\n...[truncated]'
  return `${redacted.slice(0, MAX_HOMELAB_OUTPUT_CHARS - suffix.length)}${suffix}`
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

function resolveContainedScratchArtifact(rawRelPath, scratchDir) {
  if (!scratchDir) {
    return { ok: false, error: 'scratchDir is not configured' }
  }
  let raw = String(rawRelPath || '').trim()
  if (!raw) return { ok: false, error: 'artifact path is required' }
  if (raw.includes('\0') || /[\r\n]/.test(raw)) {
    return { ok: false, error: 'artifact path contains illegal control characters' }
  }
  raw = raw
    .replace(/^\$(?:SA_SCRATCH_DIR|\{SA_SCRATCH_DIR\})\/?/, '')
    .replace(/^SA_SCRATCH_DIR\//, '')
    .replace(/^(?:\.\/)?scratch\//, '')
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
    searchMemfwFn = null,
    homelabDeps = null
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

    if (op === 'search_lancedb') {
      const query = String(act.query || '').trim()
      if (!query) {
        return {
          ok: false,
          op: 'search_lancedb',
          output: '',
          summary: '检索 LanceDB 失败',
          error: 'memory search_lancedb requires a non-empty query'
        }
      }
      const limit = Math.max(1, Math.min(20, Math.floor(Number(act.limit) || 6)))
      const rawDomain = String(act.domain || 'memory').trim().toLowerCase()
      const domain = rawDomain === 'knowledge' || rawDomain === 'raw' ? rawDomain : rawDomain === 'all' ? null : 'memory'
      try {
        const client = homelabDeps?.createLanceDbClient ? homelabDeps.createLanceDbClient() : null
        const searchFn =
          typeof homelabDeps?.searchLanceDb === 'function'
            ? homelabDeps.searchLanceDb
            : client?.search
              ? (p) => client.search(p)
              : searchLanceDb
        const res = await searchFn({
          query,
          mode: 'hybrid',
          limit,
          ...(domain ? { domain } : {}),
          includeSource: true
        })
        if (!res?.ok) {
          return {
            ok: false,
            op: 'search_lancedb',
            output: '',
            summary: '检索 LanceDB 降级',
            error: redactSecretTokens(String(res?.error || res?.errorCode || 'LanceDB unavailable')).slice(0, 260)
          }
        }
        const hits = Array.isArray(res.data?.results)
          ? res.data.results
          : Array.isArray(res.data?.hits)
            ? res.data.hits
            : Array.isArray(res.data)
              ? res.data
              : []
        const lines = hits.slice(0, limit).map((h, i) => {
          const id = redactSecretTokens(String(h.source_id || h.chunk_id || `#${i + 1}`))
          const dom = h.domain ? `[${h.domain}] ` : ''
          const text = redactSecretTokens(String(h.text || h.snippet || h.title || '')).replace(/\s+/g, ' ').trim().slice(0, 260)
          return `- ${dom}\`${id}\`: ${text}`
        })
        return {
          ok: true,
          op: 'search_lancedb',
          output: (lines.length > 0 ? lines.join('\n') : '(no matching LanceDB chunks)').slice(0, 4800),
          summary: `检索 LanceDB ${domain || 'all'} (${hits.length} 条)`
        }
      } catch (err) {
        return {
          ok: false,
          op: 'search_lancedb',
          output: '',
          summary: '检索 LanceDB 异常',
          error: redactSecretTokens(err instanceof Error ? err.message : String(err)).slice(0, 260)
        }
      }
    }

    if (op === 'status') {
      const readStatus =
        typeof homelabDeps?.readMemoryHandoffStatus === 'function'
          ? homelabDeps.readMemoryHandoffStatus
          : (await import('./auto-memory-handoff.mjs')).readMemoryHandoffStatus
      const st = readStatus({ memoryBaseDir: homelabDeps?.memoryBaseDir })
      const last = st.lastSummary || {}
      return {
        ok: true,
        op: 'status',
        output: JSON.stringify({
          queuePending: st.queuePending,
          lastRunAt: st.lastRunAt,
          exportedTurns: last.exportedTurns ?? 0,
          exportedSignals: last.exportedSignals ?? 0,
          withheldCount: last.withheldCount ?? 0,
          distillReadyCount: last.distillReadyCount ?? 0,
          lancedbOnline: last.lancedbOnline ?? false,
          handoffDir: st.handoffDir
        }, null, 2),
        summary: `记忆队列 ${st.queuePending} 条待处理 · 交接 ${st.lastRunAt ? '已运行' : '待首次运行'}`
      }
    }

    if (op === 'enqueue') {
      const text = redactSecretTokens(String(act.content || act.text || '').trim())
      if (!text) {
        return { ok: false, op: 'enqueue', output: '', summary: '入队记忆失败', error: 'memory enqueue requires non-empty content' }
      }
      const item = {
        text,
        title: redactSecretTokens(String(act.title || text.slice(0, 64))).trim(),
        taskId: effThreadId,
        source: String(act.source || 'super-agent'),
        kind: String(act.kind || 'lesson'),
        anchor: Boolean(act.anchor)
      }
      const adm = classifyTaskMemoryAdmission(item)
      if (!adm?.admit) {
        return {
          ok: true,
          op: 'enqueue',
          output: `skipped by admission gate (${adm?.reason || 'low_signal'})`,
          summary: `记忆准入已跳过 (${adm?.reason || 'low_signal'})`
        }
      }
      const qRes = enqueueMemoryCandidate(homelabDeps?.memoryBaseDir, item)
      return {
        ok: Boolean(qRes?.ok !== false),
        op: 'enqueue',
        output: `enqueued to memory queue (pending=${qRes?.pending ?? '?'})`,
        summary: '已加入异步记忆队列'
      }
    }

    if (op === 'handoff') {
      const dryRun = act.commit !== true
      try {
        const runCycle =
          typeof homelabDeps?.runAutoMemoryHandoffCycle === 'function'
            ? homelabDeps.runAutoMemoryHandoffCycle
            : (await import('./auto-memory-handoff.mjs')).runAutoMemoryHandoffCycle
        const res = await runCycle({
          threadsBaseDir: effBaseDir,
          memoryBaseDir: homelabDeps?.memoryBaseDir,
          dryRun,
          dreamCheck: Boolean(act.dreamCheck)
        })
        return {
          ok: Boolean(res?.ok),
          op: 'handoff',
          output: redactSecretTokens(JSON.stringify(res?.summary || {})).slice(0, 4000),
          summary: `${dryRun ? '预演' : '完成'} memfw 沉淀交接 (${res?.summary?.exportedSignals ?? 0} 条信号)`
        }
      } catch (err) {
        return {
          ok: false,
          op: 'handoff',
          output: '',
          summary: 'memfw 交接异常',
          error: redactSecretTokens(err instanceof Error ? err.message : String(err)).slice(0, 260)
        }
      }
    }

    return {
      ok: false,
      op,
      output: '',
      summary: '不支持的 memory 操作',
      error: `Unsupported memory op "${op}" (expected read|append|replace|search_memfw|search_lancedb|status|enqueue|handoff)`
    }
  }

  if (action === 'homelab') {
    const hd = homelabDeps && typeof homelabDeps === 'object' ? homelabDeps : {}
    const fetchSummary = hd.fetchHomelabSummary ?? fetchHomelabSummary
    const probeFleet = hd.probeFleetWithHomelabOs ?? probeFleetWithHomelabOs
    const callTool = hd.callHomelabMcpTool ?? callHomelabMcpTool
    const checkAllowed = hd.isHomelabToolAllowed ?? isHomelabToolAllowed
    const loadEnv = hd.loadHomelabEnv ?? loadHomelabEnv
    const probeNas = hd.probeNasServices ?? probeNasServices
    const checkLanceDb = hd.checkLanceDbHealth ?? checkLanceDbHealth
    const blockedHostsFn = hd.getBlockedFleetHosts ?? getBlockedFleetHosts

    try {
      if (op === 'overview') {
        const res = await fetchSummary()
        return {
          ok: Boolean(res?.ok),
          op: 'overview',
          output: formatHomelabOutput(res),
          summary: `Homelab 概览 (${res?.source || 'unavailable'}, 告警 ${(res?.alerts || []).length})`,
          ...(res?.error ? { error: redactSecretTokens(String(res.error)).slice(0, 220) } : {})
        }
      }

      if (op === 'fleet') {
        const res = await probeFleet()
        const blocked = new Set([
          ...(Array.isArray(blockedHostsFn()) ? blockedHostsFn() : []),
          ...(Array.isArray(res?.blockedHosts) ? res.blockedHosts : [])
        ].map((h) => String(h || '').trim().toLowerCase()).filter(Boolean))
        const visibleHosts = (Array.isArray(res?.hosts) ? res.hosts : []).filter(
          (h) => !blocked.has(String(h?.id || '').trim().toLowerCase())
        )
        const onlineCount = visibleHosts.filter((h) => h?.online === true).length
        const compactHosts = visibleHosts.map((h) => ({
          id: h.id,
          online: h.online,
          ...(h.load1 !== undefined && h.load1 !== null ? { load1: h.load1 } : {}),
          ...(h.memUsedGb !== undefined && h.memUsedGb !== null ? { memUsedGb: h.memUsedGb, memTotalGb: h.memTotalGb } : {}),
          ...(h.tempC !== undefined && h.tempC !== null ? { tempC: h.tempC } : {}),
          ...(h.latencyMs !== undefined && h.latencyMs !== null ? { latencyMs: h.latencyMs } : {})
        }))
        return {
          ok: Boolean(res?.ok),
          op: 'fleet',
          output: formatHomelabOutput({ source: res?.source || 'local-cli', online: onlineCount, total: visibleHosts.length, hosts: compactHosts }),
          summary: `机队状态 ${onlineCount}/${visibleHosts.length} 在线 (${res?.source || 'local-cli'})`
        }
      }

      if (op === 'alerts') {
        const res = await callTool('homelab_fleet_alerts', {})
        return {
          ok: Boolean(res?.ok),
          op: 'alerts',
          output: formatHomelabOutput(res?.ok ? res.data : { errorCode: res?.errorCode, error: res?.error }),
          summary: res?.ok ? '获取机队告警' : '获取机队告警失败',
          ...(res?.error ? { error: redactSecretTokens(String(res.error)).slice(0, 220) } : {})
        }
      }

      if (op === 'nas') {
        const probes = loadEnv()?.nasProbes || []
        const services = await probeNas(probes)
        const okCount = (Array.isArray(services) ? services : []).filter((s) => s?.ok).length
        return {
          ok: okCount > 0 || (Array.isArray(services) && services.length === 0),
          op: 'nas',
          output: formatHomelabOutput(services),
          summary: `NAS 服务探测 ${okCount}/${Array.isArray(services) ? services.length : 0} 正常`
        }
      }

      if (op === 'lancedb') {
        const res = await checkLanceDb()
        return {
          ok: Boolean(res?.ok),
          op: 'lancedb',
          output: formatHomelabOutput(res),
          summary: res?.ok ? 'HA500 LanceDB 健康' : 'HA500 LanceDB 不可达',
          ...(res?.error ? { error: redactSecretTokens(String(res.error)).slice(0, 220) } : {})
        }
      }

      if (op === 'call') {
        const tool = typeof act.tool === 'string' ? act.tool.trim() : ''
        if (!checkAllowed(tool)) {
          return {
            ok: false,
            op: 'call',
            errorCode: 'TOOL_NOT_ALLOWLISTED',
            output: '',
            summary: `拒绝非只读 Homelab 工具: ${tool || '(empty)'}`,
            error: `Tool "${tool}" is not in HOMELAB_READONLY_TOOLS`
          }
        }
        const args = act.args && typeof act.args === 'object' && !Array.isArray(act.args) ? act.args : {}
        const res = await callTool(tool, args)
        return {
          ok: Boolean(res?.ok),
          op: 'call',
          ...(res?.errorCode ? { errorCode: res.errorCode } : {}),
          output: formatHomelabOutput(res?.ok ? res.data : { errorCode: res?.errorCode, error: res?.error }),
          summary: res?.ok ? `Homelab 只读调用 ${tool}` : `Homelab 调用失败 ${tool}`,
          ...(res?.error ? { error: redactSecretTokens(String(res.error)).slice(0, 220) } : {})
        }
      }

      return {
        ok: false,
        op,
        output: '',
        summary: '不支持的 homelab 操作',
        error: `Unsupported homelab op "${op}" (expected overview|fleet|alerts|nas|lancedb|call)`
      }
    } catch (err) {
      return {
        ok: false,
        op,
        output: '',
        summary: 'Homelab 查询异常',
        error: redactSecretTokens(String(err?.message || err)).slice(0, 220)
      }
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
