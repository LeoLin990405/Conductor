/**
 * aoci-adapter.mjs — Zero-Coupling Optional AOCI-CODE + CodeGraph Capability Adapter (Conductor v11.0).
 *
 * Clean-room MIT implementation (zero code copied from external repositories):
 * - Read-only detection of optional `aoci.txt` / `aoci.code.txt` and `.codegraph/` capabilities.
 * - Read-only parser for FRAS lines (`file[TAG]: F:... | R:... | A:... | S:...`).
 * - Generates compact worker brief instructions reminding workers to consult existing indexes first
 *   and NEVER modify `aoci.*.txt` inside parallel worktrees.
 */

import fs from 'node:fs'
import path from 'node:path'

const MAX_AOCI_READ_BYTES = 4 * 1024 * 1024

const TAG_IMPORTANCE_WEIGHT = Object.freeze({
  ENTRY: 100,
  CORE: 95,
  KERNEL: 95,
  ARCH: 90,
  MAIN: 90,
  ORCHESTRATOR: 85,
  API: 82,
  DOMAIN: 80,
  SERVICE: 76,
  ENGINE: 76,
  ROUTER: 74,
  STORE: 72,
  ADAPTER: 70,
  MODULE: 64,
  COMPONENT: 60,
  LIB: 58,
  CLI: 56,
  UTIL: 48,
  HELPER: 46,
  CONFIG: 44,
  TEST: 30,
  DOC: 25
})

function normalizeRelPath(p) {
  return String(p || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/\/+$/, '')
}

function safeIsFile(p) {
  try {
    return fs.existsSync(p) && fs.statSync(p).isFile()
  } catch {
    return false
  }
}

function safeIsDir(p) {
  try {
    return fs.existsSync(p) && fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

function readSmallTextFile(filePath, maxBytes = MAX_AOCI_READ_BYTES) {
  try {
    const st = fs.statSync(filePath)
    if (!st.isFile() || st.size === 0) return ''
    if (st.size <= maxBytes) {
      return fs.readFileSync(filePath, 'utf8')
    }
    const fd = fs.openSync(filePath, 'r')
    try {
      const buf = Buffer.alloc(maxBytes)
      const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0)
      return buf.subarray(0, bytesRead).toString('utf8')
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return ''
  }
}

function computeEntryImportance(tag, fields) {
  const upperTag = String(tag || '').trim().toUpperCase()
  const base = TAG_IMPORTANCE_WEIGHT[upperTag] ?? 50
  let richness = 0
  if (fields.F) richness += 4
  if (fields.R) richness += 3
  if (fields.A) richness += 3
  if (fields.S) richness += 2
  return base + richness
}

/**
 * Parse a single FRAS line: `file[TAG]: F:... | R:... | A:... | S:...`
 * Returns null if the line is blank, a comment, or does not match FRAS structure.
 */
function parseFrasLine(rawLine, lineIndex) {
  const line = String(rawLine || '').trim()
  if (!line || line.startsWith('#') || line.startsWith('//')) return null

  const headerMatch = line.match(/^([^:\[\]\s][^:\[\]]*?)(?:\s*\[([^\]]+)\])?\s*:\s*(.+)$/)
  if (!headerMatch) return null

  const file = normalizeRelPath(headerMatch[1])
  const tag = String(headerMatch[2] || '').trim().toUpperCase()
  const body = String(headerMatch[3] || '').trim()
  if (!file || !body) return null

  // Must carry either a bracketed TAG or at least one FRAS segment (`F:`/`R:`/`A:`/`S:`)
  const segments = body.split('|').map((s) => s.trim()).filter(Boolean)
  const fields = { F: '', R: '', A: '', S: '' }
  let frasHitCount = 0

  for (const seg of segments) {
    const m = seg.match(/^([FRAS])\s*:\s*(.*)$/i)
    if (m) {
      const k = m[1].toUpperCase()
      fields[k] = fields[k] ? `${fields[k]}; ${m[2].trim()}` : m[2].trim()
      frasHitCount += 1
    }
  }

  if (!tag && frasHitCount === 0) return null

  return {
    file,
    tag: tag || 'FILE',
    F: fields.F,
    R: fields.R,
    A: fields.A,
    S: fields.S,
    importance: computeEntryImportance(tag, fields),
    lineIndex,
    raw: line
  }
}

function parseAociCodeText(text) {
  const entries = []
  const lines = String(text || '').split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const parsed = parseFrasLine(lines[i], i + 1)
    if (parsed) entries.push(parsed)
  }
  return entries
}

