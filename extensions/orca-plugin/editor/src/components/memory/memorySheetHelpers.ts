export function formatBytesHuman(bytes: number): string {
  const n = Math.max(0, Number(bytes) || 0)
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${n} B`
}

export const JUDGE_EVENT_LABELS: Record<string, string> = {
  'judge.guard': '执行防护',
  'judge.supervision': '语义监督',
  'judge.grounding': '汇报核实',
  'judge.memory_gate': '记忆准入'
}

export function formatEventDescription(ev: any): { desc: string; verdictTone: string; label: string } {
  const isJudge = typeof ev.type === 'string' && ev.type.startsWith('judge.')
  const isSlash = ev.type === 'slash.resolved'
  const p = ev.payload || {}
  let desc = p.title || p.userText || p.question || p.contentPreview || ''
  if (isSlash) {
    desc = [p.command, p.agentId, p.recommendedRole, p.recommendedExecMode, p.argsPreview].filter(Boolean).join(' · ')
  } else if (isJudge) {
    const prob =
      typeof p.safeProb === 'number'
        ? p.safeProb
        : typeof p.topProb === 'number'
          ? p.topProb
          : typeof p.groundedProb === 'number'
            ? p.groundedProb
            : typeof p.worthSavingProb === 'number'
              ? p.worthSavingProb
              : null
    desc = [
      p.progressState || p.action || (p.revised ? '已修订' : '') || p.role || '',
      prob !== null ? `p=${Math.round(prob * 100)}%` : '',
      p.latencyMs ? `${p.latencyMs}ms` : '',
      p.advisory || p.reason || ''
    ]
      .filter(Boolean)
      .join(' · ')
  }
  const verdictTone =
    p.status === 'PASS'
      ? 'tone-ok'
      : p.status === 'FAIL'
        ? 'tone-danger'
        : p.status === 'INCONCLUSIVE' || p.status === 'ERROR'
          ? 'tone-warn'
          : ''
  const label = isSlash ? '斜杠派发' : isJudge ? JUDGE_EVENT_LABELS[ev.type] || ev.type : ev.type
  return { desc, verdictTone, label }
}
