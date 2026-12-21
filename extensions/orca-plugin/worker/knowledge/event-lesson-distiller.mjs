/**
 * worker/knowledge/event-lesson-distiller.mjs — Deterministic Event-Driven Memory Lesson Distiller (v12.3)
 *
 * Pure Node.js 20+ ESM, zero external dependencies, zero LLM calls, O(N) over thread events.
 * Domain DAG: `knowledge -> ['decision']` (imports only sibling `./security-guard.mjs`).
 *
 * Distills high-signal verified operational lessons from append-only `events.jsonl` records:
 *   - Pattern A (`failure_recovery`): `step.failed` followed by a matching `step.completed` on the same repo
 *   - Pattern B (`recurring_friction`): >= 2 guard/watchdog friction events (`security.skill_blocked`,
 *     `security.harness_untrusted_blocked`, `job.stalled`, `job.idle_polling_detected`) on the same repo
 *
 * Security Invariants (Fail-Closed):
 *   - Strict `worktreePath` scoping prevents cross-repo lesson contamination.
 *   - Secret-like tokens (API keys, Bearer tokens, JWTs, credentials) are redacted before emitting.
 *   - Every candidate passes through `taintCheckMemoryProposal` and ALWAYS sets `requiresUserConfirm: true`
 *     (NEVER auto-committed).
 */

import { taintCheckMemoryProposal } from './security-guard.mjs'

export const EVENT_DISTILL_ORIGIN = 'event_ledger_distill'

export const RECURRING_FRICTION_EVENT_TYPES = Object.freeze([
  'security.skill_blocked',
  'security.harness_untrusted_blocked',
  'job.stalled',
  'job.idle_polling_detected'
])

const FRICTION_TYPE_SET = new Set(RECURRING_FRICTION_EVENT_TYPES)

const STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'that',
  'this',
  'into',
  'over',
  'step',
  'task',
  'run',
  'worker',
  'agent',
  'retry',
  'fix',
  'check',
  'update',
  'execute',
  'failed',
  'error'
])

const FRICTION_METADATA = Object.freeze({
  'security.skill_blocked': {
    titlePrefix: 'Skill 安全拦截护栏',
    guidance: '本仓库多次触发 Skill 安全扫描拦截（疑似注入、隐藏指令或敏感路径访问）；引入外部技能前应先人工审查原文并移除高危指令。'
  },
  'security.harness_untrusted_blocked': {
    titlePrefix: 'Harness 信任审批护栏',
    guidance: '本仓库多次触发未受信任的 `.conductor/harness.json` addendum 拦截；确认内容安全后需通过显式信任审批再注入，禁止绕过哈希校验。'
  },
  'job.stalled': {
    titlePrefix: '后台任务卡死防空转护栏',
    guidance: '本仓库后台 Worker 多次触发无输出停滞（job.stalled）；拆分子任务时应限定更小变更范围、提前验证阻塞依赖或切换更稳定的执行路由。'
  },
  'job.idle_polling_detected': {
    titlePrefix: '禁用空转轮询护栏',
    guidance: '本仓库多次检测到低效空转轮询（job.idle_polling_detected）；应直接等待事件唤醒或显式状态回调，避免重复 sleep/status 轮询消耗步数。'
  }
})

const MAX_REDACT_INPUT_CHARS = 512_000
const MAX_REDACT_DEPTH = 8

const SECRET_KEY_NAME_RE =
  /(?:^|[_.-])(?:pwd|pass|uid|sig)(?:$|[_.-])|password|passwd|secret|token|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|sharedaccesskey|accountkey|auth(?:orization)?|cookie|credential/i

