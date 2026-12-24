import type { ModelOption } from './types'

/**
 * Resolve model dropdown suggestions for a roster agent ID (e.g. `glm-53` -> `zcode`,
 * `step-5` -> `pi`, `doubao-21` -> `omp`, `minimax-m3` -> `minimax-code`, `kimi-k31` -> `kimi`).
 * Merges live `snap.agentModels[agentId]`, `snap.agentModels[orcaAgent]`, and
 * `snap.cliCapabilities[orcaAgent].fallbackModels` without duplicates.
 */
export function resolveAgentModelSuggestions(
  agentId: string,
  roster: Array<{ id?: string; orcaAgent?: string | null; model?: string | null }> = [],
  agentModels?: Record<string, Array<string | ModelOption>>,
  cliCapabilities?: Record<string, { fallbackModels?: string[] }>
): Array<{ id: string; label: string }> {
  const cleanId = String(agentId || '').trim()
  if (!cleanId || cleanId === 'auto') return []
  const matchedRoster = (roster || []).find((a) => a?.id === cleanId)
  const orcaAgent = String(matchedRoster?.orcaAgent || cleanId).trim()

  const out: Array<{ id: string; label: string }> = []
  const seen = new Set<string>()
  const push = (item: string | ModelOption | null | undefined) => {
    if (!item) return
    const id = (typeof item === 'string' ? item : item.id || '').trim()
    if (!id) return
    const key = id.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    const label = (typeof item === 'string' ? item : item.label || item.id || id).trim()
    out.push({ id, label })
  }

  for (const m of agentModels?.[cleanId] || []) push(m)
  if (orcaAgent && orcaAgent !== cleanId) {
    for (const m of agentModels?.[orcaAgent] || []) push(m)
  }
  if (matchedRoster?.model) push(matchedRoster.model)
  for (const fb of cliCapabilities?.[orcaAgent]?.fallbackModels || []) push(fb)
  if (cleanId !== orcaAgent) {
    for (const fb of cliCapabilities?.[cleanId]?.fallbackModels || []) push(fb)
  }
  return out
}