function tokenizePath(p) {
  return normalizeRelPath(p)
    .toLowerCase()
    .split(/[/._-]+/)
    .filter((tok) => tok.length >= 2)
}

function scoreEntryAgainstTargets(entry, normTargets) {
  const ef = entry.file.toLowerCase()
  const efBase = path.posix.basename(ef)
  const efTokens = new Set(tokenizePath(ef))
  let best = 0

  for (const target of normTargets) {
    const tf = target.toLowerCase()
    if (!tf) continue
    let score = 0
    if (ef === tf) {
      score = 120
    } else if (ef.endsWith(`/${tf}`) || tf.endsWith(`/${ef}`)) {
      score = 95
    } else if (ef.startsWith(`${tf}/`) || tf.startsWith(`${ef}/`)) {
      const depth = tf.split('/').filter(Boolean).length
      score = 65 + Math.min(25, depth * 6)
    } else if (efBase === path.posix.basename(tf) && efBase.includes('.')) {
      score = 60
    } else {
      const tTokens = tokenizePath(tf)
      let overlap = 0
      for (const tok of tTokens) {
        if (efTokens.has(tok)) overlap += 1
      }
      if (overlap > 0) {
        score = Math.min(45, overlap * 12)
      }
    }
    if (score > best) best = score
  }

  return best
}

/**
 * Detect optional AOCI-CODE (`aoci.txt` / `aoci.code.txt`) and CodeGraph (`.codegraph/`)
 * capabilities in `repoPath` (read-only, fail-open).
 */
export function detectRepoIntelligenceCapabilities(repoPath) {
  const empty = {
    hasAoci: false,
    aociRootPath: null,
    aociCodePath: null,
    aociEntryCount: 0,
    hasCodeGraph: false,
    codeGraphDir: null,
    summaryLine: 'Repo intelligence: none detected (standard repository scan)'
  }

  if (!repoPath || typeof repoPath !== 'string') return empty
  const resolved = path.resolve(repoPath)
  if (!safeIsDir(resolved)) return empty

  const candidateRoot = path.join(resolved, 'aoci.txt')
  const candidateCode = path.join(resolved, 'aoci.code.txt')
  const candidateCodeGraph = path.join(resolved, '.codegraph')

  const aociRootPath = safeIsFile(candidateRoot) ? candidateRoot : null
  const aociCodePath = safeIsFile(candidateCode) ? candidateCode : null
  const hasAoci = Boolean(aociRootPath || aociCodePath)

  let aociEntryCount = 0
  if (aociCodePath) {
    aociEntryCount = parseAociCodeText(readSmallTextFile(aociCodePath)).length
  }

  const hasCodeGraph = safeIsDir(candidateCodeGraph)
  const codeGraphDir = hasCodeGraph ? candidateCodeGraph : null

  const parts = []
  if (hasAoci) {
    parts.push(
      aociCodePath
        ? `AOCI-CODE (${aociEntryCount} entries)`
        : 'AOCI-CODE (aoci.txt)'
    )
  }
  if (hasCodeGraph) {
    parts.push('CodeGraph (.codegraph/)')
  }

  const summaryLine =
    parts.length > 0
      ? `Repo intelligence: ${parts.join(' + ')}`
      : empty.summaryLine

  return {
    hasAoci,
    aociRootPath,
    aociCodePath,
    aociEntryCount,
    hasCodeGraph,
    codeGraphDir,
    summaryLine
  }
}

