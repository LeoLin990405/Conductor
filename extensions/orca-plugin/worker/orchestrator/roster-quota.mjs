import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULT_FAST_LANE_RESERVE,
  sanitizeFastLaneReserve
} from './lane-scheduler.mjs'
import {
  DEFAULT_CONFIDENCE_THRESHOLD,
  DEFAULT_DECISION_BACKEND,
  DEFAULT_DECISION_HARNESS_CONFIG,
  DEFAULT_DECISION_MODEL,
  clampCalibrationTemperature,
  sanitizeConfidenceThreshold,
  sanitizeDecisionBackend,
  sanitizeDecisionEndpoint,
  sanitizeDecisionHarnessConfig,
  sanitizeDecisionModel
} from '../decision/index.mjs'

export const ORCA_BIN = '/opt/homebrew/bin/orca'
export const CODEXBAR_SNAPSHOT_PATH = path.join(os.homedir(), '.conductor', 'usage', 'codexbar-snapshot.json')
export const MISSIONS_STORE_PATH = path.join(os.homedir(), '.conductor', 'orca-missions.json')
export const ROUTING_POLICY_PATH = path.join(os.homedir(), '.conductor', 'routing-policy.json')

export const ORCA_DEFAULT_PATH = Array.from(
  new Set(
    [
      path.join(os.homedir(), '.local', 'bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      ...(process.env.PATH ? process.env.PATH.split(':') : []),
      '/usr/bin',
      '/bin'
    ].filter(Boolean)
  )
).join(':')

export const DEFAULT_ROLE_BINDINGS = Object.freeze({
  architect: 'auto',
  implement: 'auto',
  review: 'auto',
  research: 'auto',
  debug: 'auto'
})

export function sanitizeRoleBindings(raw) {
  const out = { ...DEFAULT_ROLE_BINDINGS }
  if (!raw || typeof raw !== 'object') return out
  for (const role of Object.keys(DEFAULT_ROLE_BINDINGS)) {
    const v = typeof raw[role] === 'string' ? raw[role].trim() : ''
    if (!v || v === 'auto') {
      out[role] = 'auto'
    } else if (/^[a-zA-Z0-9._-]{1,48}$/.test(v)) {
      out[role] = v
    }
  }
  return out
}

export const DEFAULT_ROLE_PROFILES = Object.freeze({
  architect: { mode: 'auto', effort: 'auto', tier: 'auto', model: '', context: 'auto' },
  implement: { mode: 'auto', effort: 'auto', tier: 'auto', model: '', context: 'auto' },
  review: { mode: 'auto', effort: 'auto', tier: 'auto', model: '', context: 'auto' },
  research: { mode: 'auto', effort: 'auto', tier: 'auto', model: '', context: 'auto' },
  debug: { mode: 'auto', effort: 'auto', tier: 'auto', model: '', context: 'auto' }
})

export function sanitizeRoleProfiles(raw) {
  const out = {}
  const validModes = new Set(['auto', 'plan', 'build'])
  const validEfforts = new Set(['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
  const validTiers = new Set(['auto', 'fast', 'balanced', 'deep'])
  const validContexts = new Set(['auto', 'compact', 'standard', 'large', 'max_1m'])
  const modelRe = /^[a-zA-Z0-9._:/[\]=",-]{1,160}$/
  for (const role of Object.keys(DEFAULT_ROLE_PROFILES)) {
    const src = raw && typeof raw === 'object' && raw[role] && typeof raw[role] === 'object' ? raw[role] : {}
    const m = String(src.mode || 'auto').trim().toLowerCase()
    const e = String(src.effort || 'auto').trim().toLowerCase()
    const t = String(src.tier || 'auto').trim().toLowerCase()
    const c = String(src.context || 'auto').trim().toLowerCase()
    const mdl = typeof src.model === 'string' && modelRe.test(src.model.trim()) ? src.model.trim() : ''
    out[role] = {
      mode: validModes.has(m) ? m : 'auto',
      effort: validEfforts.has(e) ? e : 'auto',
      tier: validTiers.has(t) ? t : 'auto',
      model: mdl,
      context: validContexts.has(c) ? c : 'auto'
    }
  }
  return out
}

const VALID_CONFIRM_MODES = new Set(['off', 'smart', 'writes', 'always'])
const VALID_LEARNING_MODES = new Set(['shadow', 'prefill', 'auto_trusted'])
export const VALID_PONYTAIL_LEVELS = Object.freeze(['lite', 'full', 'ultra'])
export const VALID_CHUNK_BUDGET_MODES = Object.freeze(['advisory', 'enforce'])
const PONYTAIL_LEVEL_SET = new Set(VALID_PONYTAIL_LEVELS)
const CHUNK_BUDGET_MODE_SET = new Set(VALID_CHUNK_BUDGET_MODES)

export function sanitizeConfirmBeforeDispatch(raw, fallback = 'writes') {
  const s = String(raw || '').trim().toLowerCase()
  return VALID_CONFIRM_MODES.has(s) ? s : fallback
}

export function sanitizeLearningMode(raw, fallback = 'prefill') {
  const s = String(raw || '').trim().toLowerCase()
  return VALID_LEARNING_MODES.has(s) ? s : fallback
}

export function sanitizePolicyPonytailLevel(raw, fallback = 'full') {
  const s = String(raw || '').trim().toLowerCase()
  return PONYTAIL_LEVEL_SET.has(s) ? s : fallback
}

export function sanitizeChunkBudgetMode(raw, fallback = 'advisory') {
  const s = String(raw || '').trim().toLowerCase()
  return CHUNK_BUDGET_MODE_SET.has(s) ? s : fallback
}

/**
 * Consecutive healthy auto-wakeup breaker threshold:
 * `0` means unlimited healthy auto-wakeups (failure safety cap still applies);
 * positive integers clamp to [1, 50] (UI presets: 5, 10, 20, 0).
 */
export function sanitizeMaxConsecutiveAutoWakeups(raw, fallback = 5) {
  if (raw === undefined || raw === null || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  const rounded = Math.round(n)
  if (rounded <= 0) return 0
  return Math.max(1, Math.min(50, rounded))
}

export const VENDOR_ALIAS_MAP = Object.freeze({
  grok: 'xai',
  xai: 'xai',
  cursor: 'cursor',
  claude: 'anthropic',
  anthropic: 'anthropic',
  codex: 'openai',
  openai: 'openai',
  glm: 'zhipu',
  'glm-53': 'zhipu',
  zcode: 'zhipu',
  zhipu: 'zhipu',
  zai: 'zhipu',
  step: 'stepfun',
  'step-5': 'stepfun',
  stepfun: 'stepfun',
  pi: 'stepfun',
  doubao: 'bytedance',
  'doubao-21': 'bytedance',
  omp: 'bytedance',
  bytedance: 'bytedance',
  kimi: 'moonshot',
  'kimi-k31': 'moonshot',
  moonshot: 'moonshot',
  minimax: 'minimax',
  'minimax-m3': 'minimax',
  'minimax-code': 'minimax',
  dsh: 'deepseek',
  deepseek: 'deepseek',
  qwen: 'alibaba',
  'qwen-code': 'alibaba',
  alibaba: 'alibaba',
  'alibaba-token-plan': 'alibaba',
  mimo: 'xiaomi',
  'mimo-code': 'xiaomi',
  xiaomi: 'xiaomi',
  antigravity: 'google',
  agy: 'google',
  gemini: 'google',
  google: 'google',
  manus: 'manus',
  'manus-research': 'manus',
  local: 'local',
  'local-qwen': 'local'
})

export function normalizeVendorToken(raw) {
  const s = String(raw || '').trim().toLowerCase()
  if (!s) return ''
  return VENDOR_ALIAS_MAP[s] || s
}

export function sanitizeDisabledVendors(raw) {
  const tokens = []
  if (typeof raw === 'string') {
    tokens.push(...raw.split(/[,;\s]+/))
  } else if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') {
        tokens.push(...item.split(/[,;\s]+/))
      }
    }
  }
  const seen = new Set()
  const out = []
  for (const tok of tokens) {
    const clean = String(tok || '').trim().toLowerCase()
    if (!clean || !/^[a-z0-9._-]{1,48}$/.test(clean) || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= 32) break
  }
  return out
}

export function buildExcludedVendorSet(list = []) {
  const set = new Set()
  const items = typeof list === 'string' ? [list] : Array.isArray(list) ? list : []
  for (const item of items) {
    if (!item) continue
    for (const part of String(item).split(/[,;\s]+/)) {
      const clean = part.trim().toLowerCase()
      if (!clean) continue
      set.add(clean)
      const mapped = VENDOR_ALIAS_MAP[clean]
      if (mapped) set.add(mapped)
    }
  }
  return set
}

export function isAgentInVendorSet(agent, vendorSet) {
  if (!agent || !vendorSet || vendorSet.size === 0) return false
  const candidates = [agent.vendor, agent.id, agent.orcaAgent, agent.quotaKey]
  for (const raw of candidates) {
    const c = String(raw || '').trim().toLowerCase()
    if (!c) continue
    if (vendorSet.has(c)) return true
    const mapped = VENDOR_ALIAS_MAP[c]
    if (mapped && vendorSet.has(mapped)) return true
  }
  return false
}

export const POLICY_SCHEMA_VERSION = 2

export const DEFAULT_ROUTING_POLICY_COMMENT =
  'Conductor deterministic orchestrator policy: controls quota hard-stop gate, optional G11 fail-closed on unknown quota, cross-vendor review enforcement, and per-role model preference order.'

const SAVED_ROUTING_POLICY_COMMENT =
  'Conductor deterministic orchestrator policy: controls quota hard-stop gate, optional G11 fail-closed on unknown quota, cross-vendor review enforcement, explicit role bindings, and per-role model preference order.'

function writeRoutingPolicyAtomic(policyPath, policyObj, comment = SAVED_ROUTING_POLICY_COMMENT) {
  fs.mkdirSync(path.dirname(policyPath), { recursive: true })
  const tmp = `${policyPath}.${process.pid}.${Date.now().toString(36)}.tmp`
  fs.writeFileSync(
    tmp,
    JSON.stringify(
      {
        $comment: comment || SAVED_ROUTING_POLICY_COMMENT,
        ...policyObj
      },
      null,
      2
    ) + '\n',
    { encoding: 'utf8', mode: 0o600 }
  )
  try {
    fs.chmodSync(tmp, 0o600)
  } catch {
    // ignore
  }
  fs.renameSync(tmp, policyPath)
}

const CALIBRATION_KEY_RE = /^[a-zA-Z0-9._:/-]{1,160}$/

export function sanitizeCalibrationTemperatures(raw) {
  const out = Object.create(null)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  let count = 0
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || '').trim()
    if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') continue
    if (!CALIBRATION_KEY_RE.test(key)) continue
    const num = Number(v)
    if (!Number.isFinite(num)) continue
    out[key] = clampCalibrationTemperature(num)
    count += 1
    if (count >= 64) break
  }
  return { ...out }
}

