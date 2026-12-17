import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const execFileAsync = promisify(execFile)

export const ORCA_BIN = '/opt/homebrew/bin/orca'
export const MEMFW_LINK = path.join(os.homedir(), '.local', 'bin', 'memfw')
export const MEMFW_SHARE_DIR = path.join(os.homedir(), '.local', 'share', 'memfw')
export const DEFAULT_VAULT_ROOT = path.join(MEMFW_SHARE_DIR, 'fleet-vault')

export function expandHomePath(p) {
  const s = String(p || '').trim()
  if (!s) return DEFAULT_VAULT_ROOT
  if (s === '~') return os.homedir()
  if (s.startsWith('~/')) return path.join(os.homedir(), s.slice(2))
  return s
}

/**
 * Dynamically resolve the active memfw CLI and its matching venv Python on each call,
 * so upgrades (e.g. 0.8.2 -> 0.8.3) that repoint ~/.local/bin/memfw or add venv-083
 * take effect in Orca automatically without reinstalling the plugin.
 */
export function resolveMemfwBinaries() {
  // 1. Canonical user symlink (~/.local/bin/memfw -> .../venv-XXX/bin/memfw)
  try {
    const realBin = fs.realpathSync(MEMFW_LINK)
    const py = path.join(path.dirname(realBin), 'python')
    if (fs.existsSync(realBin) && fs.existsSync(py)) {
      return { memfwBin: realBin, memfwPython: py, source: 'symlink' }
    }
  } catch {
    // fallback to scanning venv-* directories
  }

  // 2. Fallback: newest venv-* under ~/.local/share/memfw
  try {
    const venvs = fs
      .readdirSync(MEMFW_SHARE_DIR)
      .filter((name) => /^venv-\d+/.test(name))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    for (const v of venvs) {
      const bin = path.join(MEMFW_SHARE_DIR, v, 'bin', 'memfw')
      const py = path.join(MEMFW_SHARE_DIR, v, 'bin', 'python')
      if (fs.existsSync(bin) && fs.existsSync(py)) {
        return { memfwBin: bin, memfwPython: py, source: v }
      }
    }
  } catch {
    // ignore
  }

  const fallbackPython =
    ['/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3'].find((p) => fs.existsSync(p)) || 'python3'
  return {
    memfwBin: MEMFW_LINK,
    memfwPython: fallbackPython,
    source: 'fallback'
  }
}

/**
 * Batch-redact an array of strings through memfw.history.redact.redact().
 * Fail-closed: if the redactor errors or times out, returns masked placeholders rather than raw text.
 */
export async function redactTextsViaMemfw(texts) {
  if (!Array.isArray(texts) || texts.length === 0) return []
  const script = [
    'import json, sys',
    'from memfw.history.redact import redact',
    'items = json.loads(sys.stdin.read())',
    'out = [redact(str(x)) if isinstance(x, str) else "" for x in items]',
    'sys.stdout.write(json.dumps(out, ensure_ascii=False))'
  ].join('\n')

  const { memfwPython } = resolveMemfwBinaries()
  return new Promise((resolve) => {
    const child = spawn(memfwPython, ['-c', script], {
      stdio: ['pipe', 'pipe', 'pipe']
    })
    let out = ''
    let settled = false
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        child.kill('SIGKILL')
        resolve(texts.map(() => '[REDACTED: redactor timeout]'))
      }
    }, 8000)

    child.stdout.on('data', (d) => { out += d.toString('utf8') })
    child.on('error', () => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        resolve(texts.map(() => '[REDACTED: redactor unavailable]'))
      }
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code === 0) {
        try {
          const parsed = JSON.parse(out)
          if (Array.isArray(parsed) && parsed.length === texts.length) {
            return resolve(parsed)
          }
        } catch {
          // fall through to fail-closed
        }
      }
      resolve(texts.map(() => '[REDACTED: redactor failed]'))
    })
    child.stdin.end(JSON.stringify(texts))
  })
}

