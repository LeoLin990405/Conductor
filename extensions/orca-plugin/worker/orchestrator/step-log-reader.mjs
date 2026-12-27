/**
 * orchestrator/step-log-reader.mjs — Step Detail/Log Search & Scratch Artifact Reader (v12.2)
 *
 * Extracted from `chat-store.mjs`:
 *   - On-demand step detail reading (`readStepDetailFromThreads`) including live meta-log tailing
 *   - Worker-side full-text step/log search (`searchStepLogsInThreads`)
 *   - Strictly confined `$SA_SCRATCH_DIR` artifact listing, inspection, safe text preview & deletion
 *   - Large worker output markdown distillation (`writeStepDigest`)
 */

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'

import { stripAnsi } from '../runtime/index.mjs'
import { extractStructuredTraceEvents } from './freehand-runtime.mjs'

const execFileAsync = promisify(execFile)

const SCRATCH_BUDGET_WARN_BYTES = 500 * 1024 * 1024

const SCRATCH_INTERNAL_PATTERNS = [
  /^roster\.json$/i,
  /^step-\d+\.log$/i,
  /^\.sa-meta-/i,
  /^\./
]

function chmodPrivateBestEffort(filePath) {
  try {
    fs.chmodSync(filePath, 0o600)
  } catch {
    // ignore chmod failures on restricted fs
  }
}

export function readStepDetailFromThreads(threads, { threadId = null, msgId = null, pillKey = null, jobId = null } = {}) {
  const list = Array.isArray(threads) ? threads : []
  const th = (threadId ? list.find((t) => t.id === threadId) : null) || list[0] || null
  if (!th) return { ok: false, error: '未找到对应对话线程' }
  let foundMsg = null
  let foundPill = null
  for (let i = (th.messages || []).length - 1; i >= 0; i -= 1) {
    const m = th.messages[i]
    if (msgId && m.id !== msgId) continue
    for (const d of m.delegations || []) {
      if ((jobId && d.jobId === jobId) || (pillKey && d.key === pillKey && (!msgId || m.id === msgId))) {
        foundMsg = m
        foundPill = d
        break
      }
    }
    if (foundPill) break
  }
  if (!foundPill) return { ok: false, error: '未找到该步骤记录' }

  let fullOutput = String(foundPill.output || '')
  let traceEvents = Array.isArray(foundPill.traceEvents) ? foundPill.traceEvents : []
  let isLiveLog = false
  const metaLogPath = foundPill.metaLogPath || null
  const MAX_LOG_READ = 120 * 1024
  if (foundPill.logPath && fs.existsSync(foundPill.logPath)) {
    try {
      const diskTxt = fs.readFileSync(foundPill.logPath, 'utf8')
      if (diskTxt && diskTxt.length > fullOutput.length) {
        fullOutput =
          diskTxt.length > MAX_LOG_READ
            ? `...[前部已截断 ${diskTxt.length - MAX_LOG_READ} 字符，完整日志见 ${foundPill.logPath}]...\n\n${diskTxt.slice(-MAX_LOG_READ)}`
            : diskTxt
      }
    } catch {
      // fallback to in-memory output
    }
  }
  // BUG-02b: When worker is still running (or output is empty) and live metaLogPath exists on disk,
  // read its latest 120KB, strip `[sa-worker:progress] ` prefixes, and recompute richer live traceEvents.
  if ((foundPill.status === 'working' || !fullOutput.trim()) && metaLogPath && fs.existsSync(metaLogPath)) {
    try {
      const st = fs.statSync(metaLogPath)
      let rawMetaTail = ''
      let truncatedBytes = 0
      if (st.size <= MAX_LOG_READ) {
        rawMetaTail = fs.readFileSync(metaLogPath, 'utf8')
      } else {
        truncatedBytes = st.size - MAX_LOG_READ
        const fd = fs.openSync(metaLogPath, 'r')
        try {
          const buf = Buffer.alloc(MAX_LOG_READ)
          const bytesRead = fs.readSync(fd, buf, 0, MAX_LOG_READ, st.size - MAX_LOG_READ)
          rawMetaTail = buf.subarray(0, bytesRead).toString('utf8')
        } finally {
          fs.closeSync(fd)
        }
      }
      const cleanedLines = stripAnsi(rawMetaTail)
        .split(/\r?\n/)
        .map((line) => line.replace(/^\[sa-worker:progress\]\s*/i, ''))
        .filter((line) => {
          const t = line.trim()
          return t.length >= 4 || t.startsWith('[sa-worker]')
        })
      const cleanedLive = cleanedLines.join('\n').trim()
      if (cleanedLive) {
        isLiveLog = true
        fullOutput =
          truncatedBytes > 0
            ? `...[前部已截断 ${truncatedBytes} 字节，实时日志见 ${metaLogPath}]...\n\n${cleanedLive}`
            : cleanedLive
      }
      const liveParsedTraces = extractStructuredTraceEvents(rawMetaTail, { maxEvents: 60 })
      if (liveParsedTraces.length > traceEvents.length) {
        traceEvents = liveParsedTraces
      }
    } catch {
      // fail-open to in-memory output/traceEvents
    }
  }
  let digestContent = ''
  if (foundPill.digestPath && fs.existsSync(foundPill.digestPath)) {
    try {
      digestContent = fs.readFileSync(foundPill.digestPath, 'utf8').slice(0, 12000)
    } catch {
      // ignore
    }
  }
  return {
    ok: true,
    threadId: th.id,
    msgId: foundMsg.id,
    pillKey: foundPill.key,
    jobId: foundPill.jobId || null,
    title: foundPill.title || '',
    agentId: foundPill.agentId || '',
    agentLabel: foundPill.agentLabel || '',
    modelUsed: foundPill.modelUsed || null,
    modelProvider: foundPill.modelProvider || null,
    modelSource: foundPill.modelSource || null,
    orcaSessionId: foundPill.orcaSessionId || null,
    status: foundPill.status,
    command: String(foundPill.command || ''),
    output: fullOutput,
    isLiveLog,
    metaLogPath,
    digestContent,
    progressTail: String(foundPill.progressTail || ''),
    traceEvents,
    changedFiles: Array.isArray(foundPill.changedFiles) ? foundPill.changedFiles : [],
    logPath: foundPill.logPath || null,
    digestPath: foundPill.digestPath || null,
    outputFilePath: foundPill.outputFilePath || null,
    failoverNote: foundPill.failoverNote || null,
    error: foundPill.error || null
  }
}

