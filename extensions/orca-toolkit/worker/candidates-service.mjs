/**
 * @deprecated Superseded by HomeLab OS v3.0.0 MCP (`local.conductor` v18–v19) memory/knowledge workflows.
 * Retained temporarily for compatibility; scheduled for retirement once toolkit consolidation completes.
 */

import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { redactTextsViaMemfw } from './memory-service.mjs'

const execFileAsync = promisify(execFile)

export function resolveReviewHost({ configPath } = {}) {
  const envHost = String(process.env.MEMFW_REVIEW_HOST || '').trim()
  if (envHost) return envHost
  const targetPath = configPath
    ? path.resolve(String(configPath))
    : process.env.CONDUCTOR_FLEET_CONFIG
      ? path.resolve(String(process.env.CONDUCTOR_FLEET_CONFIG))
      : path.join(os.homedir(), '.conductor', 'fleet.json')
  try {
    if (fs.existsSync(targetPath)) {
      const parsed = JSON.parse(fs.readFileSync(targetPath, 'utf8'))
      const h = String(parsed?.reviewHost || '').trim()
      if (h) return h
    }
  } catch {
    // ignore
  }
  return ''
}

export const DEFAULT_CANDIDATES_HOST = resolveReviewHost()
export const DEFAULT_CANDIDATES_CLI = process.env.MEMFW_CANDIDATES_CLI || '/vol1/fleet-memory/bin/fleet-candidates'
export const DEFAULT_FLEET_SYNC_SCRIPT = path.join(os.homedir(), '.local', 'share', 'memfw', 'bin', 'fleet-vault-sync.sh')

/**
 * POSIX single-quote shell escaping (safe against all shell metacharacters, $, `, \, quotes).
 */
