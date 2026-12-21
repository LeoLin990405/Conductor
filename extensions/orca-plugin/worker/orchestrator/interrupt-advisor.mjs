/**
 * orchestrator/interrupt-advisor.mjs — Recoverable `interrupt_id` HITL Store & Mid-Run Advisor (Conductor v12.2).
 *
 * Design invariants:
 * - Zero runtime npm dependencies; pure Node.js 20+ ESM.
 * - Cross-domain imports exclusively through `../knowledge/index.mjs` barrel.
 * - Persisted per thread at `<threadsBaseDir>/<safeThreadId>/interrupts.json`
 *   using atomic write-tmp-rename with `0600` permissions, capped at 100 records.
 * - Strict `threadId` path-traversal validation and server-authoritative `int_<10hex>` IDs.
 * - Idempotent resolution (duplicate resolves never overwrite the original resolution).
 * - Deterministic offline advisor fallback with Session Blackboard L1 context awareness.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { compileBlackboardBrief, readSessionBlackboard } from '../knowledge/index.mjs'
import { writeFileAtomicPrivate } from './event-log-store.mjs'

export const DEFAULT_INTERRUPT_TTL_MS = 24 * 3600 * 1000
export const MAX_INTERRUPT_RECORDS = 100
export const DEFAULT_ADVISOR_CONFIDENCE_THRESHOLD = 0.72
export const INTERRUPT_ID_RE = /^int_[0-9a-f]{10}$/
export const INTERRUPT_STATUSES = Object.freeze(['pending', 'resolved', 'expired'])
export const INTERRUPT_RESOLVER_SOURCES = Object.freeze(['rpc_caller', 'cli_caller', 'direct'])

const SAFE_THREAD_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/
const LOCK_STALE_MS = 15_000
const LOCK_TIMEOUT_MS = 5_000
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))
const resolverSourceContext = new AsyncLocalStorage()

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

function resolveThreadsBaseDir(threadsBaseDir) {
  return threadsBaseDir
    ? path.resolve(String(threadsBaseDir))
    : path.join(os.homedir(), '.conductor', 'threads')
}

function normalizeResolverSource(source) {
  const s = String(source || '').trim()
  return INTERRUPT_RESOLVER_SOURCES.includes(s) ? s : null
}

export function withInterruptResolverSource(source, fn) {
  const clean = normalizeResolverSource(source) || 'direct'
  return resolverSourceContext.run(clean, fn)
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

function normalizeNowMs(nowMs) {
  const n = Number(nowMs)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : Date.now()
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

function normalizeOptions(options) {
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

function sleepSyncMs(ms) {
  const wait = Math.max(1, Math.min(200, Math.floor(Number(ms) || 1)))
  try {
    Atomics.wait(SLEEP_BUFFER, 0, 0, wait)
  } catch {
    const end = Date.now() + wait
    while (Date.now() < end) {
      // bounded fallback spin
    }
  }
}

function isProcessDead(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (err) {
    // Only treat as demonstrably dead on ESRCH; EPERM means the process is alive under another user
    return Boolean(err && err.code === 'ESRCH')
  }
}

function isLockStale(lockPath, staleMs, _hooks = null) {
  let stat
  try {
    stat = fs.statSync(lockPath)
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { stale: false, vanished: true }
    }
    return { stale: false, vanished: false }
  }

  if (_hooks?.onAfterStat) {
    _hooks.onAfterStat(lockPath, stat)
  }

  let raw
  try {
    raw = fs.readFileSync(lockPath, 'utf8')
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { stale: false, vanished: true }
    }
    return { stale: false, vanished: false }
  }

  const trimmed = raw.trim()
  const ageMs = Date.now() - stat.mtimeMs
  const observed = {
    ino: stat.ino,
    token: null,
    pid: null,
    raw: trimmed,
    corrupt: false
  }

  if (!trimmed) {
    // Empty file may be mid-write by a live owner; only stale if age exceeds staleMs
    if (ageMs > staleMs) {
      return { stale: true, vanished: false, reason: 'corrupt_old', observed: { ...observed, corrupt: true } }
    }
    return { stale: false, vanished: false }
  }

  let parsed
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    // Unparseable/corrupt lock file: only stale if mtime age exceeds staleMs
    if (ageMs > staleMs) {
      return { stale: true, vanished: false, reason: 'corrupt_old', observed: { ...observed, corrupt: true } }
    }
    return { stale: false, vanished: false }
  }

  const ownerPid = Number(parsed?.pid)
  const token = typeof parsed?.token === 'string' && parsed.token.length > 0 ? parsed.token : null
  observed.token = token

  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Number.isInteger(ownerPid) && ownerPid > 0) {
    observed.pid = ownerPid
    // NEVER reclaim a lock solely because of age when the owner PID is still alive
    if (isProcessDead(ownerPid)) {
      return { stale: true, vanished: false, reason: 'dead_pid', observed }
    }
    return { stale: false, vanished: false }
  }

  // Parsed JSON without a valid positive integer PID -> corrupt; only stale if age exceeds staleMs
  if (ageMs > staleMs) {
    return { stale: true, vanished: false, reason: 'corrupt_old', observed: { ...observed, corrupt: true } }
  }
  return { stale: false, vanished: false }
}

function releaseLockFile(filePath, expectedToken, expectedIno = null) {
  try {
    const stat = fs.statSync(filePath)
    if (expectedIno !== null && stat.ino !== expectedIno) return
    const raw = fs.readFileSync(filePath, 'utf8').trim()
    const parsed = JSON.parse(raw)
    if (parsed?.token === expectedToken) {
      fs.unlinkSync(filePath)
    }
  } catch {
    // already removed or inaccessible
  }
}

function tryAcquireReclaimGuard(reclaimPath, guardToken, staleMs) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(reclaimPath, 'wx', 0o600)
      let ino = null
      try {
        fs.writeSync(
          fd,
          `${JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: guardToken })}\n`,
          null,
          'utf8'
        )
        ino = fs.fstatSync(fd).ino
      } finally {
        fs.closeSync(fd)
      }
      return { acquired: true, ino }
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        return { acquired: false, ino: null }
      }
      const guardStatus = isLockStale(reclaimPath, staleMs)
      if (guardStatus.vanished) {
        continue
      }
      if (guardStatus.stale) {
        try {
          const curStat = fs.statSync(reclaimPath)
          const curRaw = fs.readFileSync(reclaimPath, 'utf8').trim()
          if (curStat.ino === guardStatus.observed.ino && curRaw === guardStatus.observed.raw) {
            fs.unlinkSync(reclaimPath)
          }
        } catch {
          // vanished or replaced concurrently
        }
        continue
      }
      return { acquired: false, ino: null }
    }
  }
  return { acquired: false, ino: null }
}

function reclaimStaleLock(lockPath, observed, staleMs, _hooks = null) {
  const reclaimPath = `${lockPath}.reclaim`
  const guardToken = `reclaim:${process.pid}:${Date.now()}:${crypto.randomBytes(4).toString('hex')}`
  const guard = tryAcquireReclaimGuard(reclaimPath, guardToken, staleMs)
  if (!guard.acquired) {
    return { reclaimed: false, vanished: false }
  }

  try {
    if (_hooks?.onBeforeReclaimVerify) {
      _hooks.onBeforeReclaimVerify(lockPath, observed)
    }

    let currentStat
    let currentRaw
    try {
      currentStat = fs.statSync(lockPath)
      currentRaw = fs.readFileSync(lockPath, 'utf8').trim()
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { reclaimed: false, vanished: true }
      }
      return { reclaimed: false, vanished: false }
    }

    // Verify inode still matches observed stale lock
    if (Number.isFinite(observed.ino) && currentStat.ino !== observed.ino) {
      return { reclaimed: false, vanished: false }
    }

    if (observed.corrupt) {
      if (currentRaw !== observed.raw) {
        return { reclaimed: false, vanished: false }
      }
      if (Date.now() - currentStat.mtimeMs <= staleMs) {
        return { reclaimed: false, vanished: false }
      }
    } else {
      let currentParsed
      try {
        currentParsed = JSON.parse(currentRaw)
      } catch {
        return { reclaimed: false, vanished: false }
      }
      const currentToken =
        typeof currentParsed?.token === 'string' && currentParsed.token.length > 0 ? currentParsed.token : null
      const currentPid = Number(currentParsed?.pid)

      // Verify observed token (or raw content for legacy tokenless lock) still matches
      if (observed.token !== null) {
        if (currentToken !== observed.token) {
          return { reclaimed: false, vanished: false }
        }
      } else if (currentToken !== null || currentRaw !== observed.raw) {
        return { reclaimed: false, vanished: false }
      }

      // Re-verify owner PID matches and is still demonstrably dead
      if (!Number.isInteger(currentPid) || currentPid !== observed.pid || !isProcessDead(currentPid)) {
        return { reclaimed: false, vanished: false }
      }
    }

    try {
      fs.unlinkSync(lockPath)
      return { reclaimed: true, vanished: false }
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { reclaimed: false, vanished: true }
      }
      return { reclaimed: false, vanished: false }
    }
  } finally {
    releaseLockFile(reclaimPath, guardToken, guard.ino)
  }
}

export function withInterruptStoreLock(
  storePath,
  fn,
  { staleMs = LOCK_STALE_MS, staleLockMs, timeoutMs = LOCK_TIMEOUT_MS, _hooks = null } = {}
) {
  const dir = path.dirname(storePath)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const lockPath = `${storePath}.lock`
  const token = `${process.pid}:${Date.now()}:${crypto.randomBytes(4).toString('hex')}`
  const effectiveStaleMs =
    Number.isFinite(Number(staleLockMs)) && Number(staleLockMs) > 0
      ? Number(staleLockMs)
      : Number.isFinite(Number(staleMs)) && Number(staleMs) > 0
        ? Number(staleMs)
        : LOCK_STALE_MS
  const deadline = Date.now() + Math.max(100, Number(timeoutMs) || LOCK_TIMEOUT_MS)

  let acquired = false
  let acquiredIno = null
  let attempt = 0
  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600)
      try {
        fs.writeSync(
          fd,
          `${JSON.stringify({ pid: process.pid, createdAt: Date.now(), token })}\n`,
          null,
          'utf8'
        )
        acquiredIno = fs.fstatSync(fd).ino
      } finally {
        fs.closeSync(fd)
      }
      acquired = true
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        throw err
      }
      if (_hooks?.onAfterEexist) {
        _hooks.onAfterEexist(lockPath)
      }
      const status = isLockStale(lockPath, effectiveStaleMs, _hooks)
      if (_hooks?.onAfterInspect) {
        _hooks.onAfterInspect(lockPath, status)
      }
      if (status.vanished) {
        // Lock disappeared cleanly; NEVER unlink — retry exclusive creation directly
        if (Date.now() < deadline) {
          continue
        }
      } else if (status.stale) {
        const reclaimed = reclaimStaleLock(lockPath, status.observed, effectiveStaleMs, _hooks)
        if ((reclaimed.reclaimed || reclaimed.vanished) && Date.now() < deadline) {
          continue
        }
      }
      if (Date.now() >= deadline) {
        const timeoutErr = new Error(`Timed out acquiring interrupt store lock: ${lockPath}`)
        timeoutErr.code = 'INTERRUPT_STORE_LOCK_TIMEOUT'
        throw timeoutErr
      }
      attempt += 1
      const backoff = Math.min(25, 4 + attempt * 2) + crypto.randomInt(0, 5)
      sleepSyncMs(backoff)
    }
  }

  try {
    return fn()
  } finally {
    releaseLockFile(lockPath, token, acquiredIno)
  }
}

export function getInterruptsPath(threadId, threadsBaseDir) {
  const v = validateInterruptThreadId(threadId)
  if (!v.ok) {
    throw new Error(v.error)
  }
  const base = resolveThreadsBaseDir(threadsBaseDir)
  const threadDir = path.resolve(base, v.threadId)
  if (!threadDir.startsWith(base + path.sep)) {
    throw new Error('Invalid threadId: resolved path escapes threadsBaseDir')
  }
  return path.join(threadDir, 'interrupts.json')
}

function makeInterruptStoreError(code, message, cause = null) {
  const err = new Error(message)
  err.code = code
  if (cause) err.cause = cause
  return err
}

function isPositiveFiniteNumber(val) {
  return typeof val === 'number' && Number.isFinite(val) && val > 0
}

function readInterruptStore(filePath, expectedThreadId) {
  const empty = {
    version: 1,
    threadId: expectedThreadId,
    updatedAt: null,
    interrupts: []
  }

  let raw
  try {
    raw = fs.readFileSync(filePath, 'utf8')
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { store: empty, filePath, existed: false }
    }
    throw makeInterruptStoreError(
      'INTERRUPT_STORE_READ_ERROR',
      `Failed to read interrupt store (${filePath}): ${err?.message || String(err)}`,
      err
    )
  }

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw makeInterruptStoreError(
      'INTERRUPT_STORE_CORRUPT',
      `Corrupt interrupt store JSON (${filePath}): refusing destructive overwrite`,
      err
    )
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.interrupts)) {
    throw makeInterruptStoreError(
      'INTERRUPT_STORE_CORRUPT',
      `Invalid interrupt store schema (${filePath}): expected object with interrupts array`
    )
  }

  if (parsed.version !== 1) {
    throw makeInterruptStoreError(
      'INTERRUPT_STORE_CORRUPT',
      `Missing or unsupported interrupt store version (${String(parsed.version)}) in ${filePath}`
    )
  }

  if (typeof parsed.threadId !== 'string' || parsed.threadId !== expectedThreadId) {
    throw makeInterruptStoreError(
      'INTERRUPT_STORE_CORRUPT',
      `Missing or mismatched interrupt store threadId (${String(parsed.threadId)} !== ${expectedThreadId}) in ${filePath}`
    )
  }

  const seenIds = new Set()
  for (let i = 0; i < parsed.interrupts.length; i += 1) {
    const rec = parsed.interrupts[i]
    if (
      !rec ||
      typeof rec !== 'object' ||
      Array.isArray(rec) ||
      typeof rec.id !== 'string' ||
      !INTERRUPT_ID_RE.test(rec.id)
    ) {
      throw makeInterruptStoreError(
        'INTERRUPT_STORE_CORRUPT',
        `Invalid interrupt record at index ${i} in ${filePath}: refusing destructive overwrite`
      )
    }

    if (seenIds.has(rec.id)) {
      throw makeInterruptStoreError(
        'INTERRUPT_STORE_CORRUPT',
        `Duplicate interrupt record id (${rec.id}) at index ${i} in ${filePath}`
      )
    }
    seenIds.add(rec.id)

    if (typeof rec.status !== 'string' || !INTERRUPT_STATUSES.includes(rec.status)) {
      throw makeInterruptStoreError(
        'INTERRUPT_STORE_CORRUPT',
        `Invalid interrupt status (${String(rec.status)}) for ${rec.id} in ${filePath}`
      )
    }

    if (typeof rec.threadId !== 'string' || rec.threadId !== expectedThreadId) {
      throw makeInterruptStoreError(
        'INTERRUPT_STORE_CORRUPT',
        `Missing or mismatched interrupt record threadId (${String(rec.threadId)} !== ${expectedThreadId}) for ${rec.id} in ${filePath}`
      )
    }

    if (typeof rec.question !== 'string' || !rec.question.trim()) {
      throw makeInterruptStoreError(
        'INTERRUPT_STORE_CORRUPT',
        `Missing or invalid question for ${rec.id} in ${filePath}`
      )
    }

    if (!Array.isArray(rec.options) || !rec.options.every((opt) => typeof opt === 'string')) {
      throw makeInterruptStoreError(
        'INTERRUPT_STORE_CORRUPT',
        `Missing or invalid options array for ${rec.id} in ${filePath}`
      )
    }

    if (!isPositiveFiniteNumber(rec.createdAt)) {
      throw makeInterruptStoreError(
        'INTERRUPT_STORE_CORRUPT',
        `Missing or invalid createdAt for ${rec.id} in ${filePath}`
      )
    }

    if (rec.status === 'resolved' && !isPositiveFiniteNumber(rec.resolvedAt)) {
      throw makeInterruptStoreError(
        'INTERRUPT_STORE_CORRUPT',
        `Resolved interrupt ${rec.id} missing finite resolvedAt in ${filePath}`
      )
    }

    if (
      rec.status === 'expired' &&
      !isPositiveFiniteNumber(rec.expiresAt) &&
      !isPositiveFiniteNumber(rec.expiredAt)
    ) {
      throw makeInterruptStoreError(
        'INTERRUPT_STORE_CORRUPT',
        `Expired interrupt ${rec.id} missing finite expiresAt/expiredAt in ${filePath}`
      )
    }

    if (
      rec.status === 'pending' &&
      rec.expiresAt !== undefined &&
      rec.expiresAt !== null &&
      !isPositiveFiniteNumber(rec.expiresAt)
    ) {
      throw makeInterruptStoreError(
        'INTERRUPT_STORE_CORRUPT',
        `Pending interrupt ${rec.id} has invalid expiresAt in ${filePath}`
      )
    }
  }

  return {
    store: {
      version: 1,
      threadId: expectedThreadId,
      updatedAt: parsed.updatedAt || null,
      interrupts: parsed.interrupts
    },
    filePath,
    existed: true
  }
}

function capInterruptRecords(records, protectedId = null) {
  if (records.length <= MAX_INTERRUPT_RECORDS) return records
  const rank = (rec) => {
    if (protectedId && rec.id === protectedId) return 99
    if (rec.status === 'expired') return 0
    if (rec.status === 'resolved') return 1
    return 2
  }
  const indexed = records.map((rec, idx) => ({
    rec,
    idx,
    rank: rank(rec),
    createdAt: Number(rec.createdAt || 0)
  }))
  indexed.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
    return a.idx - b.idx
  })
  const dropCount = records.length - MAX_INTERRUPT_RECORDS
  const dropIndices = new Set(indexed.slice(0, dropCount).map((x) => x.idx))
  return records.filter((_, idx) => !dropIndices.has(idx))
}

function writeInterruptStore(filePath, threadId, interrupts, nowMs) {
  const payload = {
    version: 1,
    threadId,
    updatedAt: new Date(nowMs).toISOString(),
    interrupts
  }
  writeFileAtomicPrivate(filePath, `${JSON.stringify(payload, null, 2)}\n`, { dirMode: 0o700 })
}

function generateInterruptId(existingIds) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = `int_${crypto.randomBytes(5).toString('hex')}`
    if (!existingIds.has(candidate)) return candidate
  }
  return `int_${crypto.randomBytes(5).toString('hex')}`
}

function applyExpirationPass(interrupts, nowMs) {
  let changed = false
  const next = interrupts.map((rec) => {
    if (rec.status === 'pending' && Number.isFinite(Number(rec.expiresAt)) && nowMs > Number(rec.expiresAt)) {
      changed = true
      return { ...rec, status: 'expired' }
    }
    return rec
  })
  return { interrupts: next, changed }
}

/**
 * Create and atomically persist a recoverable `interrupt_id` HITL record (`0600`).
 */