const IS_WS_CHAR_RE = /^\s$/
const AUTH_SCHEME_TOKEN_RE = /\b(Bearer|Basic)\s+([^\s"'`,;)}\]]{6,})/gi
const QUOTED_KEY_DQUOTE_VAL_RE = /(["'])([A-Za-z0-9_.-]{1,64})\1(\s*[:=]\s*)"((?:\\.|[^"\\\r\n])*)"/g
const QUOTED_KEY_SQUOTE_VAL_RE = /(["'])([A-Za-z0-9_.-]{1,64})\1(\s*[:=]\s*)'((?:\\.|[^'\\\r\n])*)'/g
const BARE_KEY_DQUOTE_VAL_RE = /\b([A-Za-z0-9_.-]{1,64})(\s*[:=]\s*)"((?:\\.|[^"\\\r\n])*)"/g
const BARE_KEY_SQUOTE_VAL_RE = /\b([A-Za-z0-9_.-]{1,64})(\s*[:=]\s*)'((?:\\.|[^'\\\r\n])*)'/g
const QUOTED_KEY_UNQUOTED_VAL_RE = /(["'])([A-Za-z0-9_.-]{1,64})\1(\s*[:=]\s*)([^\s"'`,;)}\]]+)/g
const BARE_KEY_UNQUOTED_VAL_RE = /\b([A-Za-z0-9_.-]{1,64})(\s*[:=]\s*)([^\s"'`,;)}\]]+)/g
const SECRET_QUOTE_START_RE = /((?:["']([A-Za-z0-9_.-]{1,64})["']|\b([A-Za-z0-9_.-]{1,64}))\s*[:=]\s*)(["'])/g

// Standalone whole-secret token scrubbers (intentionally preserve prompt-injection / memory-poison phrases so taint check catches them)
const STANDALONE_SECRET_PATTERNS = [
  [/\b(?:sk|pk|rk)_(?:live|test|proj|admin)_[A-Za-z0-9_-]{8,}\b/gi, '[REDACTED_KEY]'],
  [/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_KEY]'],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|glpat-[A-Za-z0-9_-]{10,})\b/g, '[REDACTED_TOKEN]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED_TOKEN]'],
  [/\b(?:AIza[A-Za-z0-9_-]{16,}|(?:AKIA|ASIA)[A-Z0-9]{12,})\b/g, '[REDACTED_KEY]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+)?\b/g, '[REDACTED_JWT]']
]

const GENERIC_TITLES = new Set([
  'worker',
  'worker step',
  'shell step',
  'run step',
  'run task',
  'step',
  'task',
  'retry',
  'default',
  'background job',
  '后台任务',
  '任务步骤'
])

function isKeyIdentChar(ch) {
  const c = ch.charCodeAt(0)
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    (c >= 48 && c <= 57) ||
    c === 95 ||
    c === 45 ||
    c === 46
  )
}

function redactJsonValue(val, depth) {
  if (depth > MAX_REDACT_DEPTH) return '[REDACTED_DEPTH]'
  if (val === null || val === undefined) return val
  if (typeof val === 'string') {
    return redactSecretTokens(val, depth + 1)
  }
  if (Array.isArray(val)) {
    return val.map((item) => redactJsonValue(item, depth + 1))
  }
  if (typeof val === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(val)) {
      if (SECRET_KEY_NAME_RE.test(k)) {
        out[k] = '[REDACTED]'
      } else {
        out[k] = redactJsonValue(v, depth + 1)
      }
    }
    return out
  }
  return val
}

function collectValidJsonReplacements(text, spans, depth, outReplacements, budgetRef) {
  for (const span of spans) {
    if (budgetRef.parseOps >= 256) break
    budgetRef.parseOps += 1
    const slice = text.slice(span.start, span.end + 1)
    try {
      const parsed = JSON.parse(slice)
      if (parsed !== null && typeof parsed === 'object') {
        const redacted = redactJsonValue(parsed, depth)
        outReplacements.push({ start: span.start, end: span.end, replacement: JSON.stringify(redacted) })
        continue
      }
    } catch {
      // Not valid JSON as a whole; salvage immediate balanced children if any
    }
    if (span.children && span.children.length > 0 && span.depth < MAX_REDACT_DEPTH) {
      collectValidJsonReplacements(text, span.children, depth, outReplacements, budgetRef)
    }
  }
}

function redactBalancedJsonSubstrings(text, depth) {
  if (!text.includes('{') && !text.includes('[')) return text
  const n = text.length
  const openStack = []
  const topSpans = []
  let inString = false
  let escaped = false

  const flushUnclosedChildren = (fromIdx) => {
    for (let k = fromIdx; k < openStack.length; k += 1) {
      const fr = openStack[k]
      if (fr.children.length > 0) {
        for (const chSpan of fr.children) topSpans.push(chSpan)
      }
    }
    openStack.length = fromIdx
  }

  for (let i = 0; i < n; i += 1) {
    const ch = text[i]
    if (openStack.length === 0) {
      // Ignore unmatched prose quotes outside JSON containers
      if (ch === '{' || ch === '[') {
        openStack.push({
          start: i,
          expected: ch === '{' ? '}' : ']',
          depth: 0,
          children: []
        })
        inString = false
        escaped = false
      }
      continue
    }

    if (inString) {
      if (escaped) {
        escaped = false
        continue
      }
      if (ch === '\\') {
        escaped = true
        continue
      }
      if (ch === '"') {
        inString = false
        continue
      }
      if (ch === '\n' || ch === '\r') {
        inString = false
        escaped = false
        flushUnclosedChildren(0)
      }
      continue
    }

    if (ch === '"') {
      inString = true
      escaped = false
      continue
    }
    if (ch === '{' || ch === '[') {
      openStack.push({
        start: i,
        expected: ch === '{' ? '}' : ']',
        depth: openStack.length,
        children: []
      })
      continue
    }
    if (ch === '}' || ch === ']') {
      const top = openStack[openStack.length - 1]
      if (top.expected === ch) {
        openStack.pop()
        const completed = { start: top.start, end: i, depth: top.depth, children: top.children }
        if (openStack.length === 0) {
          topSpans.push(completed)
        } else if (top.depth <= MAX_REDACT_DEPTH) {
          openStack[openStack.length - 1].children.push(completed)
        }
      } else {
        flushUnclosedChildren(0)
      }
    }
  }

  if (openStack.length > 0) {
    flushUnclosedChildren(0)
  }
  if (topSpans.length === 0) return text

  const replacements = []
  const budgetRef = { parseOps: 0 }
  collectValidJsonReplacements(text, topSpans, depth, replacements, budgetRef)
  if (replacements.length === 0) return text

  replacements.sort((a, b) => a.start - b.start)
  const parts = []
  let cursor = 0
  for (const rep of replacements) {
    if (rep.start < cursor) continue
    parts.push(text.slice(cursor, rep.start), rep.replacement)
    cursor = rep.end + 1
  }
  parts.push(text.slice(cursor))
  return parts.join('')
}

function redactEscapedSecretKeys(text) {
  if (!text.includes('\\"')) return text
  const n = text.length
  const out = []
  let i = 0

  while (i < n) {
    if (text[i] !== '\\') {
      out.push(text[i])
      i += 1
      continue
    }
    let j = i
    while (j < n && text[j] === '\\') j += 1
    if (j >= n || text[j] !== '"') {
      out.push(text.slice(i, j))
      i = j
      continue
    }

    const keyStart = j + 1
    let k = keyStart
    while (k < n && k - keyStart < 64 && isKeyIdentChar(text[k])) k += 1
    const keyName = text.slice(keyStart, k)

    let ck = k
    while (ck < n && text[ck] === '\\') ck += 1
    const closeBs = ck - k
    if (!keyName || closeBs < 1 || ck >= n || text[ck] !== '"' || !SECRET_KEY_NAME_RE.test(keyName)) {
      out.push(text.slice(i, j + 1))
      i = j + 1
      continue
    }

    let p = ck + 1
    while (p < n && IS_WS_CHAR_RE.test(text[p])) p += 1
    if (p >= n || (text[p] !== ':' && text[p] !== '=')) {
      out.push(text.slice(i, j + 1))
      i = j + 1
      continue
    }
    p += 1
    while (p < n && IS_WS_CHAR_RE.test(text[p])) p += 1

    out.push(text.slice(i, p))
    if (p >= n) {
      i = n
      break
    }

    if (text[p] === '\\') {
      let vb = p
      while (vb < n && text[vb] === '\\') vb += 1
      const valOpenBs = vb - p
      if (vb < n && text[vb] === '"') {
        out.push(text.slice(p, vb + 1))
        out.push('[REDACTED]')
        let q = vb + 1
        while (q < n) {
          const ch = text[q]
          if (ch === '\n' || ch === '\r') break
          if (ch === '\\') {
            let qb = q
            while (qb < n && text[qb] === '\\') qb += 1
            const runBs = qb - q
            if (qb < n && text[qb] === '"') {
              if (runBs === valOpenBs) {
                out.push(text.slice(q, qb + 1))
                q = qb + 1
                break
              }
              if (runBs < valOpenBs || runBs % 2 === 0) {
                break
              }
              q = qb + 1
              continue
            }
            q = qb
            continue
          }
          if (ch === '"') break
          q += 1
        }
        i = q
        continue
      }
    }

    if (text[p] === '"' || text[p] === "'") {
      const quoteCh = text[p]
      out.push(quoteCh, '[REDACTED]')
      let q = p + 1
      while (q < n) {
        if (text[q] === '\n' || text[q] === '\r') break
        if (text[q] === '\\' && q + 1 < n) {
          q += 2
          continue
        }
        if (text[q] === quoteCh) {
          out.push(quoteCh)
          q += 1
          break
        }
        q += 1
      }
      i = q
      continue
    }

    if (text[p] === '{' || text[p] === '[') {
      const openCh = text[p]
      const closeCh = openCh === '{' ? '}' : ']'
      let depthCnt = 0
      let q = p
      while (q < n) {
        const ch = text[q]
        if (ch === '\n' || ch === '\r') break
        if (ch === openCh) depthCnt += 1
        else if (ch === closeCh) {
          depthCnt -= 1
          if (depthCnt <= 0) {
            q += 1
            break
          }
        }
        q += 1
      }
      out.push('[REDACTED]')
      i = q
      continue
    }

    let q = p
    while (
      q < n &&
      !IS_WS_CHAR_RE.test(text[q]) &&
      text[q] !== ',' &&
      text[q] !== '}' &&
      text[q] !== ']' &&
      text[q] !== '"' &&
      text[q] !== "'" &&
      text[q] !== ';'
    ) {
      q += 1
    }
    out.push('[REDACTED]')
    i = q
  }
  return out.join('')
}

function isSchemeChar(ch) {
  const c = ch.charCodeAt(0)
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    (c >= 48 && c <= 57) ||
    c === 43 || // +
    c === 46 || // .
    c === 45 // -
  )
}

function redactConnectionStrings(text) {
  // Strictly O(N) single-pass fail-closed scanner anchored on `://` (zero regex backtracking).
  // Bounded by the next `://`, `/`, `<`, `>`, or whitespace so adjacent URIs are never skipped.
  // Any non-empty segment before the last `@` in the authority slice is unconditionally
  // redacted to `[REDACTED]@` (fail-closed even on trailing/ambiguous `@` delimiters).
  let idx = text.indexOf('://')
  if (idx === -1) return text
  const n = text.length
  const parts = []
  let cursor = 0
  while (idx !== -1) {
    // Verify a valid scheme precedes `://` (at most 32 chars back)
    let schemeStart = idx
    const minSchemeStart = Math.max(cursor, idx - 32)
    while (schemeStart > minSchemeStart && isSchemeChar(text[schemeStart - 1])) {
      schemeStart -= 1
    }
    const authStart = idx + 3
    const nextIdx = text.indexOf('://', authStart)
    const authLimit = nextIdx === -1 ? n : nextIdx
    let authEnd = authStart
    while (authEnd < authLimit) {
      const ch = text[authEnd]
      if (ch === '/' || ch === '<' || ch === '>' || IS_WS_CHAR_RE.test(ch)) break
      if (ch === '\\') {
        if (authEnd + 1 < authLimit && !IS_WS_CHAR_RE.test(text[authEnd + 1])) {
          authEnd += 2
          continue
        }
        break
      }
      authEnd += 1
    }
    // If authority ran all the way up to a subsequent URI's scheme (`nextIdx`), trim that next scheme prefix back
    if (nextIdx !== -1 && authEnd === nextIdx) {
      const minTrim = Math.max(authStart, nextIdx - 32)
      while (authEnd > minTrim && isSchemeChar(text[authEnd - 1])) {
        authEnd -= 1
      }
    }
    const hasValidScheme =
      schemeStart < idx &&
      ((text.charCodeAt(schemeStart) >= 65 && text.charCodeAt(schemeStart) <= 90) ||
        (text.charCodeAt(schemeStart) >= 97 && text.charCodeAt(schemeStart) <= 122))
    if (hasValidScheme && authEnd > authStart) {
      const authority = text.slice(authStart, authEnd)
      const lastAt = authority.lastIndexOf('@')
      if (lastAt > 0) {
        const rawHost = authority.slice(lastAt + 1)
        parts.push(text.slice(cursor, authStart), `[REDACTED]@${rawHost}`)
        cursor = authEnd
      }
    }
    idx = nextIdx
  }
  if (cursor === 0) return text
  parts.push(text.slice(cursor))
  return parts.join('')
}

function redactUnterminatedQuotedSecrets(text) {
  const n = text.length
  const parts = []
  let cursor = 0
  SECRET_QUOTE_START_RE.lastIndex = 0
  let m
  while ((m = SECRET_QUOTE_START_RE.exec(text)) !== null) {
    if (m.index < cursor) continue
    const key = m[2] || m[3] || ''
    const valQ = m[4]
    const valStart = m.index + m[0].length
    if (!SECRET_KEY_NAME_RE.test(key)) {
      // Non-secret key: do NOT consume remainder of line; let regex advance cleanly.
      continue
    }
    // Check if an unescaped closing quote exists on this line
    let i = valStart
    let escaped = false
    let closedAt = -1
    while (i < n && text[i] !== '\r' && text[i] !== '\n') {
      const ch = text[i]
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === valQ) {
        closedAt = i
        break
      }
      i += 1
    }
    if (closedAt !== -1) {
      // Closed quoted value (already handled or `[REDACTED]`); advance past it
      SECRET_QUOTE_START_RE.lastIndex = closedAt + 1
      continue
    }
    // Unterminated secret quote -> fail closed to end of line
    parts.push(text.slice(cursor, valStart), `[REDACTED]${valQ}`)
    cursor = i
    SECRET_QUOTE_START_RE.lastIndex = i
  }
  if (cursor === 0) return text
  parts.push(text.slice(cursor))
  return parts.join('')
}

export function normalizeRepoScopePath(rawPath) {
  return String(rawPath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
}

export function redactSecretTokens(raw, depth = 0) {
  if (depth > MAX_REDACT_DEPTH) return '[REDACTED_DEPTH]'
  if (raw === null || raw === undefined) return ''
  let text = String(raw)
  if (!text) return ''
  if (text.length > MAX_REDACT_INPUT_CHARS) return '[REDACTED_OVERSIZED]'

  // 1. Balanced JSON substrings (single-pass O(N), recursively redacting secret-named keys & nested JSON strings)
  text = redactBalancedJsonSubstrings(text, depth)

  // 2. Single-pass O(N) fail-closed scanner for unparsed escaped secret keys (\"token\":, \\\"password\\\":)
  text = redactEscapedSecretKeys(text)

  // 3. Connection strings with credentials (supports punctuation & '@' inside passwords)
  text = redactConnectionStrings(text)

  // 4. Authorization Bearer / Basic schemes
  text = text.replace(AUTH_SCHEME_TOKEN_RE, (full, scheme, val) => {
    if (val.startsWith('[REDACTED')) return full
    return `${scheme} [REDACTED]`
  })

  // 5. Quoted & unquoted key-value assignments for secret-named keys
  text = text.replace(QUOTED_KEY_DQUOTE_VAL_RE, (full, q, key, sep) =>
    SECRET_KEY_NAME_RE.test(key) ? `${q}${key}${q}${sep}"[REDACTED]"` : full
  )
  text = text.replace(QUOTED_KEY_SQUOTE_VAL_RE, (full, q, key, sep) =>
    SECRET_KEY_NAME_RE.test(key) ? `${q}${key}${q}${sep}'[REDACTED]'` : full
  )
  text = text.replace(BARE_KEY_DQUOTE_VAL_RE, (full, key, sep) =>
    SECRET_KEY_NAME_RE.test(key) ? `${key}${sep}"[REDACTED]"` : full
  )
  text = text.replace(BARE_KEY_SQUOTE_VAL_RE, (full, key, sep) =>
    SECRET_KEY_NAME_RE.test(key) ? `${key}${sep}'[REDACTED]'` : full
  )
  text = text.replace(QUOTED_KEY_UNQUOTED_VAL_RE, (full, q, key, sep, val) => {
    if (!SECRET_KEY_NAME_RE.test(key)) return full
    if (val.startsWith('[REDACTED')) return full
    return `${q}${key}${q}${sep}[REDACTED]`
  })
  text = text.replace(BARE_KEY_UNQUOTED_VAL_RE, (full, key, sep, val) => {
    if (!SECRET_KEY_NAME_RE.test(key)) return full
    if (val.startsWith('[REDACTED') || /^(?:Bearer|Basic)$/i.test(val)) return full
    return `${key}${sep}[REDACTED]`
  })

  // 5b. Single-pass O(N) fail-closed scrubbing for truncated/unterminated quoted secret assignments
  // (e.g. `{"msg":"ok","token":"CANARY` or `foo="ok" password="CANARY partial`):
  // NEVER consumes past a non-secret key; only redacts to end-of-line when a secret key's
  // opening quote has no unescaped matching closing quote on the same line.
  text = redactUnterminatedQuotedSecrets(text)

  // 6. Standalone whole-secret tokens
  for (const [re, replacement] of STANDALONE_SECRET_PATTERNS) {
    text = text.replace(re, replacement)
  }

  return text
}

function collapseText(raw, maxLen = 220) {
  const clean = redactSecretTokens(raw).replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  return clean.length > maxLen ? `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…` : clean
}

function normalizeTitleKey(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[\[\]()（）【】「」"'`.,:;!?，。：；！？/\\_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function extractSubstantiveTokens(raw) {
  const clean = normalizeTitleKey(raw)
  if (!clean) return new Set()
  const tokens = new Set()
  // ASCII words (len >= 3, excluding stopwords)
  for (const m of clean.matchAll(/[a-z0-9]{3,}/g)) {
    const word = m[0]
    if (!STOPWORDS.has(word)) tokens.add(word)
  }
  // CJK 2-char bigrams for Chinese/Japanese/Korean titles
  for (const m of clean.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const seg = m[0]
    if (seg.length === 2) {
      tokens.add(seg)
    } else {
      for (let i = 0; i < seg.length - 1; i += 1) {
        tokens.add(seg.slice(i, i + 2))
      }
    }
  }
  return tokens
}

function countSharedTokens(setA, setB) {
  if (!setA || !setB || setA.size === 0 || setB.size === 0) return 0
  const [smaller, larger] = setA.size <= setB.size ? [setA, setB] : [setB, setA]
  let count = 0
  for (const tok of smaller) {
    if (larger.has(tok)) count += 1
  }
  return count
}

function isGenericTitle(normTitle) {
  if (!normTitle || normTitle.length < 6) return true
  if (GENERIC_TITLES.has(normTitle)) return true
  if (/^(?:fh|step|task|job|worker)\s*[0-9_-]+$/i.test(normTitle)) return true
  return false
}

function titlesStronglyOverlap(titleA, titleB) {
  const normA = normalizeTitleKey(titleA)
  const normB = normalizeTitleKey(titleB)
  if (!normA || !normB) return false
  if (normA === normB) {
    return !isGenericTitle(normA)
  }
  const tokA = extractSubstantiveTokens(normA)
  const tokB = extractSubstantiveTokens(normB)
  const shared = countSharedTokens(tokA, tokB)
  if (shared < 2) return false
  const union = tokA.size + tokB.size - shared
  if (union <= 0) return false
  return shared / union >= 0.4
}

function hasExplicitRetryLineage(failRec, okRec) {
  if (okRec.retryOfJobId && failRec.jobId && okRec.retryOfJobId === failRec.jobId) return true
  if (okRec.taskId && failRec.taskId && okRec.taskId === failRec.taskId) return true
  if (okRec.retryLineageId && failRec.retryLineageId && okRec.retryLineageId === failRec.retryLineageId) return true
  return false
}

function resolveEventSeq(ev, idx) {
  const n = Number(ev?.seq)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : idx + 1
}

function formatRepoPrefix(repoName) {
  const clean = collapseText(repoName, 48).split('·')[0].trim()
  return clean ? `[${clean}] ` : ''
}

function finalizeCandidate(rawCandidate) {
  const title = redactSecretTokens(rawCandidate.title)
  const summary = redactSecretTokens(rawCandidate.summary)
  const content = redactSecretTokens(rawCandidate.content)
  const cue = redactSecretTokens(rawCandidate.cue)
  const evidence = redactSecretTokens(rawCandidate.evidence)
  const reason = redactSecretTokens(rawCandidate.reason)
  const sig = makeEventLessonSignature(rawCandidate)

  const taint = taintCheckMemoryProposal({
    title,
    body: content,
    cue,
    evidence,
    source: EVENT_DISTILL_ORIGIN
  })
  return {
    ...rawCandidate,
    title,
    summary,
    content,
    body: content,
    cue,
    evidence,
    reason,
    ...(sig ? { eventLessonSignature: sig, _eventLessonSignature: sig } : {}),
    origin: EVENT_DISTILL_ORIGIN,
    source: EVENT_DISTILL_ORIGIN,
    layer: 'current',
    destination: 'memfw',
    tainted: Boolean(taint.tainted),
    taintSeverity: taint.severity || 'none',
    taintReasons: Array.isArray(taint.reasons) ? taint.reasons : [],
    taintFindings: Array.isArray(taint.findings) ? taint.findings : [],
    requiresUserConfirm: true
  }
}

/**
 * Deterministic dedup signature for an event-distilled memory candidate:
 * `<pattern>:<sorted-evidence-seqs>`.
 */
export function makeEventLessonSignature(candidate) {
  if (!candidate || typeof candidate !== 'object') return ''
  const pattern = String(candidate.pattern || '').trim().toLowerCase()
  const seqs = Array.isArray(candidate.evidenceSeqs)
    ? Array.from(
        new Set(
          candidate.evidenceSeqs
            .map((n) => Number(n))
            .filter((n) => Number.isFinite(n) && n > 0)
            .map((n) => Math.floor(n))
        )
      ).sort((a, b) => a - b)
    : []
  if (pattern && seqs.length > 0) {
    return `${pattern}:${seqs.join(',')}`
  }
  const existing = String(candidate.eventLessonSignature || candidate._eventLessonSignature || '').trim()
  return existing
}

/**
 * Deterministically distill verified operational memory candidates from thread events.
 * Strictly pure, zero-LLM, O(N), repo-scoped, secret-redacted, taint-checked, and ALWAYS
 * `requiresUserConfirm: true`.
 */
export function extractEventDrivenMemoryCandidates({
  events = [],
  worktreePath = null,
  repoName = '',
  maxCandidates = 2
} = {}) {
  const parsedCap = Number.isFinite(Number(maxCandidates)) ? Math.floor(Number(maxCandidates)) : 2
  const cap = Math.max(0, Math.min(5, parsedCap))
  if (cap === 0 || !Array.isArray(events) || events.length === 0) return []

  const targetWt = normalizeRepoScopePath(worktreePath)
  const repoPrefix = formatRepoPrefix(repoName)
  const cleanRepoName = collapseText(repoName, 80)

  // Pass 1: Strict repo-scope filtering + chronological index preservation
  const scoped = []
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]
    if (!ev || typeof ev !== 'object' || !ev.type) continue
    const evWt = normalizeRepoScopePath(ev.worktreePath)
    if (targetWt && evWt !== targetWt) continue
    scoped.push({ ev, seq: resolveEventSeq(ev, i), wt: evWt })
  }
  if (scoped.length === 0) return []

  // Pass 2: Detect Pattern A (Failure -> Recovery) and collect Pattern B (Recurring Friction)
  const unmatchedFailuresByPill = new Map()
  const recentUnmatchedFailures = []
  const recoveryCandidates = []
  const frictionByType = new Map()
  const allFriction = []

  for (const item of scoped) {
    const { ev, seq, wt } = item
    const type = String(ev.type || '').trim()
    const payload = ev.payload && typeof ev.payload === 'object' ? ev.payload : {}

    if (type === 'step.failed') {
      const pillKey = String(payload.pillKey || '').trim().toLowerCase()
      const turnId = String(ev.turnId || '').trim()
      const failRec = {
        seq,
        wt,
        turnId,
        pillKey,
        jobId: String(payload.jobId || '').trim(),
        taskId: String(payload.taskId || '').trim(),
        retryLineageId: String(payload.retryLineageId || '').trim(),
        title: String(payload.title || '').trim(),
        error: String(payload.error || '').trim(),
        agentLabel: String(payload.agentLabel || payload.agentId || 'worker').trim(),
        matched: false
      }
      if (pillKey) {
        const key = `${wt}::${pillKey}`
        let list = unmatchedFailuresByPill.get(key)
        if (!list) {
          list = []
          unmatchedFailuresByPill.set(key, list)
        }
        list.push(failRec)
      }
      recentUnmatchedFailures.push(failRec)
      if (recentUnmatchedFailures.length > 64) {
        recentUnmatchedFailures.shift()
      }
      continue
    }

    if (type === 'step.completed') {
      const pillKey = String(payload.pillKey || '').trim().toLowerCase()
      const okTurnId = String(ev.turnId || '').trim()
      const okTitle = String(payload.title || '').trim()
      const okRec = {
        turnId: okTurnId,
        pillKey,
        retryOfJobId: String(payload.retryOfJobId || '').trim(),
        taskId: String(payload.taskId || '').trim(),
        retryLineageId: String(payload.retryLineageId || '').trim()
      }
      let matchedFail = null

      // 1. Explicit retry lineage match (retryOfJobId === jobId or shared taskId/retryLineageId)
      if (okRec.retryOfJobId || okRec.taskId || okRec.retryLineageId) {
        for (let j = recentUnmatchedFailures.length - 1; j >= 0; j -= 1) {
          const cand = recentUnmatchedFailures[j]
          if (cand.matched || cand.wt !== wt || cand.seq > seq) continue
          if (hasExplicitRetryLineage(cand, okRec)) {
            matchedFail = cand
            break
          }
        }
      }

      // 2. Same-turn pillKey match ONLY (prevents ordinary fh_1/fh_2 across different turns from false-matching)
      if (!matchedFail && pillKey && okTurnId) {
        const list = unmatchedFailuresByPill.get(`${wt}::${pillKey}`)
        if (list && list.length > 0) {
          for (let j = list.length - 1; j >= 0; j -= 1) {
            const cand = list[j]
            if (!cand.matched && cand.seq <= seq && cand.turnId && cand.turnId === okTurnId) {
              matchedFail = cand
              break
            }
          }
        }
      }

      // 3. Cross-turn / fallback strong title semantic match (identical non-generic title len>=6 OR >=2 shared tokens with Jaccard >= 0.4)
      if (!matchedFail && okTitle) {
        for (let j = recentUnmatchedFailures.length - 1; j >= 0; j -= 1) {
          const cand = recentUnmatchedFailures[j]
          if (cand.matched || cand.wt !== wt || cand.seq > seq) continue
          if (titlesStronglyOverlap(cand.title, okTitle)) {
            matchedFail = cand
            break
          }
        }
      }

      if (matchedFail) {
        matchedFail.matched = true
        const stepLabel = collapseText(okTitle || matchedFail.title || pillKey || '任务步骤', 64)
        const failErr = collapseText(matchedFail.error || 'step failed', 180)
        const okSummary = collapseText(payload.summary || '', 180)
        const okAgent = collapseText(payload.agentLabel || payload.agentId || 'worker', 40)
        const failAgent = collapseText(matchedFail.agentLabel || 'worker', 40)

        const title = `${repoPrefix}故障恢复经验：${stepLabel}`.slice(0, 110)
        const summary = collapseText(
          `「${stepLabel}」曾因 ${failErr} 失败，后由 ${okAgent} 修复并通过${okSummary ? `（${okSummary}）` : ''}。`,
          220
        )
        const content = [
          `步骤「${stepLabel}」先在 ${failAgent} 执行失败（#${matchedFail.seq}：${failErr}），随后在 #${seq} 由 ${okAgent} 恢复完成。`,
          okSummary ? `恢复结果：${okSummary}` : '后续同类任务应提前规避该失败条件并复核前置依赖。'
        ].join('\n')
        const cue = collapseText(`Step "${stepLabel}" failed: ${failErr}`, 220)
        const evidence = collapseText(
          `event #${matchedFail.seq} step.failed (${failErr}) -> event #${seq} step.completed (${okAgent}${okSummary ? `: ${okSummary}` : ''})`,
          420
        )

        recoveryCandidates.push(
          finalizeCandidate({
            category: 'lesson',
            type: 'pitfall',
            title,
            summary,
            content,
            cue,
            evidence,
            reason: `由事件账本 #${matchedFail.seq} → #${seq} 失败恢复对确定性提炼，需人工确认写入`,
            pattern: 'failure_recovery',
            evidenceSeqs: [matchedFail.seq, seq],
            ...(cleanRepoName ? { repoName: cleanRepoName } : {})
          })
        )
      }
      continue
    }

    if (FRICTION_TYPE_SET.has(type)) {
      const detail = collapseText(
        payload.reason || payload.error || payload.title || payload.skillName || payload.verdict || '',
        160
      )
      const fRec = { type, seq, detail }
      allFriction.push(fRec)
      let bucket = frictionByType.get(type)
      if (!bucket) {
        bucket = []
        frictionByType.set(type, bucket)
      }
      bucket.push(fRec)
    }
  }

  // Build Pattern B candidates (group by type >= 2, else combined >= 2)
  const frictionCandidates = []
  for (const [fType, bucket] of frictionByType.entries()) {
    if (bucket.length < 2) continue
    const meta = FRICTION_METADATA[fType] || {
      titlePrefix: `高频告警护栏 (${fType})`,
      guidance: `本仓库多次触发 ${fType} 告警，应提前排查触发原因并收敛执行策略。`
    }
    const evidenceSeqs = Array.from(new Set(bucket.map((b) => b.seq))).sort((a, b) => a - b)
    const detailNotes = Array.from(new Set(bucket.map((b) => b.detail).filter(Boolean))).slice(0, 3)
    const detailLine = detailNotes.length > 0 ? `近期触发摘要：${detailNotes.join('；')}` : ''

    const title = `${repoPrefix}${meta.titlePrefix}（${fType} ×${bucket.length}）`.slice(0, 110)
    const summary = collapseText(`${meta.guidance}${detailLine ? ` ${detailLine}` : ''}`, 220)
    const content = [
      `当前仓库共观测到 ${bucket.length} 次 \`${fType}\` 信号（事件 #${evidenceSeqs.join(', #')}）。`,
      meta.guidance,
      detailLine
    ]
      .filter(Boolean)
      .join('\n')
    const cue = collapseText(`Recurring ${fType} (${bucket.length}x)${detailNotes[0] ? `: ${detailNotes[0]}` : ''}`, 220)
    const evidence = collapseText(
      `events #${evidenceSeqs.join(', #')} [${fType}]${detailLine ? ` — ${detailLine}` : ''}`,
      420
    )

    frictionCandidates.push(
      finalizeCandidate({
        category: 'guardrail',
        type: 'preference',
        title,
        summary,
        content,
        cue,
        evidence,
        reason: `由事件账本 ${bucket.length} 次 ${fType} 护栏信号确定性提炼，需人工确认写入`,
        pattern: 'recurring_friction',
        frictionTypes: [fType],
        evidenceSeqs,
        ...(cleanRepoName ? { repoName: cleanRepoName } : {})
      })
    )
  }

  if (frictionCandidates.length === 0 && allFriction.length >= 2) {
    const typesUsed = Array.from(new Set(allFriction.map((f) => f.type)))
    const evidenceSeqs = Array.from(new Set(allFriction.map((f) => f.seq))).sort((a, b) => a - b)
    const detailNotes = Array.from(new Set(allFriction.map((f) => f.detail).filter(Boolean))).slice(0, 3)
    const detailLine = detailNotes.length > 0 ? `近期触发摘要：${detailNotes.join('；')}` : ''

    const title = `${repoPrefix}执行与安全护栏告警（${typesUsed.join(' / ')}）`.slice(0, 110)
    const summary = collapseText(
      `本仓库连续出现 ${allFriction.length} 次安全/看门狗摩擦信号（${typesUsed.join(', ')}），应先收敛执行边界并人工核查。`,
      220
    )
    const content = [
      `当前仓库共观测到 ${allFriction.length} 次运行摩擦信号（${typesUsed.join(', ')}；事件 #${evidenceSeqs.join(', #')}）。`,
      '建议优先拆分小粒度任务、复核受阻的外部技能或仓库 Harness 配置，避免重复触发停滞与安全拦截。',
      detailLine
    ]
      .filter(Boolean)
      .join('\n')
    const cue = collapseText(`Recurring operational friction: ${typesUsed.join(', ')}`, 220)
    const evidence = collapseText(
      `events #${evidenceSeqs.join(', #')} [${typesUsed.join(', ')}]${detailLine ? ` — ${detailLine}` : ''}`,
      420
    )

    frictionCandidates.push(
      finalizeCandidate({
        category: 'guardrail',
        type: 'preference',
        title,
        summary,
        content,
        cue,
        evidence,
        reason: `由事件账本 ${allFriction.length} 次运行/安全摩擦信号确定性提炼，需人工确认写入`,
        pattern: 'recurring_friction',
        frictionTypes: typesUsed,
        evidenceSeqs,
        ...(cleanRepoName ? { repoName: cleanRepoName } : {})
      })
    )
  }

  // Deduplicate by normalized (pattern, title) and select fairly across patterns (newest-first)
  const dedup = (list) => {
    const seen = new Set()
    const out = []
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const c = list[i]
      const key = `${c.pattern}::${normalizeTitleKey(c.title)}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push(c)
    }
    return out
  }

  const dedupRecovery = dedup(recoveryCandidates)
  const dedupFriction = dedup(frictionCandidates)
  const selected = []
  let rIdx = 0
  let fIdx = 0
  while (selected.length < cap && (rIdx < dedupRecovery.length || fIdx < dedupFriction.length)) {
    if (rIdx < dedupRecovery.length && selected.length < cap) {
      selected.push(dedupRecovery[rIdx])
      rIdx += 1
    }
    if (fIdx < dedupFriction.length && selected.length < cap) {
      selected.push(dedupFriction[fIdx])
      fIdx += 1
    }
  }
  return selected
}

function proposalsOverlap(a, b) {
  const titleA = normalizeTitleKey(a?.title)
  const titleB = normalizeTitleKey(b?.title)
  if (titleA && titleB) {
    if (titleA === titleB) return true
    const minLen = Math.min(titleA.length, titleB.length)
    if (minLen >= 8 && (titleA.includes(titleB) || titleB.includes(titleA))) return true
    const tokA = extractSubstantiveTokens(titleA)
    const tokB = extractSubstantiveTokens(titleB)
    const minTok = Math.min(tokA.size, tokB.size)
    if (minTok >= 2 && countSharedTokens(tokA, tokB) / minTok >= 0.65) return true
  }

  const sumA = normalizeTitleKey(a?.summary || a?.body || a?.content).slice(0, 140)
  const sumB = normalizeTitleKey(b?.summary || b?.body || b?.content).slice(0, 140)
  if (sumA && sumB) {
    if (sumA === sumB) return true
    const tokA = extractSubstantiveTokens(sumA)
    const tokB = extractSubstantiveTokens(sumB)
    const minTok = Math.min(tokA.size, tokB.size)
    if (minTok >= 4 && countSharedTokens(tokA, tokB) / minTok >= 0.75) return true
  }
  return false
}

/**
 * Merge explicit raw memory proposals (LLM JSON / Markdown suggested / CLI staged) with
 * deterministic event-distilled candidates. Existing explicit proposals ALWAYS keep priority,
 * duplicates are skipped by normalized title/summary overlap, and total never exceeds `maxTotal`.
 */
export function mergeEventDrivenMemoryProposals(
  existingRawProposals = [],
  eventCandidates = [],
  { maxTotal = 6 } = {}
) {
  const parsedCap = Number.isFinite(Number(maxTotal)) ? Math.floor(Number(maxTotal)) : 6
  const cap = Math.max(0, Math.min(20, parsedCap))
  if (cap === 0) return []

  const existingList = Array.isArray(existingRawProposals) ? existingRawProposals : []
  const eventList = Array.isArray(eventCandidates) ? eventCandidates : []

  const merged = []
  for (const item of existingList) {
    if (!item || typeof item !== 'object') continue
    merged.push(item)
    if (merged.length >= cap) return merged
  }

  for (const cand of eventList) {
    if (merged.length >= cap) break
    if (!cand || typeof cand !== 'object') continue
    if (merged.some((existing) => proposalsOverlap(existing, cand))) continue
    const sig = cand.eventLessonSignature || cand._eventLessonSignature || makeEventLessonSignature(cand)
    merged.push({
      ...cand,
      ...(sig ? { eventLessonSignature: sig, _eventLessonSignature: sig } : {}),
      requiresUserConfirm: true
    })
  }
  return merged
}