export function shellQuote(str) {
  return `'${String(str).replace(/'/g, `'\\''`)}'`
}

/**
 * Validate a candidate ID before passing to remote CLI.
 */
export function validateCandidateId(id) {
  const clean = String(id || '').trim()
  if (!clean || clean.length > 320) return null
  if (clean.includes('/') || clean.includes('\\') || clean.includes('..') || /[\x00-\x1f\x7f]/.test(clean)) {
    return null
  }
  return clean
}

async function defaultSshRunner(host, remoteCmd, { timeoutMs = 15_000 } = {}) {
  const { stdout, stderr } = await execFileAsync(
    'ssh',
    ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=6', host, remoteCmd],
    {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024
    }
  )
  return { stdout: String(stdout || ''), stderr: String(stderr || '') }
}

function defaultTriggerSync(syncScript = DEFAULT_FLEET_SYNC_SCRIPT) {
  try {
    if (!syncScript || !fs.existsSync(syncScript)) return false
    const child = spawn(syncScript, [], {
      detached: true,
      stdio: 'ignore'
    })
    child.unref?.()
    return true
  } catch {
    return false
  }
}

function parseJsonStrict(raw, label) {
  const text = String(raw || '').trim()
  if (!text) throw new Error(`${label} 返回空输出`)
  try {
    return JSON.parse(text)
  } catch {
    const start = text.indexOf('{')
    const end = text.lastIndexOf('}')
    if (start >= 0 && end > start) {
      return JSON.parse(text.slice(start, end + 1))
    }
    throw new Error(`${label} 输出不是有效 JSON`)
  }
}

function extractStructuredRemoteError(err) {
  const stdoutText = String(err?.stdout || '').trim()
  if (stdoutText) {
    try {
      const parsed = parseJsonStrict(stdoutText, 'remote-error')
      if (parsed && typeof parsed === 'object') {
        const errCode = String(parsed.error || parsed.status || '').trim()
        const tombstoned = errCode.toLowerCase() === 'tombstoned' || Boolean(parsed.tombstoned)
        if (errCode) return { message: errCode, tombstoned, parsed }
      }
    } catch {
      // fall back to raw stderr/stdout/message
    }
  }
  const raw = String(err?.stderr || stdoutText || err?.message || err).trim()
  return { message: raw, tombstoned: /\btombstoned\b/i.test(raw), parsed: null }
}

function resolveUniqueCandidateSelector(item) {
  const validFile = validateCandidateId(item?.file)
  if (validFile) return validFile
  return String(item?.id || '').trim()
}

/**
 * List pending candidates and stats directly from the configured authoritative fleet-memory vault.
 */
export async function listHa500Candidates({
  host = null,
  cliPath = DEFAULT_CANDIDATES_CLI,
  limit = 100,
  sshRunner = defaultSshRunner
} = {}) {
  const targetHost = String(host || resolveReviewHost() || '').trim()
  if (!targetHost) {
    return {
      ok: false,
      authority: null,
      error: '未配置远端审阅主机（请在 ~/.conductor/fleet.json 设置 reviewHost 或环境变量 MEMFW_REVIEW_HOST）',
      items: [],
      stats: null,
      fetchedAt: Date.now()
    }
  }
  const safeLimit = Math.max(1, Math.min(300, Math.round(Number(limit) || 100)))
  const listCmd = `${shellQuote(cliPath)} list --limit ${safeLimit} --json`
  const statsCmd = `${shellQuote(cliPath)} stats --json`

  try {
    const [listOut, statsOut] = await Promise.all([
      sshRunner(targetHost, listCmd, { timeoutMs: 15_000 }),
      sshRunner(targetHost, statsCmd, { timeoutMs: 12_000 })
    ])
    const listData = parseJsonStrict(listOut.stdout, 'fleet-candidates list')
    const statsData = parseJsonStrict(statsOut.stdout, 'fleet-candidates stats')
    const items = Array.isArray(listData?.items) ? listData.items : []
    return {
      ok: true,
      authority: targetHost,
      count: Number(listData?.count ?? items.length),
      items: items.map((item) => {
        const uniqueId = resolveUniqueCandidateSelector(item)
        return {
          id: uniqueId,
          shortId: String(item.id || uniqueId),
          file: String(item.file || ''),
          source: String(item.source || 'remember'),
          title: String(item.title || item.id || '(无标题)'),
          type: String(item.type || ''),
          description: String(item.description || ''),
          created: String(item.created || ''),
          bytes: Number(item.bytes || 0),
          tombstoned: Boolean(item.tombstoned)
        }
      }),
      stats: {
        pendingRemember: Number(statsData?.pending_remember ?? 0),
        pendingImports: statsData?.pending_imports && typeof statsData.pending_imports === 'object'
          ? statsData.pending_imports
          : {},
        pendingTotal: Number(statsData?.pending_total ?? listData?.count ?? items.length),
        approved: Number(statsData?.approved ?? 0),
        rejected: Number(statsData?.rejected ?? 0)
      },
      fetchedAt: Date.now()
    }
  } catch (err) {
    return {
      ok: false,
      authority: targetHost,
      error: `连接远端权威候选库失败：${String(err?.message || err).slice(0, 220)}`,
      items: [],
      stats: null,
      fetchedAt: Date.now()
    }
  }
}

/**
 * Fetch and redact one candidate's full Markdown body from the configured authoritative vault.
 */
export async function showHa500Candidate(
  candidateId,
  {
    host = null,
    cliPath = DEFAULT_CANDIDATES_CLI,
    sshRunner = defaultSshRunner,
    redactor = redactTextsViaMemfw
  } = {}
) {
  const targetHost = String(host || resolveReviewHost() || '').trim()
  if (!targetHost) {
    return { ok: false, error: '未配置远端审阅主机（请在 ~/.conductor/fleet.json 设置 reviewHost）' }
  }
  const validId = validateCandidateId(candidateId)
  if (!validId) {
    return { ok: false, error: '无效的候选 ID' }
  }
  const showCmd = `${shellQuote(cliPath)} show ${shellQuote(validId)} --json`
  try {
    const out = await sshRunner(targetHost, showCmd, { timeoutMs: 15_000 })
    const data = parseJsonStrict(out.stdout, 'fleet-candidates show')
    if (data?.ok === false) {
      return {
        ok: false,
        id: validId,
        error: `读取候选详情失败：${String(data?.error || '未知错误').slice(0, 220)}`
      }
    }
    const rawBody = String(data?.body || '').trim()
    const [redactedBody] = rawBody ? await redactor([rawBody]) : ['']
    return {
      ok: true,
      id: validId,
      source: String(data?.source || ''),
      title: String(data?.title || validId),
      file: String(data?.file || ''),
      outer: data?.outer && typeof data.outer === 'object' ? data.outer : {},
      tombstoned: Boolean(data?.tombstoned || data?.outer?.tombstoned),
      body: redactedBody,
      bytes: Number(data?.bytes || rawBody.length)
    }
  } catch (err) {
    const info = extractStructuredRemoteError(err)
    return {
      ok: false,
      id: validId,
      error: `读取候选详情失败：${info.message.slice(0, 220)}`
    }
  }
}

/**
 * Apply an explicit human decision ('approve' | 'reject') on the configured authoritative vault,
 * then trigger non-blocking fleet-vault-sync.sh so the local mirror stays consistent.
 */
export async function decideHa500Candidate(
  candidateId,
  decision,
  {
    reason = '',
    overrideTombstone = false,
    host = null,
    cliPath = DEFAULT_CANDIDATES_CLI,
    sshRunner = defaultSshRunner,
    syncTrigger = defaultTriggerSync
  } = {}
) {
  const targetHost = String(host || resolveReviewHost() || '').trim()
  if (!targetHost) {
    return { ok: false, error: '未配置远端审阅主机（请在 ~/.conductor/fleet.json 设置 reviewHost）' }
  }
  const validId = validateCandidateId(candidateId)
  if (!validId) {
    return { ok: false, error: '无效的候选 ID' }
  }
  const cleanDecision = decision === 'approve' ? 'approve' : decision === 'reject' ? 'reject' : null
  if (!cleanDecision) {
    return { ok: false, error: 'decision 必须为 approve 或 reject' }
  }
  const cleanReason = String(reason || '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 240)
  const parts = [shellQuote(cliPath), 'decide', shellQuote(validId), cleanDecision]
  if (cleanReason) {
    parts.push('--reason', shellQuote(cleanReason))
  }
  if (overrideTombstone && cleanDecision === 'approve') {
    parts.push('--override-tombstone')
  }
  parts.push('--json')
  const decideCmd = parts.join(' ')

  try {
    const out = await sshRunner(targetHost, decideCmd, { timeoutMs: 20_000 })
    const result = parseJsonStrict(out.stdout, 'fleet-candidates decide')
    const errCode = String(result?.error || result?.status || '').toLowerCase()
    const tombstoned = errCode === 'tombstoned' || Boolean(result?.tombstoned)
    if (tombstoned && result?.ok === false) {
      return {
        ok: false,
        id: validId,
        decision: cleanDecision,
        tombstoned: true,
        errorCode: 'tombstoned',
        error: '该候选正文命中已删除记忆的墓碑保护（memfw 0.8.3 阻止自动复写）；如确认需要恢复，请使用「覆盖墓碑并批准」',
        result
      }
    }
    const syncTriggered = Boolean(syncTrigger?.())
    return {
      ok: result?.ok !== false,
      id: validId,
      decision: cleanDecision,
      reason: cleanReason,
      overrideTombstone: Boolean(overrideTombstone),
      result,
      syncTriggered
    }
  } catch (err) {
    const info = extractStructuredRemoteError(err)
    return {
      ok: false,
      id: validId,
      decision: cleanDecision,
      tombstoned: info.tombstoned,
      errorCode: info.tombstoned ? 'tombstoned' : null,
      error: info.tombstoned
        ? '该候选正文命中已删除记忆的墓碑保护（memfw 0.8.3）；如确认恢复请使用「覆盖墓碑并批准」'
        : `写入远端审阅决定失败：${info.message.slice(0, 240)}`
    }
  }
}

/**
 * Apply an explicit human decision ('approve' | 'reject') to a batch of candidates on the
 * authoritative vault with bounded SSH concurrency and a single trailing sync trigger.
 */
export async function decideHa500CandidatesBatch(
  candidateIds = [],
  decision,
  {
    reason = '',
    overrideTombstone = false,
    concurrency = 3,
    host = null,
    cliPath = DEFAULT_CANDIDATES_CLI,
    sshRunner = defaultSshRunner,
    syncTrigger = defaultTriggerSync
  } = {}
) {
  const targetHost = String(host || resolveReviewHost() || '').trim()
  if (!targetHost) {
    return {
      ok: false,
      error: '未配置远端审阅主机（请在 ~/.conductor/fleet.json 设置 reviewHost）',
      total: 0,
      succeeded: 0,
      failed: 0,
      tombstonedCount: 0,
      results: [],
      syncTriggered: false
    }
  }
  const cleanDecision = decision === 'approve' ? 'approve' : decision === 'reject' ? 'reject' : null
  if (!cleanDecision) {
    return {
      ok: false,
      error: 'decision 必须为 approve 或 reject',
      total: 0,
      succeeded: 0,
      failed: 0,
      tombstonedCount: 0,
      results: [],
      syncTriggered: false
    }
  }

  const rawList = Array.isArray(candidateIds) ? candidateIds : []
  const validIds = []
  const invalidIds = []
  const seen = new Set()
  for (const rawId of rawList) {
    const valid = validateCandidateId(rawId)
    if (!valid) {
      invalidIds.push(String(rawId ?? ''))
      continue
    }
    if (seen.has(valid)) continue
    seen.add(valid)
    validIds.push(valid)
    if (validIds.length >= 100) break
  }

  if (validIds.length === 0) {
    return {
      ok: false,
      decision: cleanDecision,
      error: invalidIds.length > 0 ? '全部候选 ID 校验失败' : '请至少选择 1 条待审候选',
      total: 0,
      succeeded: 0,
      failed: invalidIds.length,
      tombstonedCount: 0,
      invalidIds,
      results: [],
      syncTriggered: false
    }
  }

  const workerCount = Math.max(1, Math.min(5, Math.round(Number(concurrency) || 3)))
  const results = new Array(validIds.length)
  let cursor = 0
  const runNext = async () => {
    while (cursor < validIds.length) {
      const idx = cursor
      cursor += 1
      const id = validIds[idx]
      results[idx] = await decideHa500Candidate(id, cleanDecision, {
        reason,
        overrideTombstone,
        host: targetHost,
        cliPath,
        sshRunner,
        syncTrigger: () => false
      })
    }
  }
  await Promise.all(Array.from({ length: Math.min(workerCount, validIds.length) }, () => runNext()))

  let succeeded = 0
  let failed = invalidIds.length
  let tombstonedCount = 0
  for (const r of results) {
    if (r?.ok) succeeded += 1
    else {
      failed += 1
      if (r?.tombstoned) tombstonedCount += 1
    }
  }

  const syncTriggered = succeeded > 0 ? Boolean(syncTrigger?.()) : false
  return {
    ok: succeeded > 0,
    partial: succeeded > 0 && failed > 0,
    decision: cleanDecision,
    total: validIds.length,
    succeeded,
    failed,
    tombstonedCount,
    invalidIds,
    results,
    syncTriggered,
    ...(succeeded === 0 ? { error: results[0]?.error || '批量审阅提交失败' } : {})
  }
}
