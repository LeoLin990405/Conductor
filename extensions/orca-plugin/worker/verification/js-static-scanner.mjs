/**
 * worker/verification/js-static-scanner.mjs — Deterministic Static JS Lexer & Symbol Extractors
 *
 * Pure Node.js 20+ ESM leaf module (zero local deps, zero runtime npm deps).
 * Provides comment/string/template/regex-aware static analysis helpers consumed by
 * `entropy-audit.mjs`:
 *   - `stripJsCommentsPreservingLines`
 *   - `stripBarrelReExports`
 *   - `extractDeclaredExports`
 *   - `extractNormalizedFunctions`
 *   - `detectCommentedCodeBlocks`
 */

import crypto from 'node:crypto'
import path from 'node:path'

export const MIN_DUPLICATE_NORMALIZED_LINES = 8
export const MIN_COMMENTED_CODE_LINES = 15

const NON_FUNCTION_KEYWORDS = new Set([
  'if',
  'else',
  'for',
  'while',
  'do',
  'switch',
  'case',
  'catch',
  'try',
  'finally',
  'with',
  'return',
  'throw',
  'typeof',
  'delete',
  'void',
  'yield',
  'await',
  'new',
  'import',
  'export',
  'class',
  'extends',
  'super',
  'default'
])

/**
 * Strip JS comments while preserving newlines and string/template literals.
 * Used both for accurate export extraction (preserving line numbers) and reference scanning.
 */
export function stripJsCommentsPreservingLines(source, { maskStrings = false } = {}) {
  const len = source.length
  let out = ''
  let i = 0
  let prevNonWs = ''
  let prevWord = ''

  const appendLiteralChar = (ch) => {
    if (!maskStrings) {
      out += ch
    } else {
      out += ch === '\n' ? '\n' : ' '
    }
  }

  const canPrecedeRegex = () => {
    if (!prevNonWs) return true
    if ('(,=:[!&|?;{}~+-*/%^<>'.includes(prevNonWs)) return true
    return ['return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete', 'new', 'yield', 'await'].includes(prevWord)
  }

  const scanTemplate = () => {
    out += '`'
    i += 1
    while (i < len) {
      const ch = source[i]
      if (ch === '\\' && i + 1 < len) {
        appendLiteralChar(ch)
        appendLiteralChar(source[i + 1])
        i += 2
        continue
      }
      if (ch === '`') {
        out += '`'
        i += 1
        prevNonWs = '`'
        prevWord = ''
        return
      }
      if (ch === '$' && source[i + 1] === '{') {
        out += '${'
        i += 2
        let depth = 1
        while (i < len && depth > 0) {
          const c = source[i]
          if (c === '{') {
            depth += 1
            out += c
            i += 1
          } else if (c === '}') {
            depth -= 1
            out += c
            i += 1
          } else if (c === '\'' || c === '"') {
            const q = c
            out += q
            i += 1
            while (i < len) {
              const sc = source[i]
              if (sc === '\\' && i + 1 < len) {
                appendLiteralChar(sc)
                appendLiteralChar(source[i + 1])
                i += 2
              } else if (sc === q) {
                out += q
                i += 1
                break
              } else {
                appendLiteralChar(sc)
                i += 1
              }
            }
          } else if (c === '`') {
            scanTemplate()
          } else if (c === '/' && source[i + 1] === '/') {
            while (i < len && source[i] !== '\n') i += 1
          } else if (c === '/' && source[i + 1] === '*') {
            i += 2
            while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
              if (source[i] === '\n') out += '\n'
              i += 1
            }
            if (i < len) i += 2
          } else {
            out += c
            i += 1
          }
        }
        continue
      }
      appendLiteralChar(ch)
      i += 1
    }
  }

  while (i < len) {
    const ch = source[i]
    const next = source[i + 1]

    // Single-line comment
    if (ch === '/' && next === '/') {
      i += 2
      while (i < len && source[i] !== '\n') i += 1
      continue
    }

    // Multi-line comment
    if (ch === '/' && next === '*') {
      i += 2
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n'
        i += 1
      }
      if (i < len) i += 2
      continue
    }

    // String literal
    if (ch === '\'' || ch === '"') {
      const q = ch
      out += q
      i += 1
      while (i < len) {
        const sc = source[i]
        if (sc === '\\' && i + 1 < len) {
          appendLiteralChar(sc)
          appendLiteralChar(source[i + 1])
          i += 2
        } else if (sc === q) {
          out += q
          i += 1
          break
        } else {
          appendLiteralChar(sc)
          i += 1
        }
      }
      prevNonWs = q
      prevWord = ''
      continue
    }

    // Template literal
    if (ch === '`') {
      scanTemplate()
      continue
    }

    // Regex literal
    if (ch === '/' && next !== '/' && next !== '*' && canPrecedeRegex()) {
      out += '/'
      i += 1
      let inClass = false
      while (i < len) {
        const rc = source[i]
        if (rc === '\\' && i + 1 < len) {
          appendLiteralChar(rc)
          appendLiteralChar(source[i + 1])
          i += 2
        } else if (rc === '[') {
          inClass = true
          appendLiteralChar(rc)
          i += 1
        } else if (rc === ']') {
          inClass = false
          appendLiteralChar(rc)
          i += 1
        } else if (rc === '/' && !inClass) {
          out += '/'
          i += 1
          break
        } else if (rc === '\n') {
          out += '\n'
          i += 1
          break
        } else {
          appendLiteralChar(rc)
          i += 1
        }
      }
      while (i < len && /[a-z]/i.test(source[i])) {
        out += source[i]
        i += 1
      }
      prevNonWs = '/'
      prevWord = ''
      continue
    }

    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1
      while (end < len && /[A-Za-z0-9_$]/.test(source[end])) end += 1
      const word = source.slice(i, end)
      out += word
      prevWord = word
      prevNonWs = word[word.length - 1]
      i = end
      continue
    }

    out += ch
    if (!/\s/.test(ch)) {
      prevNonWs = ch
      prevWord = ''
    }
    i += 1
  }

  return out
}

