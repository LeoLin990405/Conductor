/**
 * Per-Domain / Per-Project Incremental Harness Profile Engine (Conductor v9.7, inspired by Harness²).
 *
 * Contract: `omitted-is-inherited`
 * - Each profile stored at `~/.conductor/harness-profiles/<domainSlug>.json` only records
 *   explicit incremental overrides on top of Conductor's global defaults.
 * - Omitted keys automatically inherit global policy / roleBindings / default prompt.
 * - Every mutation snapshots the previous active state into `previousSnapshot` so any bad
 *   harness evolution supports deterministic 1-click rollback (`fell_back` semantics).
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  DEFAULT_TRUSTED_REPO_HARNESSES_PATH,
  auditRepoHarnessAddendum,
  sanitizeFindingsForAudit,
  sanitizeSecurityAuditEvent,
  scanSkillContent
} from './security-guard.mjs'
import { DEFAULT_SKILL_HUB_DIR, loadSkillHubRegistry, readSkillContent } from './skill-hub.mjs'
import { writeJsonAtomicPrivate } from './skill-hub-materializer.mjs'

// ═══════════════════════════════════════════════════════════════════════════════
// Delayed Memory Read Gate Policy (Sigma-inspired, fused in v10.6)
// ═══════════════════════════════════════════════════════════════════════════════

export const VALID_MEMORY_GATE_MODES = Object.freeze(['delayed', 'always', 'off'])
export const DEFAULT_COMPACT_TRIGGER_CHARS = 12000

const EXPLICIT_MEMORY_CUE_RE =
  /(?:上次|之前|此前|历史|以前|记忆|记住|回忆|延续|接续|约定|规范|偏好|决策记录|memfw|handoff|recall|remember|convention|previous\s+session|last\s+time)/i

/**
 * Normalize per-domain / policy `memoryGate` configuration.
 */
export function sanitizeMemoryGateConfig(raw) {
  if (typeof raw === 'string') {
    const m = raw.trim().toLowerCase()
    return VALID_MEMORY_GATE_MODES.includes(m)
      ? { mode: m, compactTriggerChars: DEFAULT_COMPACT_TRIGGER_CHARS }
      : { mode: 'always', compactTriggerChars: DEFAULT_COMPACT_TRIGGER_CHARS }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { mode: 'always', compactTriggerChars: DEFAULT_COMPACT_TRIGGER_CHARS }
  }
  const m = String(raw.mode || 'always').trim().toLowerCase()
  const mode = VALID_MEMORY_GATE_MODES.includes(m) ? m : 'always'
  const rawChars = Number(raw.compactTriggerChars)
  const compactTriggerChars = Number.isFinite(rawChars)
    ? Math.max(2000, Math.min(200000, Math.round(rawChars)))
    : DEFAULT_COMPACT_TRIGGER_CHARS
  return { mode, compactTriggerChars }
}

/**
 * Record a context compaction event onto `thread.memoryGateState` so subsequent turns
 * know that native KV history has been compacted and deep memory recall should engage.
 */
export function recordCompactionEvent(thread, { droppedMessages = 0, compactedChars = 0, now = Date.now() } = {}) {
  if (!thread || typeof thread !== 'object') return null
  const prev = thread.memoryGateState && typeof thread.memoryGateState === 'object' ? thread.memoryGateState : {}
  const next = {
    compactionCount: Number(prev.compactionCount || 0) + 1,
    totalDroppedMessages: Number(prev.totalDroppedMessages || 0) + Math.max(0, Number(droppedMessages || 0)),
    lastCompactedChars: Math.max(0, Number(compactedChars || 0)),
    lastCompactedAt: now
  }
  thread.memoryGateState = next
  return next
}

/**
 * Decide whether and how deeply to query `memfw` on the current turn.
 */
export function decideMemoryRecallPlan({
  thread = null,
  userText = '',
  turnIndex = null,
  contextChars = null,
  compactionCount = null,
  isAsyncWakeup = false,
  isResumedSession = false,
  memoryGate = null
} = {}) {
  const cfg = sanitizeMemoryGateConfig(memoryGate)
  const effectiveCompactions = Number(
    compactionCount !== null && compactionCount !== undefined
      ? compactionCount
      : thread?.memoryGateState?.compactionCount || 0
  )

  if (cfg.mode === 'off') {
    return {
      shouldRecall: false,
      level: 'skip',
      tier: null,
      limit: 0,
      hydrateTop: 0,
      enableSag: false,
      reason: 'memory_gate_off',
      compactionCount: effectiveCompactions
    }
  }

  const msgs = Array.isArray(thread?.messages) ? thread.messages : []
  const userTurnCount =
    turnIndex !== null && turnIndex !== undefined
      ? Number(turnIndex)
      : Math.max(1, msgs.filter((m) => m?.role === 'user').length)

  const measuredChars =
    contextChars !== null && contextChars !== undefined
      ? Number(contextChars)
      : msgs.reduce((acc, m) => acc + String(m?.content || '').length, 0)

  const hasExplicitCue = EXPLICIT_MEMORY_CUE_RE.test(String(userText || ''))

  if (cfg.mode === 'always') {
    if (effectiveCompactions >= 1 || measuredChars >= cfg.compactTriggerChars || isResumedSession) {
      return {
        shouldRecall: true,
        level: 'deep',
        tier: 'balanced',
        limit: 6,
        hydrateTop: 4,
        enableSag: true,
        reason: effectiveCompactions >= 1 ? 'post_compaction_deep' : isResumedSession ? 'resumed_session_deep' : 'context_pressure_deep',
        compactionCount: effectiveCompactions
      }
    }
    return {
      shouldRecall: true,
      level: 'fast',
      tier: 'fast',
      limit: 4,
      hydrateTop: 3,
      enableSag: false,
      reason: 'always_mode_default',
      compactionCount: effectiveCompactions
    }
  }

  if (effectiveCompactions >= 1) {
    return {
      shouldRecall: true,
      level: 'deep',
      tier: effectiveCompactions >= 2 ? 'accurate' : 'balanced',
      limit: 6,
      hydrateTop: 4,
      enableSag: true,
      reason: 'post_compaction_deep',
      compactionCount: effectiveCompactions
    }
  }

  if (isResumedSession) {
    return {
      shouldRecall: true,
      level: 'deep',
      tier: 'balanced',
      limit: 5,
      hydrateTop: 3,
      enableSag: true,
      reason: 'resumed_session_deep',
      compactionCount: 0
    }
  }

  if (measuredChars >= cfg.compactTriggerChars) {
    return {
      shouldRecall: true,
      level: 'deep',
      tier: 'balanced',
      limit: 5,
      hydrateTop: 3,
      enableSag: true,
      reason: 'context_pressure_deep',
      compactionCount: 0
    }
  }

  if (hasExplicitCue) {
    return {
      shouldRecall: true,
      level: 'fast',
      tier: 'fast',
      limit: 4,
      hydrateTop: 3,
      enableSag: false,
      reason: 'explicit_history_cue',
      compactionCount: 0
    }
  }

  if (userTurnCount > 2 || isAsyncWakeup) {
    return {
      shouldRecall: true,
      level: 'fast',
      tier: 'fast',
      limit: 3,
      hydrateTop: 2,
      enableSag: false,
      reason: isAsyncWakeup ? 'async_wakeup_light' : 'mid_session_light',
      compactionCount: 0
    }
  }

  return {
    shouldRecall: false,
    level: 'skip',
    tier: null,
    limit: 0,
    hydrateTop: 0,
    enableSag: false,
    reason: 'fresh_uncompacted_native_kv',
    compactionCount: 0
  }
}

