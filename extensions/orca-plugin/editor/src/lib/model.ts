export interface ModelIdentity {
  provider: string
  model: string
  id: string
}

/** Orca ACP model IDs are JSON tuples; other agents use opaque IDs (including slash forms). */
export function parseModelIdentity(value: unknown): ModelIdentity | null {
  const clean = (v: unknown) => {
    const text = String(v || '').trim()
    return /^[a-zA-Z0-9._:/@+=\[\],"-]{1,160}$/.test(text) ? text : ''
  }
  if (Array.isArray(value)) {
    const provider = clean(value[0])
    const model = clean(value[1])
    return provider && model ? { provider, model, id: JSON.stringify([provider, model]) } : null
  }
  if (value && typeof value === 'object') {
    const item = value as Record<string, unknown>
    if (!item.model && !item.modelId && !item.modelID && item.id) return parseModelIdentity(item.id)
    const provider = clean(item.provider || item.providerId || item.providerID)
    const model = clean(item.model || item.modelId || item.modelID || item.id)
    if (!model) return null
    return { provider, model, id: clean(item.id) || (provider ? JSON.stringify([provider, model]) : model) }
  }
  const raw = clean(String(value || '').replace(/[·•\s]*默认$/u, '').trim())
  if (!raw) return null
  if (raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? parseModelIdentity(parsed) : null
    } catch {
      return null
    }
  }
  return { provider: '', model: raw, id: raw }
}

export function modelDisplayName(value: unknown): string {
  return parseModelIdentity(value)?.model || String(value || '')
}

export function modelIdentityLabel(value: unknown): string {
  const identity = parseModelIdentity(value)
  return identity ? (identity.provider ? `${identity.provider}/${identity.model}` : identity.model) : ''
}