/**
 * Strip `export { ... } from '...'` and `export * from '...'` re-export clauses
 * from barrel files so pure barrel pass-throughs do not mask truly unreferenced symbols.
 */
export function stripBarrelReExports(commentFreeSource) {
  return commentFreeSource
    .replace(/\bexport\s*\{[\s\S]*?\}\s*from\s*['"][^'"]+['"]\s*;?/g, '')
    .replace(/\bexport\s*\*\s*(?:as\s+[A-Za-z_$][A-Za-z0-9_$]*\s+)?from\s*['"][^'"]+['"]\s*;?/g, '')
}

function lineNumberAt(source, index) {
  let line = 1
  for (let i = 0; i < index && i < source.length; i += 1) {
    if (source[i] === '\n') line += 1
  }
  return line
}

/**
 * Extract directly exported symbols (`function`, `const`, `let`, `var`, `class`, and local `export { ... }`)
 * from comment-stripped source, ignoring re-export barrels (`export ... from '...'`).
 */
export function extractDeclaredExports(commentFreeSource) {
  const found = []
  const seen = new Set()
  const add = (symbol, index, declKind) => {
    if (!symbol || seen.has(symbol)) return
    seen.add(symbol)
    found.push({ symbol, line: lineNumberAt(commentFreeSource, index), declKind })
  }

  // 1. export [default] [async] function [*] Name
  const fnRe = /(?:^|[\r\n;])\s*export\s+(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g
  for (const m of commentFreeSource.matchAll(fnRe)) {
    add(m[1], m.index + m[0].indexOf('export'), 'function')
  }

  // 2. export [default] class Name
  const classRe = /(?:^|[\r\n;])\s*export\s+(?:default\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/g
  for (const m of commentFreeSource.matchAll(classRe)) {
    add(m[1], m.index + m[0].indexOf('export'), 'class')
  }

  // 3. export const|let|var Name = ...
  const varRe = /(?:^|[\r\n;])\s*export\s+(const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/g
  for (const m of commentFreeSource.matchAll(varRe)) {
    add(m[2], m.index + m[0].indexOf('export'), m[1])
  }

  // 4. export const|let|var { a, b: c } = ...
  const destructRe = /(?:^|[\r\n;])\s*export\s+(const|let|var)\s*\{([^}]+)\}\s*=/g
  for (const m of commentFreeSource.matchAll(destructRe)) {
    const baseIdx = m.index + m[0].indexOf('export')
    for (const part of m[2].split(',')) {
      const cleaned = part.split('=')[0].trim()
      if (!cleaned) continue
      const colonIdx = cleaned.indexOf(':')
      const sym = (colonIdx >= 0 ? cleaned.slice(colonIdx + 1) : cleaned).trim()
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(sym)) {
        add(sym, baseIdx, m[1])
      }
    }
  }

  // 5. Local named exports: `export { a, b as c }` WITHOUT `from '...'`
  const namedExportRe = /(?:^|[\r\n;])\s*export\s*\{([^}]+)\}(?!\s*from\b)/g
  for (const m of commentFreeSource.matchAll(namedExportRe)) {
    const baseIdx = m.index + m[0].indexOf('export')
    for (const part of m[1].split(',')) {
      const cleaned = part.trim()
      if (!cleaned) continue
      const asMatch = cleaned.match(/^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/)
      const sym = asMatch ? asMatch[2] : cleaned
      if (sym !== 'default' && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(sym)) {
        add(sym, baseIdx, 'named')
      }
    }
  }

  found.sort((a, b) => a.line - b.line || (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0))
  return found
}

