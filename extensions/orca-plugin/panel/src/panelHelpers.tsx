import React from 'react'
import { Tooltip } from 'radix-ui'

export function Tip({ label, children }: { label: string; children: React.ReactElement }) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content className="fd-tooltip" sideOffset={5}>
          {label}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  )
}

export const CONFIRM_LABELS: Record<string, string> = {
  off: '直跑',
  smart: '智能确认',
  writes: '改码确认',
  always: '每次确认'
}

export const MODE_LABELS: Record<string, string> = {
  shadow: '影子对比',
  prefill: '确认预填',
  auto_trusted: 'Trusted 自动'
}

const isGenericBranch = (n: any) => /^(main|master|head|dev|develop|default)$/i.test(String(n || '').trim())

export function resolveWorkspaceLabel(sup: any): string {
  const focused = sup?.focusedWorkspace || null
  const repoFromPath = (p: any) => {
    const parts = String(p || '').replace(/\/+$/, '').split('/').filter(Boolean)
    const last = parts.at(-1) || ''
    return isGenericBranch(last) && parts.length >= 2 ? parts.at(-2) || last : last
  }
  const matchedWt = (sup?.worktrees || []).find(
    (w: any) => (focused?.path && w.path === focused.path) || (focused?.workspaceId && w.id === focused.workspaceId)
  )
  const raw =
    (matchedWt?.remoteRepoName &&
    matchedWt?.folderName &&
    matchedWt.remoteRepoName.toLowerCase() !== matchedWt.folderName.toLowerCase() &&
    !isGenericBranch(matchedWt.folderName)
      ? `${matchedWt.remoteRepoName} · ${matchedWt.folderName}`
      : matchedWt?.remoteRepoName || (!isGenericBranch(matchedWt?.displayName) ? matchedWt?.displayName : '')) ||
    (!isGenericBranch(focused?.project) ? focused?.project : '') ||
    repoFromPath(focused?.path || matchedWt?.path) ||
    (!isGenericBranch(focused?.displayName) ? focused?.displayName : '')
  return raw || '当前活跃工作区'
}

export function formatDecisionEngineLabel(policy: any): string {
  const backend = String(policy?.decisionBackend || 'local-bandit').toLowerCase()
  const endpoint = String(policy?.decisionEndpoint || '')
  const model = String(policy?.decisionModel || '')
  if (backend === 'local-bandit') return 'local-bandit'
  if (/sensenova/i.test(model) || /:8095\b/.test(endpoint)) return 'SenseNova-Decision-4B @ :8095'
  if (/lemon/i.test(model)) return 'LemonDecider-4B'
  if (/systemone/i.test(endpoint)) return 'Nemotron-3.5 (SystemOne)'
  return backend
}