const VALID_MEMORY_AUTO_COMMIT_MODES = new Set(['peer_reviewed', 'manual'])

function sanitizeMemoryAutoCommitMode(raw, fallback = 'peer_reviewed') {
  const s = String(raw || '').trim().toLowerCase()
  return VALID_MEMORY_AUTO_COMMIT_MODES.has(s) ? s : fallback
}

export const DEFAULT_ROUTING_POLICY = {
  policySchemaVersion: POLICY_SCHEMA_VERSION,
  autoPaused: false,
  autonomousDelivery: true,
  memoryAutoCommitMode: 'peer_reviewed',
  maxConcurrentWorkers: 4,
  fastLaneReserve: DEFAULT_FAST_LANE_RESERVE,
  maxAutoFailoverRetries: 1,
  maxConsecutiveAutoWakeups: 12,
  autoFixOnReviewReject: true,
  maxAutoRemediateRounds: 3,
  isolateParallelWorktrees: true,
  quotaHardStopPct: 95,
  failClosedOnUnknownQuota: false,
  enforceCrossVendorReview: true,
  confirmBeforeDispatch: 'off',
  confirmBeforeDispatchExplicit: false,
  learningMode: 'prefill',
  ponytailLevel: 'full',
  tddStrictForCode: true,
  chunkBudgetMode: 'advisory',
  decisionBackend: DEFAULT_DECISION_BACKEND,
  decisionEndpoint: '',
  decisionModel: DEFAULT_DECISION_MODEL,
  decisionConfidenceThreshold: DEFAULT_CONFIDENCE_THRESHOLD,
  decisionHarness: { ...DEFAULT_DECISION_HARNESS_CONFIG },
  calibrationTemperatures: {},
  disabledVendors: [],
  freeTierVendors: [],
  roleBindings: { ...DEFAULT_ROLE_BINDINGS },
  roleProfiles: sanitizeRoleProfiles(DEFAULT_ROLE_PROFILES),
  rolePreferences: {
    implement: ['codex', 'claude', 'step-5', 'dsh', 'doubao-21', 'glm-53'],
    review: ['claude', 'step-5', 'codex', 'dsh', 'kimi-k31', 'glm-53'],
    research: ['claude', 'step-5', 'grok', 'doubao-21', 'dsh', 'kimi-k31', 'manus-research'],
    architect: ['claude', 'step-5', 'codex', 'dsh'],
    debug: ['codex', 'dsh', 'claude', 'step-5']
  }
}