export function createInterruptRecord({
  threadId,
  threadsBaseDir,
  jobId = null,
  turnId = null,
  kind = 'ambiguity',
  question,
  options = [],
  context = '',
  resumePayload = null,
  ttlMs = DEFAULT_INTERRUPT_TTL_MS,
  nowMs = Date.now()
} = {}) {
  const v = validateInterruptThreadId(threadId)
  if (!v.ok) {
    return { ok: false, error: v.error }
  }
  const cleanQuestion = redactInterruptText(String(question ?? '').trim()).slice(0, 2000)
  if (!cleanQuestion) {
    return { ok: false, error: 'Interrupt question must be non-empty' }
  }

  const now = normalizeNowMs(nowMs)
  const parsedTtl = Number(ttlMs)
  const effectiveTtlMs = Number.isFinite(parsedTtl) && parsedTtl > 0 ? Math.floor(parsedTtl) : DEFAULT_INTERRUPT_TTL_MS
  const filePath = getInterruptsPath(v.threadId, threadsBaseDir)
  const sanitizedPayload = sanitizeResumePayload(resumePayload)

  return withInterruptStoreLock(filePath, () => {
    const { store } = readInterruptStore(filePath, v.threadId)
    const existingIds = new Set(store.interrupts.map((r) => r.id))
    const id = generateInterruptId(existingIds)

    const interrupt = {
      id,
      threadId: v.threadId,
      jobId: jobId ? String(jobId).trim().slice(0, 128) : null,
      turnId: turnId ? String(turnId).trim().slice(0, 128) : null,
      kind: String(kind || 'ambiguity').trim().slice(0, 64) || 'ambiguity',
      status: 'pending',
      question: cleanQuestion,
      options: normalizeOptions(options),
      context: redactInterruptText(String(context ?? '').trim()).slice(0, 4000),
      resumePayload: sanitizedPayload,
      createdAt: now,
      expiresAt: now + effectiveTtlMs,
      resolvedAt: null,
      resolution: null,
      resolvedBy: null,
      resolvedBySource: null,
      note: ''
    }

    const nextInterrupts = capInterruptRecords([...store.interrupts, interrupt], id)
    writeInterruptStore(filePath, v.threadId, nextInterrupts, now)

    return {
      ok: true,
      interrupt,
      path: filePath
    }
  })
}

