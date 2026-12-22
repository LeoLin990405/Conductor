/**
 * worker/knowledge/memfw-format.mjs — Canonical MemFW Memory Format Normalizer (v12.9).
 *
 * Single source of truth for all Conductor -> memfw memory writes:
 *   1. Unifies privacy enum strictly to `memfw` CLI contract:
 *        '' | 'local-private' | 'shared' | 'public'
 *      (mapping legacy 'personal' / 'private' -> 'local-private' instead of silently dropping it).
 *   2. Unifies memory `type` and `epistemic` mapping so pitfall/preference/fact/project-digest/
 *      topic-digest never silently collapse to `decision`.
 *   3. Formats title & Markdown body idempotently into a clean, consistent structured schema
 *      (`conductor-memfw-v1`) preserving Cue, Evidence, Scope, Type, and Source metadata.
 */

export const CANONICAL_MEMFW_FORMAT_VERSION = 'conductor-memfw-v1'

export const CANONICAL_MEMFW_PRIVACY = Object.freeze(['', 'local-private', 'shared', 'public'])
export const CANONICAL_MEMFW_PRIVACY_SET = new Set(CANONICAL_MEMFW_PRIVACY)

export const CANONICAL_MEMFW_CLI_TYPES = Object.freeze([
  'decision',
  'feedback',
  'preference',
  'reference',
  'project',
  'open-question',
  'mission-outcome',
  'experience-point'
])
export const CANONICAL_MEMFW_CLI_TYPE_SET = new Set(CANONICAL_MEMFW_CLI_TYPES)

export const CANONICAL_MEMFW_EPISTEMIC = Object.freeze(['fact', 'judgment', 'inference', 'experience'])
export const CANONICAL_MEMFW_EPISTEMIC_SET = new Set(CANONICAL_MEMFW_EPISTEMIC)

const TYPE_ALIAS_TO_CLI = Object.freeze({
  decision: 'decision',
  pitfall: 'feedback',
  lesson: 'feedback',
  bug: 'feedback',
  gotcha: 'feedback',
  feedback: 'feedback',
  preference: 'preference',
  pref: 'preference',
  style: 'preference',
  rule: 'preference',
  fact: 'reference',
  reference: 'reference',
  'topic-digest': 'reference',
  project: 'project',
  'project-digest': 'project',
  'open-question': 'open-question',
  question: 'open-question',
  unknown: 'open-question',
  'mission-outcome': 'mission-outcome',
  'experience-point': 'experience-point'
})

const DEFAULT_EPISTEMIC_BY_CLI_TYPE = Object.freeze({
  decision: 'judgment',
  feedback: 'experience',
  preference: 'judgment',
  reference: 'fact',
  project: 'fact',
  'open-question': null,
  'mission-outcome': 'fact',
  'experience-point': 'experience'
})

/**
 * Normalize privacy value to the exact `memfw add --privacy` enum.
 * Accepts legacy aliases ('personal', 'private', 'local_private') -> 'local-private'.
 */
export function normalizeMemfwPrivacy(rawPrivacy) {
  const clean = String(rawPrivacy || '').trim().toLowerCase()
  if (!clean) return ''
  if (clean === 'local-private' || clean === 'local_private' || clean === 'personal' || clean === 'private') {
    return 'local-private'
  }
  if (clean === 'shared' || clean === 'public') return clean
  return ''
}

/**
 * Map any Conductor UI/writer type alias into a canonical `memfw` CLI `--type` value.
 */
export function normalizeMemfwCliType(rawType) {
  const clean = String(rawType || '').trim().toLowerCase()
  if (!clean) return 'decision'
  if (Object.prototype.hasOwnProperty.call(TYPE_ALIAS_TO_CLI, clean)) {
    return TYPE_ALIAS_TO_CLI[clean]
  }
  if (CANONICAL_MEMFW_CLI_TYPE_SET.has(clean)) return clean
  return 'decision'
}

/**
 * Resolve valid `memfw` `--epistemic` value for a canonical CLI type.
 * Returns `null` for `open-question` (memfw CLI rejects `--epistemic` on open-question).
 */