/**
 * Find the matching closing delimiter (`)` or `}`) starting at `openIdx` inside comment-stripped JS source,
 * respecting strings, template literals, and regex literals.
 */
function findMatchingDelimiter(src, openIdx, openChar, closeChar) {
  const len = src.length
  let depth = 0
  let i = openIdx
  let prevNonWs = ''

  while (i < len) {
    const ch = src[i]

    if (ch === '\'' || ch === '"') {
      const q = ch
      i += 1
      while (i < len) {
        if (src[i] === '\\') {
          i += 2
          continue
        }
        if (src[i] === q) {
          i += 1
          break
        }
        i += 1
      }
      prevNonWs = q
      continue
    }

    if (ch === '`') {
      i += 1
      let tplDepth = 0
      while (i < len) {
        if (src[i] === '\\') {
          i += 2
          continue
        }
        if (src[i] === '$' && src[i + 1] === '{') {
          tplDepth += 1
          i += 2
          continue
        }
        if (tplDepth > 0 && src[i] === '}') {
          tplDepth -= 1
          i += 1
          continue
        }
        if (tplDepth === 0 && src[i] === '`') {
          i += 1
          break
        }
        i += 1
      }
      prevNonWs = '`'
      continue
    }

    if (ch === '/' && '(,=:[!&|?;{}~+-*/%^<>'.includes(prevNonWs || '(')) {
      i += 1
      let inClass = false
      while (i < len) {
        if (src[i] === '\\') {
          i += 2
          continue
        }
        if (src[i] === '[') inClass = true
        else if (src[i] === ']') inClass = false
        else if (src[i] === '/' && !inClass) {
          i += 1
          break
        } else if (src[i] === '\n') {
          break
        }
        i += 1
      }
      prevNonWs = '/'
      continue
    }

    if (ch === openChar) {
      depth += 1
    } else if (ch === closeChar) {
      depth -= 1
      if (depth === 0) return i
    }

    if (!/\s/.test(ch)) prevNonWs = ch
    i += 1
  }

  return -1
}

function skipWhitespace(src, idx) {
  let i = idx
  while (i < src.length && /\s/.test(src[i])) i += 1
  return i
}

/**
 * Extract named functions (`function foo(...) { ... }`, `const foo = (...) => { ... }`,
 * `const foo = function(...) { ... }`) with normalized SHA-256 hashes of their bodies.
 */