/**
 * Resolve a pending `interrupt_id` idempotently, returning its stored `resumePayload`.
 */
export function resolveInterruptRecord({
  threadId,
  threadsBaseDir,
  interruptId,
  answer,
  resolvedBy = 'human',
  resolvedBySource = null,
  note = '',
  nowMs = Date.now()
} = {}) {
  const v = validateInterruptThreadId(threadId)
  if (!v.ok) {
    return { ok: false, error: v.error }
  }
  const cleanId = String(interruptId ?? '').trim()
  if (!INTERRUPT_ID_RE.test(cleanId)) {
    return { ok: false, error: 'Invalid interruptId format (expected int_<10hex>)' }
  }

  const now = normalizeNowMs(nowMs)
  const filePath = getInterruptsPath(v.threadId, threadsBaseDir)
  const cleanSource =
    normalizeResolverSource(resolvedBySource) ||
    normalizeResolverSource(resolverSourceContext.getStore()) ||
    'direct'

  return withInterruptStoreLock(filePath, () => {
    const { store } = readInterruptStore(filePath, v.threadId)
    const idx = store.interrupts.findIndex((r) => r.id === cleanId)
    if (idx < 0) {
      return { ok: false, notFound: true, error: `Interrupt not found: ${cleanId}` }
    }

    const existing = store.interrupts[idx]

    // Idempotent: never overwrite an already-resolved interrupt
    if (existing.status === 'resolved') {
      return {
        ok: true,
        alreadyResolved: true,
        interrupt: { ...existing },
        resumePayload: sanitizeResumePayload(existing.resumePayload),
        path: filePath
      }
    }

    // Reject expired interrupts (marking pending -> expired on disk if needed)
    const isExpired =
      existing.status === 'expired' ||
      (existing.status === 'pending' && Number.isFinite(Number(existing.expiresAt)) && now > Number(existing.expiresAt))
    if (isExpired) {
      const expiredRec = existing.status === 'expired' ? { ...existing } : { ...existing, status: 'expired' }
      if (existing.status !== 'expired') {
        const next = [...store.interrupts]
        next[idx] = expiredRec
        writeInterruptStore(filePath, v.threadId, next, now)
      }
      return {
        ok: false,
        expired: true,
        interrupt: expiredRec,
        error: `Interrupt ${cleanId} has expired`
      }
    }

    const cleanAnswer = redactInterruptText(String(answer ?? '').trim()).slice(0, 4000)
    if (!cleanAnswer) {
      return { ok: false, error: 'Interrupt resolution answer must be non-empty' }
    }

    const cleanBy = String(resolvedBy || 'human').trim().slice(0, 64) || 'human'
    const cleanNote = redactInterruptText(String(note ?? '').trim()).slice(0, 1000)

    const resolvedRec = {
      ...existing,
      status: 'resolved',
      resolvedAt: now,
      resolution: cleanAnswer,
      resolvedBy: cleanBy,
      resolvedBySource: cleanSource,
      note: cleanNote
    }

    const next = [...store.interrupts]
    next[idx] = resolvedRec
    writeInterruptStore(filePath, v.threadId, next, now)

    return {
      ok: true,
      alreadyResolved: false,
      interrupt: resolvedRec,
      resumePayload: sanitizeResumePayload(resolvedRec.resumePayload),
      path: filePath
    }
  })
}