export const DEFAULT_HARNESS_PROFILES_DIR = path.join(os.homedir(), '.conductor', 'harness-profiles')
export const REPO_HARNESS_REL_PATH = path.join('.conductor', 'harness.json')
const MAX_REPO_HARNESS_BYTES = 64 * 1024
const REPO_HARNESS_ALLOWED_KEYS = new Set([
  'version',
  'domain',
  'systemPromptAddendum',
  'pinnedSkills',
  'guardOverrides',
  'roleOverrides',
  'verification',
  'budgetUtility',
  'memoryGate',
  'evidence'
])

const VALID_GUARD_KEYS = new Set(['contextReadiness', 'guard', 'supervision', 'grounding', 'memoryGate'])
const VALID_GUARD_MODES = new Set(['off', 'shadow', 'enforce'])
const MAX_ADDENDUM_CHARS = 1500
const MAX_PINNED_SKILLS = 8
const MAX_PINNED_SKILL_PREVIEW_CHARS = 1600
const INSTINCT_SECRET_RE =
  /(?:sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/

function normalizeInstinctRuleKey(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/^[-*•]\s+/, '')
    .replace(/[`"'.,;:!?。，；：！？]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function containsInstinctSecret(text) {
  const s = String(text || '')
  if (!s) return false
  if (INSTINCT_SECRET_RE.test(s)) return true
  const scan = scanSkillContent(s, { skillName: 'instinct-candidate', sourcePath: '' })
  return scan?.findings?.some((f) => /secret|key|token|credential|private/i.test(String(f?.ruleId || f?.category || f?.message || ''))) || false
}

/**
 * ECC Instinct Auto-Promotion (pure, non-mutating):
 * Aggregates repeated high-confidence user corrections/observations and promotes qualifying rules
 * (`count >= minCount && confidence >= minConfidence`) into a deduplicated, secret-free, bounded
 * `systemPromptAddendum` draft.
 */
export function promoteHighConfidenceInstincts({
  observations = [],
  profile = null,
  minCount = 3,
  minConfidence = 0.8,
  maxRules = 12
} = {}) {
  const safeMinCount = Math.max(1, Math.round(Number(minCount) || 3))
  const safeMinConf = Math.max(0, Math.min(1, Number.isFinite(Number(minConfidence)) ? Number(minConfidence) : 0.8))
  const safeMaxRules = Math.max(1, Math.min(24, Math.round(Number(maxRules) || 12)))

  const baseAddendum = typeof profile?.systemPromptAddendum === 'string' ? profile.systemPromptAddendum.trim() : ''
  const existingKeys = new Set(
    baseAddendum
      .split(/\r?\n/)
      .map(normalizeInstinctRuleKey)
      .filter(Boolean)
  )

  const groups = new Map()
  const skipped = []
  for (const obs of Array.isArray(observations) ? observations : []) {
    const rawRule = String(obs?.rule || obs?.lesson || obs?.correction || obs?.text || obs?.cue || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 180)
    const count = Math.max(1, Math.round(Number(obs?.count ?? obs?.occurrences ?? 1) || 1))
    const confRaw = Number(obs?.confidence ?? obs?.score ?? 0)
    const confidence = Number.isFinite(confRaw) ? Math.max(0, Math.min(1, confRaw)) : 0
    if (!rawRule) {
      skipped.push({ rule: '', reason: 'empty', count, confidence })
      continue
    }
    const key = normalizeInstinctRuleKey(rawRule)
    if (!key) {
      skipped.push({ rule: rawRule, reason: 'empty', count, confidence })
      continue
    }
    if (containsInstinctSecret(rawRule)) {
      skipped.push({ rule: '[REDACTED_SECRET_CANDIDATE]', reason: 'secret_detected', count, confidence })
      continue
    }
    const prev = groups.get(key)
    if (!prev) {
      groups.set(key, {
        key,
        rule: rawRule,
        count,
        weightedConfSum: confidence * count,
        evidence: String(obs?.evidence || '').trim().slice(0, 160)
      })
    } else {
      prev.count += count
      prev.weightedConfSum += confidence * count
      if (!prev.evidence && obs?.evidence) {
        prev.evidence = String(obs.evidence).trim().slice(0, 160)
      }
    }
  }

  const candidates = Array.from(groups.values())
    .map((g) => ({
      key: g.key,
      rule: g.rule,
      count: g.count,
      confidence: Number((g.weightedConfSum / g.count).toFixed(4)),
      evidence: g.evidence
    }))
    .sort((a, b) => b.confidence - a.confidence || b.count - a.count)

  const promoted = []
  let nextAddendum = baseAddendum
  for (const item of candidates) {
    if (existingKeys.has(item.key)) {
      skipped.push({ rule: item.rule, reason: 'duplicate', count: item.count, confidence: item.confidence })
      continue
    }
    if (item.count < safeMinCount || item.confidence < safeMinConf) {
      skipped.push({ rule: item.rule, reason: 'below_threshold', count: item.count, confidence: item.confidence })
      continue
    }
    if (promoted.length >= safeMaxRules) {
      skipped.push({ rule: item.rule, reason: 'addendum_budget', count: item.count, confidence: item.confidence })
      continue
    }
    const bullet = `- ${item.rule}`
    const candidateAddendum = nextAddendum ? `${nextAddendum}\n${bullet}` : bullet
    if (candidateAddendum.length > MAX_ADDENDUM_CHARS) {
      skipped.push({ rule: item.rule, reason: 'addendum_budget', count: item.count, confidence: item.confidence })
      continue
    }
    nextAddendum = candidateAddendum
    existingKeys.add(item.key)
    promoted.push(item)
  }

  const nextProfile = profile && typeof profile === 'object'
    ? { ...profile, ...(nextAddendum ? { systemPromptAddendum: nextAddendum } : {}) }
    : nextAddendum
      ? { systemPromptAddendum: nextAddendum }
      : null

  return {
    ok: true,
    promoted,
    skipped,
    nextSystemPromptAddendum: nextAddendum,
    nextProfile
  }
}

export function normalizeDomainKey(raw) {
  const clean = String(raw || '')
    .trim()
    .split(/\s*[·•]\s*/)[0]
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '')
  if (!clean || clean.length > 64 || clean.includes('..')) {
    throw new Error(`Invalid harness profile domain: "${raw}"`)
  }
  return clean
}

export function deriveProjectDomainKey({ worktreeName = '', worktreePath = '' } = {}) {
  const wn = String(worktreeName || '').trim()
  if (wn) {
    const head = wn.split(/\s*[·•]\s*/)[0].trim()
    if (head && !/^(main|master|head|dev|default)$/i.test(head)) {
      try {
        return normalizeDomainKey(head)
      } catch {
        // fallback to path
      }
    }
  }
  const wp = String(worktreePath || '').trim().replace(/\\/g, '/').replace(/\/+$/, '')
  if (wp) {
    const segs = wp.split('/').filter(Boolean)
    const last = segs.at(-1) || ''
    const pick = /^(main|master|head|worktree)$/i.test(last) && segs.length >= 2 ? segs.at(-2) || last : last
    if (pick) {
      try {
        return normalizeDomainKey(pick)
      } catch {
        return ''
      }
    }
  }
  return ''
}

function sanitizeGuardOverrides(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out = {}
  for (const [k, v] of Object.entries(raw)) {
    if (!VALID_GUARD_KEYS.has(k)) continue
    const mode = String(v || '').trim().toLowerCase()
    if (!VALID_GUARD_MODES.has(mode)) continue
    // Supervision gate is shadow/off only (never auto-halts tasks)
    out[k] = k === 'supervision' && mode === 'enforce' ? 'shadow' : mode
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function sanitizeRoleOverrides(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out = {}
  for (const [role, agentId] of Object.entries(raw)) {
    const r = String(role || '').trim().toLowerCase()
    const a = String(agentId || '').trim()
    if (!r || !/^[a-z0-9_-]{2,24}$/.test(r) || !a || a.length > 48) continue
    out[r] = a
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function sanitizePinnedSkills(raw) {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[,，\n]+/)
      : []
  const cleaned = Array.from(
    new Set(
      list
        .map((s) => String(s || '').trim())
        .filter((s) => s && !s.includes('..') && s.length <= 96)
    )
  ).slice(0, MAX_PINNED_SKILLS)
  return cleaned.length > 0 ? cleaned : undefined
}

function profileFilePath(domain, profilesDir = DEFAULT_HARNESS_PROFILES_DIR) {
  const slug = normalizeDomainKey(domain)
  const root = path.resolve(profilesDir)
  const file = path.resolve(root, `${slug}.json`)
  if (!file.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Profile path escaped root: ${domain}`)
  }
  return { slug, file }
}

