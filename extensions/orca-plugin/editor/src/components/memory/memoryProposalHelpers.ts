import { MemoryProposalItem } from '../../lib/types'

export const DESTINATION_OPTIONS = [
  { value: 'memfw', label: 'memfw 记忆' },
  { value: 'skill', label: 'Skill Hub 技能' },
  { value: 'harness', label: '本项目 Harness' }
] as const

export const DESTINATION_LABELS: Record<string, string> = {
  memfw: 'memfw',
  skill: 'Skill Hub',
  harness: 'Harness'
}

export const TYPE_OPTIONS = [
  { value: 'decision', label: '决策' },
  { value: 'pitfall', label: '踩坑' },
  { value: 'preference', label: '偏好' },
  { value: 'fact', label: '事实' },
  { value: 'open-question', label: '待决' }
] as const

export const PRIVACY_OPTIONS = [
  { value: '', label: '默认隐私' },
  { value: 'local-private', label: '仅本机 (local-private)' },
  { value: 'shared', label: '共享 (shared)' },
  { value: 'public', label: '公开 (public)' }
] as const

export const SOURCE_LABELS: Record<string, string> = {
  agent_propose: 'Agent 主动提案',
  brain_reply: '主管回复提炼',
  slash_remember: '/remember 提炼',
  trajectory_evolution: '轨迹自动进化提案',
  user_click: '消息提炼'
}

export interface EditableDraft {
  id: string
  destination: 'memfw' | 'skill' | 'harness'
  selected: boolean
  title: string
  body: string
  type: string
  privacy: string
  cue: string
  evidence: string
  domain: string
  action: 'add' | 'supersede'
  targetMemoryId: string
}

export function normalizeUiPrivacy(raw?: string): string {
  const clean = String(raw || '').trim().toLowerCase()
  if (clean === 'personal' || clean === 'private' || clean === 'local_private' || clean === 'local-private') {
    return 'local-private'
  }
  if (clean === 'shared' || clean === 'public') return clean
  return ''
}

export function buildInitialDrafts(items: MemoryProposalItem[], defaultDomain = ''): Record<string, EditableDraft> {
  const map: Record<string, EditableDraft> = {}
  for (const it of items || []) {
    const firstSimilarId = it.suggestedTargetId || it.similarMemories?.[0]?.id || ''
    const rawDest = String(it.destination || 'memfw').toLowerCase()
    const destination: 'memfw' | 'skill' | 'harness' =
      rawDest === 'skill' || rawDest === 'harness' ? rawDest : 'memfw'
    map[it.id] = {
      id: it.id,
      destination,
      selected: it.committed ? false : it.selected !== false,
      title: it.title || '',
      body: it.body || '',
      type: it.type || 'decision',
      privacy: normalizeUiPrivacy(it.privacy),
      cue: it.cue || it.title || '',
      evidence: it.evidence || '',
      domain: it.domain || defaultDomain || '',
      action: it.action === 'supersede' && firstSimilarId ? 'supersede' : 'add',
      targetMemoryId: firstSimilarId
    }
  }
  return map
}

export function buildReviewDigest(proposalId: string, selectedDrafts: EditableDraft[]): string {
  const normalized = selectedDrafts
    .map((d) => ({
      id: d.id,
      destination: d.destination,
      title: d.title,
      body: d.body,
      type: d.type,
      privacy: d.privacy,
      cue: d.cue,
      evidence: d.evidence,
      domain: d.domain,
      action: d.action,
      targetMemoryId: d.targetMemoryId
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
  return `${proposalId}::${JSON.stringify(normalized)}`
}

const TAINT_SEVERITY_RANK: Record<string, number> = { none: 0, medium: 1, high: 2, critical: 3 }

export function highestSeverityLabel(severities: Array<string | undefined>): string {
  let best = 'high'
  let bestRank = 0
  for (const raw of severities) {
    const norm = String(raw || '').trim().toLowerCase()
    const rank = TAINT_SEVERITY_RANK[norm] ?? 0
    if (rank > bestRank) {
      best = norm
      bestRank = rank
    }
  }
  return best.toUpperCase()
}