/**
 * List thread interrupts, auto-marking expired pending records when `nowMs > expiresAt`.
 */
export function listThreadInterrupts({
  threadId,
  threadsBaseDir,
  status = null,
  nowMs = Date.now()
} = {}) {
  const v = validateInterruptThreadId(threadId)
  if (!v.ok) {
    return { ok: false, error: v.error, interrupts: [], pendingCount: 0 }
  }

  const now = normalizeNowMs(nowMs)
  const filePath = getInterruptsPath(v.threadId, threadsBaseDir)
  const { store } = readInterruptStore(filePath, v.threadId)
  const initialPass = applyExpirationPass(store.interrupts, now)
  let updated = initialPass.interrupts

  if (initialPass.changed) {
    updated = withInterruptStoreLock(filePath, () => {
      const { store: freshStore } = readInterruptStore(filePath, v.threadId)
      const freshPass = applyExpirationPass(freshStore.interrupts, now)
      if (freshPass.changed) {
        writeInterruptStore(filePath, v.threadId, freshPass.interrupts, now)
      }
      return freshPass.interrupts
    })
  }

  const pendingCount = updated.filter((r) => r.status === 'pending').length
  const statusFilter = status ? String(status).trim().toLowerCase() : null
  const filtered = statusFilter ? updated.filter((r) => r.status === statusFilter) : updated
  const sorted = [...filtered].sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))

  return {
    ok: true,
    threadId: v.threadId,
    interrupts: sorted,
    pendingCount,
    totalCount: updated.length,
    path: filePath
  }
}

