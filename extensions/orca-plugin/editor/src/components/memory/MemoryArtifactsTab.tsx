import React from 'react'
import { AlertTriangle, ArrowLeft, Copy, FileCode2, FileText, Folder, RefreshCw, Trash2 } from 'lucide-react'
import { copyTextToClipboard, formatRelativeTime } from '../../../../ui-shared/ipc'
import { MarkdownBody } from '../MarkdownBody'
import { formatBytesHuman } from './memorySheetHelpers'

interface MemoryArtifactsTabProps {
  scratchData: any
  scratchLoading: boolean
  scratchFilter: 'all' | 'doc' | 'dir' | 'log'
  onFilterChange: (f: 'all' | 'doc' | 'dir' | 'log') => void
  selectedScratch: any
  scratchReading: boolean
  confirmScratchDel: string | null
  deletingScratch: string | null
  onRefresh: () => void
  onSelectDoc: (name: string) => void
  onClearSelected: () => void
  onDelete: (name: string) => void
  onToast: (msg: string) => void
}

export function MemoryArtifactsTab({
  scratchData,
  scratchLoading,
  scratchFilter,
  onFilterChange,
  selectedScratch,
  scratchReading,
  confirmScratchDel,
  deletingScratch,
  onRefresh,
  onSelectDoc,
  onClearSelected,
  onDelete,
  onToast
}: MemoryArtifactsTabProps) {
  const allItems: any[] = scratchData?.items || []
  const filtered = allItems.filter((it) => scratchFilter === 'all' || it.kind === scratchFilter)

  return (
    <>
      <div className="fd-memfw-health">
        <div className="fd-row-gap">
          <span className="fd-rail-section-title">
            Scratch 产物 ({allItems.length} 项 · {formatBytesHuman(scratchData?.totalBytes || 0)})
          </span>
          {scratchData?.overBudget && (
            <span className="fd-status-pill tone-warn" title="单工单 scratch 超过 500 MB，可按需清理不再需要的临时文件">
              <AlertTriangle size={11} />
              <span>占用偏大</span>
            </span>
          )}
        </div>
        <button type="button" className="fd-btn-ghost fd-btn-xs" onClick={onRefresh} disabled={scratchLoading}>
          <RefreshCw size={11} className={scratchLoading ? 'fd-spin' : ''} />
          <span>刷新</span>
        </button>
      </div>
      {scratchData?.dir && <div className="fd-log-meta mono">{scratchData.dir}</div>}

      {selectedScratch ? (
        <div className="fd-memfw-detail">
          <div className="fd-rail-section-head">
            <button type="button" className="fd-btn-ghost fd-btn-xs" onClick={onClearSelected}>
              <ArrowLeft size={12} />
              <span>返回产物列表</span>
            </button>
            <div className="fd-row-gap">
              <span className="fd-subtle-meta mono tnum">{formatBytesHuman(selectedScratch.bytes)}</span>
              <button
                type="button"
                className="fd-btn-ghost fd-btn-xs"
                onClick={async () => {
                  const ok = await copyTextToClipboard(selectedScratch.content || '')
                  onToast(ok ? '已复制产物内容' : '复制失败')
                }}
              >
                <Copy size={11} />
                <span>复制全文</span>
              </button>
            </div>
          </div>
          <div className="fd-memfw-detail-title mono">{selectedScratch.name}</div>
          {selectedScratch.truncated && <div className="fd-memfw-rh-note">文件较大，当前仅预览前 120 KB。</div>}
          <div className="fd-memfw-detail-body">
            {selectedScratch.isMarkdown ? (
              <MarkdownBody text={selectedScratch.content || ''} />
            ) : (
              <pre className="fd-out-pre mono">{selectedScratch.content || ''}</pre>
            )}
          </div>
        </div>
      ) : (
        <>
          <div className="fd-seg fd-seg--sm">
            {(
              [
                ['all', `全部 (${allItems.length})`],
                ['doc', `文档 (${allItems.filter((it) => it.kind === 'doc').length})`],
                ['log', `日志 (${allItems.filter((it) => it.kind === 'log').length})`],
                ['dir', `目录 (${allItems.filter((it) => it.kind === 'dir').length})`]
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={`fd-seg-btn${scratchFilter === id ? ' is-active' : ''}`}
                onClick={() => onFilterChange(id)}
              >
                {label}
              </button>
            ))}
          </div>

          {scratchLoading || scratchReading ? (
            <div className="fd-inspector-empty">{scratchReading ? '正在读取产物正文…' : '正在扫描 scratch 目录…'}</div>
          ) : (
            <div className="fd-memfw-list">
              {filtered.map((it) => {
                const isConfirm = confirmScratchDel === it.name
                const isBusyDel = deletingScratch === it.name
                return (
                  <div key={it.name} className="fd-scratch-row">
                    <button
                      type="button"
                      className="fd-scratch-main"
                      disabled={it.isDir}
                      title={it.isDir ? '目录不可直接预览，可在右侧清理' : '点击预览产物全文'}
                      onClick={() => !it.isDir && onSelectDoc(it.name)}
                    >
                      {it.isDir ? (
                        <Folder size={13} className="fd-muted-icon" />
                      ) : it.kind === 'doc' ? (
                        <FileText size={13} className="fd-accent-icon" />
                      ) : (
                        <FileCode2 size={13} className="fd-muted-icon" />
                      )}
                      <span className="fd-scratch-name mono">{it.name}</span>
                      <span className={`fd-chip-meta mono tnum${it.bytes >= 100 * 1024 * 1024 ? ' tone-warn' : ''}`}>
                        {formatBytesHuman(it.bytes)}
                      </span>
                      <span className="fd-subtle-meta tnum">{formatRelativeTime(it.mtimeMs)}</span>
                    </button>
                    <button
                      type="button"
                      className={`fd-btn-ghost fd-btn-xs${isConfirm ? ' is-danger' : ''}`}
                      disabled={isBusyDel}
                      title={isConfirm ? '再点一次永久删除该条目' : '删除此 scratch 条目'}
                      onClick={() => onDelete(it.name)}
                    >
                      <Trash2 size={11} />
                      <span>{isBusyDel ? '清理中…' : isConfirm ? '确认删？' : '清理'}</span>
                    </button>
                  </div>
                )
              })}
              {filtered.length === 0 && <div className="fd-inspector-empty">当前分类下暂无 scratch 产物。</div>}
            </div>
          )}
        </>
      )}
    </>
  )
}