/**
 * Worker-side full-text search across delegation outputs, trace events, commands,
 * and on-disk scratch logs (`logPath` / `outputFilePath`), keeping IPC payloads tiny
 * even when snapshot payloads are slimmed.
 */
export function searchStepLogsInThreads(threads, { query = '', threadId = null, scope = 'thread', limit = 30 } = {}) {
  const list = Array.isArray(threads) ? threads : []
  const qRaw = String(query || '').trim()
  if (!qRaw) return { ok: true, query: '', matches: [], scannedSteps: 0, truncated: false }
  const qLower = qRaw.toLowerCase()
  const maxMatches = Math.max(1, Math.min(80, Number(limit) || 30))
  const MAX_FILE_SCAN_BYTES = 512 * 1024
  const MAX_STEPS_SCANNED = 160
  const targetThreads =
    scope === 'all'
      ? list.slice(0, 20)
      : [(threadId ? list.find((t) => t.id === threadId) : null) || list[0]].filter(Boolean)

  const matches = []
  let scannedSteps = 0
  let truncated = false

  const makeSnippet = (text, idx) => {
    const start = Math.max(0, idx - 60)
    const end = Math.min(text.length, idx + qRaw.length + 120)
    const chunk = text.slice(start, end).replace(/\s+/g, ' ').trim()
    return `${start > 0 ? '…' : ''}${chunk}${end < text.length ? '…' : ''}`
  }

  const scanTextForMatch = (text, source) => {
    if (!text) return null
    const lower = text.toLowerCase()
    const hitIdx = lower.indexOf(qLower)
    if (hitIdx < 0) return null
    const before = text.slice(0, hitIdx)
    const lineNo = before.split('\n').length
    return { source, lineNo, snippet: makeSnippet(text, hitIdx) }
  }

  outer: for (const th of targetThreads) {
    const msgs = Array.isArray(th.messages) ? th.messages : []
    for (let mi = msgs.length - 1; mi >= 0; mi -= 1) {
      const m = msgs[mi]
      if (m?.role !== 'assistant' || !Array.isArray(m.delegations)) continue
      for (let di = m.delegations.length - 1; di >= 0; di -= 1) {
        const d = m.delegations[di]
        if (!d) continue
        scannedSteps += 1
        if (scannedSteps > MAX_STEPS_SCANNED) {
          truncated = true
          break outer
        }

        let hit = null
        // 1. Check metadata/title/error/command
        const metaHit =
          scanTextForMatch(String(d.error || ''), 'error') ||
          scanTextForMatch(String(d.title || ''), 'title') ||
          scanTextForMatch(String(d.command || ''), 'command')
        if (metaHit) hit = metaHit

        // 2. Check structured trace events
        if (!hit && Array.isArray(d.traceEvents)) {
          for (let ti = 0; ti < d.traceEvents.length; ti += 1) {
            const ev = d.traceEvents[ti]
            const evText = `${ev?.label || ''} ${ev?.detail || ''}`.trim()
            const h = scanTextForMatch(evText, 'trace')
            if (h) {
              hit = { ...h, lineNo: ti + 1 }
              break
            }
          }
        }

        // 3. Check in-memory output first, then on-disk logPath / outputFilePath
        if (!hit && d.output) {
          hit = scanTextForMatch(String(d.output), 'output')
        }
        if (!hit && d.logPath && fs.existsSync(d.logPath)) {
          try {
            const st = fs.statSync(d.logPath)
            let diskTxt = ''
            if (st.size <= MAX_FILE_SCAN_BYTES) {
              diskTxt = fs.readFileSync(d.logPath, 'utf8')
            } else {
              const fd = fs.openSync(d.logPath, 'r')
              try {
                const buf = Buffer.alloc(MAX_FILE_SCAN_BYTES)
                const bytesRead = fs.readSync(fd, buf, 0, MAX_FILE_SCAN_BYTES, st.size - MAX_FILE_SCAN_BYTES)
                diskTxt = buf.subarray(0, bytesRead).toString('utf8')
              } finally {
                fs.closeSync(fd)
              }
            }
            hit = scanTextForMatch(diskTxt, 'log')
          } catch {
            // ignore unreadable scratch file
          }
        }
        if (!hit && d.outputFilePath && fs.existsSync(d.outputFilePath)) {
          try {
            const st = fs.statSync(d.outputFilePath)
            if (st.size <= MAX_FILE_SCAN_BYTES) {
              hit = scanTextForMatch(fs.readFileSync(d.outputFilePath, 'utf8'), 'artifact')
            }
          } catch {
            // ignore
          }
        }

        if (hit) {
          matches.push({
            threadId: th.id,
            threadTitle: th.title || '新协作对话',
            msgId: m.id,
            pillKey: d.key,
            jobId: d.jobId || null,
            title: d.title || '后台任务',
            agentId: d.agentId || '',
            agentLabel: d.agentLabel || d.agentId || '',
            vendor: d.vendor || '',
            modelUsed: d.modelUsed || null,
            modelProvider: d.modelProvider || null,
            modelSource: d.modelSource || null,
            status: d.status || 'done',
            source: hit.source,
            lineNo: hit.lineNo,
            snippet: hit.snippet,
            startedAt: d.startedAt || m.createdAt || 0
          })
          if (matches.length >= maxMatches) {
            truncated = true
            break outer
          }
        }
      }
    }
  }

  return {
    ok: true,
    query: qRaw,
    scope,
    matches,
    scannedSteps,
    truncated
  }
}

