import React, { useEffect, useState } from 'react'
import { AlertTriangle, CheckCircle2, ChevronRight, Loader2, XCircle } from 'lucide-react'
import { formatElapsed } from '../../../../ui-shared/ipc'
import { AgentBadge } from '../../../../ui-shared/VendorIcon'
import { modelDisplayName, parseModelIdentity } from '../../lib/model'
import { DelegationPill, LivePillPatch } from '../../lib/types'

function LiveClock({ startedAt, fallbackMs }: { startedAt?: number | null; fallbackMs?: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!startedAt) return
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [startedAt])
  const ms = startedAt ? Math.max(Number(fallbackMs || 0), now - startedAt) : Number(fallbackMs || 0)
  return <span className="mono tnum">{formatElapsed(ms)}</span>
}

function resolveLifecycleBadge(pill: DelegationPill): { label: string; tone: string } | null {
  const lbl = String(pill.livenessLabel || '').trim()
  if (pill.reused || /已复用/.test(lbl)) return { label: '已复用已有产物', tone: 'tone-ok' }
  if (pill.movedToBackground || /慢尾|转后台/.test(lbl)) return { label: '慢尾转后台', tone: 'tone-warn' }
  if (pill.reconciledFromOrca || /回捞|reconciled/i.test(lbl)) return { label: '已从 Orca 回捞', tone: 'tone-info' }
  if (lbl) return { label: lbl, tone: '' }
  return null
}

function TaskChip({
  pill,
  patch,
  onFocus
}: {
  pill: DelegationPill
  patch?: LivePillPatch
  onFocus: () => void
}) {
  const status = patch?.status || pill.status
  const agentId = patch?.agentId || pill.agentId
  const agentLabel = patch?.agentLabel || pill.agentLabel || agentId
  const vendor = patch?.vendor || pill.vendor
  const modelUsed = patch?.modelUsed || pill.modelUsed
  const modelIdentity = parseModelIdentity(modelUsed)
  const modelProvider = patch?.modelProvider || pill.modelProvider || modelIdentity?.provider || ''
  const modelSource = patch?.modelSource || pill.modelSource || ''
  const tail = patch?.progressTail || pill.progressTail
  const isWorking = status === 'working'
  const isDone = status === 'done'
  const isFailed = status === 'failed'
  const filesCount = pill.changedFileCount || pill.changedFiles?.length || 0
  const lifecycle = resolveLifecycleBadge(pill)

  return (
    <button
      type="button"
      className={`fd-task-chip is-${status}`}
      onClick={onFocus}
      title="点击在右侧任务台查看实时轨迹、改动文件与完整日志"
    >
      <div className="fd-task-chip-main">
        <span className={`fd-task-chip-icon is-${status}`}>
          {isWorking ? (
            <Loader2 size={13} className="fd-spin" />
          ) : isDone ? (
            <CheckCircle2 size={13} />
          ) : isFailed ? (
            <XCircle size={13} />
          ) : (
            <AlertTriangle size={13} />
          )}
        </span>
        <span className="fd-task-chip-title">{pill.title || '后台任务'}</span>
        <div className="fd-task-chip-right">
          <AgentBadge agentId={agentId} agentLabel={agentLabel} vendor={vendor} size={12} />
          {modelUsed && (
            <span className="fd-chip-meta mono" title={modelSource ? `实际模型来源: ${modelSource}` : undefined}>
              {modelProvider && <span className="fd-model-provider">{modelProvider}/</span>}
              {modelDisplayName(modelUsed)}
            </span>
          )}
          {pill.reviewVerdict && (
            <span className={`fd-verdict-tag is-${pill.reviewVerdict.toLowerCase()}`}>
              {pill.reviewVerdict === 'APPROVE' ? '通过' : pill.reviewVerdict === 'REJECT' ? '驳回' : '建议修改'}
            </span>
          )}
          {lifecycle && (
            <span className={`fd-chip-meta ${lifecycle.tone}`} title={`调度状态：${lifecycle.label}`}>
              {lifecycle.label}
            </span>
          )}
          {filesCount > 0 && <span className="fd-chip-meta tnum">{filesCount} 文件</span>}
          <span className="fd-chip-time">
            {isWorking ? (
              <LiveClock startedAt={pill.startedAt} fallbackMs={pill.elapsedMs} />
            ) : (
              <span className="mono tnum">{formatElapsed(pill.elapsedMs)}</span>
            )}
          </span>
          <ChevronRight size={12} className="fd-muted-icon" />
        </div>
      </div>
      {isWorking && tail && <div className="fd-task-chip-tail mono">{tail.split('\n').at(-1)}</div>}
      {isFailed && pill.error && <div className="fd-task-chip-err">{pill.error}</div>}
    </button>
  )
}

export function DelegationList({
  msgId,
  delegations,
  livePills,
  onFocusTask
}: {
  msgId: string
  delegations: DelegationPill[]
  livePills: Record<string, LivePillPatch>
  onFocusTask: (params: { msgId?: string | null; pillKey?: string | null; jobId?: string | null; tab?: 'trace' | 'files' | 'raw' }) => void
}) {
  if (delegations.length === 0) return null
  return (
    <div className="fd-chips-stack">
      {delegations.map((d) => (
        <TaskChip
          key={d.key}
          pill={d}
          patch={livePills[`${msgId}:${d.key}`]}
          onFocus={() =>
            onFocusTask({
              msgId,
              pillKey: d.key,
              jobId: d.jobId || null,
              tab: (d.traceCount || d.traceEvents?.length || 0) > 0 ? 'trace' : 'raw'
            })
          }
        />
      ))}
    </div>
  )
}