/**
 * Read-only lookup of FRAS entries from `aoci.code.txt`.
 * Returns top matching entries for `targetPaths`, or highest-importance entries when `targetPaths` is empty.
 */
export function lookupAociEntries(repoPath, targetPaths = [], { maxEntries = 12 } = {}) {
  if (!repoPath || typeof repoPath !== 'string') return []
  const resolved = path.resolve(repoPath)
  const aociCodePath = path.join(resolved, 'aoci.code.txt')
  if (!safeIsFile(aociCodePath)) return []

  const cap = Math.max(1, Math.min(100, Number.isFinite(Number(maxEntries)) ? Math.floor(Number(maxEntries)) : 12))
  const entries = parseAociCodeText(readSmallTextFile(aociCodePath))
  if (entries.length === 0) return []

  const normTargets = (Array.isArray(targetPaths) ? targetPaths : [targetPaths])
    .map(normalizeRelPath)
    .filter(Boolean)

  if (normTargets.length === 0) {
    return [...entries]
      .sort((a, b) => {
        if (b.importance !== a.importance) return b.importance - a.importance
        return a.lineIndex - b.lineIndex
      })
      .slice(0, cap)
  }

  const scored = []
  for (const entry of entries) {
    const matchScore = scoreEntryAgainstTargets(entry, normTargets)
    if (matchScore > 0) {
      scored.push({ ...entry, matchScore })
    }
  }

  scored.sort((a, b) => {
    if (b.matchScore !== a.matchScore) return b.matchScore - a.matchScore
    if (b.importance !== a.importance) return b.importance - a.importance
    return a.lineIndex - b.lineIndex
  })

  return scored.slice(0, cap)
}

/**
 * Format a compact markdown instruction block for workers describing detected AOCI-CODE / CodeGraph
 * capabilities and any matched FRAS entries.
 */
export function formatRepoCapabilitiesBrief(caps, matchedEntries = []) {
  if (!caps || (!caps.hasAoci && !caps.hasCodeGraph)) return ''

  const lines = ['### Repository Intelligence (Read-Only First)']
  if (caps.summaryLine) {
    lines.push(`- ${caps.summaryLine}`)
  }

  if (caps.hasAoci) {
    lines.push(
      '- **AOCI-CODE**: Read `aoci.txt` / `aoci.code.txt` first to locate modules and responsibilities before blind directory scans.'
    )
    lines.push(
      '- **Worktree Guard**: NEVER edit, regenerate, or commit `aoci.*.txt` inside parallel worktrees (indexes are refreshed centrally after merge).'
    )
  }

  if (caps.hasCodeGraph) {
    lines.push(
      '- **CodeGraph**: Prefer `codegraph explore "<symbol or question>"` (`.codegraph/` present) to trace call paths and definitions before broad grep.'
    )
  }

  const list = Array.isArray(matchedEntries) ? matchedEntries.filter(Boolean).slice(0, 12) : []
  if (list.length > 0) {
    lines.push('')
    lines.push('#### Relevant AOCI FRAS Entries')
    for (const entry of list) {
      if (typeof entry === 'string') {
        lines.push(`- \`${entry.trim()}\``)
      } else if (entry.raw) {
        lines.push(`- \`${entry.raw}\``)
      } else if (entry.file) {
        const segs = [
          entry.F ? `F:${entry.F}` : '',
          entry.R ? `R:${entry.R}` : '',
          entry.A ? `A:${entry.A}` : '',
          entry.S ? `S:${entry.S}` : ''
        ].filter(Boolean)
        lines.push(`- \`${entry.file}[${entry.tag || 'FILE'}]: ${segs.join(' | ')}\``)
      }
    }
  }

  return lines.join('\n')
}