async function runJsonCommand(bin, args, timeout = 12_000) {
  try {
    const { stdout } = await execFileAsync(bin, args, {
      timeout,
      maxBuffer: 4 * 1024 * 1024
    })
    const trimmed = stdout.trim()
    if (!trimmed) return { ok: true, data: null }
    try {
      return { ok: true, data: JSON.parse(trimmed) }
    } catch {
      const i = trimmed.indexOf('{')
      const j = trimmed.lastIndexOf('}')
      if (i !== -1 && j > i) {
        return { ok: true, data: JSON.parse(trimmed.slice(i, j + 1)) }
      }
      return { ok: true, text: trimmed, data: null }
    }
  } catch (err) {
    return {
      ok: false,
      error: String(err?.stderr || err?.message || err).slice(0, 240),
      data: null
    }
  }
}

export async function fetchPrivacyAudit(vaultRoot = DEFAULT_VAULT_ROOT, { runner = runJsonCommand } = {}) {
  const { memfwBin } = resolveMemfwBinaries()
  const res = await runner(memfwBin, ['privacy', 'audit', '-r', vaultRoot, '--json'], 6000)
  if (!res.ok) {
    if (/no such command|unknown command|unrecognized/i.test(String(res.error || ''))) {
      return { supported: false, affectedCount: 0, entries: null }
    }
    return { supported: true, affectedCount: null, entries: null, error: res.error || 'privacy audit failed' }
  }
  const entries = res.data?.entries && typeof res.data.entries === 'object' ? res.data.entries : {}
  const counts = Object.values(entries).map((v) => Number(v) || 0)
  return {
    supported: true,
    affectedCount: counts.length > 0 ? Math.max(...counts) : 0,
    entries
  }
}