export function extractNormalizedFunctions(commentFreeSource, maskedSource, relPath) {
  const functions = []
  const seenSpans = new Set()

  const recordBody = (symbol, headerIndex, braceOpenIdx) => {
    if (!symbol || NON_FUNCTION_KEYWORDS.has(symbol)) return
    const braceCloseIdx = findMatchingDelimiter(maskedSource, braceOpenIdx, '{', '}')
    if (braceCloseIdx < 0) return
    const spanKey = `${braceOpenIdx}:${braceCloseIdx}`
    if (seenSpans.has(spanKey)) return
    seenSpans.add(spanKey)

    const inner = commentFreeSource.slice(braceOpenIdx + 1, braceCloseIdx)
    const normalizedLines = inner
      .split(/\r?\n/)
      .map((line) => line.replace(/[ \t]+/g, ' ').trim())
      .filter((line) => line.length > 0)

    if (normalizedLines.length < MIN_DUPLICATE_NORMALIZED_LINES) return

    const normalizedBody = normalizedLines.join('\n')
    const hash = crypto.createHash('sha256').update(normalizedBody).digest('hex')
    functions.push({
      file: relPath,
      line: lineNumberAt(maskedSource, headerIndex),
      symbol,
      normalizedLineCount: normalizedLines.length,
      hash
    })
  }

  // 1. Named function declarations & expressions: `[async] function [*] name(...) {`
  const fnDeclRe = /\b(?:async\s+)?function\s*\*?\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g
  for (const m of maskedSource.matchAll(fnDeclRe)) {
    const parenOpen = m.index + m[0].length - 1
    const parenClose = findMatchingDelimiter(maskedSource, parenOpen, '(', ')')
    if (parenClose < 0) continue
    const afterParen = skipWhitespace(maskedSource, parenClose + 1)
    if (maskedSource[afterParen] === '{') {
      recordBody(m[1], m.index, afterParen)
    }
  }

  // 2. Variable-assigned arrow & anonymous function expressions: `const/let/var name = [async] (...) => {`
  const varFnRe = /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s+)?/g
  for (const m of maskedSource.matchAll(varFnRe)) {
    const rhsStart = m.index + m[0].length
    const ch = maskedSource[rhsStart]
    if (ch === '(') {
      const parenClose = findMatchingDelimiter(maskedSource, rhsStart, '(', ')')
      if (parenClose < 0) continue
      const afterParen = skipWhitespace(maskedSource, parenClose + 1)
      if (maskedSource.slice(afterParen, afterParen + 2) === '=>') {
        const afterArrow = skipWhitespace(maskedSource, afterParen + 2)
        if (maskedSource[afterArrow] === '{') {
          recordBody(m[1], m.index, afterArrow)
        }
      }
    } else if (/^function\b/.test(maskedSource.slice(rhsStart))) {
      const parenOpen = maskedSource.indexOf('(', rhsStart)
      if (parenOpen < 0) continue
      const parenClose = findMatchingDelimiter(maskedSource, parenOpen, '(', ')')
      if (parenClose < 0) continue
      const afterParen = skipWhitespace(maskedSource, parenClose + 1)
      if (maskedSource[afterParen] === '{') {
        recordBody(m[1], m.index, afterParen)
      }
    } else if (/^[A-Za-z_$][A-Za-z0-9_$]*\s*=>/.test(maskedSource.slice(rhsStart))) {
      const arrowIdx = maskedSource.indexOf('=>', rhsStart)
      const afterArrow = skipWhitespace(maskedSource, arrowIdx + 2)
      if (maskedSource[afterArrow] === '{') {
        recordBody(m[1], m.index, afterArrow)
      }
    }
  }

  return functions
}