export function loadRoutingPolicy(policyPath = ROUTING_POLICY_PATH, { autoMigratePersist = true } = {}) {
  try {
    if (fs.existsSync(policyPath)) {
      const raw = JSON.parse(fs.readFileSync(policyPath, 'utf8'))
      const parsedVersion = Number(raw?.policySchemaVersion)
      const rawSchemaVersion = Number.isFinite(parsedVersion) && parsedVersion >= 1 ? parsedVersion : 1
      const rawConfirm = sanitizeConfirmBeforeDispatch(raw?.confirmBeforeDispatch, DEFAULT_ROUTING_POLICY.confirmBeforeDispatch)
      const shouldMigrateLegacySmart =
        rawSchemaVersion < POLICY_SCHEMA_VERSION &&
        raw?.$comment === DEFAULT_ROUTING_POLICY_COMMENT &&
        raw?.updatedAt === undefined &&
        raw?.confirmBeforeDispatchExplicit !== true &&
        rawConfirm === 'smart'

      const loaded = {
        policySchemaVersion: shouldMigrateLegacySmart ? POLICY_SCHEMA_VERSION : rawSchemaVersion,
        autoPaused: Boolean(raw?.autoPaused),
        autonomousDelivery: raw?.autonomousDelivery !== false,
        memoryAutoCommitMode: sanitizeMemoryAutoCommitMode(
          raw?.memoryAutoCommitMode,
          DEFAULT_ROUTING_POLICY.memoryAutoCommitMode
        ),
        maxConcurrentWorkers: Math.max(1, Math.min(8, Number(raw?.maxConcurrentWorkers) || DEFAULT_ROUTING_POLICY.maxConcurrentWorkers)),
        fastLaneReserve: sanitizeFastLaneReserve(raw?.fastLaneReserve, DEFAULT_ROUTING_POLICY.fastLaneReserve),
        maxAutoFailoverRetries: Math.max(
          0,
          Math.min(3, raw?.maxAutoFailoverRetries !== undefined ? Number(raw.maxAutoFailoverRetries) : DEFAULT_ROUTING_POLICY.maxAutoFailoverRetries)
        ),
        maxConsecutiveAutoWakeups: sanitizeMaxConsecutiveAutoWakeups(
          raw?.maxConsecutiveAutoWakeups,
          DEFAULT_ROUTING_POLICY.maxConsecutiveAutoWakeups
        ),
        autoFixOnReviewReject:
          raw?.autoFixOnReviewReject !== undefined
            ? Boolean(raw.autoFixOnReviewReject)
            : DEFAULT_ROUTING_POLICY.autoFixOnReviewReject,
        maxAutoRemediateRounds: Math.max(
          0,
          Math.min(5, raw?.maxAutoRemediateRounds !== undefined ? Number(raw.maxAutoRemediateRounds) : DEFAULT_ROUTING_POLICY.maxAutoRemediateRounds)
        ),
        isolateParallelWorktrees: raw?.isolateParallelWorktrees !== false,
        quotaHardStopPct: Math.max(50, Math.min(100, Number(raw?.quotaHardStopPct) || DEFAULT_ROUTING_POLICY.quotaHardStopPct)),
        failClosedOnUnknownQuota: Boolean(raw?.failClosedOnUnknownQuota),
        enforceCrossVendorReview: raw?.enforceCrossVendorReview !== false,
        confirmBeforeDispatch: shouldMigrateLegacySmart ? 'off' : rawConfirm,
        confirmBeforeDispatchExplicit: shouldMigrateLegacySmart ? false : Boolean(raw?.confirmBeforeDispatchExplicit),
        learningMode: sanitizeLearningMode(raw?.learningMode, DEFAULT_ROUTING_POLICY.learningMode),
        ponytailLevel: sanitizePolicyPonytailLevel(raw?.ponytailLevel, DEFAULT_ROUTING_POLICY.ponytailLevel),
        tddStrictForCode:
          typeof raw?.tddStrictForCode === 'boolean'
            ? raw.tddStrictForCode
            : DEFAULT_ROUTING_POLICY.tddStrictForCode,
        chunkBudgetMode: sanitizeChunkBudgetMode(raw?.chunkBudgetMode, DEFAULT_ROUTING_POLICY.chunkBudgetMode),
        decisionBackend: sanitizeDecisionBackend(raw?.decisionBackend, DEFAULT_ROUTING_POLICY.decisionBackend),
        decisionEndpoint: sanitizeDecisionEndpoint(raw?.decisionEndpoint),
        decisionModel: sanitizeDecisionModel(raw?.decisionModel, DEFAULT_ROUTING_POLICY.decisionModel),
        decisionConfidenceThreshold: sanitizeConfidenceThreshold(
          raw?.decisionConfidenceThreshold,
          DEFAULT_ROUTING_POLICY.decisionConfidenceThreshold
        ),
        decisionHarness: sanitizeDecisionHarnessConfig(raw?.decisionHarness, DEFAULT_DECISION_HARNESS_CONFIG),
        calibrationTemperatures: sanitizeCalibrationTemperatures(raw?.calibrationTemperatures),
        disabledVendors: sanitizeDisabledVendors(raw?.disabledVendors),
        freeTierVendors: sanitizeDisabledVendors(raw?.freeTierVendors),
        roleBindings: sanitizeRoleBindings(raw?.roleBindings),
        roleProfiles: sanitizeRoleProfiles(raw?.roleProfiles),
        rolePreferences: {
          ...DEFAULT_ROUTING_POLICY.rolePreferences,
          ...(raw?.rolePreferences && typeof raw.rolePreferences === 'object' ? raw.rolePreferences : {})
        }
      }

      if (shouldMigrateLegacySmart && autoMigratePersist !== false) {
        try {
          writeRoutingPolicyAtomic(policyPath, loaded, raw.$comment)
        } catch {
          // fail-open on read-only path
        }
      }

      return loaded
    }
  } catch {
    // fallback to defaults
  }
  return {
    ...DEFAULT_ROUTING_POLICY,
    decisionHarness: { ...DEFAULT_DECISION_HARNESS_CONFIG },
    calibrationTemperatures: {},
    disabledVendors: [],
    roleBindings: { ...DEFAULT_ROLE_BINDINGS },
    roleProfiles: sanitizeRoleProfiles(DEFAULT_ROLE_PROFILES),
    rolePreferences: { ...DEFAULT_ROUTING_POLICY.rolePreferences }
  }
}

export function ensureRoutingPolicyFile(policyPath = ROUTING_POLICY_PATH) {
  if (fs.existsSync(policyPath)) return { created: false, path: policyPath }
  writeRoutingPolicyAtomic(policyPath, DEFAULT_ROUTING_POLICY, DEFAULT_ROUTING_POLICY_COMMENT)
  return { created: true, path: policyPath }
}

