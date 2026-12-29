import React, { useState } from 'react'
import { ChevronDown, ChevronRight, History } from 'lucide-react'
import { ThreadHandoffDigest } from '../../lib/types'

export function InheritedHandoffBanner({
  handoffs,
  onSelectThread
}: {
  handoffs?: ThreadHandoffDigest[] | null
  onSelectThread?: (threadId: string) => void
}) {
  const [open, setOpen] = useState(false)
  const list = Array.isArray(handoffs) ? handoffs : []
  if (list.length === 0) return null
  return (
    <div className="fd-inherited-wrap">
      <button type="button" className="fd-inherited-bar" onClick={() => setOpen((v) => !v)}>
        <History size={12} className="fd-accent-icon" />
        <span>已继承 {list.length} 条前序历史工单经验</span>
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
      </button>
      {open && (
        <div className="fd-inherited-list">
          {list.map((h) => (
            <div key={h.sourceThreadId} className="fd-inherited-item">
              <div className="fd-inherited-item-head">
                <span className="fd-inherited-title">{h.title}</span>
                <span className="fd-inherited-meta">{h.turns || 0} 轮</span>
                {(h as any).distiller && <span className="fd-tidy-model-pill">{(h as any).distiller}</span>}
                {onSelectThread && (
                  <button type="button" className="fd-link-btn" onClick={() => onSelectThread(h.sourceThreadId)}>
                    查看原对话
                  </button>
                )}
              </div>
              {h.summary && <div className="fd-inherited-summary">{h.summary}</div>}
              {Array.isArray((h as any).decisions) && (h as any).decisions.slice(0, 2).map((d: any, i: number) => (
                <div key={`d-${i}`} className="fd-inherited-summary">· 决策：{d.choice}</div>
              ))}
              {Array.isArray((h as any).pitfalls) && (h as any).pitfalls.slice(0, 2).map((p: any, i: number) => (
                <div key={`p-${i}`} className="fd-inherited-summary">· 避坑：{p.symptom}{p.fix ? ` → ${p.fix}` : ''}</div>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