const JSDOC_TAG_LINE_RE = /^\s*@[a-zA-Z][\w-]*/
const DECORATIVE_LINE_RE = /^[\s\-=_*#|/\\+~.:<>]+$/
const STRONG_CODE_LINE_RE =
  /\b(?:const|let|var|function|return|async|await|import|export|class|throw|try|catch|finally|switch|case|break|continue|new)\b|\b(?:if|else\s+if|for|while|switch|catch)\s*\(|=>|console\.\w+\s*\(|(?:===|!==|\+=|-=)/
const CODE_TOKEN_LINE_RE =
  /\b(?:const|let|var|function|return|async|await|import|export|class|throw|try|catch|finally|switch|case|break|continue|new)\b|\b(?:if|else\s+if|for|while|switch|catch)\s*\(|=>|===|!==|\+=|-=|&&|\|\||;\s*$|[A-Za-z_$][A-Za-z0-9_$.]*\s*\([^)]*\)\s*[;{,)]?$|^\s*[{}[\]);,]+\s*$|[{};]\s*$/

function analyzeCommentedBlock(rawInnerLines, startLine, endLine, relPath) {
  const blockLength = rawInnerLines.length
  if (blockLength < MIN_COMMENTED_CODE_LINES) return null

  let codeLikeLines = 0
  let strongCodeLines = 0
  let firstCodeSample = ''

  for (const raw of rawInnerLines) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    if (JSDOC_TAG_LINE_RE.test(trimmed)) continue
    if (DECORATIVE_LINE_RE.test(trimmed)) continue

    const isStrong = STRONG_CODE_LINE_RE.test(trimmed)
    const isCode = isStrong || CODE_TOKEN_LINE_RE.test(trimmed)
    if (isStrong) strongCodeLines += 1
    if (isCode) {
      codeLikeLines += 1
      if (!firstCodeSample) firstCodeSample = trimmed.slice(0, 72)
    }
  }

  const minCodeLines = Math.ceil(blockLength * 0.4)
  if (codeLikeLines < minCodeLines || strongCodeLines < 3) return null

  const base = path.posix.basename(relPath)
  return {
    kind: 'commented_code_block',
    severity: blockLength >= 30 ? 'high' : 'medium',
    file: relPath,
    line: startLine,
    symbol: `${base}:L${startLine}-L${endLine}`,
    evidence: `${blockLength} consecutive commented lines (L${startLine}-L${endLine}, ${codeLikeLines}/${blockLength} code-like lines; sample: "${firstCodeSample}")`,
    _impact: blockLength
  }
}

/**
 * Detect `>= 15` consecutive commented lines that look like commented-out JS code
 * (skipping JSDoc `/** ... * /` docblocks and pure prose comments).
 */
export function detectCommentedCodeBlocks(source, relPath) {
  const lines = source.split(/\r?\n/)
  const findings = []
  let i = 0

  while (i < lines.length) {
    const trimmed = lines[i].trim()

    // Case 1: Consecutive `//` commented lines
    if (trimmed.startsWith('//')) {
      const startIdx = i
      const inner = []
      while (i < lines.length && lines[i].trim().startsWith('//')) {
        inner.push(lines[i].trim().replace(/^\/\/+/, ''))
        i += 1
      }
      const finding = analyzeCommentedBlock(inner, startIdx + 1, i, relPath)
      if (finding) findings.push(finding)
      continue
    }

    // Case 2: Block comment `/* ... */` (explicitly skip JSDoc `/**`)
    if (trimmed.startsWith('/*')) {
      const isJsDoc = trimmed.startsWith('/**')
      const startIdx = i
      const inner = []

      if (trimmed.includes('*/', 2)) {
        // Single-line block comment, cannot reach >= 15 lines
        i += 1
        continue
      }

      inner.push(trimmed.replace(/^\/\*+/, ''))
      i += 1
      while (i < lines.length) {
        const cur = lines[i].trim()
        const endPos = cur.indexOf('*/')
        if (endPos >= 0) {
          inner.push(cur.slice(0, endPos).replace(/^\*\s?/, ''))
          i += 1
          break
        }
        inner.push(cur.replace(/^\*\s?/, ''))
        i += 1
      }

      if (!isJsDoc) {
        const finding = analyzeCommentedBlock(inner, startIdx + 1, i, relPath)
        if (finding) findings.push(finding)
      }
      continue
    }

    i += 1
  }

  return findings
}