export function listScratchArtifacts(scratchDir, { maxFiles = 20 } = {}) {
  if (!scratchDir || !fs.existsSync(scratchDir)) return []
  try {
    const entries = fs.readdirSync(scratchDir, { withFileTypes: true })
    const out = []
    for (const ent of entries) {
      if (!ent.isFile()) continue
      if (SCRATCH_INTERNAL_PATTERNS.some((re) => re.test(ent.name))) continue
      const full = path.join(scratchDir, ent.name)
      try {
        const st = fs.statSync(full)
        out.push({
          name: ent.name,
          path: full,
          bytes: st.size,
          mtimeMs: st.mtimeMs
        })
      } catch {
        // ignore vanished file
      }
    }
    out.sort((a, b) => b.mtimeMs - a.mtimeMs)
    return out.slice(0, maxFiles)
  } catch {
    return []
  }
}

function resolveSafeScratchTarget(scratchDir, name) {
  const cleanName = String(name || '').trim()
  if (!scratchDir || !cleanName) return { ok: false, error: '无效的文件或目录名' }
  if (
    cleanName === '.' ||
    cleanName === '..' ||
    cleanName.includes('/') ||
    cleanName.includes('\\') ||
    cleanName.includes('\0') ||
    /^\.sa-meta-/i.test(cleanName)
  ) {
    return { ok: false, error: '非法路径名称（仅允许访问当前工单 scratch 一级条目）' }
  }
  try {
    if (!fs.existsSync(scratchDir)) return { ok: false, error: '当前工单尚无 scratch 产物目录' }
    const baseReal = fs.realpathSync(scratchDir)
    const targetPath = path.resolve(baseReal, cleanName)
    if (!targetPath.startsWith(`${baseReal}${path.sep}`)) {
      return { ok: false, error: '路径越界，已拒绝访问' }
    }
    if (!fs.existsSync(targetPath)) return { ok: false, error: '目标文件或目录不存在' }
    const lst = fs.lstatSync(targetPath)
    if (lst.isSymbolicLink()) {
      const linkReal = fs.realpathSync(targetPath)
      if (!linkReal.startsWith(`${baseReal}${path.sep}`)) {
        return { ok: false, error: '符号链接指向 scratch 目录之外，已拒绝' }
      }
    }
    return { ok: true, baseReal, targetPath, name: cleanName, stat: lst }
  } catch (err) {
    return { ok: false, error: String(err?.message || err) }
  }
}