export function saveRoutingPolicy(patch, policyPath = ROUTING_POLICY_PATH) {
  const current = loadRoutingPolicy(policyPath)
  const explicitConfirmMode =
    patch?.confirmBeforeDispatch !== undefined &&
    VALID_CONFIRM_MODES.has(String(patch.confirmBeforeDispatch || '').trim().toLowerCase())
  const next = {
    policySchemaVersion: POLICY_SCHEMA_VERSION,
    autoPaused: patch?.autoPaused !== undefined ? Boolean(patch.autoPaused) : current.autoPaused,
    autonomousDelivery:
      patch?.autonomousDelivery !== undefined ? Boolean(patch.autonomousDelivery) : current.autonomousDelivery,
    memoryAutoCommitMode:
      patch?.memoryAutoCommitMode !== undefined
        ? sanitizeMemoryAutoCommitMode(patch.memoryAutoCommitMode, current.memoryAutoCommitMode)
        : current.memoryAutoCommitMode,
    maxConcurrentWorkers:
      patch?.maxConcurrentWorkers !== undefined
        ? Math.max(1, Math.min(8, Number(patch.maxConcurrentWorkers) || current.maxConcurrentWorkers))
        : current.maxConcurrentWorkers,
    fastLaneReserve:
      patch?.fastLaneReserve !== undefined
        ? sanitizeFastLaneReserve(patch.fastLaneReserve, current.fastLaneReserve)
        : current.fastLaneReserve,
    maxAutoFailoverRetries:
      patch?.maxAutoFailoverRetries !== undefined
        ? Math.max(0, Math.min(3, Number(patch.maxAutoFailoverRetries)))
        : current.maxAutoFailoverRetries,
    maxConsecutiveAutoWakeups:
      patch?.maxConsecutiveAutoWakeups !== undefined
        ? sanitizeMaxConsecutiveAutoWakeups(patch.maxConsecutiveAutoWakeups, current.maxConsecutiveAutoWakeups)
        : current.maxConsecutiveAutoWakeups,
    autoFixOnReviewReject:
      patch?.autoFixOnReviewReject !== undefined
        ? Boolean(patch.autoFixOnReviewReject)
        : current.autoFixOnReviewReject,
    maxAutoRemediateRounds:
      patch?.maxAutoRemediateRounds !== undefined
        ? Math.max(0, Math.min(5, Number(patch.maxAutoRemediateRounds)))
        : current.maxAutoRemediateRounds,
    isolateParallelWorktrees:
      patch?.isolateParallelWorktrees !== undefined
        ? Boolean(patch.isolateParallelWorktrees)
        : current.isolateParallelWorktrees,
    quotaHardStopPct:
      patch?.quotaHardStopPct !== undefined
        ? Math.max(50, Math.min(100, Number(patch.quotaHardStopPct) || current.quotaHardStopPct))
        : current.quotaHardStopPct,
    failClosedOnUnknownQuota:
      patch?.failClosedOnUnknownQuota !== undefined
        ? Boolean(patch.failClosedOnUnknownQuota)
        : current.failClosedOnUnknownQuota,
    enforceCrossVendorReview:
      patch?.enforceCrossVendorReview !== undefined
        ? Boolean(patch.enforceCrossVendorReview)
        : current.enforceCrossVendorReview,
    confirmBeforeDispatch:
      patch?.confirmBeforeDispatch !== undefined
        ? sanitizeConfirmBeforeDispatch(patch.confirmBeforeDispatch, current.confirmBeforeDispatch)
        : current.confirmBeforeDispatch,
    confirmBeforeDispatchExplicit: explicitConfirmMode ? true : Boolean(current.confirmBeforeDispatchExplicit),
    learningMode:
      patch?.learningMode !== undefined
        ? sanitizeLearningMode(patch.learningMode, current.learningMode)
        : current.learningMode,
    ponytailLevel:
      patch?.ponytailLevel !== undefined
        ? sanitizePolicyPonytailLevel(patch.ponytailLevel, current.ponytailLevel)
        : current.ponytailLevel,
    tddStrictForCode:
      typeof patch?.tddStrictForCode === 'boolean'
        ? patch.tddStrictForCode
        : current.tddStrictForCode,
    chunkBudgetMode:
      patch?.chunkBudgetMode !== undefined
        ? sanitizeChunkBudgetMode(patch.chunkBudgetMode, current.chunkBudgetMode)
        : current.chunkBudgetMode,
    decisionBackend:
      patch?.decisionBackend !== undefined
        ? sanitizeDecisionBackend(patch.decisionBackend, current.decisionBackend)
        : current.decisionBackend,
    decisionEndpoint:
      patch?.decisionEndpoint !== undefined
        ? sanitizeDecisionEndpoint(patch.decisionEndpoint)
        : current.decisionEndpoint,
    decisionModel:
      patch?.decisionModel !== undefined
        ? sanitizeDecisionModel(patch.decisionModel, current.decisionModel)
        : current.decisionModel,
    decisionConfidenceThreshold:
      patch?.decisionConfidenceThreshold !== undefined
        ? sanitizeConfidenceThreshold(patch.decisionConfidenceThreshold, current.decisionConfidenceThreshold)
        : current.decisionConfidenceThreshold,
    decisionHarness:
      patch?.decisionHarness && typeof patch.decisionHarness === 'object'
        ? sanitizeDecisionHarnessConfig(
            { ...(current.decisionHarness || DEFAULT_DECISION_HARNESS_CONFIG), ...patch.decisionHarness },
            current.decisionHarness || DEFAULT_DECISION_HARNESS_CONFIG
          )
        : sanitizeDecisionHarnessConfig(current.decisionHarness, DEFAULT_DECISION_HARNESS_CONFIG),
    calibrationTemperatures:
      patch?.calibrationTemperatures !== undefined
        ? sanitizeCalibrationTemperatures(patch.calibrationTemperatures)
        : sanitizeCalibrationTemperatures(current.calibrationTemperatures),
    disabledVendors:
      patch?.disabledVendors !== undefined
        ? sanitizeDisabledVendors(patch.disabledVendors)
        : sanitizeDisabledVendors(current.disabledVendors),
    freeTierVendors:
      patch?.freeTierVendors !== undefined
        ? sanitizeDisabledVendors(patch.freeTierVendors)
        : sanitizeDisabledVendors(current.freeTierVendors),
    roleBindings:
      patch?.roleBindings && typeof patch.roleBindings === 'object'
        ? sanitizeRoleBindings({ ...current.roleBindings, ...patch.roleBindings })
        : sanitizeRoleBindings(current.roleBindings),
    roleProfiles:
      patch?.roleProfiles && typeof patch.roleProfiles === 'object'
        ? sanitizeRoleProfiles({
            ...current.roleProfiles,
            ...Object.fromEntries(
              Object.entries(patch.roleProfiles).map(([r, v]) => [r, { ...(current.roleProfiles?.[r] || {}), ...(v || {}) }])
            )
          })
        : sanitizeRoleProfiles(current.roleProfiles),
    rolePreferences:
      patch?.rolePreferences && typeof patch.rolePreferences === 'object'
        ? { ...current.rolePreferences, ...patch.rolePreferences }
        : current.rolePreferences
  }
  writeRoutingPolicyAtomic(policyPath, next, SAVED_ROUTING_POLICY_COMMENT)
  return next
}

/**
 * Unified first-class agent roster across native Orca ACP agents and OpenCode-bridged models.
 * Users pick by human name/capability; Conductor translates to exact `orca agent launch` arguments.
 */
