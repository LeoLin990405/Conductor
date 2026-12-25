/**
 * orchestrator/advisor-consultation.mjs — Mid-Run Advisor Consultation, Secret Redaction &
 * Payload Sanitization (extracted from `interrupt-advisor.mjs` in Conductor v14.0).
 *
 * Design invariants:
 * - Zero runtime npm dependencies; pure Node.js 20+ ESM.
 * - Cross-domain imports exclusively through `../knowledge/index.mjs` barrel.
 * - Zero intra-domain circular imports: `interrupt-advisor.mjs` imports and re-exports
 *   public symbols from this module and registers its `createInterruptRecord` callback.
 */

import os from 'node:os'
import path from 'node:path'

import { compileBlackboardBrief, readSessionBlackboard } from '../knowledge/index.mjs'

export const DEFAULT_INTERRUPT_TTL_MS = 24 * 3600 * 1000
export const DEFAULT_ADVISOR_CONFIDENCE_THRESHOLD = 0.72

const SAFE_THREAD_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/

const DESTRUCTIVE_OR_ARCH_PATTERNS = [
  /\b(drop\s+table|truncate\s+table|delete\s+(?:all|prod|production|database|bucket|cluster)|rm\s+-rf|force[\s-]*push|git\s+reset\s+--hard|wipe|purge\s+data|destroy\s+(?:infra|cluster|db|data)|overwrite\s+production)\b/i,
  /\b(breaking\s+change|public\s+api\s+(?:break|removal|change)|deprecate\s+and\s+remove|schema\s+migration|irreversible)\b/i,
  /\b(product\s+(?:direction|preference|decision|choice)|architectural?\s+(?:choice|decision|trade[- ]?off|direction)|ux\s+preference|design\s+preference|pricing|billing|payment|license\s+change)\b/i,
  /\bshould\s+we\s+(?:switch|migrate|replace|drop|remove|rewrite|choose|pick)\s+(?:to|from|our|the)?\s*(?:database|db|postgres|mysql|sqlite|mongo|redis|framework|vendor|provider|auth|cloud|architecture|license)\b/i,
  /\b(which\s+(?:database|framework|vendor|provider|license|architecture)|unclear\s+requirement|ambiguous\s+spec|user\s+preference)\b/i,
  /(删除生产|清空数据|强推|不可逆|覆盖线上|破坏性变更|架构选型|技术选型|产品偏好|产品决策|计费|付费|权限变更|迁库|重构架构)/i
]

const PREFIX_PRESERVING_SECRET_PATTERNS = [
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /(Basic\s+)[A-Za-z0-9+/=]{8,}/gi
]

const WHOLE_SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9_]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g
]

const SECRET_PAYLOAD_KEY_RE =
  /token|secret|password|passwd|api[_-]?key|auth(?:orization)?|cookie|credential|private[_-]?key/i

const SECRET_TEXT_KEY_RE =
  /(?:^|[_.-])(?:password|passwd|secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|authorization|cookie|credentials?)(?:$|[_.-])|(?:password|passwd|secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|authorization|cookie|credentials?)$/i

let registeredInterruptCreator = null

export function registerInterruptRecordCreator(fn) {
  registeredInterruptCreator = typeof fn === 'function' ? fn : null
}

function isSecretKeyName(key) {
  if (!key) return false
  if (SECRET_TEXT_KEY_RE.test(key)) return true
  return (
    /(?:^|[a-z0-9_.-])(?:Password|Passwd|Secret|Token|ApiKey|AccessToken|RefreshToken|ClientSecret|PrivateKey|Authorization|Cookie|Credential)(?:[A-Z0-9_.-]|$)/.test(
      key
    ) ||
    /^(?:password|passwd|secret|token|apiKey|accessToken|refreshToken|clientSecret|privateKey|authorization|cookie|credential)(?:[A-Z0-9_.-]|$)/.test(
      key
    )
  )
}