export function inferMemfwEpistemic(cliType, rawEpistemic = '') {
  const canonicalType = normalizeMemfwCliType(cliType)
  if (canonicalType === 'open-question') return null
  const clean = String(rawEpistemic || '').trim().toLowerCase()
  if (clean && CANONICAL_MEMFW_EPISTEMIC_SET.has(clean)) return clean
  return DEFAULT_EPISTEMIC_BY_CLI_TYPE[canonicalType] || 'fact'
}

/**
 * Normalize a memory title (single line, de-duplicated optional `[scope]` prefix, <= 120 chars).
 */
export function formatCanonicalMemfwTitle(rawTitle, { scope = '' } = {}) {
  let clean = String(rawTitle || '').replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  const cleanScope = String(scope || '').replace(/[\[\]\r\n]/g, '').trim()
  if (cleanScope) {
    const hasBracketPrefix = /^\[[^\]]{1,48}\]\s*/.test(clean)
    if (!hasBracketPrefix) {
      clean = `[${cleanScope}] ${clean}`
    }
  }
  return clean.slice(0, 120).trim()
}

/**
 * Idempotently format a memory body into the unified `conductor-memfw-v1` Markdown layout.
 * If the body already carries the `conductor-memfw-v1` metadata block, returns it cleanly trimmed
 * without duplicating sections.
 */
export function formatCanonicalMemfwBody({
  body = '',
  cue = '',
  evidence = '',
  scope = '',
  type = 'decision',
  source = ''
} = {}) {
  const rawBody = String(body || '').trim()
  if (!rawBody) return ''
  if (rawBody.includes(`- format: ${CANONICAL_MEMFW_FORMAT_VERSION}`)) {
    return rawBody.slice(0, 12_000)
  }

  const cliType = normalizeMemfwCliType(type)
  const cleanCue = String(cue || '').replace(/\s+/g, ' ').trim().slice(0, 300)
  const cleanEvidence = String(evidence || '').replace(/\s+/g, ' ').trim().slice(0, 600)
  const cleanScope = String(scope || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 80)
  const cleanSource = String(source || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 48)

  const sections = [`## 结论与事实\n${rawBody}`]
  if (cleanCue) {
    sections.push(`## 适用场景 (Cue)\n${cleanCue}`)
  }
  if (cleanEvidence) {
    sections.push(`## 验证依据 (Evidence)\n${cleanEvidence}`)
  }
  const metaLines = [
    `- format: ${CANONICAL_MEMFW_FORMAT_VERSION}`,
    `- type: ${cliType}`
  ]
  if (cleanScope) metaLines.push(`- scope: ${cleanScope}`)
  if (cleanSource) metaLines.push(`- source: ${cleanSource}`)
  sections.push(`## 元数据\n${metaLines.join('\n')}`)

  return sections.join('\n\n').slice(0, 12_000)
}

/**
 * Normalize all fields of a memfw write/supersede request in one place.
 */
export function normalizeMemfwWritePayload({
  title = '',
  body = '',
  type = 'decision',
  epistemic = '',
  privacy = '',
  cue = '',
  evidence = '',
  scope = '',
  domain = '',
  source = '',
  formatBody = true
} = {}) {
  const resolvedScope = String(scope || domain || '').trim()
  const cliType = normalizeMemfwCliType(type)
  const resolvedEpistemic = inferMemfwEpistemic(cliType, epistemic)
  const resolvedPrivacy = normalizeMemfwPrivacy(privacy)
  const cleanTitle = formatCanonicalMemfwTitle(title)
  const cleanEvidence = String(evidence || '').replace(/\s+/g, ' ').trim().slice(0, 600)
  const cleanBody = formatBody
    ? formatCanonicalMemfwBody({
        body,
        cue,
        evidence: cleanEvidence,
        scope: resolvedScope,
        type: cliType,
        source
      })
    : String(body || '').trim().slice(0, 12_000)

  return {
    title: cleanTitle,
    body: cleanBody,
    type: cliType,
    epistemic: resolvedEpistemic,
    privacy: resolvedPrivacy,
    evidence: cleanEvidence,
    scope: resolvedScope,
    source: String(source || '').trim().slice(0, 48)
  }
}