export const SUPER_AGENT_ROSTER = [
  {
    id: 'codex',
    label: 'Codex',
    vendor: 'openai',
    kind: 'native',
    orcaAgent: 'codex',
    model: null,
    surface: 'chat',
    quotaKey: 'codex',
    roles: ['implement', 'debug', 'review', 'orchestrate'],
    tag: '原生编码主力'
  },
  {
    id: 'cursor',
    label: 'Cursor',
    vendor: 'cursor',
    kind: 'native',
    orcaAgent: 'cursor',
    model: null,
    surface: 'chat',
    quotaKey: 'cursor',
    roles: ['implement', 'debug', 'review'],
    tag: '原生 Cursor 代理'
  },
  {
    id: 'claude',
    label: 'Claude',
    vendor: 'anthropic',
    kind: 'native',
    orcaAgent: 'claude',
    model: null,
    surface: 'chat',
    quotaKey: 'claude',
    roles: ['architect', 'implement', 'review', 'orchestrate'],
    tag: '架构与精审'
  },
  {
    id: 'step-5',
    label: '阶跃 Step-5 (Pi)',
    vendor: 'stepfun',
    kind: 'native',
    orcaAgent: 'pi',
    model: 'stepfun/step-5',
    fallbackOpenCodeModel: 'stepfun/step-5',
    surface: 'chat',
    quotaKey: 'stepfun',
    roles: ['architect', 'implement', 'review', 'research'],
    tag: 'Pi 专属 · 1M 长上下文'
  },
  {
    id: 'glm-53',
    label: '智谱 GLM (ZCode)',
    vendor: 'zhipu',
    kind: 'native',
    orcaAgent: 'zcode',
    model: null,
    fallbackOpenCodeModel: 'zhipuai-coding-plan/glm-5.4',
    fallbackModels: ['zhipuai-coding-plan/glm-5.3', 'agent-plan/glm-5.3'],
    surface: null,
    quotaKey: 'zai',
    roles: ['implement', 'review', 'research'],
    tag: 'ZCode 原生 · 高性价比'
  },
  {
    id: 'doubao-21',
    label: '豆包 2.2 · Evolving (OMP)',
    vendor: 'bytedance',
    kind: 'native',
    orcaAgent: 'omp',
    model: 'doubao/doubao-seed-evolving',
    fallbackOpenCodeModel: 'agent-plan/doubao-seed-evolving',
    fallbackModels: ['doubao-seed-2-2-turbo', 'doubao-seed-2.2-turbo', 'doubao-seed-2.1-pro'],
    surface: 'chat',
    quotaKey: 'doubao',
    roles: ['implement', 'research', 'review'],
    tag: 'OMP 专属 · 火山方舟 2.2 / Evolving'
  },
  {
    id: 'dsh',
    label: 'DeepSeek',
    vendor: 'deepseek',
    kind: 'native',
    orcaAgent: 'dsh',
    model: null,
    surface: 'chat',
    quotaKey: 'deepseek',
    roles: ['implement', 'debug', 'review'],
    tag: '原生深度推理'
  },
  {
    id: 'kimi-k31',
    label: 'Kimi Code (原生)',
    vendor: 'moonshot',
    kind: 'native',
    orcaAgent: 'kimi',
    model: null,
    surface: 'terminal',
    quotaKey: 'kimi',
    roles: ['research', 'review', 'implement'],
    tag: 'Kimi Code 原生'
  },
  {
    id: 'minimax-m3',
    label: 'MiniMax (原生)',
    vendor: 'minimax',
    kind: 'native',
    orcaAgent: 'minimax-code',
    model: null,
    fallbackOpenCodeModel: 'minimax/MiniMax-M4',
    fallbackModels: ['minimax/MiniMax-M3'],
    surface: null,
    quotaKey: 'minimax',
    roles: ['implement', 'fast', 'review'],
    tag: 'MiniMax Code 原生'
  },
  {
    id: 'grok',
    label: 'Grok',
    vendor: 'xai',
    kind: 'native',
    orcaAgent: 'grok',
    model: null,
    surface: 'chat',
    quotaKey: 'grok',
    roles: ['research', 'review', 'fast'],
    tag: '原生高速推理'
  },
  {
    id: 'mimo-code',
    label: 'MiMo Code',
    vendor: 'xiaomi',
    kind: 'native',
    orcaAgent: 'mimo-code',
    model: null,
    surface: null,
    quotaKey: 'mimo',
    roles: ['implement', 'fast'],
    tag: '原生快速编码'
  },
  {
    id: 'qwen-code',
    label: 'Qwen Code',
    vendor: 'alibaba',
    kind: 'native',
    orcaAgent: 'qwen-code',
    model: null,
    surface: null,
    quotaKey: 'alibaba-token-plan',
    roles: ['implement', 'research'],
    tag: '原生千问编码'
  },
  {
    id: 'antigravity',
    label: 'Antigravity',
    vendor: 'google',
    kind: 'native',
    orcaAgent: 'antigravity',
    model: null,
    surface: 'chat',
    quotaKey: 'antigravity',
    roles: ['architect', 'implement', 'research'],
    tag: '原生全栈代理'
  },
  {
    id: 'manus-research',
    label: 'Manus 深度调研',
    vendor: 'manus',
    kind: 'direct-bridge',
    cloudOnly: true,
    orcaAgent: null,
    bridgeUrl: 'http://127.0.0.1:8093/manus/v1/chat/completions',
    bridgeModel: 'manus-research',
    model: 'manus-research',
    surface: 'bridge',
    quotaKey: 'manus',
    roles: ['research'],
    tag: '云端 Agent 直连（免套壳）'
  },
  {
    id: 'local-qwen',
    label: '本地 Qwen4-35B',
    vendor: 'local',
    kind: 'opencode',
    orcaAgent: 'opencode',
    model: 'local-qwen/qwen4-35b',
    surface: 'chat',
    quotaKey: null,
    roles: ['fast', 'research'],
    tag: '本机免额度'
  }
]

export const ROSTER_BY_ID = new Map(SUPER_AGENT_ROSTER.map((a) => [a.id, a]))

const AGENT_ALIAS_PATTERNS = [
  { id: 'local-qwen', re: /本地\s*qwen|\blocal[-\s]?qwen\b/i },
  { id: 'manus-research', re: /\bmanus\b/i },
  { id: 'codex', re: /\bcodex\b/i },
  { id: 'cursor', re: /\bcursor\b/i },
  { id: 'claude', re: /\bclaude\b/i },
  { id: 'step-5', re: /\bstep(?:[-\s]?5)?\b|\bstepfun\b|阶跃/i },
  { id: 'glm-53', re: /\bglm(?:[-\s]?5(?:\.\d)?)?\b|\bzcode\b|智谱/i },
  { id: 'doubao-21', re: /\bdoubao\b|豆包/i },
  { id: 'dsh', re: /\bdeepseek\b|\bdsh\b/i },
  { id: 'kimi-k31', re: /\bkimi\b|月之暗面/i },
  { id: 'minimax-m3', re: /\bminimax\b|海螺/i },
  { id: 'grok', re: /\bgrok\b/i },
  { id: 'mimo-code', re: /\bmimo\b|小米/i },
  { id: 'qwen-code', re: /\bqwen(?:[-\s]?code)?\b|千问/i },
  { id: 'antigravity', re: /\bantigravity\b|\bagy\b/i },
  { id: 'gemini', re: /\bgemini\b/i }
]