export function resolveThreadsBaseDir(threadsBaseDir) {
  return threadsBaseDir
    ? path.resolve(String(threadsBaseDir))
    : path.join(os.homedir(), '.conductor', 'threads')
}

export function validateInterruptThreadId(threadId) {
  if (typeof threadId !== 'string') {
    return { ok: false, error: 'threadId must be a non-empty string' }
  }
  const trimmed = threadId.trim()
  if (!trimmed) {
    return { ok: false, error: 'threadId must be non-empty' }
  }
  if (
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0') ||
    !SAFE_THREAD_ID_RE.test(trimmed)
  ) {
    return { ok: false, error: 'Invalid threadId: path traversal or unsupported characters rejected' }
  }
  return { ok: true, threadId: trimmed }
}

const MAX_REDACT_DEPTH = 8
const MAX_REDACT_INPUT_CHARS = 512_000

function redactParsedJsonValue(val, depth = 0) {
  if (val === null || val === undefined) return val
  if (depth > MAX_REDACT_DEPTH) return '[REDACTED_DEPTH]'
  if (typeof val === 'string') return redactInterruptTextInternal(val, depth + 1)
  if (Array.isArray(val)) return val.map((item) => redactParsedJsonValue(item, depth + 1))
  if (typeof val === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(val)) {
      if (isSecretKeyName(k)) {
        out[k] = '[REDACTED]'
      } else {
        out[k] = redactParsedJsonValue(v, depth + 1)
      }
    }
    return out
  }
  return val
}

