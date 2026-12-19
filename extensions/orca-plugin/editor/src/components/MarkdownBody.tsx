import React, { useMemo, useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { copyTextToClipboard } from '../../../ui-shared/ipc'
import { healStreamingMarkdown } from '../lib/stream-markdown.mjs'

function StreamCaret() {
  return <span className="fd-caret" aria-hidden="true" />
}

function CodeBlock({
  lang,
  code,
  showCaret = false
}: {
  lang: string
  code: string
  showCaret?: boolean
}) {
  const [copied, setCopied] = useState(false)
  const handleCopy = async () => {
    const ok = await copyTextToClipboard(code)
    if (ok) {
      setCopied(true)
      setTimeout(() => setCopied(false), 1600)
    }
  }
  return (
    <div className="md-code-wrap">
      <div className="md-code-head">
        <span className="md-code-lang mono">{lang || 'text'}</span>
        <button type="button" className="fd-icon-btn" onClick={handleCopy} title="复制代码">
          {copied ? <Check size={12} /> : <Copy size={12} />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="md-pre mono">
        <code>
          {code}
          {showCaret && <StreamCaret />}
        </code>
      </pre>
    </div>
  )
}

function renderInline(text: string): React.ReactNode[] {
  const out: React.ReactNode[] = []
  let rest = String(text || '')
  let key = 0
  const re =
    /(`[^`\n]+`|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\*(?!\s)[^*\n]+(?<!\s)\*|\[[^\]\n]+\]\([^)\n]+\)|https?:\/\/[^\s<>()]+[^\s<>().,;:!?'")\]。，；：！？])/
  while (rest.length > 0) {
    const m = rest.match(re)
    if (!m || m.index === undefined) {
      out.push(rest)
      break
    }
    if (m.index > 0) {
      out.push(rest.slice(0, m.index))
    }
    const tok = m[0]
    if (tok.startsWith('`') && tok.endsWith('`')) {
      out.push(
        <code key={key++} className="md-inline-code mono">
          {tok.slice(1, -1)}
        </code>
      )
    } else if (tok.startsWith('**') && tok.endsWith('**')) {
      out.push(<strong key={key++}>{renderInline(tok.slice(2, -2))}</strong>)
    } else if (tok.startsWith('~~') && tok.endsWith('~~')) {
      out.push(<del key={key++}>{renderInline(tok.slice(2, -2))}</del>)
    } else if (tok.startsWith('*') && tok.endsWith('*') && tok.length > 2) {
      out.push(<em key={key++}>{renderInline(tok.slice(1, -1))}</em>)
    } else if (tok.startsWith('[')) {
      const lm = tok.match(/^\[([^\]]+)\]\(([^)]+)\)$/)
      if (lm) {
        const href = lm[2]
        const safe = /^(https?:|file:|mailto:)/i.test(href)
        out.push(
          safe ? (
            <a key={key++} className="md-link" href={href} target="_blank" rel="noreferrer">
              {lm[1]}
            </a>
          ) : (
            <span key={key++}>{lm[1]}</span>
          )
        )
      } else {
        out.push(tok)
      }
    } else if (/^https?:\/\//i.test(tok)) {
      out.push(
        <a key={key++} className="md-link" href={tok} target="_blank" rel="noreferrer">
          {tok}
        </a>
      )
    }
    rest = rest.slice(m.index + tok.length)
  }
  return out
}

function splitTableCells(row: string): string[] {
  const cleaned = row.trim().replace(/^\|/, '').replace(/\|$/, '')
  const cells: string[] = []
  let cur = ''
  let inCode = false
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i]
    if (ch === '\\' && cleaned[i + 1] === '|') {
      cur += '|'
      i += 1
      continue
    }
    if (ch === '`') inCode = !inCode
    if (ch === '|' && !inCode) {
      cells.push(cur.trim())
      cur = ''
    } else {
      cur += ch
    }
  }
  cells.push(cur.trim())
  return cells
}

type ParsedBlock =
  | { kind: 'code'; lang: string; code: string }
  | { kind: 'hr' }
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'table'; header: string[]; rows: string[][] }
  | { kind: 'quote'; lines: string[] }
  | { kind: 'ul'; items: { text: string; depth: number }[] }
  | { kind: 'ol'; items: { text: string; depth: number }[] }
  | { kind: 'p'; text: string }