const ROLE_PATTERNS = [
  { role: 'review', re: /复核|审查|评审|验收|\breview\b|\baudit\b|\bverify\b/i },
  { role: 'architect', re: /架构|设计方案|方案设计|拆解|规划|\barchitect\b|\bdesign\b|\bplan\b/i },
  { role: 'research', re: /调研|研究|竞品|边界|资料|检索|\bresearch\b|\binvestigate\b|\bsurvey\b/i },
  { role: 'debug', re: /排障|排查|根因|定位报错|修\s*bug|\bdebug\b|\btroubleshoot\b|\broot\s*cause\b/i },
  { role: 'implement', re: /实现|写代码|编写|开发|改造|重构|主写|写个|修复|\bimplement\b|\bbuild\b|\bcode\b|\bwrite\b/i }
]

/**
 * Parse natural-language per-role model assignments from a user prompt.
 * Example: "让 Step-5 设计方案、Codex 写代码、Kimi 跨厂复核" -> { architect: 'step-5', implement: 'codex', review: 'kimi-k31' }
 */
export function parseExplicitRoleAssignments(goal, rosterItems = SUPER_AGENT_ROSTER) {
  const raw = String(goal || '').trim()
  if (!raw) return {}
  const validIds = new Set((rosterItems || SUPER_AGENT_ROSTER).map((a) => a.id))
  const clauses = raw
    .split(/[，,、；;。\n]+|(?:\s+and\s+|\s+then\s+|然后|最后|再由|并由|再用)/i)
    .map((c) => c.trim())
    .filter(Boolean)

  const assignments = {}
  const unmatchedAgents = []

  for (const clause of clauses) {
    const matchedAgent = AGENT_ALIAS_PATTERNS.find((p) => validIds.has(p.id) && p.re.test(clause))
    if (!matchedAgent) continue
    const matchedRole = ROLE_PATTERNS.find((r) => r.re.test(clause))
    if (matchedRole) {
      // Safety guardrail: manus-research is strictly read-only research
      if (matchedAgent.id === 'manus-research' && matchedRole.role !== 'research') continue
      if (!assignments[matchedRole.role]) {
        assignments[matchedRole.role] = matchedAgent.id
      }
    } else {
      unmatchedAgents.push(matchedAgent.id)
    }
  }

  // If the user named a single coding agent without a role verb (e.g. "用 Claude 改一下 README"), bind it to implement
  if (Object.keys(assignments).length === 0 && unmatchedAgents.length === 1 && unmatchedAgents[0] !== 'manus-research') {
    assignments.implement = unmatchedAgents[0]
  }
  return assignments
}

const QUOTA_PROVIDER_ALIASES = Object.freeze({
  alibabatokenplan: 'alibaba-token-plan',
  qwen: 'alibaba-token-plan',
  'qwen-code': 'alibaba-token-plan'
})

export function normalizeCodexBarWindowLabel(rawLabel, windowMinutes = null, role = 'primary') {
  const s = String(rawLabel || '').trim()
  const lower = s.toLowerCase()
  const mins = typeof windowMinutes === 'number' && Number.isFinite(windowMinutes) ? windowMinutes : null

  if (/gemini.*5[\s-]*h/i.test(s)) return 'Gemini 5h'
  if (/gemini.*week/i.test(s)) return 'Gemini 全周'
  if (/(?:claude|gpt|3p).*5[\s-]*h/i.test(s)) return 'Claude/GPT 5h'
  if (/(?:claude|gpt|3p).*week/i.test(s)) return 'Claude/GPT 全周'
  if (/fable/i.test(s)) return 'Fable'
  if (/^mcp$/i.test(s)) return mins && mins >= 40000 ? 'MCP 月度' : 'MCP'
  if (/daily\s*refresh/i.test(s)) return '每日刷新'
  if (/monthly\s*credit/i.test(s)) return '月度积分'
  if (/5[\s-]*h(?:our)?/i.test(s) || lower === 'session') return '5h'
  if (/7[\s-]*day|weekly/i.test(s)) return '全周'
  if (/monthly/i.test(s)) return '月度'
  if (/daily|24[\s-]*h/i.test(s)) return '24h'
  if (/third[\s-]*party/i.test(s)) return '第三方'

  // Generic labels like "Prompts", "Window", "Credits", "Credit" — enrich with duration when known
  if (mins !== null) {
    if (mins <= 360) return `${Math.round(mins / 60)}h`
    if (mins <= 1500) return '24h'
    if (mins >= 9000 && mins <= 11500) return '全周'
    if (mins >= 40000 && mins <= 46000) return lower.includes('credit') ? '月度积分' : '月度'
  }

  if (lower === 'credits' || lower === 'credit') return '积分额度'
  if (s) return s
  if (role === 'primary') return '主额度'
  if (role === 'secondary') return '次额度'
  if (role === 'tertiary') return '辅助'
  return '扩展'
}

function normalizeCodexBarUsedPct(w, nowMs = Date.now()) {
  if (!w || typeof w.used_percent !== 'number' || !Number.isFinite(w.used_percent)) return null
  if (w.resets_at_utc) {
    const resetMs = Date.parse(w.resets_at_utc)
    if (Number.isFinite(resetMs) && resetMs <= nowMs) return 0
  }
  return Math.min(100, Math.max(0, Math.round(w.used_percent)))
}

export function formatCodexBarWindows(provider, rawWindows = [], nowMs = Date.now()) {
  const list = Array.isArray(rawWindows) ? rawWindows : []
  if (list.length === 0) return []

  // Antigravity emits 4 granular extraRateWindows (Gemini 5h/weekly + Claude/GPT 5h/weekly)
  // that supersede its duplicate primary/secondary summary rows.
  let source = list
  if (provider === 'antigravity') {
    const granular = list.filter((w) => w?.role === 'extra' && w?.label)
    if (granular.length >= 2) source = granular
  }

  const normalized = []
  const seen = new Set()
  for (const w of source) {
    const usedPct = normalizeCodexBarUsedPct(w, nowMs)
    if (usedPct === null) continue
    const remainingPct = Math.max(0, 100 - usedPct)
    const windowMinutes =
      typeof w.window_minutes === 'number' && Number.isFinite(w.window_minutes) ? w.window_minutes : null
    const label = normalizeCodexBarWindowLabel(w.label, windowMinutes, w.role)
    const dedupKey = `${label}|${usedPct}|${w.resets_at_utc || ''}`
    if (seen.has(dedupKey)) continue
    seen.add(dedupKey)
    normalized.push({
      label,
      role: w.role || 'primary',
      windowMinutes,
      usedPct,
      remainingPct,
      resetsAt: w.resets_at_utc || null
    })
  }

  if (provider !== 'antigravity') {
    const rank = (w) => {
      if (w.label === '5h') return 10
      if (w.label === '24h' || w.label === '每日刷新') return 20
      if (w.label === '全周') return 30
      if (w.label === '月度' || w.label === '月度积分') return 40
      if (w.role === 'extra') return 60
      return 50
    }
    normalized.sort((a, b) => rank(a) - rank(b))
  }

  return normalized
}

