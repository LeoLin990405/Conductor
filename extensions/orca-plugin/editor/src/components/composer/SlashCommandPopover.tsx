import React, { useMemo } from 'react'
import { CATEGORY_LABELS, SlashCatalogItem } from './composerConstants'

interface SlashCommandPopoverProps {
  matches: SlashCatalogItem[]
  activeIdx: number
  onHoverIdx: (idx: number) => void
  onPick: (item: SlashCatalogItem) => void
}

export function SlashCommandPopover({
  matches,
  activeIdx,
  onHoverIdx,
  onPick
}: SlashCommandPopoverProps) {
  const groups = useMemo(() => {
    const list: { category: string; label: string; items: { item: SlashCatalogItem; flatIndex: number }[] }[] = []
    const map = new Map<string, { category: string; label: string; items: { item: SlashCatalogItem; flatIndex: number }[] }>()
    matches.forEach((item, flatIndex) => {
      let g = map.get(item.category)
      if (!g) {
        g = { category: item.category, label: CATEGORY_LABELS[item.category] || item.category, items: [] }
        map.set(item.category, g)
        list.push(g)
      }
      g.items.push({ item, flatIndex })
    })
    return list
  }, [matches])

  return (
    <div className="fd-slash-menu" role="listbox" aria-label="Freehand 斜杠命令与技能补全">
      {groups.map((grp) => (
        <div key={grp.category} className="fd-slash-group">
          <div className="fd-slash-group-head">{grp.label}</div>
          {grp.items.map(({ item, flatIndex }) => (
            <button
              key={item.cmd}
              type="button"
              role="option"
              aria-selected={flatIndex === activeIdx}
              className={`fd-slash-item${flatIndex === activeIdx ? ' is-active' : ''}`}
              onMouseEnter={() => onHoverIdx(flatIndex)}
              onMouseDown={(e) => {
                e.preventDefault()
                onPick(item)
              }}
            >
              <span className="fd-slash-cmd mono">{item.cmd}</span>
              <span
                className={`fd-chip-meta ${
                  item.modeLabel === '改码' || item.modeLabel === '造技能' || item.modeLabel === '管技能'
                    ? 'tone-warn'
                    : item.control || item.modeLabel === '学技能'
                      ? 'tone-ok'
                      : 'tone-accent'
                }`}
              >
                {item.modeLabel}
              </span>
              <span className="fd-slash-desc">{item.desc}</span>
              {item.vendorLabel && <span className="fd-slash-vendor">{item.vendorLabel}</span>}
            </button>
          ))}
        </div>
      ))}
    </div>
  )
}