export async function fetchOverview(vaultRoot = DEFAULT_VAULT_ROOT) {
  const { memfwBin } = resolveMemfwBinaries()
  const [orcaIdx, memStatus, convStatus, verOut, privacyAudit] = await Promise.all([
    runJsonCommand(ORCA_BIN, ['search', '--index-status', '--json'], 8000),
    runJsonCommand(memfwBin, ['status', '-r', vaultRoot, '--json'], 8000),
    runJsonCommand(memfwBin, ['conversations', 'status', '-r', vaultRoot], 8000),
    execFileAsync(memfwBin, ['--version'], { timeout: 4000 })
      .then((r) => (r.stdout || r.stderr || '').trim())
      .catch(() => ''),
    fetchPrivacyAudit(vaultRoot).catch(() => ({ supported: false, affectedCount: 0, entries: null }))
  ])

  const pendingCounts = { total: 0, remember: 0, nightly: 0, imports: 0 }
  for (const bucket of ['remember', 'nightly', 'imports']) {
    try {
      const dir = path.join(vaultRoot, '_candidates', bucket)
      const count = fs.readdirSync(dir).filter((f) => f.endsWith('.md')).length
      pendingCounts[bucket] = count
      pendingCounts.total += count
    } catch {
      // bucket may not exist
    }
  }

  const candidates = []
  const rememberDir = path.join(vaultRoot, '_candidates', 'remember')
  try {
    const files = fs
      .readdirSync(rememberDir)
      .filter((f) => f.endsWith('.md'))
      .map((f) => {
        const full = path.join(rememberDir, f)
        const st = fs.statSync(full)
        return { name: f, full, mtimeMs: st.mtimeMs }
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 15)

    const rawTitles = []
    for (const file of files) {
      let title = file.name.replace(/\.md$/, '')
      try {
        const head = fs.readFileSync(file.full, 'utf8').slice(0, 600)
        const m = head.match(/^title:\s*["']?(.+?)["']?\s*$/m) || head.match(/^#\s+(.+)$/m)
        if (m && m[1]) title = m[1].trim()
      } catch {
        // ignore
      }
      rawTitles.push(title)
    }
    const safeTitles = await redactTextsViaMemfw(rawTitles)
    files.forEach((f, idx) => {
      candidates.push({
        file: f.name,
        title: safeTitles[idx] || f.name,
        updatedAt: new Date(f.mtimeMs).toISOString()
      })
    })
  } catch {
    // ignore
  }

  return {
    ts: Date.now(),
    vaultRoot,
    memfwVersion: verOut || null,
    memfwBin,
    privacyAudit: privacyAudit || null,
    orcaIndex: orcaIdx.ok ? orcaIdx.data?.result || null : null,
    memfwStatus: memStatus.ok ? memStatus.data : null,
    convStatus: convStatus.ok ? convStatus.data : null,
    pendingCounts,
    pendingCandidates: candidates
  }
}

export async function runDualSearch({
  query,
  agent = '',
  scope = 'all',
  vaultRoot = DEFAULT_VAULT_ROOT,
  redactOrcaHits = true
}) {
  const q = String(query || '').trim()
  if (!q) {
    return { query: '', orcaHits: [], memoryHits: [], convHits: [], elapsedMs: 0 }
  }
  const started = Date.now()
  const runOrca = scope === 'all' || scope === 'orca'
  const runMemfw = scope === 'all' || scope === 'memfw'

  const orcaArgs = ['search', q, '--fresh', '--limit', '12', '--json']
  if (agent) orcaArgs.push('--agent', agent)

  const { memfwBin } = resolveMemfwBinaries()
  const [orcaRes, recallRes, convRes] = await Promise.all([
    runOrca ? runJsonCommand(ORCA_BIN, orcaArgs, 12_000) : Promise.resolve({ ok: false, data: null }),
    runMemfw ? runJsonCommand(memfwBin, ['recall', q, '-r', vaultRoot, '-n', '10', '--json'], 10_000) : Promise.resolve({ ok: false, data: null }),
    runMemfw ? runJsonCommand(memfwBin, ['conversations', 'search', q, '-r', vaultRoot, '--limit', '8'], 20_000) : Promise.resolve({ ok: false, data: null })
  ])

  const rawOrcaHits = orcaRes.ok ? (orcaRes.data?.result?.hits || []) : []
  let orcaHits = []
  if (rawOrcaHits.length > 0) {
    const textsToRedact = []
    for (const h of rawOrcaHits) {
      const ev = h.evidence || {}
      const rawSnippet =
        ev.snippet || ev.text || ev.excerpt || (Array.isArray(ev.matches) ? ev.matches.map((m) => m.snippet || m.text || '').join(' … ') : '') || ''
      textsToRedact.push(String(h.title || ''), String(rawSnippet))
    }
    const scrubbed = redactOrcaHits ? await redactTextsViaMemfw(textsToRedact) : textsToRedact

    orcaHits = rawOrcaHits.map((h, idx) => ({
      agent: h.agent || 'unknown',
      sessionId: h.sessionId || '',
      title: scrubbed[idx * 2] || '(无标题会话)',
      snippet: (scrubbed[idx * 2 + 1] || '').replace(/\[\[\[|\]\]\]/g, ''),
      updatedAt: h.updatedAt || '',
      messageCount: h.messageCount || 0,
      score: typeof h.score === 'number' ? Number(h.score.toFixed(2)) : null,
      resumeCommand: h.resumeCommand || '',
      redacted: redactOrcaHits
    }))
  }

  const rawRecall = recallRes.ok ? (recallRes.data?.results || []) : []
  const memoryHits = rawRecall.map((r) => ({
    id: r.id || r.memory_id || '',
    title: r.title || r.id || '未命名记忆',
    snippet: r.snippet || r.content || r.summary || '',
    layer: r.layer || r.tier || 'memory',
    tier: r.tier || '',
    source: r.source || 'fleet-memory',
    why: r.why || '',
    updatedAt: r.updated_at || r.recorded_at || '',
    tags: Array.isArray(r.tags) ? r.tags : [],
    score: typeof r.score === 'number' ? Number(r.score.toFixed(3)) : null
  }))

  const rawConv = convRes.ok
    ? (Array.isArray(convRes.data) ? convRes.data : convRes.data?.results || convRes.data?.hits || convRes.data?.turns || [])
    : []
  const convHits = rawConv.slice(0, 8).map((c) => {
    const sid = c.session_id || c.sessionId || ''
    const app = c.app || c.source || 'agent'
    const role = c.role ? ` · ${c.role}` : ''
    return {
      sessionId: sid,
      app,
      title: c.title || c.session_title || `${app}${role} · ${sid.slice(0, 8) || 'session'}`,
      snippet: c.snippet || c.text || c.content || '',
      updatedAt: c.ts || c.updated_at || c.timestamp || ''
    }
  })

  return {
    query: q,
    orcaHits,
    memoryHits,
    convHits,
    elapsedMs: Date.now() - started,
    orcaError: runOrca && !orcaRes.ok ? orcaRes.error : null,
    memfwError: runMemfw && !recallRes.ok ? recallRes.error : null
  }
}

export async function listRecentSessions(vaultRoot = DEFAULT_VAULT_ROOT, limit = 20) {
  const { memfwBin } = resolveMemfwBinaries()
  const res = await runJsonCommand(
    memfwBin,
    ['conversations', 'list', '-r', vaultRoot, '--limit', String(limit)],
    10_000
  )
  if (!res.ok) return { ok: false, sessions: [], error: res.error }
  const raw = Array.isArray(res.data) ? res.data : res.data?.sessions || res.data?.items || []
  const sessions = raw.map((s) => {
    const sid = s.session_id || s.id || ''
    const app = s.app || s.source || 'unknown'
    const proj = s.project && s.project !== 'outside-of-project' ? s.project : ''
    const fallbackTitle = proj ? `${proj} · ${sid.slice(0, 8)}` : `${app} · ${sid.slice(0, 8)}`
    return {
      sessionId: sid,
      app,
      title: s.title || s.summary || fallbackTitle,
      updatedAt: s.updated_at || s.last_turn_at || '',
      turnCount: s.turn_count ?? s.turns ?? null,
      project: proj
    }
  })
  return { ok: true, sessions, error: null }
}

export async function buildHandoffPack(sessionId, vaultRoot = DEFAULT_VAULT_ROOT) {
  const sid = String(sessionId || '').trim()
  if (!sid) return { ok: false, text: '', error: 'sessionId required' }
  const { memfwBin } = resolveMemfwBinaries()
  try {
    const { stdout } = await execFileAsync(
      memfwBin,
      ['conversations', 'handoff', sid, '-r', vaultRoot],
      { timeout: 12_000, maxBuffer: 2 * 1024 * 1024 }
    )
    return { ok: true, sessionId: sid, text: stdout.trim(), error: null }
  } catch (err) {
    return { ok: false, sessionId: sid, text: '', error: String(err?.stderr || err?.message || err).slice(0, 200) }
  }
}

/**
 * Safely read and mandatorily redact a single staged candidate file from _candidates/remember.
 * Strictly allows a single basename ending in .md (no directory traversal).
 */
export async function readCandidatePreview(fileName, vaultRoot = DEFAULT_VAULT_ROOT) {
  const name = String(fileName || '').trim()
  if (!name || !name.endsWith('.md') || name.includes('/') || name.includes('\\') || name.includes('..')) {
    return { ok: false, file: name, text: '', error: 'invalid candidate filename' }
  }
  const baseDir = path.resolve(vaultRoot, '_candidates', 'remember')
  const fullPath = path.resolve(baseDir, name)
  if (!fullPath.startsWith(baseDir + path.sep)) {
    return { ok: false, file: name, text: '', error: 'path outside remember candidates dir' }
  }
  try {
    const raw = fs.readFileSync(fullPath, 'utf8').slice(0, 6000)
    const [redacted] = await redactTextsViaMemfw([raw])
    return { ok: true, file: name, text: redacted || '', error: null }
  } catch (err) {
    return { ok: false, file: name, text: '', error: String(err?.message || err).slice(0, 160) }
  }
}