const FREE_TIER_PLAN_RE = /\b(?:free|trial|hobby)\b|免费/i

export function isFreeTierPlanLabel(raw) {
  return Boolean(typeof raw === 'string' && raw.trim() && FREE_TIER_PLAN_RE.test(raw.trim()))
}

/**
 * Read CodexBar local usage snapshot (<1ms, zero secrets).
 * Supports percentage windows (with extra-window fallback for providers like Doubao that only
 * emit extraRateWindows), per-window CodexBar breakdown, AND currency balances (DeepSeek CNY).
 */
export function readQuotaMap(snapshotPath = CODEXBAR_SNAPSHOT_PATH, nowMs = Date.now()) {
  const map = new Map()
  try {
    if (!fs.existsSync(snapshotPath)) return { updatedAt: null, map }
    const raw = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'))
    for (const p of raw?.providers ?? []) {
      if (!p || typeof p.provider !== 'string') continue
      const key = QUOTA_PROVIDER_ALIASES[p.provider.toLowerCase()] || p.provider
      const windows = Array.isArray(p.windows) ? p.windows : []
      let maxPrimary = null
      let maxExtra = null
      for (const w of windows) {
        const effUsed = normalizeCodexBarUsedPct(w, nowMs)
        if (effUsed === null) continue
        if (w.role === 'extra') {
          if (maxExtra === null || effUsed > maxExtra) maxExtra = effUsed
        } else {
          if (maxPrimary === null || effUsed > maxPrimary) maxPrimary = effUsed
        }
      }
      const maxUsed = maxPrimary !== null ? maxPrimary : maxExtra
      const usedPct = maxUsed !== null ? Math.min(100, Math.max(0, Math.round(maxUsed))) : null
      const remainingPct = usedPct !== null ? Math.max(0, 100 - usedPct) : null
      const quotaWindows = formatCodexBarWindows(key, windows, nowMs)
      const balance =
        p.balance && typeof p.balance.amount === 'number' && Number.isFinite(p.balance.amount)
          ? {
              amount: Number(p.balance.amount),
              currency: typeof p.balance.currency === 'string' && p.balance.currency.trim()
                ? p.balance.currency.trim().toUpperCase()
                : 'CNY'
            }
          : null
      const rawPlanTier = p.plan_tier ?? p.planTier ?? p.plan ?? p.loginMethod ?? null
      const isFreeTier = isFreeTierPlanLabel(rawPlanTier)
      map.set(key, {
        usedPct,
        remainingPct,
        balance,
        windows: quotaWindows,
        planTier: isFreeTier ? 'free' : null,
        isFreeTier
      })
    }
    return { updatedAt: raw?.updatedAt || null, map }
  } catch {
    return { updatedAt: null, map }
  }
}

export async function probeLocalQwenReachable(url = process.env.SA_LOCAL_TITLE_URL || 'http://127.0.0.1:8091/v1/chat/completions', timeoutMs = 350) {
  if (typeof globalThis.fetch !== 'function') return null
  const modelsUrl = String(url || '').replace(/\/chat\/completions\/?$/, '/models')
  const ac = new AbortController()
  const t = setTimeout(() => ac.abort(), timeoutMs)
  t.unref?.()
  try {
    const resp = await globalThis.fetch(modelsUrl, { method: 'GET', signal: ac.signal })
    return Boolean(resp && resp.ok)
  } catch {
    return false
  } finally {
    clearTimeout(t)
  }
}

export function buildQuotaAwareRoster({
  installedAgentIds = null,
  openCodeModelIds = null,
  localQwenReachable = null,
  snapshotPath = CODEXBAR_SNAPSHOT_PATH,
  policy = DEFAULT_ROUTING_POLICY
} = {}) {
  const { updatedAt, map } = readQuotaMap(snapshotPath)
  const installedSet = installedAgentIds ? new Set(installedAgentIds) : null
  const ocModelSet = openCodeModelIds ? new Set(openCodeModelIds) : null
  const hardStop = Math.max(50, Math.min(100, Number(policy?.quotaHardStopPct) || 95))
  const failClosedUnknown = Boolean(policy?.failClosedOnUnknownQuota)
  const disabledSet = buildExcludedVendorSet(policy?.disabledVendors)
  const freeTierSet = buildExcludedVendorSet(policy?.freeTierVendors)

  const items = SUPER_AGENT_ROSTER.map((entry) => {
    const q = entry.quotaKey ? map.get(entry.quotaKey) : null
    const usedPct = q?.usedPct ?? null
    const remainingPct = entry.quotaKey === null ? 100 : (q?.remainingPct ?? null)
    const balance = q?.balance ?? null
    const quotaWindows = Array.isArray(q?.windows) ? q.windows : []
    const isFreeTier = Boolean(q?.isFreeTier || isAgentInVendorSet(entry, freeTierSet))
    const planTier = isFreeTier ? 'free' : q?.planTier || null
    let available = true
    let resolvedKind = entry.kind
    let resolvedOrcaAgent = entry.orcaAgent
    let resolvedModel = entry.model
    let resolvedSurface = entry.surface
    if (installedSet && entry.preferredNativeAgent && installedSet.has(entry.preferredNativeAgent)) {
      resolvedKind = 'native'
      resolvedOrcaAgent = entry.preferredNativeAgent
      resolvedModel = null
      resolvedSurface = 'terminal'
    }
    if (resolvedKind === 'direct-bridge') {
      // Direct local API bridge (e.g. Manus API v2 at 127.0.0.1:8093/manus) — no Goose/OpenCode wrapper needed
      available = Boolean(entry.bridgeUrl)
    } else if (installedSet) {
      if (resolvedKind === 'native' && !installedSet.has(resolvedOrcaAgent)) {
        if (entry.fallbackOpenCodeModel && installedSet.has('opencode')) {
          resolvedKind = 'opencode'
          resolvedOrcaAgent = 'opencode'
          resolvedModel = entry.fallbackOpenCodeModel
        } else {
          available = false
        }
      }
      if (resolvedKind === 'opencode' && !installedSet.has('opencode')) available = false
    }
    if (resolvedKind === 'opencode' && ocModelSet && resolvedModel) {
      if (ocModelSet.has(resolvedModel)) {
        // exact hit
      } else {
        const fb = Array.isArray(entry.fallbackModels)
          ? entry.fallbackModels.find((m) => ocModelSet.has(m))
          : null
        if (fb) {
          resolvedModel = fb
        } else {
          available = false
        }
      }
    }
    if (entry.id === 'local-qwen' && localQwenReachable === false) {
      available = false
    }
    const disabledByPolicy = isAgentInVendorSet(entry, disabledSet)
    if (disabledByPolicy) {
      available = false
    }
    const hasKnownMetric = usedPct !== null || balance !== null
    const unknownBlocked = failClosedUnknown && entry.quotaKey !== null && !hasKnownMetric
    const balanceDepleted = balance !== null && balance.amount <= 0
    const depleted = (usedPct !== null && usedPct >= hardStop) || balanceDepleted || unknownBlocked
    // Score for automatic routing: prefer available, non-depleted, high remaining quota or healthy balance
    const quotaScore = remainingPct !== null
      ? remainingPct
      : balance !== null
        ? (balance.amount <= 0 ? 0 : balance.amount < 5 ? 30 : balance.amount < 20 ? 65 : 85)
        : 65
    const nativeBonus = resolvedKind === 'native' ? 6 : resolvedKind === 'direct-bridge' ? -25 : 0
    const freeTierPenalty = isFreeTier ? -220 : 0
    const score = (!available ? -1000 : 0) + (depleted ? -500 : 0) + quotaScore + nativeBonus + freeTierPenalty

    return {
      ...entry,
      kind: resolvedKind,
      orcaAgent: resolvedOrcaAgent,
      surface: resolvedSurface,
      model: resolvedModel,
      available,
      disabledByPolicy,
      isFreeTier,
      planTier,
      usedPct,
      remainingPct,
      balance,
      quotaWindows,
      depleted,
      unknownBlocked,
      score
    }
  })

  return { updatedAt, items }
}