function sanitizeVerificationOverrides(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out = {}
  if (raw.mode !== undefined) {
    const mode = String(raw.mode || '').trim().toLowerCase()
    if (VALID_GUARD_MODES.has(mode)) out.mode = mode
  }
  if (Array.isArray(raw.protectedPaths)) {
    const cleaned = Array.from(
      new Set(raw.protectedPaths.map((p) => String(p || '').trim()).filter((p) => p && !p.includes('..')))
    ).slice(0, 24)
    if (cleaned.length > 0) out.protectedPaths = cleaned
  }
  if (Array.isArray(raw.commands)) {
    const cmds = raw.commands
      .map((c, idx) => {
        if (typeof c === 'string' && c.trim()) return { name: `check-${idx + 1}`, cmd: c.trim() }
        if (c && typeof c === 'object' && String(c.cmd || '').trim()) {
          return {
            name: String(c.name || `check-${idx + 1}`).trim().slice(0, 48),
            cmd: String(c.cmd).trim().slice(0, 400),
            ...(c.timeoutSec ? { timeoutSec: Math.max(5, Math.min(1800, Number(c.timeoutSec))) } : {})
          }
        }
        return null
      })
      .filter(Boolean)
      .slice(0, 12)
    if (cmds.length > 0) out.commands = cmds
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function sanitizeBudgetUtilityOverrides(raw) {
  if (typeof raw === 'string') {
    const p = raw.trim().toLowerCase()
    return ['economy', 'balanced', 'quality'].includes(p) ? { preset: p } : undefined
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out = {}
  if (raw.preset !== undefined) {
    const p = String(raw.preset || '').trim().toLowerCase()
    if (['economy', 'balanced', 'quality'].includes(p)) out.preset = p
  }
  if (raw.weights && typeof raw.weights === 'object' && !Array.isArray(raw.weights)) {
    const w = {}
    for (const k of ['quality', 'cost', 'latency', 'stability']) {
      if (raw.weights[k] !== undefined) {
        const n = Number(raw.weights[k])
        if (Number.isFinite(n) && n >= 0) w[k] = Number(n.toFixed(4))
      }
    }
    if (Object.keys(w).length > 0) out.weights = w
  }
  if (typeof raw.stickySession === 'boolean') out.stickySession = raw.stickySession
  if (typeof raw.autoEscalateLowConfidence === 'boolean') {
    out.autoEscalateLowConfidence = raw.autoEscalateLowConfidence
  }
  if (raw.confidenceEscalationThreshold !== undefined) {
    const t = Number(raw.confidenceEscalationThreshold)
    if (Number.isFinite(t)) {
      out.confidenceEscalationThreshold = Math.max(0.4, Math.min(0.92, Number(t.toFixed(2))))
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function sanitizeMemoryGateOverrides(raw) {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'string') {
    const m = raw.trim().toLowerCase()
    return ['delayed', 'always', 'off'].includes(m) ? sanitizeMemoryGateConfig(m) : undefined
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) return undefined
  if (raw.mode === undefined && raw.compactTriggerChars === undefined) return undefined
  return sanitizeMemoryGateConfig(raw)
}

function extractActiveFields(profile) {
  const snap = {}
  if (typeof profile?.systemPromptAddendum === 'string' && profile.systemPromptAddendum.trim()) {
    snap.systemPromptAddendum = profile.systemPromptAddendum.trim()
  }
  if (Array.isArray(profile?.pinnedSkills) && profile.pinnedSkills.length > 0) {
    snap.pinnedSkills = [...profile.pinnedSkills]
  }
  if (profile?.guardOverrides && Object.keys(profile.guardOverrides).length > 0) {
    snap.guardOverrides = { ...profile.guardOverrides }
  }
  if (profile?.roleOverrides && Object.keys(profile.roleOverrides).length > 0) {
    snap.roleOverrides = { ...profile.roleOverrides }
  }
  if (profile?.verification && Object.keys(profile.verification).length > 0) {
    snap.verification = JSON.parse(JSON.stringify(profile.verification))
  }
  if (profile?.budgetUtility && Object.keys(profile.budgetUtility).length > 0) {
    snap.budgetUtility = JSON.parse(JSON.stringify(profile.budgetUtility))
  }
  if (profile?.memoryGate && Object.keys(profile.memoryGate).length > 0) {
    snap.memoryGate = JSON.parse(JSON.stringify(profile.memoryGate))
  }
  return snap
}

/**
 * Load optional repo-declarative `.conductor/harness.json` (inspired by HCP).
 * Enforces strict non-secret allowlist, rejects symlinks and files > 64 KiB,
 * audits `systemPromptAddendum` against security scanner + repo trust store,
 * and reports any rejected unsafe keys (e.g. `env`, `apiKey`, `token`).
 */
export function loadRepoDeclarativeHarness(
  worktreePath,
  { trustStorePath = DEFAULT_TRUSTED_REPO_HARNESSES_PATH, trustAllForTest = false } = {}
) {
  const root = String(worktreePath || '').trim()
  if (!root) {
    return { found: false, filePath: '', profile: null, rejectedKeys: [], addendumAudit: null, error: null }
  }
  const resolvedRoot = path.resolve(root)
  const filePath = path.join(resolvedRoot, REPO_HARNESS_REL_PATH)
  try {
    if (!fs.existsSync(filePath)) {
      return { found: false, filePath, profile: null, rejectedKeys: [], addendumAudit: null, error: null }
    }
    const lst = fs.lstatSync(filePath)
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return {
        found: false,
        filePath,
        profile: null,
        rejectedKeys: [],
        addendumAudit: null,
        error: 'symlink_or_non_regular_file'
      }
    }
    if (lst.size > MAX_REPO_HARNESS_BYTES) {
      return {
        found: false,
        filePath,
        profile: null,
        rejectedKeys: [],
        addendumAudit: null,
        error: 'file_too_large'
      }
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        found: false,
        filePath,
        profile: null,
        rejectedKeys: [],
        addendumAudit: null,
        error: 'invalid_json_object'
      }
    }
    const rejectedKeys = Object.keys(parsed).filter((k) => !REPO_HARNESS_ALLOWED_KEYS.has(k))
    const sanitized = {
      version: Number(parsed.version || 1),
      source: 'repo'
    }
    let addendumAudit = null
    if (typeof parsed.systemPromptAddendum === 'string' && parsed.systemPromptAddendum.trim()) {
      const rawAddendum = parsed.systemPromptAddendum.trim().slice(0, MAX_ADDENDUM_CHARS)
      const audit = auditRepoHarnessAddendum(rawAddendum, {
        repoPath: resolvedRoot,
        trustStorePath,
        trustAllForTest
      })
      addendumAudit = {
        allowed: audit.allowed,
        trusted: audit.trusted,
        verdict: audit.verdict,
        sha256: audit.sha256,
        findings: sanitizeFindingsForAudit(audit.findings),
        blocked: !audit.allowed,
        reason: audit.reason,
        auditEvent: audit.auditEvent ? sanitizeSecurityAuditEvent(audit.auditEvent) : null
      }
      // Only expose repo-sourced systemPromptAddendum when it passes security scan AND is trusted.
      if (audit.allowed && audit.trusted) {
        sanitized.systemPromptAddendum = rawAddendum
      }
    }
    const skills = sanitizePinnedSkills(parsed.pinnedSkills)
    if (skills) sanitized.pinnedSkills = skills
    const guards = sanitizeGuardOverrides(parsed.guardOverrides)
    if (guards) sanitized.guardOverrides = guards
    const roles = sanitizeRoleOverrides(parsed.roleOverrides)
    if (roles) sanitized.roleOverrides = roles
    const ver = sanitizeVerificationOverrides(parsed.verification)
    if (ver) sanitized.verification = ver
    const bu = sanitizeBudgetUtilityOverrides(parsed.budgetUtility)
    if (bu) sanitized.budgetUtility = bu
    const mg = sanitizeMemoryGateOverrides(parsed.memoryGate)
    if (mg) sanitized.memoryGate = mg
    return { found: true, filePath, profile: sanitized, rejectedKeys, addendumAudit, error: null }
  } catch (err) {
    return {
      found: false,
      filePath,
      profile: null,
      rejectedKeys: [],
      addendumAudit: null,
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

function mergeRepoAndLocalProfiles(repoProfile, localProfile) {
  if (!repoProfile && !localProfile) return null
  if (!repoProfile) return localProfile
  if (!localProfile) return repoProfile
  return {
    ...repoProfile,
    ...localProfile,
    guardOverrides: { ...(repoProfile.guardOverrides || {}), ...(localProfile.guardOverrides || {}) },
    roleOverrides: { ...(repoProfile.roleOverrides || {}), ...(localProfile.roleOverrides || {}) },
    verification:
      repoProfile.verification || localProfile.verification
        ? { ...(repoProfile.verification || {}), ...(localProfile.verification || {}) }
        : undefined,
    budgetUtility:
      repoProfile.budgetUtility || localProfile.budgetUtility
        ? { ...(repoProfile.budgetUtility || {}), ...(localProfile.budgetUtility || {}) }
        : undefined,
    memoryGate:
      repoProfile.memoryGate || localProfile.memoryGate
        ? { ...(repoProfile.memoryGate || {}), ...(localProfile.memoryGate || {}) }
        : undefined,
    pinnedSkills: Array.from(
      new Set([...(repoProfile.pinnedSkills || []), ...(localProfile.pinnedSkills || [])])
    ).slice(0, MAX_PINNED_SKILLS)
  }
}

export function loadHarnessProfile({ domain, profilesDir = DEFAULT_HARNESS_PROFILES_DIR } = {}) {
  try {
    const { slug, file } = profileFilePath(domain, profilesDir)
    if (!fs.existsSync(file)) return null
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object') return null
    return { ...parsed, domain: parsed.domain || slug }
  } catch {
    return null
  }
}

export function listHarnessProfiles({ profilesDir = DEFAULT_HARNESS_PROFILES_DIR } = {}) {
  try {
    if (!fs.existsSync(profilesDir)) return { ok: true, total: 0, profiles: [] }
    const profiles = []
    for (const ent of fs.readdirSync(profilesDir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(profilesDir, ent.name), 'utf8'))
        if (parsed && typeof parsed === 'object' && parsed.domain) {
          profiles.push({
            domain: parsed.domain,
            version: Number(parsed.version || 1),
            systemPromptAddendum: parsed.systemPromptAddendum || '',
            pinnedSkills: Array.isArray(parsed.pinnedSkills) ? parsed.pinnedSkills : [],
            guardOverrides: parsed.guardOverrides || {},
            roleOverrides: parsed.roleOverrides || {},
            evidence: parsed.evidence || '',
            adoptedFrom: parsed.adoptedFrom || null,
            hasRollback: Boolean(parsed.previousSnapshot),
            updatedAt: parsed.updatedAt || null
          })
        }
      } catch {
        // skip corrupted file
      }
    }
    profiles.sort((a, b) => String(a.domain).localeCompare(String(b.domain)))
    return { ok: true, total: profiles.length, profiles }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), total: 0, profiles: [] }
  }
}

/**
 * Create or incrementally update a domain Harness Profile (`omitted-is-inherited`).
 * Passing `null` or empty explicitly clears a field back to global inheritance;
 * passing `undefined` preserves the existing profile field.
 */
export function saveHarnessProfile({
  domain,
  systemPromptAddendum = undefined,
  pinnedSkills = undefined,
  guardOverrides = undefined,
  roleOverrides = undefined,
  verification = undefined,
  budgetUtility = undefined,
  memoryGate = undefined,
  evidence = '',
  adoptedFrom = null,
  profilesDir = DEFAULT_HARNESS_PROFILES_DIR
} = {}) {
  let slug
  let file
  try {
    ;({ slug, file } = profileFilePath(domain, profilesDir))
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }

  const prev = loadHarnessProfile({ domain: slug, profilesDir })
  const prevActive = prev ? extractActiveFields(prev) : null

  const next = {
    version: prev ? Number(prev.version || 1) + 1 : 1,
    domain: slug,
    updatedAt: new Date().toISOString()
  }

  // Merge each editable surface under omitted-is-inherited semantics
  if (systemPromptAddendum !== undefined) {
    const clean = String(systemPromptAddendum || '').trim().slice(0, MAX_ADDENDUM_CHARS)
    if (clean) next.systemPromptAddendum = clean
  } else if (prev?.systemPromptAddendum) {
    next.systemPromptAddendum = prev.systemPromptAddendum
  }

  if (pinnedSkills !== undefined) {
    const clean = sanitizePinnedSkills(pinnedSkills)
    if (clean) next.pinnedSkills = clean
  } else if (Array.isArray(prev?.pinnedSkills) && prev.pinnedSkills.length > 0) {
    next.pinnedSkills = prev.pinnedSkills
  }

  if (guardOverrides !== undefined) {
    const clean = sanitizeGuardOverrides(guardOverrides)
    if (clean) next.guardOverrides = clean
  } else if (prev?.guardOverrides && Object.keys(prev.guardOverrides).length > 0) {
    next.guardOverrides = prev.guardOverrides
  }

  if (roleOverrides !== undefined) {
    const clean = sanitizeRoleOverrides(roleOverrides)
    if (clean) next.roleOverrides = clean
  } else if (prev?.roleOverrides && Object.keys(prev.roleOverrides).length > 0) {
    next.roleOverrides = prev.roleOverrides
  }

  if (verification !== undefined) {
    const clean = sanitizeVerificationOverrides(verification)
    if (clean) next.verification = clean
  } else if (prev?.verification && Object.keys(prev.verification).length > 0) {
    next.verification = prev.verification
  }

  if (budgetUtility !== undefined) {
    const clean = sanitizeBudgetUtilityOverrides(budgetUtility)
    if (clean) next.budgetUtility = clean
  } else if (prev?.budgetUtility && Object.keys(prev.budgetUtility).length > 0) {
    next.budgetUtility = prev.budgetUtility
  }

  if (memoryGate !== undefined) {
    const clean = sanitizeMemoryGateOverrides(memoryGate)
    if (clean) next.memoryGate = clean
  } else if (prev?.memoryGate && Object.keys(prev.memoryGate).length > 0) {
    next.memoryGate = prev.memoryGate
  }

  const cleanEvidence = String(evidence || '').trim().slice(0, 600)
  if (cleanEvidence) next.evidence = cleanEvidence
  else if (prev?.evidence) next.evidence = prev.evidence

  if (adoptedFrom && typeof adoptedFrom === 'object') {
    next.adoptedFrom = {
      threadId: String(adoptedFrom.threadId || '').slice(0, 64),
      note: String(adoptedFrom.note || '').slice(0, 240),
      adoptedAt: next.updatedAt
    }
  } else if (prev?.adoptedFrom) {
    next.adoptedFrom = prev.adoptedFrom
  }

  if (prevActive) {
    next.previousSnapshot = {
      version: Number(prev.version || 1),
      updatedAt: prev.updatedAt || null,
      evidence: prev.evidence || '',
      ...prevActive
    }
  }

  writeJsonAtomicPrivate(file, next)
  return {
    ok: true,
    action: prev ? 'updated' : 'created',
    domain: slug,
    filePath: file,
    profile: next
  }
}

/**
 * Deterministic 1-click rollback to `previousSnapshot` (Harness² `fell_back` safety).
 */
export function rollbackHarnessProfile({ domain, profilesDir = DEFAULT_HARNESS_PROFILES_DIR } = {}) {
  let slug
  let file
  try {
    ;({ slug, file } = profileFilePath(domain, profilesDir))
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
  const cur = loadHarnessProfile({ domain: slug, profilesDir })
  if (!cur) return { ok: false, error: `Harness profile "${slug}" not found.` }
  if (!cur.previousSnapshot || typeof cur.previousSnapshot !== 'object') {
    return { ok: false, error: `Harness profile "${slug}" has no previous snapshot to rollback to.` }
  }

  const snap = cur.previousSnapshot
  const restored = {
    version: Number(cur.version || 1) + 1,
    domain: slug,
    updatedAt: new Date().toISOString(),
    rolledBackFromVersion: Number(cur.version || 1),
    ...(snap.systemPromptAddendum ? { systemPromptAddendum: snap.systemPromptAddendum } : {}),
    ...(Array.isArray(snap.pinnedSkills) && snap.pinnedSkills.length > 0 ? { pinnedSkills: snap.pinnedSkills } : {}),
    ...(snap.guardOverrides && Object.keys(snap.guardOverrides).length > 0 ? { guardOverrides: snap.guardOverrides } : {}),
    ...(snap.roleOverrides && Object.keys(snap.roleOverrides).length > 0 ? { roleOverrides: snap.roleOverrides } : {}),
    ...(snap.verification && Object.keys(snap.verification).length > 0 ? { verification: snap.verification } : {}),
    ...(snap.budgetUtility && Object.keys(snap.budgetUtility).length > 0 ? { budgetUtility: snap.budgetUtility } : {}),
    ...(snap.memoryGate && Object.keys(snap.memoryGate).length > 0 ? { memoryGate: snap.memoryGate } : {}),
    ...(snap.evidence ? { evidence: snap.evidence } : {})
  }
  writeJsonAtomicPrivate(file, restored)
  return { ok: true, action: 'rolled_back', domain: slug, profile: restored }
}

export function deleteHarnessProfile({ domain, profilesDir = DEFAULT_HARNESS_PROFILES_DIR } = {}) {
  let slug
  let file
  try {
    ;({ slug, file } = profileFilePath(domain, profilesDir))
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
  if (!fs.existsSync(file)) {
    return { ok: false, error: `Harness profile "${slug}" not found.` }
  }
  fs.unlinkSync(file)
  return { ok: true, action: 'deleted', domain: slug }
}

/**
 * Pure `omitted-is-inherited` merger: combines global policy with optional domain Harness Profile.
 */
export function resolveEffectiveHarness({ globalPolicy = {}, profile = null } = {}) {
  const baseHarness =
    globalPolicy?.decisionHarness && typeof globalPolicy.decisionHarness === 'object'
      ? { ...globalPolicy.decisionHarness }
      : {}
  const baseRoles =
    globalPolicy?.roleBindings && typeof globalPolicy.roleBindings === 'object'
      ? { ...globalPolicy.roleBindings }
      : {}
  if (!profile || typeof profile !== 'object') {
    return {
      domain: null,
      decisionHarness: baseHarness,
      roleBindings: baseRoles,
      budgetUtility: globalPolicy?.budgetUtility || null,
      memoryGate: globalPolicy?.memoryGate || null,
      verification: globalPolicy?.verification || null,
      systemPromptAddendum: '',
      pinnedSkills: [],
      appliedKeys: []
    }
  }
  const appliedKeys = []
  const decisionHarness = { ...baseHarness }
  if (profile.guardOverrides && typeof profile.guardOverrides === 'object') {
    for (const [k, v] of Object.entries(profile.guardOverrides)) {
      if (VALID_GUARD_KEYS.has(k) && VALID_GUARD_MODES.has(v)) {
        decisionHarness[k] = k === 'supervision' && v === 'enforce' ? 'shadow' : v
        appliedKeys.push(`guard.${k}`)
      }
    }
  }
  const roleBindings = { ...baseRoles }
  if (profile.roleOverrides && typeof profile.roleOverrides === 'object') {
    for (const [r, a] of Object.entries(profile.roleOverrides)) {
      if (a) {
        roleBindings[r] = a
        appliedKeys.push(`role.${r}`)
      }
    }
  }
  const systemPromptAddendum = String(profile.systemPromptAddendum || '').trim()
  if (systemPromptAddendum) appliedKeys.push('systemPromptAddendum')
  const pinnedSkills = Array.isArray(profile.pinnedSkills) ? profile.pinnedSkills.filter(Boolean) : []
  if (pinnedSkills.length > 0) appliedKeys.push('pinnedSkills')
  const budgetUtility =
    profile.budgetUtility && typeof profile.budgetUtility === 'object'
      ? { ...(globalPolicy?.budgetUtility || {}), ...profile.budgetUtility }
      : globalPolicy?.budgetUtility || null
  if (profile.budgetUtility && Object.keys(profile.budgetUtility).length > 0) {
    appliedKeys.push('budgetUtility')
  }
  const memoryGate =
    profile.memoryGate && typeof profile.memoryGate === 'object'
      ? { ...(globalPolicy?.memoryGate || {}), ...profile.memoryGate }
      : globalPolicy?.memoryGate || null
  if (profile.memoryGate && Object.keys(profile.memoryGate).length > 0) {
    appliedKeys.push('memoryGate')
  }
  const verification =
    profile.verification && typeof profile.verification === 'object'
      ? { ...(globalPolicy?.verification || {}), ...profile.verification }
      : globalPolicy?.verification || null
  if (profile.verification && Object.keys(profile.verification).length > 0) {
    appliedKeys.push('verification')
  }

  return {
    domain: profile.domain || null,
    decisionHarness,
    roleBindings,
    budgetUtility,
    memoryGate,
    verification,
    systemPromptAddendum,
    pinnedSkills,
    appliedKeys
  }
}

/**
 * Resolve matching project Harness Profile and build a compact prompt injection block
 * (including enabled pinned skills from Skill Hub).
 */
export function buildHarnessProfilePromptBlock({
  domain = '',
  worktreeName = '',
  worktreePath = '',
  globalPolicy = {},
  profilesDir = DEFAULT_HARNESS_PROFILES_DIR,
  hubDir = DEFAULT_SKILL_HUB_DIR,
  trustStorePath = DEFAULT_TRUSTED_REPO_HARNESSES_PATH,
  trustAllForTest = false
} = {}) {
  const resolvedDomain = domain
    ? (() => {
        try {
          return normalizeDomainKey(domain)
        } catch {
          return ''
        }
      })()
    : deriveProjectDomainKey({ worktreeName, worktreePath })

  if (!resolvedDomain) {
    return {
      matched: false,
      domain: '',
      profile: null,
      effective: resolveEffectiveHarness({ globalPolicy }),
      promptBlock: '',
      addendumAudit: null,
      securityAuditEvents: []
    }
  }

  const repoRes = loadRepoDeclarativeHarness(worktreePath, { trustStorePath, trustAllForTest })
  const localProfile = resolvedDomain ? loadHarnessProfile({ domain: resolvedDomain, profilesDir }) : null
  const securityAuditEvents = []
  if (repoRes.addendumAudit?.auditEvent) {
    const sanitizedEv = sanitizeSecurityAuditEvent(repoRes.addendumAudit.auditEvent)
    if (sanitizedEv) securityAuditEvents.push(sanitizedEv)
  }

  const profile = mergeRepoAndLocalProfiles(repoRes.profile, localProfile)
  const effective = resolveEffectiveHarness({ globalPolicy, profile })
  if (!profile || effective.appliedKeys.length === 0) {
    return {
      matched: false,
      domain: resolvedDomain,
      profile,
      effective,
      promptBlock: '',
      addendumAudit: repoRes.addendumAudit || null,
      securityAuditEvents
    }
  }

  const sections = [
    `[Domain Harness Profile: ${resolvedDomain} (v${profile.version || 1}, omitted-is-inherited)]`
  ]
  const hasLocalAddendum = Boolean(
    typeof localProfile?.systemPromptAddendum === 'string' && localProfile.systemPromptAddendum.trim()
  )
  const repoAddendumTrusted = Boolean(repoRes.addendumAudit?.allowed && repoRes.addendumAudit?.trusted)
  if (effective.systemPromptAddendum && (hasLocalAddendum || repoAddendumTrusted)) {
    sections.push(`Domain Rules:\n${effective.systemPromptAddendum}`)
  }
  if (Object.keys(profile.guardOverrides || {}).length > 0) {
    const pairs = Object.entries(profile.guardOverrides)
      .map(([k, v]) => `${k}=${v}`)
      .join(', ')
    sections.push(`Active Guard Overrides: ${pairs}`)
  }
  if (Object.keys(profile.roleOverrides || {}).length > 0) {
    const pairs = Object.entries(profile.roleOverrides)
      .map(([k, v]) => `${k}->${v}`)
      .join(', ')
    sections.push(`Active Role Overrides: ${pairs}`)
  }
  if (effective.pinnedSkills.length > 0) {
    const reg = loadSkillHubRegistry(hubDir)
    const skillBlocks = []
    for (const sid of effective.pinnedSkills) {
      const meta = reg.skills?.[sid] || Object.values(reg.skills || {}).find((s) => s.name === sid)
      if (!meta || meta.enabled === false) continue
      const read = readSkillContent({ skillId: meta.skillId, hubDir, maxChars: MAX_PINNED_SKILL_PREVIEW_CHARS })
      if (read.ok && read.content) {
        const scan = scanSkillContent(read.content, { skillName: meta.skillId, sourcePath: read.path || '' })
        if (scan.verdict === 'BLOCK') {
          const sanitizedEv = sanitizeSecurityAuditEvent({
            type: 'security.skill_blocked',
            timestamp: new Date().toISOString(),
            skillId: meta.skillId,
            skillName: meta.name,
            repo: meta.repo || '',
            verdict: scan.verdict,
            riskScore: scan.riskScore,
            findings: scan.findings,
            blocked: true,
            bypassed: false,
            injected: false
          })
          if (sanitizedEv) securityAuditEvents.push(sanitizedEv)
          continue
        }
        skillBlocks.push(`### Pinned Skill: ${meta.skillId}\n${read.content.trim()}`)
      }
    }
    if (skillBlocks.length > 0) {
      sections.push(skillBlocks.join('\n\n'))
    }
  }

  return {
    matched: true,
    domain: resolvedDomain,
    profile,
    effective,
    promptBlock: sections.join('\n\n'),
    addendumAudit: repoRes.addendumAudit || null,
    securityAuditEvents
  }
}

/**
 * Resolve a merged effective policy object for a specific project/worktree under
 * `omitted-is-inherited` semantics, applying per-domain `guardOverrides` across ALL 5
 * SystemOne gates (`contextReadiness`, `guard`, `supervision`, `grounding`, `memoryGate`)
 * and `roleOverrides` into Fugu Nano `roleBindings`.
 */
export function resolveDomainEffectivePolicy({
  domain = '',
  worktreeName = '',
  worktreePath = '',
  globalPolicy = {},
  profilesDir = DEFAULT_HARNESS_PROFILES_DIR,
  trustStorePath = DEFAULT_TRUSTED_REPO_HARNESSES_PATH,
  trustAllForTest = false
} = {}) {
  const basePolicy = globalPolicy && typeof globalPolicy === 'object' ? globalPolicy : {}
  const resolvedDomain = domain
    ? (() => {
        try {
          return normalizeDomainKey(domain)
        } catch {
          return ''
        }
      })()
    : deriveProjectDomainKey({ worktreeName, worktreePath })

  if (!resolvedDomain) {
    return {
      matched: false,
      domain: '',
      profile: null,
      effective: resolveEffectiveHarness({ globalPolicy: basePolicy }),
      effectivePolicy: basePolicy,
      addendumAudit: null
    }
  }

  const repoRes = loadRepoDeclarativeHarness(worktreePath, { trustStorePath, trustAllForTest })
  const localProfile = resolvedDomain ? loadHarnessProfile({ domain: resolvedDomain, profilesDir }) : null
  const profile = mergeRepoAndLocalProfiles(repoRes.profile, localProfile)
  const effective = resolveEffectiveHarness({ globalPolicy: basePolicy, profile })
  if (!profile || effective.appliedKeys.length === 0) {
    return {
      matched: false,
      domain: resolvedDomain,
      profile,
      effective,
      effectivePolicy: basePolicy,
      addendumAudit: repoRes.addendumAudit || null
    }
  }

  const effectivePolicy = {
    ...basePolicy,
    decisionHarness: {
      ...(basePolicy.decisionHarness || {}),
      ...(effective.decisionHarness || {})
    },
    roleBindings: {
      ...(basePolicy.roleBindings || {}),
      ...(effective.roleBindings || {})
    },
    ...(effective.budgetUtility ? { budgetUtility: effective.budgetUtility } : {}),
    ...(effective.memoryGate ? { memoryGate: effective.memoryGate } : {}),
    ...(effective.verification ? { verification: effective.verification } : {}),
    ...(effective.systemPromptAddendum ? { domainAddendum: effective.systemPromptAddendum } : {}),
    domainHarnessDomain: resolvedDomain,
    domainHarnessVersion: Number(profile.version || 1)
  }

  return {
    matched: true,
    domain: resolvedDomain,
    profile,
    effective,
    effectivePolicy,
    addendumAudit: repoRes.addendumAudit || null
  }
}

/**
 * HCP-inspired `--dry-run` resolution inspector: shows exact 3-tier merge (`global -> repo -> local`),
 * provenance of each field, and any stripped unsafe keys from `.conductor/harness.json`.
 */
export function dryRunHarnessResolution({
  domain = '',
  worktreeName = '',
  worktreePath = '',
  globalPolicy = {},
  profilesDir = DEFAULT_HARNESS_PROFILES_DIR,
  trustStorePath = DEFAULT_TRUSTED_REPO_HARNESSES_PATH,
  trustAllForTest = false
} = {}) {
  const resolvedDomain = domain
    ? (() => {
        try {
          return normalizeDomainKey(domain)
        } catch {
          return ''
        }
      })()
    : deriveProjectDomainKey({ worktreeName, worktreePath })

  const repoRes = loadRepoDeclarativeHarness(worktreePath, { trustStorePath, trustAllForTest })
  const localProfile = resolvedDomain ? loadHarnessProfile({ domain: resolvedDomain, profilesDir }) : null
  const merged = mergeRepoAndLocalProfiles(repoRes.profile, localProfile)
  const effective = resolveEffectiveHarness({ globalPolicy, profile: merged })

  const provenance = {}
  const trackField = (field) => {
    if (localProfile && localProfile[field] !== undefined) provenance[field] = 'local'
    else if (repoRes.profile && repoRes.profile[field] !== undefined) provenance[field] = 'repo'
    else if (globalPolicy && globalPolicy[field] !== undefined) provenance[field] = 'global'
    else provenance[field] = 'default'
  }
  for (const field of ['budgetUtility', 'memoryGate', 'verification', 'guardOverrides', 'roleOverrides', 'pinnedSkills', 'systemPromptAddendum']) {
    trackField(field)
  }

  return {
    ok: true,
    domain: resolvedDomain || null,
    repoHarness: {
      found: repoRes.found,
      filePath: repoRes.filePath,
      rejectedKeys: repoRes.rejectedKeys,
      addendumAudit: repoRes.addendumAudit || null,
      error: repoRes.error
    },
    localProfileFound: Boolean(localProfile),
    provenance,
    effective
  }
}
