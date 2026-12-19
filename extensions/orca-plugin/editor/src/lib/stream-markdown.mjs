/**
 * Pure streaming Markdown sanitizer & partial-syntax healer.
 * Keeps live token-by-token rendering visually stable (Claude.app / Streamdown style):
 * - Never flashes dangling opening/closing code fence backticks (` or ``)
 * - Auto-closes unclosed inline `code`, **bold**, ~~strike~~ on the active trailing line
 * - Masks in-progress [label](partial-url links until the closing `)` arrives
 */

function stripDanglingMarkerOrClose(line, marker) {
  // Walk outside inline code spans (`...`) to count unpaired occurrences of `marker`
  let inCode = false
  let count = 0
  let lastIdx = -1
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === '`') {
      inCode = !inCode
      continue
    }
    if (!inCode && line.startsWith(marker, i)) {
      count += 1
      lastIdx = i
      i += marker.length - 1
    }
  }
  if (count % 2 === 0 || lastIdx < 0) return line
  const after = line.slice(lastIdx + marker.length)
  if (!after.trim()) {
    // Dangling empty opener at end of line (e.g. "正在处理 **") — hide until text arrives
    return line.slice(0, lastIdx)
  }
  return `${line}${marker}`
}

function healActiveInlineLine(line) {
  let out = String(line || '')
  if (!out) return out

  // 1. Mask incomplete trailing markdown link `[label](https://...` so raw URLs never flash
  out = out.replace(/\[([^\]\n]+)\]\([^)\n]*$/, '$1')

  // 2. Balance unclosed inline backtick on the active line
  let backticks = 0
  let lastTick = -1
  for (let i = 0; i < out.length; i += 1) {
    if (out[i] === '`') {
      backticks += 1
      lastTick = i
    }
  }
  if (backticks % 2 === 1 && lastTick >= 0) {
    const after = out.slice(lastTick + 1)
    if (!after) {
      out = out.slice(0, lastTick)
    } else {
      out = `${out}\``
    }
  }

  // 3. Balance unclosed **bold** and ~~strike~~ outside inline code spans
  out = stripDanglingMarkerOrClose(out, '**')
  out = stripDanglingMarkerOrClose(out, '~~')

  // 4. Trim lone trailing `*` opener right after whitespace (e.g. "查看 *")
  out = out.replace(/(\s)\*$/, '$1')

  return out
}

export function healStreamingMarkdown(raw) {
  const normalized = String(raw || '').replace(/\r\n/g, '\n')
  if (!normalized) return ''

  const lines = normalized.split('\n')
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim()
    if (!inFence) {
      const m = trimmed.match(/^(`{3,}|~{3,})/)
      if (m) {
        inFence = true
        fenceChar = m[1][0]
        fenceLen = m[1].length
      }
    } else {
      const closeRe = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`)
      if (closeRe.test(trimmed)) {
        inFence = false
        fenceChar = ''
        fenceLen = 0
      }
    }
  }

  if (inFence) {
    // Strip partial closing fence on the very last line (e.g. "`" or "``") so it doesn't flash inside code
    const lastIdx = lines.length - 1
    const lastTrim = lines[lastIdx].trim()
    if (lastTrim && lastTrim.length < fenceLen && new RegExp(`^${fenceChar}+$`).test(lastTrim)) {
      lines.pop()
    }
    return lines.join('\n')
  }

  // Outside code fence: strip dangling partial opening fence (` or ``) alone on the final line
  const lastIdx = lines.length - 1
  if (lastIdx >= 0 && /^\s*(?:`{1,2}|~{1,2})\s*$/.test(lines[lastIdx])) {
    lines.pop()
    return lines.join('\n')
  }

  // Heal unclosed inline formatting on the final non-empty line
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].trim()) {
      lines[i] = healActiveInlineLine(lines[i])
      break
    }
  }
  return lines.join('\n')
}