function redactEmbeddedStructuredSecretValues(input) {
  const out = input
  const keyRe = /((?:\\?"|')([A-Za-z0-9_.-]{1,128})(?:\\?"|')|\b([A-Za-z0-9_.-]{1,128}))\s*:\s*([\[{])/g
  let cursor = 0
  const chunks = []
  while (cursor < out.length) {
    keyRe.lastIndex = cursor
    const m = keyRe.exec(out)
    if (!m) {
      chunks.push(out.slice(cursor))
      break
    }
    const keyName = m[2] || m[3] || ''
    const isEscapedJson = m[1].startsWith('\\"')
    if (!isSecretKeyName(keyName)) {
      chunks.push(out.slice(cursor, m.index + m[0].length))
      cursor = m.index + m[0].length
      continue
    }
    const openIdx = m.index + m[0].length - 1
    const openCh = out[openIdx]
    const closeCh = openCh === '[' ? ']' : '}'
    let depth = 0
    let inQuote = null
    let escaped = false
    let endIdx = -1
    for (let i = openIdx; i < out.length; i += 1) {
      const ch = out[i]
      if (isEscapedJson) {
        if (inQuote) {
          if (ch === '\\' && out[i + 1] === '"') {
            inQuote = null
            i += 1
          } else if (ch === '\\' && out[i + 1] === '\\') {
            i += 1
          }
          continue
        }
        if (ch === '\\' && out[i + 1] === '"') {
          inQuote = '\\"'
          i += 1
          continue
        }
      } else {
        if (inQuote) {
          if (escaped) {
            escaped = false
          } else if (ch === '\\') {
            escaped = true
          } else if (ch === inQuote) {
            inQuote = null
          }
          continue
        }
        if (ch === '"' || ch === "'") {
          inQuote = ch
          continue
        }
      }
      if (ch === openCh) depth += 1
      else if (ch === closeCh) {
        depth -= 1
        if (depth === 0) {
          endIdx = i
          break
        }
      }
    }
    if (endIdx !== -1) {
      const prefix = out.slice(m.index, openIdx)
      const replacement = isEscapedJson ? '\\"[REDACTED]\\"' : '"[REDACTED]"'
      chunks.push(out.slice(cursor, m.index), `${prefix}${replacement}`)
      cursor = endIdx + 1
    } else {
      // Unclosed container after a secret key: fail closed by redacting remainder of container segment
      const prefix = out.slice(m.index, openIdx)
      const replacement = isEscapedJson ? '\\"[REDACTED]\\"' : '"[REDACTED]"'
      chunks.push(out.slice(cursor, m.index), `${prefix}${replacement}`)
      cursor = out.length
      break
    }
  }
  return chunks.join('')
}

function redactEmbeddedJsonSubstrings(input, depth = 0) {
  if (depth > MAX_REDACT_DEPTH) return '[REDACTED_DEPTH]'
  // Strict O(N) single-pass stack matcher:
  // - Ignores prose quotes when outside any `{...}` / `[...]` (prevents unmatched prose `"` bypass).
  // - Checks ONLY stack top on `}` / `]` (O(1) amortized; never scans backward).
  // - Records only top-level closed spans (non-overlapping by construction; no sorting or re-parsing).
  const stack = []
  const spans = []
  let inString = false
  let escaped = false
  for (let i = 0; i < input.length; i += 1) {
    const c = input[i]
    if (stack.length > 0 && inString) {
      if (escaped) {
        escaped = false
      } else if (c === '\\') {
        escaped = true
      } else if (c === '"') {
        inString = false
      }
      continue
    }
    if (c === '"' && stack.length > 0) {
      inString = true
      continue
    }
    if (c === '{' || c === '[') {
      stack.push({ idx: i, close: c === '{' ? '}' : ']' })
    } else if (c === '}' || c === ']') {
      if (stack.length > 0 && stack[stack.length - 1].close === c) {
        const open = stack.pop()
        if (stack.length === 0) {
          spans.push({ start: open.idx, end: i })
        }
      } else {
        stack.length = 0
        inString = false
        escaped = false
      }
    }
  }

  if (spans.length === 0) return input

  const parts = []
  let cursor = 0
  for (const sp of spans) {
    if (sp.start < cursor) continue
    const candidate = input.slice(sp.start, sp.end + 1)
    try {
      const parsed = JSON.parse(candidate)
      if (parsed && typeof parsed === 'object') {
        const sanitized = redactParsedJsonValue(parsed, depth + 1)
        parts.push(input.slice(cursor, sp.start), JSON.stringify(sanitized))
        cursor = sp.end + 1
      }
    } catch {
      // Invalid outer JSON span; Pass 2 (redactEmbeddedStructuredSecretValues + regexes) handles any secret keys inside.
    }
  }
  if (cursor === 0) return input
  parts.push(input.slice(cursor))
  return parts.join('')
}

function isKeyIdentifierChar(ch) {
  const c = ch.charCodeAt(0)
  return (
    (c >= 65 && c <= 90) || // A-Z
    (c >= 97 && c <= 122) || // a-z
    (c >= 48 && c <= 57) || // 0-9
    c === 95 || // _
    c === 46 || // .
    c === 45 // -
  )
}

const SINGLE_WS_RE = /^\s$/

function isJsWhitespaceChar(ch) {
  return SINGLE_WS_RE.test(ch)
}

function redactUnparsedEscapedSecretsFailClosed(input) {
  // Strictly O(N) single-pass character scanner (zero regex backtracking):
  // Every backslash run is consumed once. If Pass 1 could not parse an enclosing JSON
  // object, any remaining escaped secret key whose value is NOT an exact complete
  // `${delim}[REDACTED]${delim}` immediately followed by `,`, `}`, `]`, or EOF fails closed.
  const n = input.length
  let i = 0
  while (i < n) {
    if (input[i] !== '\\') {
      i += 1
      continue
    }
    const bsStart = i
    while (i < n && input[i] === '\\') i += 1
    if (i >= n || (input[i] !== '"' && input[i] !== "'")) continue
    const delim = input.slice(bsStart, i + 1)
    i += 1 // past opening quote
    const keyStart = i
    while (i < n && i - keyStart < 128 && isKeyIdentifierChar(input[i])) i += 1
    const keyLen = i - keyStart
    if (keyLen === 0) continue
    if (!input.startsWith(delim, i)) continue
    const keyName = input.slice(keyStart, i)
    i += delim.length
    if (!isSecretKeyName(keyName)) continue
    let k = i
    while (k < n && isJsWhitespaceChar(input[k])) k += 1
    if (k >= n || (input[k] !== ':' && input[k] !== '=')) continue
    k += 1
    while (k < n && isJsWhitespaceChar(input[k])) k += 1
    const valStart = k
    const exactRedacted = `${delim}[REDACTED]${delim}`
    if (input.startsWith(exactRedacted, valStart)) {
      const afterIdx = valStart + exactRedacted.length
      if (afterIdx >= n || input[afterIdx] === ',' || input[afterIdx] === '}' || input[afterIdx] === ']') {
        i = afterIdx
        continue
      }
    }
    return `${input.slice(0, valStart)}[REDACTED]`
  }
  return input
}

function redactInterruptTextInternal(raw, depth = 0) {
  const str = String(raw ?? '')
  if (depth > MAX_REDACT_DEPTH) return '[REDACTED_DEPTH]'
  if (str.length > MAX_REDACT_INPUT_CHARS) return '[REDACTED_OVERSIZED]'
  const trimmed = str.trim()
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']')))
  ) {
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object') {
        const sanitized = redactParsedJsonValue(parsed, depth + 1)
        const serialized = JSON.stringify(sanitized)
        return str.replace(trimmed, () => serialized)
      }
    } catch {
      // fall through to embedded/regex redaction
    }
  }

  let out = redactEmbeddedJsonSubstrings(str, depth)
  out = redactUnparsedEscapedSecretsFailClosed(out)
  out = redactEmbeddedStructuredSecretValues(out)

  // 1. Quoted key + quoted value (JSON / object literals, including escaped JSON inside strings)
  out = out.replace(
    /("([A-Za-z0-9_.-]{1,128})"\s*[:=]\s*")((?:[^"\\]|\\.)+)(")/g,
    (match, prefix, key, _val, suffix) => (isSecretKeyName(key) ? `${prefix}[REDACTED]${suffix}` : match)
  )
  out = out.replace(
    /(\\"([A-Za-z0-9_.-]{1,128})\\"\s*[:=]\s*\\")((?:[^"\\]|\\\\.|\\(?!"))+)(\\")/g,
    (match, prefix, key, _val, suffix) => (isSecretKeyName(key) ? `${prefix}[REDACTED]${suffix}` : match)
  )
  out = out.replace(
    /('([A-Za-z0-9_.-]{1,128})'\s*[:=]\s*')((?:[^'\\]|\\.)+)(')/g,
    (match, prefix, key, _val, suffix) => (isSecretKeyName(key) ? `${prefix}[REDACTED]${suffix}` : match)
  )
  out = out.replace(
    /("([A-Za-z0-9_.-]{1,128})"\s*[:=]\s*')((?:[^'\\]|\\.)+)(')/g,
    (match, prefix, key, _val, suffix) => (isSecretKeyName(key) ? `${prefix}[REDACTED]${suffix}` : match)
  )
  out = out.replace(
    /('([A-Za-z0-9_.-]{1,128})'\s*[:=]\s*")((?:[^"\\]|\\.)+)(")/g,
    (match, prefix, key, _val, suffix) => (isSecretKeyName(key) ? `${prefix}[REDACTED]${suffix}` : match)
  )

  // 2. Authorization scheme headers & Bearer/Basic credentials
  out = out.replace(
    /(\b(?:proxy-)?authorization\s*[:=]\s*(?:Bearer|Basic)\s+)([^\s'",;}\]]+)/gi,
    (_match, prefix) => `${prefix}[REDACTED]`
  )
  for (const re of PREFIX_PRESERVING_SECRET_PATTERNS) {
    out = out.replace(re, (_match, prefix) => `${prefix}[REDACTED]`)
  }

  // 3. Unquoted key + quoted value (shell/assignment/YAML, including spaces inside quotes)
  out = out.replace(
    /(\b([A-Za-z0-9_.-]{1,128})\s*[:=]\s*")((?:[^"\\]|\\.)+)(")/g,
    (match, prefix, key, _val, suffix) => (isSecretKeyName(key) ? `${prefix}[REDACTED]${suffix}` : match)
  )
  out = out.replace(
    /(\b([A-Za-z0-9_.-]{1,128})\s*[:=]\s*\\")((?:[^"\\]|\\\\.|\\(?!"))+)(\\")/g,
    (match, prefix, key, _val, suffix) => (isSecretKeyName(key) ? `${prefix}[REDACTED]${suffix}` : match)
  )
  out = out.replace(
    /(\b([A-Za-z0-9_.-]{1,128})\s*[:=]\s*')((?:[^'\\]|\\.)+)(')/g,
    (match, prefix, key, _val, suffix) => (isSecretKeyName(key) ? `${prefix}[REDACTED]${suffix}` : match)
  )

  // 4. Quoted key + unquoted value
  out = out.replace(
    /(["']([A-Za-z0-9_.-]{1,128})["']\s*[:=]\s*)([^\s'",;}\]]+)/g,
    (match, prefix, key, val) => {
      if (!isSecretKeyName(key)) return match
      if (/^(?:null|true|false|undefined|\[REDACTED\])$/i.test(val)) return match
      return `${prefix}[REDACTED]`
    }
  )

  // 5. Unquoted key + unquoted value
  out = out.replace(
    /(\b([A-Za-z0-9_.-]{1,128})\s*[:=]\s*)([^\s'",;}\]]+)/g,
    (match, prefix, key, val) => {
      if (!isSecretKeyName(key)) return match
      if (/^(?:null|true|false|undefined|\[REDACTED\])$/i.test(val)) return match
      if (/authorization$/i.test(key) && /^(?:Bearer|Basic)$/i.test(val)) return match
      return `${prefix}[REDACTED]`
    }
  )

  // 6. Whole-token standalone secrets
  for (const re of WHOLE_SECRET_PATTERNS) {
    out = out.replace(re, '[REDACTED]')
  }
  return out
}

export function redactInterruptText(raw) {
  return redactInterruptTextInternal(raw, 0)
}

function clamp01(val, fallback) {
  const n = Number(val)
  if (!Number.isFinite(n)) return fallback
  return Math.max(0, Math.min(1, n))
}

export function sanitizeResumePayload(
  payload,
  { maxDepth = 5, maxKeys = 50, maxStringLen = 2000, maxTotalBytes = 32768 } = {}
) {
  if (payload === undefined || payload === null) return null

  const seen = new WeakSet()
  let keyCount = 0

  function walk(val, depth) {
    if (val === null || val === undefined) return null
    const t = typeof val
    if (t === 'string') {
      return redactInterruptText(val).slice(0, maxStringLen)
    }
    if (t === 'number') {
      return Number.isFinite(val) ? val : null
    }
    if (t === 'boolean') {
      return val
    }
    if (t !== 'object') {
      return null
    }
    if (seen.has(val)) {
      return '[CIRCULAR]'
    }
    if (depth >= maxDepth) {
      return '[TRUNCATED_DEPTH]'
    }
    seen.add(val)

    if (Array.isArray(val)) {
      const out = []
      const limit = Math.min(val.length, maxKeys)
      for (let i = 0; i < limit; i += 1) {
        if (keyCount >= maxKeys) {
          out.push('[TRUNCATED_KEYS]')
          break
        }
        keyCount += 1
        out.push(walk(val[i], depth + 1))
      }
      if (val.length > limit) {
        out.push('[TRUNCATED_ARRAY]')
      }
      seen.delete(val)
      return out
    }

    if (val instanceof Date) {
      seen.delete(val)
      return Number.isFinite(val.getTime()) ? val.toISOString() : null
    }

    const proto = Object.getPrototypeOf(val)
    if (proto !== Object.prototype && proto !== null) {
      seen.delete(val)
      return null
    }

    const out = {}
    for (const [rawKey, rawVal] of Object.entries(val)) {
      if (rawKey === '__proto__' || rawKey === 'constructor' || rawKey === 'prototype') continue
      if (keyCount >= maxKeys) {
        out._truncated = true
        break
      }
      keyCount += 1
      const safeKey = String(rawKey).slice(0, 128)
      if (SECRET_PAYLOAD_KEY_RE.test(safeKey)) {
        out[safeKey] = '[REDACTED]'
      } else {
        out[safeKey] = walk(rawVal, depth + 1)
      }
    }
    seen.delete(val)
    return out
  }

  const sanitized = walk(payload, 0)
  try {
    const serialized = JSON.stringify(sanitized)
    if (serialized === undefined) return null
    if (Buffer.byteLength(serialized, 'utf8') > maxTotalBytes) {
      return {
        _truncated: true,
        reason: 'resumePayload exceeded maximum size budget'
      }
    }
    return JSON.parse(serialized)
  } catch {
    return null
  }
}

export function normalizeOptions(options) {
  if (!Array.isArray(options)) return []
  const seen = new Set()
  const out = []
  for (const item of options) {
    const clean = redactInterruptText(String(item ?? '').trim()).slice(0, 240)
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= 12) break
  }
  return out
}

function tokenizeForOverlap(text) {
  return new Set(
    String(text || '')
      .toLowerCase()
      .split(/[^a-z0-9_\u4e00-\u9fff]+/)
      .filter((tok) => tok.length >= 3)
  )
}

function findRelevantBlackboardEntries(entries, question, context) {
  if (!Array.isArray(entries) || entries.length === 0) return []
  const active = entries.filter((e) => e && e.status === 'active')
  const pool = active.length > 0 ? active : entries
  const qTokens = tokenizeForOverlap(`${question} ${context}`)

  const scored = pool.map((entry) => {
    const eTokens = tokenizeForOverlap(`${entry.key} ${entry.summary} ${entry.detail} ${(entry.paths || []).join(' ')}`)
    let hits = 0
    for (const tok of qTokens) {
      if (eTokens.has(tok)) hits += 1
    }
    return { entry, hits }
  })
  scored.sort((a, b) => b.hits - a.hits)
  const matched = scored.filter((x) => x.hits > 0).slice(0, 3).map((x) => x.entry)
  return matched.length > 0 ? matched : pool.slice(0, 2)
}

function runDeterministicOfflineAdvisor({ question, context, blackboardEntries, blackboardBrief }) {
  const combined = `${question}\n${context}`.trim()
  const requiresHumanDecision = DESTRUCTIVE_OR_ARCH_PATTERNS.some((re) => re.test(combined))

  if (requiresHumanDecision) {
    const bbHint = blackboardBrief
      ? ' Session Blackboard L1 context has been attached for review.'
      : ''
    return {
      advice: `Human confirmation required: this question involves a destructive, architectural, or product-preference decision that should not be guessed autonomously.${bbHint}`,
      confidence: 0.45,
      needsHuman: true,
      options: ['Proceed as proposed', 'Keep current behavior', 'Provide custom guidance']
    }
  }

  const relevant = findRelevantBlackboardEntries(blackboardEntries, question, context)
  if (relevant.length > 0) {
    const facts = relevant.map((e) => `[${e.kind}] ${e.key}: ${e.summary}`).join('; ')
    return {
      advice: `Technical tie-breaker resolved using Session Blackboard context (${facts}). Proceed with the most conservative, reversible option consistent with these recorded facts.`,
      confidence: 0.8,
      needsHuman: false,
      options: []
    }
  }

  return {
    advice:
      'Technical tie-breaker resolved offline: prefer the minimal, reversible implementation matching existing repository conventions and verify with targeted tests.',
    confidence: 0.8,
    needsHuman: false,
    options: []
  }
}

/**
 * Mid-run advisor consultation with Blackboard L1 awareness and optional automatic
 * escalation to a recoverable `interrupt_id` HITL record.
 */
export async function consultAdvisor({
  threadId,
  threadsBaseDir,
  question,
  context = '',
  jobId = null,
  turnId = null,
  confidenceThreshold = DEFAULT_ADVISOR_CONFIDENCE_THRESHOLD,
  advisorImpl = null,
  autoEscalateInterrupt = true,
  resumePayload = null,
  ttlMs = DEFAULT_INTERRUPT_TTL_MS,
  nowMs = Date.now(),
  createInterruptRecordFn = null
} = {}) {
  const v = validateInterruptThreadId(threadId)
  if (!v.ok) {
    return { ok: false, error: v.error }
  }
  const cleanQuestion = redactInterruptText(String(question ?? '').trim()).slice(0, 2000)
  if (!cleanQuestion) {
    return { ok: false, error: 'Advisor question must be non-empty' }
  }

  const cleanContext = redactInterruptText(String(context ?? '').trim()).slice(0, 3000)
  const baseDir = resolveThreadsBaseDir(threadsBaseDir)
  const threshold = clamp01(confidenceThreshold, DEFAULT_ADVISOR_CONFIDENCE_THRESHOLD)

  // Fail-open read of Session Blackboard L1 brief
  let blackboardBrief = ''
  let blackboardEntries = []
  let blackboardIncluded = false
  try {
    const board = readSessionBlackboard(v.threadId, { baseDir })
    blackboardEntries = Array.isArray(board?.entries) ? board.entries : []
    const brief = compileBlackboardBrief({
      threadId: v.threadId,
      baseDir,
      role: 'advisor',
      maxChars: 2400
    })
    if (brief?.text && brief.entryCount > 0) {
      blackboardBrief = brief.text
      blackboardIncluded = true
    }
  } catch {
    // fail-open when blackboard is absent or unreadable
  }

  let advisorResult
  if (typeof advisorImpl === 'function') {
    const raw = await advisorImpl({
      question: cleanQuestion,
      context: cleanContext,
      blackboardBrief,
      threadId: v.threadId,
      jobId,
      turnId
    })
    const confidence = clamp01(raw?.confidence, 0.5)
    advisorResult = {
      advice: redactInterruptText(String(raw?.advice ?? '').trim()).slice(0, 4000) || 'Advisor returned no advice.',
      confidence,
      needsHuman: typeof raw?.needsHuman === 'boolean' ? raw.needsHuman : confidence < threshold,
      options: normalizeOptions(raw?.options)
    }
  } else {
    advisorResult = runDeterministicOfflineAdvisor({
      question: cleanQuestion,
      context: cleanContext,
      blackboardEntries,
      blackboardBrief
    })
  }

  const escalateToHuman = Boolean(advisorResult.needsHuman === true || advisorResult.confidence < threshold)
  let interrupt = null
  let interruptId = null

  if (escalateToHuman && autoEscalateInterrupt) {
    const creator = typeof createInterruptRecordFn === 'function' ? createInterruptRecordFn : registeredInterruptCreator
    if (typeof creator === 'function') {
      const contextParts = []
      if (cleanContext) contextParts.push(cleanContext)
      if (advisorResult.advice) contextParts.push(`Advisor note: ${advisorResult.advice}`)
      if (blackboardIncluded) contextParts.push(blackboardBrief.slice(0, 1800))

      const created = creator({
        threadId: v.threadId,
        threadsBaseDir: baseDir,
        jobId,
        turnId,
        kind: 'advisor_escalation',
        question: cleanQuestion,
        options: advisorResult.options,
        context: contextParts.join('\n\n'),
        resumePayload: sanitizeResumePayload(resumePayload),
        ttlMs,
        nowMs
      })
      if (created.ok && created.interrupt) {
        interrupt = created.interrupt
        interruptId = created.interrupt.id
      }
    }
  }

  return {
    ok: true,
    threadId: v.threadId,
    advice: advisorResult.advice,
    confidence: advisorResult.confidence,
    threshold,
    escalateToHuman,
    interruptId,
    interrupt,
    blackboardIncluded
  }
}