/**
 * Retrieve a single interrupt record by `interruptId` (updating expiry status if needed).
 */
export function getInterruptRecord({
  threadId,
  threadsBaseDir,
  interruptId,
  nowMs = Date.now()
} = {}) {
  const v = validateInterruptThreadId(threadId)
  if (!v.ok) {
    return { ok: false, interrupt: null, error: v.error }
  }
  const cleanId = String(interruptId ?? '').trim()
  if (!INTERRUPT_ID_RE.test(cleanId)) {
    return { ok: false, interrupt: null, error: 'Invalid interruptId format (expected int_<10hex>)' }
  }

  const now = normalizeNowMs(nowMs)
  const filePath = getInterruptsPath(v.threadId, threadsBaseDir)
  const { store } = readInterruptStore(filePath, v.threadId)
  const idx = store.interrupts.findIndex((r) => r.id === cleanId)
  if (idx < 0) {
    return { ok: false, notFound: true, interrupt: null, error: `Interrupt not found: ${cleanId}` }
  }

  let rec = store.interrupts[idx]
  if (rec.status === 'pending' && Number.isFinite(Number(rec.expiresAt)) && now > Number(rec.expiresAt)) {
    rec = withInterruptStoreLock(filePath, () => {
      const { store: freshStore } = readInterruptStore(filePath, v.threadId)
      const freshIdx = freshStore.interrupts.findIndex((r) => r.id === cleanId)
      if (freshIdx < 0) return null
      let freshRec = freshStore.interrupts[freshIdx]
      if (
        freshRec.status === 'pending' &&
        Number.isFinite(Number(freshRec.expiresAt)) &&
        now > Number(freshRec.expiresAt)
      ) {
        freshRec = { ...freshRec, status: 'expired' }
        const next = [...freshStore.interrupts]
        next[freshIdx] = freshRec
        writeInterruptStore(filePath, v.threadId, next, now)
      }
      return freshRec
    })
    if (!rec) {
      return { ok: false, notFound: true, interrupt: null, error: `Interrupt not found: ${cleanId}` }
    }
  }

  return {
    ok: true,
    interrupt: { ...rec },
    path: filePath
  }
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
  nowMs = Date.now()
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
    const contextParts = []
    if (cleanContext) contextParts.push(cleanContext)
    if (advisorResult.advice) contextParts.push(`Advisor note: ${advisorResult.advice}`)
    if (blackboardIncluded) contextParts.push(blackboardBrief.slice(0, 1800))

    const created = createInterruptRecord({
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