async function measureDirectoryBytes(dirPath) {
  try {
    const { stdout } = await execFileAsync('du', ['-sk', dirPath], { timeout: 2500, maxBuffer: 64 * 1024 })
    const kb = Number(String(stdout || '').trim().split(/\s+/)[0])
    if (Number.isFinite(kb) && kb >= 0) return kb * 1024
  } catch {
    // fallback to bounded JS walk
  }
  let total = 0
  let visited = 0
  const stack = [dirPath]
  while (stack.length > 0 && visited < 4000) {
    const cur = stack.pop()
    try {
      const ents = fs.readdirSync(cur, { withFileTypes: true })
      for (const e of ents) {
        visited += 1
        if (visited >= 4000) break
        const p = path.join(cur, e.name)
        try {
          if (e.isDirectory()) stack.push(p)
          else if (e.isFile()) total += fs.statSync(p).size
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }
  return total
}

function classifyScratchItem(name, isDir) {
  if (isDir) return 'dir'
  if (/\.log$/i.test(name)) return 'log'
  if (/\.(?:md|markdown|txt|patch|diff|json|ya?ml|csv|sql|py|ts|tsx|js|mjs|sh)$/i.test(name)) return 'doc'
  return 'file'
}

export async function inspectScratchDirectory(scratchDir, { maxItems = 80 } = {}) {
  if (!scratchDir || !fs.existsSync(scratchDir)) {
    return { ok: true, dir: scratchDir || '', totalBytes: 0, overBudget: false, items: [] }
  }
  try {
    const entries = fs.readdirSync(scratchDir, { withFileTypes: true })
    const rawItems = []
    for (const ent of entries) {
      if (/^(?:roster\.json|\.sa-meta-|\.)/i.test(ent.name)) continue
      const full = path.join(scratchDir, ent.name)
      try {
        const st = fs.lstatSync(full)
        if (st.isSymbolicLink()) continue
        const isDir = st.isDirectory()
        if (!isDir && !st.isFile()) continue
        rawItems.push({ name: ent.name, full, isDir, mtimeMs: st.mtimeMs, fileBytes: isDir ? 0 : st.size })
      } catch {
        // ignore vanished entries
      }
    }

    const items = await Promise.all(
      rawItems.map(async (it) => {
        const bytes = it.isDir ? await measureDirectoryBytes(it.full) : it.fileBytes
        return {
          name: it.name,
          kind: classifyScratchItem(it.name, it.isDir),
          isDir: it.isDir,
          bytes,
          mtimeMs: it.mtimeMs
        }
      })
    )

    items.sort((a, b) => {
      // Surface oversized directories (>10 MB) or newest docs clearly
      if (a.isDir !== b.isDir && (a.bytes >= 10 * 1024 * 1024 || b.bytes >= 10 * 1024 * 1024)) {
        return b.bytes - a.bytes
      }
      return b.mtimeMs - a.mtimeMs
    })

    const totalBytes = items.reduce((acc, x) => acc + Number(x.bytes || 0), 0)
    return {
      ok: true,
      dir: scratchDir,
      totalBytes,
      overBudget: totalBytes >= SCRATCH_BUDGET_WARN_BYTES,
      budgetWarnBytes: SCRATCH_BUDGET_WARN_BYTES,
      items: items.slice(0, maxItems)
    }
  } catch (err) {
    return { ok: false, dir: scratchDir, totalBytes: 0, overBudget: false, items: [], error: String(err?.message || err) }
  }
}

export function readScratchArtifact(scratchDir, name, { maxBytes = 120 * 1024 } = {}) {
  const resolved = resolveSafeScratchTarget(scratchDir, name)
  if (!resolved.ok) return { ok: false, error: resolved.error }
  if (resolved.stat.isDirectory()) {
    return { ok: false, error: '该条目是目录，无法按文本预览（可在列表查看空间占用或按需清理）' }
  }
  try {
    const totalBytes = resolved.stat.size
    const readLen = Math.min(totalBytes, Math.max(4096, Number(maxBytes) || 120 * 1024))
    const fd = fs.openSync(resolved.targetPath, 'r')
    let buf
    try {
      const rawBuf = Buffer.alloc(readLen)
      const bytesRead = fs.readSync(fd, rawBuf, 0, readLen, 0)
      buf = rawBuf.subarray(0, bytesRead)
    } finally {
      fs.closeSync(fd)
    }
    const probeLen = Math.min(buf.length, 4096)
    for (let i = 0; i < probeLen; i += 1) {
      if (buf[i] === 0) {
        return { ok: false, error: '该文件为二进制产物，不支持文本预览' }
      }
    }
    return {
      ok: true,
      name: resolved.name,
      path: resolved.targetPath,
      bytes: totalBytes,
      truncated: totalBytes > readLen,
      isMarkdown: /\.(?:md|markdown)$/i.test(resolved.name),
      content: buf.toString('utf8')
    }
  } catch (err) {
    return { ok: false, error: String(err?.message || err) }
  }
}

export async function deleteScratchArtifact(scratchDir, name) {
  const resolved = resolveSafeScratchTarget(scratchDir, name)
  if (!resolved.ok) return { ok: false, error: resolved.error }
  try {
    fs.rmSync(resolved.targetPath, { recursive: true, force: true })
    const next = await inspectScratchDirectory(scratchDir)
    return { ok: true, deleted: resolved.name, ...next }
  } catch (err) {
    return { ok: false, error: String(err?.message || err) }
  }
}

/**
 * Auto-distill large worker outputs (> 1500 chars) into a clean, compact markdown digest
 * inside `$SA_SCRATCH_DIR/digest-<turnTag>-<pillKey>.md` so downstream workers don't waste
 * time reading 50KB+ raw terminal logs or colliding across turns.
 */
export function writeStepDigest({
  scratchDir,
  turnId = '',
  pillKey = 'step',
  title = '',
  agentLabel = '',
  modelUsed = '',
  output = '',
  changedFiles = [],
  minOutputChars = 1500,
  maxDigestChars = 2400
} = {}) {
  const raw = String(output || '')
  if (!scratchDir || raw.length < minOutputChars) return null
  try {
    fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 })
    const safeKey = String(pillKey || 'step').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40)
    const shortTurn = String(turnId || '')
      .replace(/^m_[au]_/, '')
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(-10)
    const fileName = shortTurn ? `digest-${shortTurn}-${safeKey}.md` : `digest-${safeKey}.md`
    const digestPath = path.join(scratchDir, fileName)
    const cleanedLines = raw
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => {
        const t = l.trim()
        if (!t) return false
        if (t.startsWith('[sa-worker]') || t.startsWith('[sa-worker:')) return false
        // Never allow raw stream-json protocol frames (init / user prompt echo) to pollute step digests
        if (t.startsWith('{"type":')) return false
        if (/^执行命令:|^thinking\b|^Reading\b/i.test(t)) return false
        return true
      })

    const head = cleanedLines.slice(0, 18)
    const tail = cleanedLines.length > 36 ? cleanedLines.slice(-18) : cleanedLines.slice(18)
    const body =
      cleanedLines.length > 36
        ? [...head, '', `... (omitted ${cleanedLines.length - 36} middle lines; full output in step log) ...`, '', ...tail].join('\n')
        : cleanedLines.join('\n')

    const header = [
      `# Step Digest: ${title || safeKey}`,
      `- Worker: ${[agentLabel, modelUsed].filter(Boolean).join(' / ') || 'worker'}`,
      Array.isArray(changedFiles) && changedFiles.length > 0
        ? `- Changed files: ${changedFiles.slice(0, 12).map((f) => f.path || f).join(', ')}`
        : null,
      ''
    ]
      .filter((x) => x !== null)
      .join('\n')

    const content = `${header}${body.slice(0, maxDigestChars)}\n`
    fs.writeFileSync(digestPath, content, { encoding: 'utf8', mode: 0o600 })
    chmodPrivateBestEffort(digestPath)
    return digestPath
  } catch {
    return null
  }
}