/**
 * Pick the best candidate for a role under Conductor's explicit routing policy
 * (quota hard-stop, optional G11 unknown fail-closed, cross-vendor review, role preferences).
 */
export function pickBestAgent(
  rosterItems,
  { role = 'implement', excludeVendors = [], preferredIds = [], policy = DEFAULT_ROUTING_POLICY } = {}
) {
  const disabledSet = buildExcludedVendorSet(policy?.disabledVendors)
  const excluded = buildExcludedVendorSet([...(excludeVendors || []), ...(policy?.disabledVendors || [])])
  const pinnedForRole =
    policy?.roleBindings && typeof policy.roleBindings[role] === 'string' && policy.roleBindings[role] !== 'auto'
      ? policy.roleBindings[role].trim()
      : null
  const combinedPreferred = pinnedForRole ? [...preferredIds, pinnedForRole] : [...preferredIds]
  const explicitPreferred = new Set(combinedPreferred)
  // Policy-disabled vendors are hard-excluded from both routing and failover (never selected even as fallback).
  const nonDisabledRoster = (rosterItems || []).filter(
    (a) => a && !a.disabledByPolicy && !isAgentInVendorSet(a, disabledSet)
  )
  if (nonDisabledRoster.length === 0) return null

  // Cloud-only agents (e.g. Manus research) are only eligible when explicitly requested in preferredIds/roleBindings
  // (and never for coding/implement roles), so depleted local coding pools properly trip the circuit breaker.
  const eligible = nonDisabledRoster.filter(
    (a) => !a.cloudOnly || (explicitPreferred.has(a.id) && (a.roles || []).includes(role))
  )
  const effectiveRoster = eligible.length > 0 ? eligible : nonDisabledRoster
  const available = effectiveRoster.filter((a) => a.available && !a.depleted)
  // Always prefer non-free-tier (paid/primary) healthy agents over fragile free-tier plans;
  // free-tier agents remain eligible as lowest-priority fallback or when explicitly requested.
  const paidAvailable = available.filter((a) => !a.isFreeTier || explicitPreferred.has(a.id))
  const pool =
    paidAvailable.length > 0
      ? paidAvailable
      : available.length > 0
        ? available
        : effectiveRoster.filter((a) => a.available)
  if (pool.length === 0) return effectiveRoster[0]

  const rolePrefs = Array.isArray(policy?.rolePreferences?.[role]) ? policy.rolePreferences[role] : []
  const scoreWithPolicy = (a) => {
    const idx = rolePrefs.indexOf(a.id)
    const prefBonus = idx >= 0 ? Math.max(0, 18 - idx * 3) : 0
    return a.score + prefBonus
  }

  // 1. Honor explicit user preference or saved role binding if valid, non-depleted (when healthy pool exists), and not excluded
  for (const pid of combinedPreferred) {
    const hit = pool.find((a) => a.id === pid && !isAgentInVendorSet(a, excluded))
    if (hit) return hit
  }

  // 2. Role match + vendor exclusion + policy-weighted score
  const roleAndVendor = pool
    .filter((a) => (a.roles || []).includes(role) && !isAgentInVendorSet(a, excluded))
    .sort((a, b) => scoreWithPolicy(b) - scoreWithPolicy(a))
  if (roleAndVendor.length > 0) return roleAndVendor[0]

  // 3. Any non-excluded vendor
  const anyOtherVendor = pool
    .filter((a) => !isAgentInVendorSet(a, excluded))
    .sort((a, b) => scoreWithPolicy(b) - scoreWithPolicy(a))
  if (anyOtherVendor.length > 0) return anyOtherVendor[0]

  return [...pool].sort((a, b) => scoreWithPolicy(b) - scoreWithPolicy(a))[0]
}

/**
 * Select a cross-vendor failover agent for a failed task under policy retry & exclusion guardrails.
 */
export function selectFailoverAgent({ mission, task, policy = DEFAULT_ROUTING_POLICY, roster = [] } = {}) {
  const maxRetries = Math.max(0, Number(policy?.maxAutoFailoverRetries) || 0)
  const retriesDone = Number(task?.failoverCount || 0)
  if (policy?.autoPaused || retriesDone >= maxRetries) return null

  const failedVendors = Array.from(new Set([...(task?.failedVendors || []), task?.vendor].filter(Boolean)))
  const upstreamVendors =
    task?.role === 'review' && policy?.enforceCrossVendorReview !== false
      ? (mission?.tasks || []).filter((x) => x.key !== task.key && x.role !== 'review').map((x) => x.vendor)
      : []
  const excludeSet = buildExcludedVendorSet([
    ...failedVendors,
    ...upstreamVendors,
    ...(policy?.disabledVendors || [])
  ])

  const candidates = (roster || []).filter((a) => a.available && !a.depleted && !isAgentInVendorSet(a, excludeSet))
  if (candidates.length === 0) return null

  const nextAgent = pickBestAgent(candidates, {
    role: task?.role || 'implement',
    excludeVendors: [...excludeSet],
    policy
  })
  if (!nextAgent || isAgentInVendorSet(nextAgent, excludeSet)) return null

  return { nextAgent, failedVendors, nextFailoverCount: retriesDone + 1 }
}