function parseMarkdownBlocks(rawInput: string, streaming: boolean): ParsedBlock[] {
  const raw = streaming ? healStreamingMarkdown(rawInput) : String(rawInput || '').replace(/\r\n/g, '\n')
  if (!raw.trim()) return []

  const lines = raw.split('\n')
  const blocks: ParsedBlock[] = []
  let i = 0

  const isTableSep = (s: string) =>
    streaming
      ? /^\s*\|?[\s:-]+(?:\|[\s|:-]*)?$/.test(s) && s.includes('-')
      : /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(s)

  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()

    if (!trimmed) {
      i += 1
      continue
    }

    // Fenced code block (``` or ~~~, supports languages like c++, c#, tsx)
    const fence = trimmed.match(/^(`{3,}|~{3,})\s*([^\s`~]*)/)
    if (fence) {
      const fenceChar = fence[1][0]
      const fenceLen = fence[1].length
      const lang = fence[2] || ''
      const closeRe = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`)
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !closeRe.test(lines[i].trim())) {
        codeLines.push(lines[i])
        i += 1
      }
      if (i < lines.length) i += 1
      blocks.push({ kind: 'code', lang, code: codeLines.join('\n') })
      continue
    }

    // Horizontal rule
    if (/^(?:---|\*\*\*|___)\s*$/.test(trimmed)) {
      blocks.push({ kind: 'hr' })
      i += 1
      continue
    }

    // Heading (# through ######)
    const hm = trimmed.match(/^(#{1,6})\s+(.+)$/)
    if (hm) {
      blocks.push({ kind: 'heading', level: Math.min(4, hm[1].length), text: hm[2] })
      i += 1
      continue
    }

    // GFM Table
    if (trimmed.startsWith('|') && i + 1 < lines.length && isTableSep(lines[i + 1].trim())) {
      const header = splitTableCells(lines[i])
      i += 2
      const rows: string[][] = []
      while (i < lines.length && lines[i].trim().includes('|')) {
        rows.push(splitTableCells(lines[i]))
        i += 1
      }
      blocks.push({ kind: 'table', header, rows })
      continue
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const qLines: string[] = []
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        qLines.push(lines[i].trim().replace(/^>\s?/, ''))
        i += 1
      }
      blocks.push({ kind: 'quote', lines: qLines })
      continue
    }

    // Unordered list (preserving nested indentation depth)
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: { text: string; depth: number }[] = []
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const indentMatch = lines[i].match(/^(\s*)/)
        const spaces = (indentMatch?.[1] || '').replace(/\t/g, '  ').length
        const depth = Math.min(3, Math.floor(spaces / 2))
        items.push({ text: lines[i].replace(/^\s*[-*+]\s+/, ''), depth })
        i += 1
      }
      blocks.push({ kind: 'ul', items })
      continue
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: { text: string; depth: number }[] = []
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const indentMatch = lines[i].match(/^(\s*)/)
        const spaces = (indentMatch?.[1] || '').replace(/\t/g, '  ').length
        const depth = Math.min(3, Math.floor(spaces / 2))
        items.push({ text: lines[i].replace(/^\s*\d+\.\s+/, ''), depth })
        i += 1
      }
      blocks.push({ kind: 'ol', items })
      continue
    }

    // Paragraph (collect consecutive plain lines)
    const pLines: string[] = []
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(`{3,}|~{3,})/.test(lines[i].trim()) &&
      !/^#{1,6}\s+/.test(lines[i].trim()) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !lines[i].trim().startsWith('>') &&
      !(lines[i].trim().startsWith('|') && i + 1 < lines.length && isTableSep(lines[i + 1].trim()))
    ) {
      pLines.push(lines[i].trim())
      i += 1
    }
    blocks.push({ kind: 'p', text: pLines.join('\n') })
  }

  return blocks
}

export const MarkdownBody = React.memo(function MarkdownBody({
  text,
  streaming = false
}: {
  text: string
  streaming?: boolean
}) {
  const blocks = useMemo(() => parseMarkdownBlocks(text, streaming), [text, streaming])
  if (blocks.length === 0) return null

  return (
    <div className={`md-body${streaming ? ' is-streaming' : ''}`}>
      {blocks.map((b, idx) => {
        const isLastBlock = streaming && idx === blocks.length - 1
        if (b.kind === 'code') {
          return <CodeBlock key={idx} lang={b.lang} code={b.code} showCaret={isLastBlock} />
        }
        if (b.kind === 'hr') {
          return <hr key={idx} className="md-hr" />
        }
        if (b.kind === 'heading') {
          const content = (
            <>
              {renderInline(b.text)}
              {isLastBlock && <StreamCaret />}
            </>
          )
          if (b.level === 1) return <h1 key={idx} className="md-h md-h1">{content}</h1>
          if (b.level === 2) return <h2 key={idx} className="md-h md-h2">{content}</h2>
          if (b.level === 3) return <h3 key={idx} className="md-h md-h3">{content}</h3>
          return <h4 key={idx} className="md-h md-h4">{content}</h4>
        }
        if (b.kind === 'table') {
          return (
            <div key={idx} className="md-table-wrap">
              <table className="md-table">
                <thead>
                  <tr>
                    {b.header.map((h, ci) => (
                      <th key={ci}>{renderInline(h)}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {b.rows.map((r, ri) => {
                    const isLastRow = isLastBlock && ri === b.rows.length - 1
                    return (
                      <tr key={ri}>
                        {b.header.map((_, ci) => (
                          <td key={ci}>
                            {renderInline(r[ci] || '')}
                            {isLastRow && ci === b.header.length - 1 && <StreamCaret />}
                          </td>
                        ))}
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )
        }
        if (b.kind === 'quote') {
          return (
            <blockquote key={idx} className="md-quote">
              {renderInline(b.lines.join(' '))}
              {isLastBlock && <StreamCaret />}
            </blockquote>
          )
        }
        if (b.kind === 'ul') {
          return (
            <ul key={idx} className="md-list">
              {b.items.map((it, ii) => (
                <li key={ii} style={it.depth > 0 ? { marginLeft: `${it.depth * 16}px` } : undefined}>
                  {renderInline(it.text)}
                  {isLastBlock && ii === b.items.length - 1 && <StreamCaret />}
                </li>
              ))}
            </ul>
          )
        }
        if (b.kind === 'ol') {
          return (
            <ol key={idx} className="md-list md-list--ol">
              {b.items.map((it, ii) => (
                <li key={ii} style={it.depth > 0 ? { marginLeft: `${it.depth * 16}px` } : undefined}>
                  {renderInline(it.text)}
                  {isLastBlock && ii === b.items.length - 1 && <StreamCaret />}
                </li>
              ))}
            </ol>
          )
        }
        return (
          <p key={idx} className="md-p">
            {renderInline(b.text)}
            {isLastBlock && <StreamCaret />}
          </p>
        )
      })}
    </div>
  )
})
