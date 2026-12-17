import React, { useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { copyTextToClipboard } from '../../../ui-shared/ipc'

function CodeBlock({ lang, code }: { lang: string; code: string }) {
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
        <code>{code}</code>
      </pre>
    </div>
  )
}

function renderInline(text: string): React.ReactNode[] {
  const out: React.ReactNode[] = []
  let rest = String(text || '')
  let key = 0
  const re = /(`[^`]+`|\*\*[^*]+\*\*|~~[^~]+~~|\*(?!\s)[^*]+(?<!\s)\*|\[[^\]]+\]\([^)]+\))/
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
    }
    rest = rest.slice(m.index + tok.length)
  }
  return out
}

export function MarkdownBody({ text }: { text: string }) {
  const raw = String(text || '').replace(/\r\n/g, '\n')
  if (!raw.trim()) return null

  const lines = raw.split('\n')
  const blocks: React.ReactNode[] = []
  let i = 0
  let bk = 0

  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()

    if (!trimmed) {
      i += 1
      continue
    }

    // Fenced code block
    const fence = trimmed.match(/^```([a-zA-Z0-9._-]*)/)
    if (fence) {
      const lang = fence[1] || ''
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i])
        i += 1
      }
      if (i < lines.length) i += 1
      blocks.push(<CodeBlock key={bk++} lang={lang} code={codeLines.join('\n')} />)
      continue
    }

    // Horizontal rule
    if (/^(?:---|\*\*\*|___)\s*$/.test(trimmed)) {
      blocks.push(<hr key={bk++} className="md-hr" />)
      i += 1
      continue
    }

    // Heading
    const hm = trimmed.match(/^(#{1,4})\s+(.+)$/)
    if (hm) {
      const level = hm[1].length
      const content = renderInline(hm[2])
      if (level === 1) blocks.push(<h1 key={bk++} className="md-h md-h1">{content}</h1>)
      else if (level === 2) blocks.push(<h2 key={bk++} className="md-h md-h2">{content}</h2>)
      else if (level === 3) blocks.push(<h3 key={bk++} className="md-h md-h3">{content}</h3>)
      else blocks.push(<h4 key={bk++} className="md-h md-h4">{content}</h4>)
      i += 1
      continue
    }

    // GFM Table
    if (
      trimmed.startsWith('|') &&
      i + 1 < lines.length &&
      /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1].trim())
    ) {
      const parseCells = (row: string) =>
        row
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((c) => c.trim())
      const header = parseCells(lines[i])
      i += 2
      const rows: string[][] = []
      while (i < lines.length && lines[i].trim().includes('|')) {
        rows.push(parseCells(lines[i]))
        i += 1
      }
      blocks.push(
        <div key={bk++} className="md-table-wrap">
          <table className="md-table">
            <thead>
              <tr>
                {header.map((h, ci) => (
                  <th key={ci}>{renderInline(h)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, ri) => (
                <tr key={ri}>
                  {header.map((_, ci) => (
                    <td key={ci}>{renderInline(r[ci] || '')}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
      continue
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const qLines: string[] = []
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        qLines.push(lines[i].trim().replace(/^>\s?/, ''))
        i += 1
      }
      blocks.push(
        <blockquote key={bk++} className="md-quote">
          {renderInline(qLines.join(' '))}
        </blockquote>
      )
      continue
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = []
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, ''))
        i += 1
      }
      blocks.push(
        <ul key={bk++} className="md-list">
          {items.map((it, ii) => (
            <li key={ii}>{renderInline(it)}</li>
          ))}
        </ul>
      )
      continue
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = []
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ''))
        i += 1
      }
      blocks.push(
        <ol key={bk++} className="md-list md-list--ol">
          {items.map((it, ii) => (
            <li key={ii}>{renderInline(it)}</li>
          ))}
        </ol>
      )
      continue
    }

    // Paragraph (collect consecutive plain lines)
    const pLines: string[] = []
    while (
      i < lines.length &&
      lines[i].trim() &&
      !lines[i].trim().startsWith('```') &&
      !/^#{1,4}\s+/.test(lines[i].trim()) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !lines[i].trim().startsWith('>') &&
      !(lines[i].trim().startsWith('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|/.test(lines[i + 1].trim()))
    ) {
      pLines.push(lines[i].trim())
      i += 1
    }
    blocks.push(
      <p key={bk++} className="md-p">
        {renderInline(pLines.join('\n'))}
      </p>
    )
  }

  return <div className="md-body">{blocks}</div>
}
