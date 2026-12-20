import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  DEFAULT_CONFIDENCE_THRESHOLD,
  DEFAULT_DECISION_BACKEND,
  DEFAULT_DECISION_HARNESS_CONFIG,
  DEFAULT_DECISION_MODEL,
  sanitizeConfidenceThreshold,
  sanitizeDecisionBackend,
  sanitizeDecisionEndpoint,
  sanitizeDecisionHarnessConfig,
  sanitizeDecisionModel
} from '../decision/index.mjs'
import {
  DEFAULT_MEMFW_VAULT,
  PROJECT_BRIEFS_DIR,
  PROJECT_HUB_STORE_PATH,
  listProjectsWithBriefs,
  matchProjectForWorktreePath,
  readProjectBrief,
  refreshProjectBrief,
  registerLocalFolderProject,
  resolveMemfwBin
} from '../knowledge/index.mjs'
import {
  getBlockedFleetHosts,
  getFleetHosts,
  parseAcpConfigOptionsRuntimeModel,
  parseModelIdentity,
  readDshRuntimeModel
} from '../runtime/index.mjs'

const execFileAsync = promisify(execFile)

export const ORCA_BIN = '/opt/homebrew/bin/orca'
export const CODEXBAR_SNAPSHOT_PATH = path.join(os.homedir(), '.conductor', 'usage', 'codexbar-snapshot.json')
export const MISSIONS_STORE_PATH = path.join(os.homedir(), '.conductor', 'orca-missions.json')
export const ROUTING_POLICY_PATH = path.join(os.homedir(), '.conductor', 'routing-policy.json')
export { DEFAULT_MEMFW_VAULT }
export const DEEPSEEK_PLANNER_URL = 'http://127.0.0.1:8093/deepseek/v1/chat/completions'
export const DEEPSEEK_PLANNER_MODEL = 'deepseek-flash' // local 8093 bridge alias; Orca ACP uses ["deepseek-account","deepseek-flash"]
export const DEEPSEEK_FALLBACK_MODEL = 'deepseek-v4-pro' // local 8093 bridge alias; Orca ACP uses ["deepseek-official","deepseek-v4-pro"]
// Backwards-compatible alias (now routed to DeepSeek V4.1 Flash instead of StepFun 3.5)
export const STEPFUN_BRIDGE_URL = DEEPSEEK_PLANNER_URL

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

export function sanitizeConfirmBeforeDispatch(raw, fallback = 'writes') {
  const s = String(raw || '').trim().toLowerCase()
  return VALID_CONFIRM_MODES.has(s) ? s : fallback
}

export function sanitizeLearningMode(raw, fallback = 'prefill') {
  const s = String(raw || '').trim().toLowerCase()
  return VALID_LEARNING_MODES.has(s) ? s : fallback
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
  const candidates = [
    agent.vendor,
    agent.id,
    agent.orcaAgent,
    agent.quotaKey
  ]
  for (const raw of candidates) {
    const c = String(raw || '').trim().toLowerCase()
    if (!c) continue
    if (vendorSet.has(c)) return true
    const mapped = VENDOR_ALIAS_MAP[c]
    if (mapped && vendorSet.has(mapped)) return true
  }
  return false
}

export const DEFAULT_ROUTING_POLICY = {
  autoPaused: false,
  maxConcurrentWorkers: 2,
  maxAutoFailoverRetries: 1,
  maxConsecutiveAutoWakeups: 5,
  autoFixOnReviewReject: false,
  maxAutoRemediateRounds: 1,
  isolateParallelWorktrees: true,
  quotaHardStopPct: 95,
  failClosedOnUnknownQuota: false,
  enforceCrossVendorReview: true,
  confirmBeforeDispatch: 'writes',
  learningMode: 'prefill',
  decisionBackend: DEFAULT_DECISION_BACKEND,
  decisionEndpoint: '',
  decisionModel: DEFAULT_DECISION_MODEL,
  decisionConfidenceThreshold: DEFAULT_CONFIDENCE_THRESHOLD,
  decisionHarness: { ...DEFAULT_DECISION_HARNESS_CONFIG },
  disabledVendors: [],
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

export function loadRoutingPolicy(policyPath = ROUTING_POLICY_PATH) {
  try {
    if (fs.existsSync(policyPath)) {
      const raw = JSON.parse(fs.readFileSync(policyPath, 'utf8'))
      return {
        autoPaused: Boolean(raw?.autoPaused),
        maxConcurrentWorkers: Math.max(1, Math.min(6, Number(raw?.maxConcurrentWorkers) || DEFAULT_ROUTING_POLICY.maxConcurrentWorkers)),
        maxAutoFailoverRetries: Math.max(
          0,
          Math.min(3, raw?.maxAutoFailoverRetries !== undefined ? Number(raw.maxAutoFailoverRetries) : DEFAULT_ROUTING_POLICY.maxAutoFailoverRetries)
        ),
        maxConsecutiveAutoWakeups: sanitizeMaxConsecutiveAutoWakeups(
          raw?.maxConsecutiveAutoWakeups,
          DEFAULT_ROUTING_POLICY.maxConsecutiveAutoWakeups
        ),
        autoFixOnReviewReject: Boolean(raw?.autoFixOnReviewReject),
        maxAutoRemediateRounds: Math.max(
          0,
          Math.min(2, raw?.maxAutoRemediateRounds !== undefined ? Number(raw.maxAutoRemediateRounds) : DEFAULT_ROUTING_POLICY.maxAutoRemediateRounds)
        ),
        isolateParallelWorktrees: raw?.isolateParallelWorktrees !== false,
        quotaHardStopPct: Math.max(50, Math.min(100, Number(raw?.quotaHardStopPct) || DEFAULT_ROUTING_POLICY.quotaHardStopPct)),
        failClosedOnUnknownQuota: Boolean(raw?.failClosedOnUnknownQuota),
        enforceCrossVendorReview: raw?.enforceCrossVendorReview !== false,
        confirmBeforeDispatch: sanitizeConfirmBeforeDispatch(raw?.confirmBeforeDispatch, DEFAULT_ROUTING_POLICY.confirmBeforeDispatch),
        learningMode: sanitizeLearningMode(raw?.learningMode, DEFAULT_ROUTING_POLICY.learningMode),
        decisionBackend: sanitizeDecisionBackend(raw?.decisionBackend, DEFAULT_ROUTING_POLICY.decisionBackend),
        decisionEndpoint: sanitizeDecisionEndpoint(raw?.decisionEndpoint),
        decisionModel: sanitizeDecisionModel(raw?.decisionModel, DEFAULT_ROUTING_POLICY.decisionModel),
        decisionConfidenceThreshold: sanitizeConfidenceThreshold(
          raw?.decisionConfidenceThreshold,
          DEFAULT_ROUTING_POLICY.decisionConfidenceThreshold
        ),
        decisionHarness: sanitizeDecisionHarnessConfig(raw?.decisionHarness, DEFAULT_DECISION_HARNESS_CONFIG),
        disabledVendors: sanitizeDisabledVendors(raw?.disabledVendors),
        roleBindings: sanitizeRoleBindings(raw?.roleBindings),
        roleProfiles: sanitizeRoleProfiles(raw?.roleProfiles),
        rolePreferences: {
          ...DEFAULT_ROUTING_POLICY.rolePreferences,
          ...(raw?.rolePreferences && typeof raw.rolePreferences === 'object' ? raw.rolePreferences : {})
        }
      }
    }
  } catch {
    // fallback to defaults
  }
  return {
    ...DEFAULT_ROUTING_POLICY,
    decisionHarness: { ...DEFAULT_DECISION_HARNESS_CONFIG },
    disabledVendors: [],
    roleBindings: { ...DEFAULT_ROLE_BINDINGS },
    roleProfiles: sanitizeRoleProfiles(DEFAULT_ROLE_PROFILES),
    rolePreferences: { ...DEFAULT_ROUTING_POLICY.rolePreferences }
  }
}

export function ensureRoutingPolicyFile(policyPath = ROUTING_POLICY_PATH) {
  if (fs.existsSync(policyPath)) return { created: false, path: policyPath }
  fs.mkdirSync(path.dirname(policyPath), { recursive: true })
  fs.writeFileSync(
    policyPath,
    JSON.stringify(
      {
        $comment:
          'Conductor deterministic orchestrator policy: controls quota hard-stop gate, optional G11 fail-closed on unknown quota, cross-vendor review enforcement, and per-role model preference order.',
        ...DEFAULT_ROUTING_POLICY
      },
      null,
      2
    ) + '\n',
    'utf8'
  )
  return { created: true, path: policyPath }
}

export function saveRoutingPolicy(patch, policyPath = ROUTING_POLICY_PATH) {
  const current = loadRoutingPolicy(policyPath)
  const next = {
    autoPaused: patch?.autoPaused !== undefined ? Boolean(patch.autoPaused) : current.autoPaused,
    maxConcurrentWorkers:
      patch?.maxConcurrentWorkers !== undefined
        ? Math.max(1, Math.min(6, Number(patch.maxConcurrentWorkers) || current.maxConcurrentWorkers))
        : current.maxConcurrentWorkers,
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
        ? Math.max(0, Math.min(2, Number(patch.maxAutoRemediateRounds)))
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
    learningMode:
      patch?.learningMode !== undefined
        ? sanitizeLearningMode(patch.learningMode, current.learningMode)
        : current.learningMode,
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
    disabledVendors:
      patch?.disabledVendors !== undefined
        ? sanitizeDisabledVendors(patch.disabledVendors)
        : sanitizeDisabledVendors(current.disabledVendors),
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
  fs.mkdirSync(path.dirname(policyPath), { recursive: true })
  const tmp = `${policyPath}.${process.pid}.tmp`
  fs.writeFileSync(
    tmp,
    JSON.stringify(
      {
        $comment:
          'Conductor deterministic orchestrator policy: controls quota hard-stop gate, optional G11 fail-closed on unknown quota, cross-vendor review enforcement, explicit role bindings, and per-role model preference order.',
        ...next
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
  return next
}

const DEFAULT_PATH = Array.from(
  new Set([
    path.join(os.homedir(), '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    ...(process.env.PATH ? process.env.PATH.split(':') : []),
    '/usr/bin',
    '/bin'
  ].filter(Boolean))
).join(':')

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

const ROSTER_BY_ID = new Map(SUPER_AGENT_ROSTER.map((a) => [a.id, a]))

async function runOrcaJson(args, { timeoutMs = 20_000 } = {}) {
  let stdout = ''
  let stderr = ''
  try {
    const out = await execFileAsync(ORCA_BIN, [...args, '--json'], {
      env: { ...process.env, PATH: DEFAULT_PATH },
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024
    })
    stdout = out.stdout
    stderr = out.stderr
  } catch (err) {
    // orca --json writes structured { ok: false, error: { code, message } } to stdout with exit code 1
    const rawOut = String(err?.stdout || '').trim()
    if (rawOut) {
      try {
        const parsedErr = JSON.parse(rawOut)
        if (parsedErr?.error?.message) {
          const clean = new Error(parsedErr.error.message)
          if (parsedErr.error.code) clean.code = parsedErr.error.code
          throw clean
        }
      } catch (inner) {
        if (inner && inner !== err && inner.code) throw inner
        if (inner && inner.message && !inner.message.includes('JSON')) throw inner
      }
    }
    const fallbackMsg = String(err?.stderr || err?.message || err).trim()
    throw new Error(fallbackMsg.slice(0, 320))
  }
  const text = String(stdout || '').trim()
  if (!text) {
    throw new Error(String(stderr || 'Empty output from orca CLI').trim())
  }
  const parsed = JSON.parse(text)
  if (parsed?.ok === false) {
    const clean = new Error(parsed?.error?.message || JSON.stringify(parsed?.error || parsed))
    if (parsed?.error?.code) clean.code = parsed.error.code
    throw clean
  }
  return parsed?.result ?? parsed
}

const GENERIC_WT_NAMES = new Set(['~', 'main', 'master', 'tmp', 'private', 'home', 'default'])

/**
 * Resolve a concrete Orca --worktree selector (id:... or path:...) so `orca agent launch`
 * never fails with `No Orca workspace contains the current directory: /` when launched from a plugin worker.
 */
/**
 * Extract the repository name from a Git remote URL (HTTPS, SSH, or SCP-style).
 */
export function parseGitRemoteRepoName(remoteUrl) {
  const raw = String(remoteUrl || '').trim().replace(/\/+$/, '')
  if (!raw) return null
  const withoutGit = raw.replace(/\.git$/i, '')
  const seg = withoutGit.split(/[/:]/).filter(Boolean).pop() || ''
  if (!seg || seg === '.' || seg === '..') return null
  return seg
}

/**
 * Synchronously read the Git remote repository name (`origin`, or first remote)
 * from `<dirPath>/.git/config` — supporting both standard repos and linked worktrees.
 */
export function readGitRemoteRepoName(dirPath) {
  const target = String(dirPath || '').trim()
  if (!target) return null
  try {
    const dotGit = path.join(target, '.git')
    if (!fs.existsSync(dotGit)) return null
    const st = fs.statSync(dotGit)
    let configPath = null
    if (st.isDirectory()) {
      configPath = path.join(dotGit, 'config')
    } else if (st.isFile()) {
      const content = fs.readFileSync(dotGit, 'utf8')
      const m = content.match(/^gitdir:\s*(.+)$/m)
      if (m) {
        const gitDir = path.resolve(target, m[1].trim())
        const commonDirFile = path.join(gitDir, 'commondir')
        if (fs.existsSync(commonDirFile)) {
          const commonRel = fs.readFileSync(commonDirFile, 'utf8').trim()
          configPath = path.join(path.resolve(gitDir, commonRel), 'config')
        } else {
          configPath = path.join(gitDir, 'config')
        }
      }
    }
    if (!configPath || !fs.existsSync(configPath)) return null
    const cfg = fs.readFileSync(configPath, 'utf8')
    let currentRemote = null
    let originUrl = null
    let firstRemoteUrl = null
    for (const line of cfg.split(/\r?\n/)) {
      const sec = line.match(/^\s*\[\s*remote\s+"([^"]+)"\s*\]/)
      if (sec) {
        currentRemote = sec[1]
        continue
      }
      if (/^\s*\[/.test(line)) {
        currentRemote = null
        continue
      }
      if (currentRemote) {
        const urlMatch = line.match(/^\s*url\s*=\s*(.+)$/)
        if (urlMatch) {
          const url = urlMatch[1].trim()
          if (!firstRemoteUrl) firstRemoteUrl = url
          if (currentRemote === 'origin') {
            originUrl = url
            break
          }
        }
      }
    }
    const pickedUrl = originUrl || firstRemoteUrl
    const repoName = parseGitRemoteRepoName(pickedUrl)
    return repoName ? { repoName, remoteUrl: pickedUrl } : null
  } catch {
    return null
  }
}

/**
 * Format a human-honest worktree display name: when a local folder name diverges
 * from its actual Git remote repo name (e.g. folder `my-checkout` -> `Conductor-dev.git`),
 * surface the true repo name first so the UI never misleads the user.
 */
export function formatWorktreeDisplayName({ path: wtPath = '', rawName = '', branch = '', remoteRepoName = null } = {}) {
  const base = path.basename(String(wtPath || '').trim())
  const cleanRaw = String(rawName || '').trim()
  const cleanBranch = String(branch || '').trim()
  const cleanRemote = String(remoteRepoName || '').trim()
  const diverged = Boolean(cleanRemote && base && cleanRemote.toLowerCase() !== base.toLowerCase())
  const repoLabel = diverged ? `${cleanRemote} (目录: ${base})` : cleanRemote || base

  if (cleanRaw && !['main', 'master'].includes(cleanRaw.toLowerCase()) && cleanRaw.toLowerCase() !== base.toLowerCase()) {
    if (repoLabel) {
      const lowRaw = cleanRaw.toLowerCase()
      const lowRepo = (cleanRemote || base).toLowerCase()
      const alreadyHasRepo =
        lowRaw === lowRepo ||
        lowRaw.startsWith(`${lowRepo} `) ||
        lowRaw.startsWith(`${lowRepo}·`) ||
        lowRaw.startsWith(`${lowRepo}/`) ||
        lowRaw.includes(`(${lowRepo})`)
      return alreadyHasRepo && !diverged ? cleanRaw : `${repoLabel} · ${cleanRaw}`
    }
    return cleanRaw
  }
  const suffix = cleanRaw || cleanBranch
  if (repoLabel && suffix && suffix.toLowerCase() !== repoLabel.toLowerCase() && suffix.toLowerCase() !== base.toLowerCase()) {
    return `${repoLabel} · ${suffix}`
  }
  return repoLabel || cleanRaw || ''
}

export function resolveTargetWorktreeSelector({
  selector = 'active',
  goal = '',
  worktrees = [],
  focusedWorkspace = null
} = {}) {
  const clean = String(selector || '').trim()
  if (clean && clean !== 'active' && clean !== 'current') {
    return clean
  }
  const list = Array.isArray(worktrees) ? worktrees : []
  const homeDir = os.homedir()
  const isRealProjectWt = (w) => {
    const p = String(w?.path || '').trim()
    if (!p || p === homeDir || p === '/tmp' || p === '/private/tmp') return false
    return true
  }
  const realList = list.filter(isRealProjectWt)

  // 1. If the user's goal explicitly names a registered project/repo name (e.g. "conductor", "memfw"), match it directly
  const goalLower = String(goal || '').toLowerCase()
  if (goalLower && realList.length > 0) {
    const candidates = []
    for (const w of realList) {
      const base = path.basename(String(w.path || '')).trim()
      const remoteName = String(w.remoteRepoName || '').trim()
      let bestScore = 0
      if (remoteName && remoteName.length >= 2 && !GENERIC_WT_NAMES.has(remoteName.toLowerCase())) {
        const escapedRemote = remoteName.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        if (new RegExp(`(^|[^a-z0-9_-])${escapedRemote}($|[^a-z0-9_-])`, 'i').test(goalLower)) {
          bestScore = Math.max(bestScore, remoteName.length + 25 + (w.isMain ? 10 : 0))
        }
      }
      if (base && base.length >= 2 && !GENERIC_WT_NAMES.has(base.toLowerCase())) {
        const escaped = base.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        if (new RegExp(`(^|[^a-z0-9_-])${escaped}($|[^a-z0-9_-])`, 'i').test(goalLower)) {
          // If this folder's true Git remote repo has a DIFFERENT name, penalize folder-name-only matches
          const mismatchPenalty = remoteName && remoteName.toLowerCase() !== base.toLowerCase() ? -15 : 0
          bestScore = Math.max(bestScore, base.length + mismatchPenalty + (w.isMain ? 10 : 0))
        }
      }
      if (bestScore > 0) {
        candidates.push({ w, score: bestScore })
      }
    }
    if (candidates.length > 0) {
      candidates.sort((a, b) => b.score - a.score)
      const best = candidates[0].w
      return best.id ? `id:${best.id}` : `path:${best.path}`
    }
  }

  // 2. Focused workspace tracked by Orca host (match by id, exact path, or normalized repo basename)
  const focusedId = String(focusedWorkspace?.workspaceId || '').trim()
  const focusedPath = String(focusedWorkspace?.path || '').trim()
  if (focusedId) {
    const byId = realList.find((w) => w.id === focusedId)
    if (byId) return byId.id ? `id:${byId.id}` : `path:${byId.path}`
  }
  if (focusedPath && focusedPath !== '/' && focusedPath !== homeDir) {
    const cleanFocused = focusedPath.replace(/\/+$/, '')
    const hit = list.find((w) => String(w.path || '').replace(/\/+$/, '') === cleanFocused)
    if (hit?.id) return `id:${hit.id}`
    return `path:${cleanFocused}`
  }
  const focusedName = String(focusedWorkspace?.project || focusedWorkspace?.displayName || '').trim().toLowerCase()
  if (focusedName && !GENERIC_WT_NAMES.has(focusedName) && focusedName !== '~') {
    const hit = realList.find((w) => {
      const base = path.basename(String(w.path || '')).toLowerCase()
      const dn = String(w.displayName || '').toLowerCase()
      return base === focusedName || dn === focusedName || dn.startsWith(`${focusedName} `)
    })
    if (hit) return hit.id ? `id:${hit.id}` : `path:${hit.path}`
  }

  // 3. Fallback to first real project worktree
  if (realList.length > 0) {
    const first = realList[0]
    return first.id ? `id:${first.id}` : `path:${first.path}`
  }
  if (list.length > 0) {
    return list[0].id ? `id:${list[0].id}` : `path:${list[0].path}`
  }
  return null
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
      map.set(key, { usedPct, remainingPct, balance, windows: quotaWindows })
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

  const items = SUPER_AGENT_ROSTER.map((entry) => {
    const q = entry.quotaKey ? map.get(entry.quotaKey) : null
    const usedPct = q?.usedPct ?? null
    const remainingPct = entry.quotaKey === null ? 100 : (q?.remainingPct ?? null)
    const balance = q?.balance ?? null
    const quotaWindows = Array.isArray(q?.windows) ? q.windows : []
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
    const score = (!available ? -1000 : 0) + (depleted ? -500 : 0) + quotaScore + nativeBonus

    return {
      ...entry,
      kind: resolvedKind,
      orcaAgent: resolvedOrcaAgent,
      surface: resolvedSurface,
      model: resolvedModel,
      available,
      disabledByPolicy,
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
  const pool = available.length > 0 ? available : effectiveRoster.filter((a) => a.available)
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
 * Try fast LLM planning via local DeepSeek bridge (deepseek-flash = DeepSeek-V4.1-Flash-1214,
 * falling back to deepseek-v4-pro, never StepFun 3.5). Returns structured subtask blueprints or null.
 */
async function tryLlmDecompose({
  goal,
  strategy,
  workspaceName,
  rosterSummary,
  bridgeUrl = DEEPSEEK_PLANNER_URL,
  models = [DEEPSEEK_PLANNER_MODEL, DEEPSEEK_FALLBACK_MODEL]
}) {
  if (strategy === 'solo' || strategy === 'review-only') return null
  const systemPrompt = [
    'You are Conductor Super-Agent planner inside Orca Desktop (powered by DeepSeek-V4.1-Flash-1214).',
    'Break the user goal into 1 to 3 crisp, actionable subtasks for multi-agent execution.',
    'Reply ONLY with valid JSON matching this schema:',
    '{"summary":"short Chinese summary","tasks":[{"key":"t1","title":"4-12 Chinese chars","role":"architect|implement|research|review|debug","dependsOn":[],"prompt":"clear actionable prompt for the assigned agent"}]}',
    'Rules:',
    '- For simple questions or single-file edits, output 1 task (or 2 with a review task if strategy is build-review).',
    '- For multi-part tasks, output 2-3 tasks with minimal dependencies so independent work runs in parallel.',
    '- Always include a final cross-vendor review/verification task when strategy is "build-review" or when code changes are non-trivial.',
    '- Keep prompts concise, concrete, and in the same language as the user goal.'
  ].join('\n')

  const userPrompt = JSON.stringify({
    goal,
    strategy,
    workspace: workspaceName || 'current workspace',
    availableAgents: rosterSummary.slice(0, 8)
  })

  for (const model of models) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 16_000)
    try {
      const res = await fetch(bridgeUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt }
          ],
          max_tokens: 900,
          temperature: 0.2,
          stream: false
        }),
        signal: controller.signal
      })
      if (!res.ok) continue
      const data = await res.json()
      const raw = data?.choices?.[0]?.message?.content || ''
      const match = /\{[\s\S]*\}/.exec(raw)
      if (!match) continue
      const parsed = JSON.parse(match[0])
      if (!Array.isArray(parsed?.tasks) || parsed.tasks.length === 0) continue
      return {
        plannerModel: model,
        summary: String(parsed.summary || '').trim(),
        tasks: parsed.tasks.slice(0, 4).map((t, idx) => ({
          key: String(t.key || `t${idx + 1}`),
          title: String(t.title || `子任务 ${idx + 1}`).trim().slice(0, 40),
          role: ['architect', 'implement', 'research', 'review', 'debug'].includes(t.role) ? t.role : 'implement',
          dependsOn: Array.isArray(t.dependsOn) ? t.dependsOn.map(String) : [],
          prompt: String(t.prompt || goal).trim()
        }))
      }
    } catch {
      // Try next DeepSeek model before falling back to local CodexBar rule planner
    } finally {
      clearTimeout(timer)
    }
  }
  return null
}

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

/**
 * Deterministic fallback planner when LLM planner is skipped or unavailable.
 */
export function buildFallbackPlan({
  goal,
  strategy = 'auto',
  rosterItems,
  preferredAgentIds = [],
  policy = DEFAULT_ROUTING_POLICY,
  explicitRoles = null
}) {
  const cleanGoal = String(goal || '').trim()
  const crossVendor = policy?.enforceCrossVendorReview !== false
  const roleMap = explicitRoles || parseExplicitRoleAssignments(cleanGoal, rosterItems)
  const pickForRole = (role, { excludeVendors = [], fallbackPreferred = [] } = {}) => {
    const pinned = roleMap[role] ? [roleMap[role]] : fallbackPreferred
    return pickBestAgent(rosterItems, { role, excludeVendors, preferredIds: pinned, policy })
  }

  if (strategy === 'review-only') {
    const reviewer = pickForRole('review', { fallbackPreferred: preferredAgentIds })
    return {
      planner: 'rule',
      summary: `仅跨厂审阅（只读）：交由 ${reviewer.label} 审查与验证`,
      tasks: [
        {
          key: 't1',
          title: '只读审阅与验证',
          role: 'review',
          agentId: reviewer.id,
          dependsOn: [],
          prompt: `当前处于「仅审阅」模式（只读）：请不要直接修改代码文件，围绕以下目标审查当前变更/代码逻辑、指出潜在风险与问题，并给出可执行建议：\n\n${cleanGoal}`
        }
      ]
    }
  }

  if (strategy === 'solo') {
    const soloRole = roleMap.debug ? 'debug' : roleMap.research ? 'research' : roleMap.architect ? 'architect' : 'implement'
    const primary = pickForRole(soloRole, { fallbackPreferred: preferredAgentIds })
    return {
      planner: 'rule',
      summary: `单兵直达：交由 ${primary.label} 直接完成`,
      tasks: [
        {
          key: 't1',
          title: soloRole === 'debug' ? '排障根因定位' : soloRole === 'research' ? '专项调研分析' : '主任务执行',
          role: soloRole,
          agentId: primary.id,
          dependsOn: [],
          prompt: cleanGoal
        }
      ]
    }
  }

  // If user explicitly bound research (e.g. "用 Manus 调研 XXX，然后让 Codex 实现" or pure "用 Manus 调研 XXX"),
  // build exact research -> [implement] DAG so cloud research runs via direct-bridge and feeds downstream coder
  if (strategy !== 'parallel' && roleMap.research) {
    const researcher = pickForRole('research', { fallbackPreferred: preferredAgentIds })
    if (roleMap.implement || roleMap.review) {
      const impl = pickForRole('implement', {
        excludeVendors: researcher.vendor ? [researcher.vendor] : [],
        fallbackPreferred: preferredAgentIds
      })
      const tasks = [
        {
          key: 't1',
          title: '专项调研分析',
          role: 'research',
          agentId: researcher.id,
          dependsOn: [],
          prompt: `围绕以下目标先完成深度调研与方案对比，输出结构化结论与可执行建议：\n\n${cleanGoal}`
        },
        {
          key: 't2',
          title: '核心代码实现',
          role: 'implement',
          agentId: impl.id,
          dependsOn: ['t1'],
          prompt: `基于前置调研结论完成代码实现与自测，结束后总结改动文件与验证结果：\n\n${cleanGoal}`
        }
      ]
      if (roleMap.review) {
        const reviewer = pickForRole('review', {
          excludeVendors: crossVendor ? [impl.vendor] : []
        })
        tasks.push({
          key: 't3',
          title: '跨厂复核与验收',
          role: 'review',
          agentId: reviewer.id,
          dependsOn: ['t2'],
          prompt: `请跨厂复核前置改动与测试结果并输出 VERDICT：\n\n${cleanGoal}`
        })
      }
      return {
        planner: 'rule',
        summary: `点将配队：${researcher.label}(调研) → ${impl.label}(实现)${tasks.length === 3 ? ` → ${tasks[2].agentId}(复核)` : ''}`,
        tasks
      }
    }
    return {
      planner: 'rule',
      summary: `专项调研：交由 ${researcher.label} 直接完成`,
      tasks: [
        {
          key: 't1',
          title: '专项调研分析',
          role: 'research',
          agentId: researcher.id,
          dependsOn: [],
          prompt: cleanGoal
        }
      ]
    }
  }

  // If user explicitly named architect + implement (e.g. "让 Step-5 设计方案、Codex 写代码、Kimi 复核"), honor exact 3-step DAG
  if (strategy !== 'parallel' && roleMap.architect && (roleMap.implement || roleMap.review)) {
    const arch = pickForRole('architect')
    const impl = pickForRole('implement', { fallbackPreferred: preferredAgentIds })
    const reviewer = pickForRole('review', {
      excludeVendors: crossVendor ? [impl.vendor] : []
    })
    return {
      planner: 'rule',
      summary: `点将配队：${arch.label}(架构) → ${impl.label}(实现) → ${reviewer.label}(复核)`,
      tasks: [
        {
          key: 't1',
          title: '架构与方案设计',
          role: 'architect',
          agentId: arch.id,
          dependsOn: [],
          prompt: `围绕以下目标先完成架构设计与改动边界规划，输出清晰的实施步骤与验收标准：\n\n${cleanGoal}`
        },
        {
          key: 't2',
          title: '核心代码实现',
          role: 'implement',
          agentId: impl.id,
          dependsOn: ['t1'],
          prompt: `基于前置架构方案完成代码实现与自测，结束后总结改动文件与验证结果：\n\n${cleanGoal}`
        },
        {
          key: 't3',
          title: '跨厂复核与验证',
          role: 'review',
          agentId: reviewer.id,
          dependsOn: ['t2'],
          prompt: `作为跨厂商复核 Agent，审查前置实现是否符合方案与边界要求并运行验证：\n\n${cleanGoal}`
        }
      ]
    }
  }

  if (strategy === 'parallel') {
    const lead = pickForRole('implement', { fallbackPreferred: preferredAgentIds })
    const researcher = pickForRole('research', {
      excludeVendors: crossVendor && !roleMap.research ? [lead.vendor] : [],
      fallbackPreferred: preferredAgentIds.slice(1)
    })
    const reviewer = pickForRole('review', {
      excludeVendors: crossVendor && !roleMap.review ? [lead.vendor, researcher.vendor] : []
    })
    return {
      planner: 'rule',
      summary: `并行双线 + 跨厂验收：${lead.label} + ${researcher.label} → ${reviewer.label}`,
      tasks: [
        {
          key: 't1',
          title: '核心实现',
          role: 'implement',
          agentId: lead.id,
          dependsOn: [],
          prompt: `围绕以下目标完成核心代码实现并做基础自测：\n\n${cleanGoal}`
        },
        {
          key: 't2',
          title: '边界检查与测试用例',
          role: 'research',
          agentId: researcher.id,
          dependsOn: [],
          prompt: `围绕以下目标梳理边界条件、风险点，并准备/补充验证方案或测试建议（不要与主实现冲突覆写核心文件）：\n\n${cleanGoal}`
        },
        {
          key: 't3',
          title: '跨厂复核与汇总',
          role: 'review',
          agentId: reviewer.id,
          dependsOn: ['t1', 't2'],
          prompt: `综合前置实现与边界分析结果，做跨厂商 Code Review、核验测试并向用户汇报最终结论：\n\n${cleanGoal}`
        }
      ]
    }
  }

  // Default: 'auto' / 'build-review' -> Conductor deterministic Implementer/Debugger + Cross-Vendor Reviewer
  const primaryRole = roleMap.debug && !roleMap.implement ? 'debug' : 'implement'
  const impl = pickForRole(primaryRole, { fallbackPreferred: preferredAgentIds })
  const reviewer = pickForRole('review', {
    excludeVendors: crossVendor && !roleMap.review ? [impl.vendor] : [],
    fallbackPreferred: preferredAgentIds.slice(1)
  })
  const hasNamed = Object.keys(roleMap).length > 0
  return {
    planner: 'rule',
    summary: `${hasNamed ? '点将配队' : '主写 + 跨厂复核'}：${impl.label} ${primaryRole === 'debug' ? '排障' : '实现'} → ${reviewer.label} 交叉验收`,
    tasks: [
      {
        key: 't1',
        title: primaryRole === 'debug' ? '定位根因并修复' : '设计并实现',
        role: primaryRole,
        agentId: impl.id,
        dependsOn: [],
        prompt: `作为主执行 Agent 完成以下目标，并在结束后简要总结改动文件、测试命令和结果：\n\n${cleanGoal}`
      },
      {
        key: 't2',
        title: '跨厂复核与验证',
        role: 'review',
        agentId: reviewer.id,
        dependsOn: ['t1'],
        prompt: `作为跨厂商复核 Agent，审查前置任务针对以下目标所做的改动，检查逻辑漏洞/回归风险并运行验证，最后给出简洁验收结论：\n\n${cleanGoal}`
      }
    ]
  }
}

/**
 * Deterministically parse a cross-vendor review step's final output into a structured verdict.
 */
export function parseReviewVerdict(text) {
  const raw = String(text || '').trim()
  if (!raw) return 'unknown'
  // Strip Markdown bold/code emphasis (* and `) while preserving underscores inside token names
  // like REQUEST_CHANGES, CHANGES_REQUESTED, and APPROVE_WITH_NITS.
  const normalized = raw.replace(/[*`]+/g, '')

  const explicitReject =
    /(?:\bVERDICT|结论|终审结论|评审结论)\s*[:：\n\r\s]{1,6}(CHANGES_REQUESTED|REQUEST_CHANGES|REJECT|REJECTED|FAIL|FAILED)\b/i
  const explicitApprove =
    /(?:\bVERDICT|结论|终审结论|评审结论)\s*[:：\n\r\s]{1,6}(APPROVE_WITH_NITS|APPROVE|APPROVED|LGTM|PASS|PASSED)\b/i
  if (explicitReject.test(normalized)) return 'changes_requested'
  if (explicitApprove.test(normalized)) return 'approved'

  // Standalone verdict tokens on their own line (e.g. `## 结论\n\nREQUEST_CHANGES`)
  if (/^\s*(CHANGES_REQUESTED|REQUEST_CHANGES)\s*[。.,!！]?\s*$/im.test(normalized)) {
    return 'changes_requested'
  }
  if (/^\s*(APPROVE_WITH_NITS|APPROVE|APPROVED|LGTM)\s*[。.,!！]?\s*$/im.test(normalized)) {
    return 'approved'
  }

  // Secondary heuristic when agent omitted explicit VERDICT/结论 marker
  if (/(changes[_ ]+requested|request[_ ]+changes|blocking\s+issue|not\s+approved|需回炉|未通过|存在阻塞|拒绝合并)/i.test(normalized)) {
    return 'changes_requested'
  }
  if (/(^|\s)(lgtm|approve_with_nits|approved)(\s|$|[.,!。])|(复核通过|验收通过|审查通过|全部测试通过)/i.test(normalized)) {
    return 'approved'
  }
  return 'unknown'
}

/**
 * Extract unique GitHub PR or Issue URLs from an agent's output for Orca workspace reference linking.
 */
export function extractReferenceUrls(text) {
  const raw = String(text || '')
  const re = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:pull|issues)\/\d+/g
  const hits = raw.match(re) || []
  return Array.from(new Set(hits)).slice(0, 5)
}

export function extractPrNumber(prRefs) {
  for (const ref of prRefs || []) {
    const m = /\/pull\/(\d+)\b|#(\d+)\b/.exec(String(ref || ''))
    if (m) return Number(m[1] || m[2])
  }
  return null
}

/**
 * Build CLI arguments for `orca worktree set` so Orca's native left sidebar displays
 * human-readable names, board status, summary comments, PR links, and unread dots.
 */
const BROWSER_INTENT_RE =
  /\b(ego-browser|fleet-ego|ego-lite|browser|frontend|ui|e2e|webpage|scrape|scraping|localhost:\d+|screenshot|console error|dom)\b|前端|网页|浏览器|页面验收|交互验收|抓取|抓包|截图|登录态/i

const HOMELAB_INTENT_RE =
  /\b(homelab|crossdesk|tailscale|fleet-ego|sa-fleet|homelab-status)\b|远端机|远程主机|远程桌面|软路由|锁屏|跨机|机群|巡检/i

/**
 * Build concise, intent-gated Ego-lite & CrossDesk execution guidance for Super-Agent subtasks.
 * Returns null when the task is pure local backend/code work (zero prompt bloat).
 */
export function buildOpsRoutingGuidance(goal = '', taskPrompt = '') {
  const text = `${goal || ''}\n${taskPrompt || ''}`
  const fleetHosts = getFleetHosts()
  const blockedHosts = getBlockedFleetHosts()
  const mentionsConfiguredHost = fleetHosts.some(
    (h) => !h.isLocal && new RegExp(`\\b${h.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text)
  )
  const needsBrowser = BROWSER_INTENT_RE.test(text)
  const needsHomelab = HOMELAB_INTENT_RE.test(text) || mentionsConfiguredHost
  if (!needsBrowser && !needsHomelab) return null

  const egoNodes = fleetHosts.filter((h) => h.supportsEgo).map((h) => `\`${h.id}\`${h.role ? `(${h.role.split('·')[0].trim()})` : ''}`)
  const routerNodes = fleetHosts.filter((h) => h.os === 'router').map((h) => `\`${h.id}\``)
  const lines = ['### 执行平面与跨机路由规范（Ego-lite + CrossDesk）']
  if (needsBrowser) {
    lines.push(
      '- **浏览器统一走 Ego-lite**：网页交互与前端验收统一用 `ego-browser nodejs`（严禁触碰或关闭用户自有 TaskSpace，不用系统默认浏览器或独立 Playwright 替代）。',
      egoNodes.length > 0
        ? `- **已配置浏览器节点**：${egoNodes.join('、')}；远端节点用 \`~/bin/fleet-ego run <node>\`（若返回 \`LOCKED\` 先用 CrossDesk 解锁）。`
        : '- **浏览器节点**：通过 `~/bin/fleet-ego` 执行跨机浏览器任务（若返回 `LOCKED` 先用 CrossDesk 解锁）。'
    )
  }
  if (needsHomelab) {
    const redlines = ['严禁打印明文密码']
    if (blockedHosts.length > 0) redlines.unshift(`严禁连接已隔离主机（${blockedHosts.map((b) => `\`${b}\``).join('/')}）`)
    if (routerNodes.length > 0) redlines.push(`软路由（${routerNodes.join('/')}）仅走 Tailscale SSH`)
    lines.push(
      '- **双路协作**：命令/配置/服务/日志优先 Tailscale SSH 或 Orca `--environment`；弹窗/锁屏/桌面 GUI 核验才调 `crossdesk` MCP（Windows UIA 超时改用 `crossdesk_screenshot` + `crossdesk_action`），结束后必须 `crossdesk_disconnect`。',
      `- **安全红线**：${redlines.join('；')}。`
    )
  }
  return lines.join('\n')
}

export function buildWorktreeSetArgs({
  selector,
  status = null,
  displayName = null,
  comment = null,
  prNumber = null,
  unread = false
} = {}) {
  const sel = String(selector || '').trim()
  if (!sel || sel === 'active') return null
  const args = ['worktree', 'set', '--worktree', sel]
  if (displayName && String(displayName).trim()) {
    args.push('--display-name', String(displayName).trim().slice(0, 42))
  }
  if (status && ['todo', 'in-progress', 'in-review', 'completed'].includes(status)) {
    args.push('--workspace-status', status)
  }
  if (comment && String(comment).trim()) {
    args.push('--comment', String(comment).trim().slice(0, 180))
  }
  if (Number.isInteger(prNumber) && prNumber > 0) {
    args.push('--pr', String(prNumber))
  }
  if (unread) {
    args.push('--unread')
  }
  return args.length > 4 ? args : null
}

/**
 * Capture a compact git status + diff stat snapshot from a worktree path (strictly fail-open).
 */
export async function captureWorktreeDiffStat(worktreePath, { timeoutMs = 4500 } = {}) {
  const dir = String(worktreePath || '').trim()
  if (!dir || !fs.existsSync(dir)) return null
  try {
    const [{ stdout: statusOut }, { stdout: diffOut }] = await Promise.all([
      execFileAsync('git', ['-C', dir, 'status', '--short'], { timeout: timeoutMs, maxBuffer: 512 * 1024 }),
      execFileAsync('git', ['-C', dir, 'diff', '--stat', 'HEAD'], { timeout: timeoutMs, maxBuffer: 512 * 1024 })
    ])
    const statusLines = String(statusOut || '').trim().split('\n').filter(Boolean).slice(0, 12)
    const diffLines = String(diffOut || '').trim().split('\n').filter(Boolean).slice(-12)
    if (statusLines.length === 0 && diffLines.length === 0) return null
    const parts = []
    if (diffLines.length > 0) parts.push(diffLines.join('\n'))
    else if (statusLines.length > 0) parts.push(statusLines.join('\n'))
    return parts.join('\n').slice(0, 900)
  } catch {
    return null
  }
}

export async function planSuperAgentMission({
  goal,
  strategy = 'auto',
  worktreeSelector = 'active',
  workspaceName = '',
  projectId = null,
  rosterItems,
  preferredAgentIds = [],
  policy = DEFAULT_ROUTING_POLICY,
  useLlm = true,
  bridgeUrl = DEEPSEEK_PLANNER_URL
}) {
  const cleanGoal = String(goal || '').trim()
  if (!cleanGoal) throw new Error('请输入任务目标')

  const crossVendor = policy?.enforceCrossVendorReview !== false
  const explicitRoles = parseExplicitRoleAssignments(cleanGoal, rosterItems)
  let plan = null
  if (useLlm && (strategy === 'auto' || strategy === 'build-review' || strategy === 'parallel')) {
    const rosterSummary = rosterItems
      .filter((a) => a.available && !a.depleted)
      .map((a) => ({ id: a.id, label: a.label, vendor: a.vendor, remainingPct: a.remainingPct, roles: a.roles }))
    const llmResult = await tryLlmDecompose({
      goal: cleanGoal,
      strategy,
      workspaceName,
      rosterSummary,
      bridgeUrl
    })
    if (llmResult && llmResult.tasks.length > 0) {
      const usedImplementVendors = []
      const assignedTasks = llmResult.tasks.map((t, idx) => {
        const pinnedId = explicitRoles[t.role]
        const exclude = crossVendor && t.role === 'review' && !pinnedId ? usedImplementVendors : []
        const picked = pickBestAgent(rosterItems, {
          role: t.role,
          excludeVendors: exclude,
          preferredIds: pinnedId ? [pinnedId] : idx === 0 ? preferredAgentIds : [],
          policy
        })
        if (t.role !== 'review') usedImplementVendors.push(picked.vendor)
        return {
          ...t,
          agentId: picked.id
        }
      })
      plan = {
        planner: 'llm',
        summary: llmResult.summary || `智能拆解为 ${assignedTasks.length} 个协作步骤`,
        tasks: assignedTasks
      }
    }
  }

  if (!plan) {
    plan = buildFallbackPlan({ goal: cleanGoal, strategy, rosterItems, preferredAgentIds, policy, explicitRoles })
  }

  return {
    id: `msn_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    goal: cleanGoal,
    strategy,
    worktreeSelector: worktreeSelector || 'active',
    workspaceName: workspaceName || '',
    projectId: projectId || null,
    planner: plan.planner,
    summary: plan.summary,
    status: 'draft',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    tasks: plan.tasks.map((t) => {
      const agent = ROSTER_BY_ID.get(t.agentId) || SUPER_AGENT_ROSTER[0]
      return {
        key: t.key,
        title: t.title,
        role: t.role,
        agentId: agent.id,
        agentLabel: agent.label,
        vendor: agent.vendor,
        orcaAgent: agent.orcaAgent,
        model: agent.model,
        surface: agent.surface,
        dependsOn: Array.isArray(t.dependsOn) ? t.dependsOn : [],
        prompt: t.prompt,
        status: 'pending', // pending | launching | working | done | failed | cancelled
        orcaSessionId: null,
        lastMessage: '',
        error: null,
        startedAt: null,
        finishedAt: null
      }
    })
  }
}

function loadMissionsSync(storePath = MISSIONS_STORE_PATH) {
  try {
    if (!fs.existsSync(storePath)) return []
    const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'))
    return Array.isArray(parsed?.missions) ? parsed.missions : []
  } catch {
    return []
  }
}

function saveMissionsSync(missions, storePath = MISSIONS_STORE_PATH) {
  fs.mkdirSync(path.dirname(storePath), { recursive: true })
  const tmp = `${storePath}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ updatedAt: Date.now(), missions: missions.slice(0, 40) }, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, storePath)
}

function extractSessionId(launchResult) {
  if (!launchResult || typeof launchResult !== 'object') return null
  const raw =
    launchResult.orcaSessionId ||
    launchResult.sessionId ||
    launchResult.session?.orcaSessionId ||
    launchResult.session?.id ||
    launchResult.chat?.orcaSessionId ||
    launchResult.id ||
    null
  if (!raw) return null
  const s = String(raw).trim()
  return s.startsWith('orca_session_id:') ? s : `orca_session_id:${s}`
}

function extractLastAssistantText(readRes, showRes) {
  if (typeof showRes?.lastAssistantMessage === 'string' && showRes.lastAssistantMessage.trim()) {
    return showRes.lastAssistantMessage.trim()
  }
  const entries = readRes?.entries || readRes?.messages || []
  if (Array.isArray(entries)) {
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i]
      if (!e) continue
      const role = e.role || e.sender || ''
      if (role === 'assistant' || role === 'agent') {
        const text = typeof e.text === 'string' ? e.text : typeof e.content === 'string' ? e.content : ''
        if (text.trim()) return text.trim()
      }
    }
  }
  return ''
}

/**
 * Fetch top relevant redacted long-term memories from memfw (strict fail-open).
 */
export async function fetchMemfwRecall({
  query,
  vaultRoot = DEFAULT_MEMFW_VAULT,
  limit = 3,
  timeoutMs = 4500,
  memfwRunner = null
} = {}) {
  const q = String(query || '').trim().slice(0, 180)
  if (!q) return { ok: false, count: 0, block: '', titles: [] }
  try {
    let data = null
    if (typeof memfwRunner === 'function') {
      data = await memfwRunner(q, { vaultRoot, limit, timeoutMs })
    } else {
      const bin = resolveMemfwBin()
      if (!bin || !fs.existsSync(vaultRoot)) return { ok: false, count: 0, block: '', titles: [] }
      const { stdout } = await execFileAsync(bin, ['recall', q, '-r', vaultRoot, '-n', String(limit), '--json'], {
        env: { ...process.env, PATH: DEFAULT_PATH },
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024
      })
      const trimmed = String(stdout || '').trim()
      if (!trimmed) return { ok: false, count: 0, block: '', titles: [] }
      data = JSON.parse(trimmed)
    }
    const hits = Array.isArray(data?.results) ? data.results.slice(0, limit) : []
    if (hits.length === 0) return { ok: true, count: 0, block: '', titles: [] }
    const titles = []
    const lines = []
    for (const h of hits) {
      const title = String(h?.title || h?.id || 'memory').trim()
      const snippet = String(h?.snippet || h?.summary || h?.content || '').trim().replace(/\s+/g, ' ').slice(0, 320)
      titles.push(title)
      lines.push(`- **${title}**：${snippet}`)
    }
    const block = `### memfw 相关长期记忆（已脱敏，供参考，以当前仓库为准）\n${lines.join('\n')}`.slice(0, 1400)
    return { ok: true, count: hits.length, block, titles }
  } catch {
    return { ok: false, count: 0, block: '', titles: [] }
  }
}

export function createSuperAgentManager({
  storePath = MISSIONS_STORE_PATH,
  snapshotPath = CODEXBAR_SNAPSHOT_PATH,
  policyPath = ROUTING_POLICY_PATH,
  projectStorePath = PROJECT_HUB_STORE_PATH,
  briefsDir = PROJECT_BRIEFS_DIR,
  memfwVaultRoot = DEFAULT_MEMFW_VAULT,
  memfwRunner = null,
  memfwAddRunner = null,
  onChange = null,
  onMissionSettled = null,
  onCircuitBreaker = null,
  diffCapturer = captureWorktreeDiffStat,
  orcaRunner = runOrcaJson,
  bridgeFetcher = globalThis.fetch,
  getFocusedWorkspace = null
} = {}) {
  let missions = loadMissionsSync(storePath)
  let cachedInstalled = null
  let cachedOcModels = null
  let cachedLocalQwenReachable = null
  let cachedAgentModels = {}
  let lastModelProbeAt = 0
  let cachedWorktrees = []
  let lastDiscoveryAt = 0
  let pollTimer = null
  let briefTimer = null
  let ticking = false
  let briefRefreshingId = null
  let circuitBreaker = { tripped: false, reason: null, at: null }

  function persistAndNotify() {
    try {
      saveMissionsSync(missions, storePath)
    } catch {
      // ignore disk errors
    }
    if (typeof onChange === 'function') {
      try {
        onChange(getSnapshot())
      } catch {
        // ignore
      }
    }
  }

  async function refreshEnvironment(force = false) {
    const now = Date.now()
    if (!force && lastDiscoveryAt > 0 && now - lastDiscoveryAt < 30_000) {
      return
    }
    const isLiveHost = orcaRunner === runOrcaJson
    const [instRes, ocRes, wtRes, repoRes, localQwenRes] = await Promise.allSettled([
      orcaRunner(['agent', 'installed'], { timeoutMs: 8000 }),
      orcaRunner(['agent', 'models', '--agent', 'opencode'], { timeoutMs: 12000 }),
      orcaRunner(['worktree', 'list'], { timeoutMs: 8000 }),
      orcaRunner(['repo', 'list'], { timeoutMs: 8000 }),
      isLiveHost ? probeLocalQwenReachable() : Promise.resolve(null)
    ])
    if (localQwenRes.status === 'fulfilled' && typeof localQwenRes.value === 'boolean') {
      cachedLocalQwenReachable = localQwenRes.value
    }
    if (instRes.status === 'fulfilled' && Array.isArray(instRes.value?.agents)) {
      cachedInstalled = instRes.value.agents.map((a) => a.id)
    }
    if (ocRes.status === 'fulfilled' && Array.isArray(ocRes.value?.models)) {
      cachedOcModels = ocRes.value.models.map((m) => m.id)
    }
    if (force || lastModelProbeAt === 0 || now - lastModelProbeAt > 5 * 60_000) {
      lastModelProbeAt = now
      const probeAgents = ['claude', 'codex', 'grok', 'dsh']
      const modelResults = await Promise.allSettled(
        probeAgents.map((aid) => orcaRunner(['agent', 'models', '--agent', aid], { timeoutMs: 8000 }))
      )
      const nextMap = { ...cachedAgentModels }
      for (let i = 0; i < probeAgents.length; i += 1) {
        const aid = probeAgents[i]
        const res = modelResults[i]
        if (res.status === 'fulfilled' && Array.isArray(res.value?.models) && res.value.models.length > 0) {
          nextMap[aid] = res.value.models.slice(0, 14).map((m) => {
            const identity = parseModelIdentity(m?.id)
            return {
              id: m.id,
              label: m.label || m.id,
              isDefault: Boolean(m.isDefault),
              ...(identity?.provider ? { provider: identity.provider } : {}),
              ...(identity?.model ? { model: identity.model } : {}),
              efforts: Array.isArray(m.efforts) ? m.efforts.map((e) => e?.value || e).filter(Boolean) : []
            }
          })
        }
      }
      // Best-effort `pi --list-models` for StepFun models (non-blocking)
      try {
        const { stdout } = await execFileAsync('pi', ['--list-models'], { timeout: 3000, env: { ...process.env, PATH: DEFAULT_PATH } })
        const piModels = []
        for (const line of String(stdout || '').split(/\r?\n/).slice(1)) {
          const cols = line.trim().split(/\s+/)
          if (cols.length >= 2 && cols[0] && cols[1] && !cols[0].startsWith('-')) {
            piModels.push({
              id: `${cols[0]}/${cols[1]}`,
              label: `${cols[1]}${cols[2] ? ` (${cols[2]})` : ''}`,
              efforts: cols[4] === 'yes' ? ['low', 'medium', 'high', 'xhigh', 'max'] : []
            })
          }
        }
        if (piModels.length > 0) nextMap.pi = piModels.slice(0, 14)
      } catch {
        // ignore if pi unavailable
      }
      cachedAgentModels = nextMap
    }
    const hiddenRepoIds = new Set()
    const hiddenRepoPaths = new Set()
    const repoNameById = new Map()
    if (repoRes.status === 'fulfilled' && Array.isArray(repoRes.value?.repos)) {
      for (const r of repoRes.value.repos) {
        if (!r || typeof r !== 'object') continue
        if (r.id && r.displayName) repoNameById.set(r.id, String(r.displayName).trim())
        if (r.hiddenAt) {
          if (r.id) hiddenRepoIds.add(r.id)
          if (r.path) hiddenRepoPaths.add(r.path)
        }
      }
    }
    if (wtRes.status === 'fulfilled' && Array.isArray(wtRes.value?.worktrees)) {
      const activeList = wtRes.value.worktrees.filter(
        (w) =>
          !w.isArchived &&
          !(w.repoId && hiddenRepoIds.has(w.repoId)) &&
          !(w.path && hiddenRepoPaths.has(w.path))
      )
      // On live hosts where real paths exist on disk, prune moved/deleted ghost worktrees;
      // keep synthetic mock paths intact in isolated unit tests.
      const hasRealDiskPaths = activeList.some((w) => w.path && fs.existsSync(w.path))
      const liveList = hasRealDiskPaths
        ? activeList.filter((w) => !w.path || fs.existsSync(w.path))
        : activeList
      cachedWorktrees = liveList.map((w) => {
        const base = path.basename(w.path || '')
        const rawName = String(w.displayName || '').trim()
        const remoteInfo = w.path ? readGitRemoteRepoName(w.path) : null
        const remoteRepoName = remoteInfo?.repoName || (w.repoId ? repoNameById.get(w.repoId) || null : null)
        const prettyName =
          formatWorktreeDisplayName({
            path: w.path,
            rawName,
            branch: w.branch || '',
            remoteRepoName
          }) || base || w.id
        return {
          id: w.id,
          repoId: w.repoId || null,
          path: w.path,
          displayName: prettyName,
          folderName: base,
          remoteRepoName,
          branch: w.branch || '',
          isMain: Boolean(w.isMainWorktree)
        }
      })
    }
    lastDiscoveryAt = now
  }

  function getRoster() {
    const policy = loadRoutingPolicy(policyPath)
    return buildQuotaAwareRoster({
      installedAgentIds: cachedInstalled,
      openCodeModelIds: cachedOcModels,
      localQwenReachable: cachedLocalQwenReachable,
      snapshotPath,
      policy
    })
  }

  function countActiveWorkers() {
    let n = 0
    for (const m of missions) {
      if (m.status !== 'running') continue
      for (const t of m.tasks || []) {
        if (t.status === 'working' || t.status === 'launching') n += 1
      }
    }
    return n
  }

  function countQueuedTasks() {
    let n = 0
    for (const m of missions) {
      if (m.status !== 'running') continue
      for (const t of m.tasks || []) {
        if (t.status === 'pending') n += 1
      }
    }
    return n
  }

  function tripCircuitBreaker(reason) {
    if (!circuitBreaker.tripped) {
      circuitBreaker = { tripped: true, reason, at: Date.now() }
      if (typeof onCircuitBreaker === 'function') {
        try {
          onCircuitBreaker(circuitBreaker)
        } catch {
          // ignore
        }
      }
    }
  }

  function attemptAutoFailover(mission, task, errMsg) {
    const policy = loadRoutingPolicy(policyPath)
    const maxRetries = Math.max(0, Number(policy.maxAutoFailoverRetries) || 0)
    const retriesDone = Number(task.failoverCount || 0)
    if (policy.autoPaused || retriesDone >= maxRetries) return false

    const failedVendors = Array.from(new Set([...(task.failedVendors || []), task.vendor].filter(Boolean)))
    const upstreamVendors =
      task.role === 'review' && policy.enforceCrossVendorReview !== false
        ? mission.tasks.filter((x) => x.key !== task.key && x.role !== 'review').map((x) => x.vendor)
        : []
    const excludeSet = buildExcludedVendorSet([
      ...failedVendors,
      ...upstreamVendors,
      ...(policy.disabledVendors || [])
    ])

    const roster = getRoster().items
    const candidates = roster.filter((a) => a.available && !a.depleted && !isAgentInVendorSet(a, excludeSet))
    if (candidates.length === 0) return false

    const nextAgent = pickBestAgent(candidates, { role: task.role, excludeVendors: [...excludeSet], policy })
    if (!nextAgent || isAgentInVendorSet(nextAgent, excludeSet)) return false

    const prevLabel = task.agentLabel || task.agentId
    task.failedVendors = failedVendors
    task.failoverCount = retriesDone + 1
    task.failoverNote = `自动换厂重试 #${task.failoverCount}：${prevLabel} (${String(errMsg || '失败').slice(0, 60)}) → ${nextAgent.label}`
    task.agentId = nextAgent.id
    task.agentLabel = nextAgent.label
    task.vendor = nextAgent.vendor
    task.orcaAgent = nextAgent.orcaAgent
    task.model = nextAgent.model
    task.surface = nextAgent.surface
    task.orcaSessionId = null
    task.status = 'pending'
    task.error = null
    task.lastMessage = task.failoverNote
    mission.updatedAt = Date.now()
    persistAndNotify()
    return true
  }

  function getSnapshot() {
    const policy = loadRoutingPolicy(policyPath)
    const roster = getRoster()
    const projects = listProjectsWithBriefs({ storePath: projectStorePath, briefsDir })
    return {
      roster: roster.items,
      quotaUpdatedAt: roster.updatedAt,
      policy,
      policyPath,
      agentModels: cachedAgentModels,
      circuitBreaker,
      runningWorkerCount: countActiveWorkers(),
      queuedTaskCount: countQueuedTasks(),
      projects,
      briefRefreshingId,
      worktrees: cachedWorktrees,
      missions: missions.slice(0, 20),
      activeCount: missions.filter((m) => m.status === 'running').length
    }
  }

  async function launchSubtask(mission, task, { focus = false } = {}) {
    const resolvedRoster = getRoster().items
    const agent =
      resolvedRoster.find((a) => a.id === task.agentId) ||
      ROSTER_BY_ID.get(task.agentId) ||
      SUPER_AGENT_ROSTER[0]
    task.agentId = agent.id
    task.agentLabel = agent.label
    task.vendor = agent.vendor
    task.orcaAgent = agent.orcaAgent
    task.model = agent.model
    task.surface = agent.surface
    task.status = 'launching'
    task.error = null
    task.startedAt = Date.now()
    mission.updatedAt = Date.now()
    persistAndNotify()

    // Inject async project brief + memfw long-term memory into root steps (dependsOn === 0)
    let enrichedPrompt = task.prompt
    if (task.dependsOn.length === 0) {
      if (mission.projectBrief?.content) {
        enrichedPrompt = `${enrichedPrompt}\n\n---\n### 异步项目简报（来自原生 Agent 跨端讨论 · 已脱敏）\n${mission.projectBrief.content.slice(0, 1500)}`
      }
      if (mission.memfwContext?.block) {
        enrichedPrompt = `${enrichedPrompt}\n\n---\n${mission.memfwContext.block}`
      }
    }
    if (task.dependsOn.length > 0) {
      const upstreamSummaries = task.dependsOn
        .map((depKey) => mission.tasks.find((t) => t.key === depKey))
        .filter((d) => d && (d.lastMessage || d.diffStat))
        .map((d) => {
          const parts = [`### 前置步骤「${d.title}」（${d.agentLabel}）汇报：`]
          if (d.isolatedWorktreePath) parts.push(`独立 Worktree：\`${d.isolatedWorktreePath}\``)
          if (d.lastMessage) parts.push(d.lastMessage.slice(0, 2200))
          if (d.diffStat) parts.push(`\`\`\`\n${d.diffStat}\n\`\`\``)
          return parts.join('\n')
        })
      if (upstreamSummaries.length > 0) {
        enrichedPrompt = `${task.prompt}\n\n---\n${upstreamSummaries.join('\n\n')}`
      }
    }
    if (task.role === 'review' && !/VERDICT\s*:/i.test(enrichedPrompt)) {
      enrichedPrompt = `${enrichedPrompt}\n\n请在回复最后单独一行明确输出：\`VERDICT: APPROVE\`（通过）或 \`VERDICT: CHANGES_REQUESTED\`（需回炉修复，并列出必改项）。`
    }
    if (agent.kind !== 'direct-bridge') {
      const opsGuidance = buildOpsRoutingGuidance(mission.goal, task.prompt)
      if (opsGuidance && !enrichedPrompt.includes('执行平面与跨机路由规范')) {
        enrichedPrompt = `${enrichedPrompt}\n\n---\n${opsGuidance}`
      }
    }

    // Parallel worktree isolation: for secondary root steps in `parallel` strategy, create a dedicated Orca worktree (fail-open)
    // Skip for cloud-only direct-bridge agents (e.g. Manus) that do not operate on local git worktrees
    // Resolve concrete --worktree selector (plugin worker cwd is "/", so never leave "active" unresolved!)
    const rawSelector = task.worktreeSelector || mission.worktreeSelector || 'active'
    let targetWorktreeSelector =
      resolveTargetWorktreeSelector({
        selector: rawSelector,
        goal: mission.goal,
        worktrees: cachedWorktrees,
        focusedWorkspace: typeof getFocusedWorkspace === 'function' ? getFocusedWorkspace() : null
      }) || rawSelector
    const policy = loadRoutingPolicy(policyPath)
    if (
      agent.kind !== 'direct-bridge' &&
      mission.strategy === 'parallel' &&
      policy.isolateParallelWorktrees !== false &&
      task.dependsOn.length === 0 &&
      !task.isolatedWorktreePath &&
      !task.worktreeSelector
    ) {
      const rootTasks = mission.tasks.filter((t) => t.dependsOn.length === 0)
      const rootIndex = rootTasks.findIndex((t) => t.key === task.key)
      if (rootIndex > 0) {
        const wtMatch =
          mission.worktreeSelector?.startsWith('id:')
            ? cachedWorktrees.find((w) => w.id === mission.worktreeSelector.slice(3))
            : cachedWorktrees[0]
        if (wtMatch?.path) {
          try {
            const wtName = `sa-${mission.id.slice(-6)}-${task.key}`.replace(/[^a-zA-Z0-9_-]/g, '-')
            const createArgs = ['worktree', 'create', '--repo', `path:${wtMatch.path}`, '--name', wtName, '--setup', 'skip']
            if (wtMatch.id) {
              createArgs.push('--parent-worktree', `id:${wtMatch.id}`)
            } else {
              createArgs.push('--no-parent')
            }
            const created = await orcaRunner(createArgs, { timeoutMs: 20_000 })
            const wt = created?.worktree || created?.result?.worktree || created
            if (wt?.id || wt?.path) {
              task.isolatedWorktreePath = wt.path || null
              task.worktreeSelector = wt.id ? `id:${wt.id}` : `path:${wt.path}`
              task.isIsolatedChildWorktree = true
              targetWorktreeSelector = task.worktreeSelector
            }
          } catch {
            // Strictly fail-open: fall back to shared mission worktree
          }
        }
      }
    }

    if (targetWorktreeSelector && targetWorktreeSelector !== 'active' && !task.worktreeSelector) {
      task.worktreeSelector = targetWorktreeSelector
    }

    // Direct-bridge execution path (e.g. Manus Cloud Agent via local 127.0.0.1:8093/manus API v2)
    // Avoids double-agent nesting (no Goose/OpenCode shell) and feeds report directly into downstream tasks
    if (agent.kind === 'direct-bridge' && agent.bridgeUrl) {
      const bridgeSessionId = `bridge:${agent.id}-${Date.now().toString(36)}`
      task.orcaSessionId = bridgeSessionId
      task.status = 'working'
      task.lastMessage = `已直连 ${agent.label}（免套壳云端执行中，完成后自动回传结果…）`
      mission.updatedAt = Date.now()
      const setArgs = buildWorktreeSetArgs({
        selector: targetWorktreeSelector,
        status: 'in-progress',
        comment: `⚡ Super-Agent (${agent.label} 直连): ${mission.goal}`
      })
      if (setArgs) {
        orcaRunner(setArgs, { timeoutMs: 6000 }).catch(() => {})
      }
      persistAndNotify()

      Promise.resolve()
        .then(async () => {
          if (typeof bridgeFetcher !== 'function') {
            throw new Error('direct-bridge fetch unavailable')
          }
          const resp = await bridgeFetcher(agent.bridgeUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: agent.bridgeModel || agent.model || agent.id,
              stream: false,
              messages: [
                {
                  role: 'system',
                  content: '你是只读云端深度调研 Agent。请直接产出结构化、带来源依据的调研结论与可执行建议（不要尝试修改本地文件）。'
                },
                { role: 'user', content: enrichedPrompt }
              ]
            }),
            signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
              ? AbortSignal.timeout(600_000)
              : undefined
          })
          if (!resp?.ok) {
            const body = await resp?.text?.().catch(() => '')
            throw new Error(`HTTP ${resp?.status || 0}${body ? `: ${body.slice(0, 180)}` : ''}`)
          }
          const payload = await resp.json()
          const content = String(
            payload?.choices?.[0]?.message?.content ||
            payload?.output_text ||
            payload?.result ||
            ''
          ).trim()
          if (!content) {
            throw new Error('直连桥接返回空内容')
          }
          if (mission.status === 'cancelled') return
          task.status = 'done'
          task.finishedAt = Date.now()
          task.lastMessage = content.slice(0, 4000)
          mission.updatedAt = Date.now()
          recomputeMissionStatus(mission)
          persistAndNotify()
          await advanceMission(mission, { focusFirst: false })
        })
        .catch(async (err) => {
          if (mission.status === 'cancelled') return
          const errText = String(err?.message || err).slice(0, 260)
          if (attemptAutoFailover(mission, task, errText)) {
            await advanceMission(mission, { focusFirst: false })
            return
          }
          task.status = 'failed'
          task.error = errText
          task.finishedAt = Date.now()
          mission.updatedAt = Date.now()
          recomputeMissionStatus(mission)
          persistAndNotify()
        })

      return { ok: true, sessionId: bridgeSessionId, directBridge: true }
    }

    const buildLaunchArgs = (surfaceOverride = undefined) => {
      const nextArgs = ['agent', 'launch', '--agent', agent.orcaAgent]
      const chosenSurface = surfaceOverride !== undefined ? surfaceOverride : agent.surface
      if (chosenSurface === 'chat' || chosenSurface === 'terminal') {
        nextArgs.push('--surface', chosenSurface)
      }
      nextArgs.push('--prompt', enrichedPrompt)
      if (agent.model) {
        nextArgs.push('--model', agent.model)
      }
      if (targetWorktreeSelector && targetWorktreeSelector !== 'active') {
        nextArgs.push('--worktree', targetWorktreeSelector)
      }
      if (focus) {
        nextArgs.push('--focus')
      }
      return nextArgs
    }

    const args = buildLaunchArgs()

    try {
      let res
      try {
        res = await orcaRunner(args, { timeoutMs: 30_000 })
      } catch (firstErr) {
        const msg = String(firstErr?.message || firstErr)
        const isSurfaceErr =
          firstErr?.code === 'agent_launch_surface_unavailable' ||
          /can't open as a chat|Start it in a terminal instead|agent_launch_surface_unavailable/i.test(msg)
        if (isSurfaceErr && agent.surface !== 'terminal') {
          task.surface = 'terminal'
          res = await orcaRunner(buildLaunchArgs('terminal'), { timeoutMs: 30_000 })
        } else {
          throw firstErr
        }
      }
      const sessionId = extractSessionId(res)
      task.orcaSessionId = sessionId
      const launchAcpRuntime =
        parseAcpConfigOptionsRuntimeModel(res?.configOptionUpdate) ||
        parseAcpConfigOptionsRuntimeModel({ configOptions: res?.configOptions }) ||
        parseAcpConfigOptionsRuntimeModel({ configOptions: res?.reportedOptions?.configOptions })
      const launchModel = launchAcpRuntime?.model || res?.reportedOptions?.model || res?.runtimeModel?.model
      if (launchModel) {
        const identity = parseModelIdentity(launchModel)
        task.modelUsed = identity?.model || launchModel
        task.modelProvider = launchAcpRuntime?.provider || res?.runtimeModel?.provider || identity?.provider || ''
        task.modelSource = launchAcpRuntime?.source || res?.runtimeModel?.source || 'orca-session'
      }
      task.status = 'working'
      task.lastMessage = sessionId ? `已在 Orca 启动 ${agent.label}（${sessionId.slice(0, 28)}…）` : `已在 Orca 启动 ${agent.label}`
      mission.updatedAt = Date.now()
      // Fail-open: enrich Orca left-sidebar worktree with live status, readable name (for child worktrees), and task summary
      const setArgs = buildWorktreeSetArgs({
        selector: targetWorktreeSelector,
        status: 'in-progress',
        displayName: task.isIsolatedChildWorktree ? `⚡ ${task.title || mission.goal}` : null,
        comment: `⚡ Super-Agent (${agent.label}): ${mission.goal}`
      })
      if (setArgs) {
        orcaRunner(setArgs, { timeoutMs: 6000 }).catch(() => {})
      }
      persistAndNotify()
      ensurePoller()
      return { ok: true, sessionId }
    } catch (err) {
      const errText = String(err?.message || err).slice(0, 260)
      if (attemptAutoFailover(mission, task, errText)) {
        return { ok: false, failedOver: true, error: errText }
      }
      task.status = 'failed'
      task.error = errText
      task.finishedAt = Date.now()
      mission.updatedAt = Date.now()
      recomputeMissionStatus(mission)
      persistAndNotify()
      return { ok: false, error: task.error }
    }
  }

  function recomputeMissionStatus(mission) {
    if (mission.status === 'cancelled' || mission.status === 'draft') return
    const prevStatus = mission.status
    const statuses = mission.tasks.map((t) => t.status)
    if (statuses.every((s) => s === 'done')) {
      mission.status = 'done'
    } else if (statuses.some((s) => s === 'working' || s === 'launching' || s === 'pending')) {
      // Check if remaining pending tasks are blocked by a failed upstream
      const failedKeys = new Set(mission.tasks.filter((t) => t.status === 'failed').map((t) => t.key))
      const anyActive = statuses.some((s) => s === 'working' || s === 'launching')
      const anyLaunchable = mission.tasks.some(
        (t) =>
          t.status === 'pending' &&
          t.dependsOn.every((dep) => mission.tasks.find((x) => x.key === dep)?.status === 'done')
      )
      if (!anyActive && !anyLaunchable && failedKeys.size > 0) {
        mission.status = 'failed'
      } else {
        mission.status = 'running'
      }
    } else if (statuses.some((s) => s === 'failed')) {
      mission.status = 'failed'
    }
    if (prevStatus === 'running' && (mission.status === 'done' || mission.status === 'failed')) {
      // Fail-open: update Orca left-sidebar worktree status, PR link, summary comment, and unread dot
      const agentsUsed = Array.from(new Set(mission.tasks.map((t) => t.agentLabel).filter(Boolean))).join(' + ')
      const prNumber = extractPrNumber(mission.prRefs)
      const selectors = Array.from(
        new Set([mission.worktreeSelector, ...mission.tasks.map((t) => t.worktreeSelector)].filter((s) => s && s !== 'active'))
      )
      for (const sel of selectors) {
        const settleArgs = buildWorktreeSetArgs({
          selector: sel,
          status: mission.status === 'done' ? 'in-review' : 'in-progress',
          comment:
            mission.status === 'done'
              ? `✅ Super-Agent 已完成 (${agentsUsed || '多智能体'}): ${mission.goal}`
              : `⚠️ Super-Agent 执行中断 (${agentsUsed || '多智能体'}): ${mission.goal}`,
          prNumber,
          unread: true
        })
        if (settleArgs) {
          orcaRunner(settleArgs, { timeoutMs: 6000 }).catch(() => {})
        }
      }
      if (typeof onMissionSettled === 'function') {
        try {
          onMissionSettled(mission)
        } catch {
          // ignore
        }
      }
    }
  }

  async function advanceMission(mission, { focusFirst = false, bypassPause = false } = {}) {
    if (mission.status === 'cancelled') return
    mission.status = 'running'
    const policy = loadRoutingPolicy(policyPath)
    if (!bypassPause && (policy.autoPaused || circuitBreaker.tripped)) {
      recomputeMissionStatus(mission)
      persistAndNotify()
      return
    }

    const roster = getRoster().items
    const pendingTasks = mission.tasks.filter((t) => t.status === 'pending')
    const needsLocalCoding = pendingTasks.some((t) => {
      const entry = roster.find((a) => a.id === t.agentId)
      return !entry?.cloudOnly
    })
    const healthyPool = roster.filter((a) => a.available && !a.depleted && (!needsLocalCoding || !a.cloudOnly))
    if (healthyPool.length === 0) {
      tripCircuitBreaker(`全部可用模型均已触发 ≥${policy.quotaHardStopPct}% 额度熔断红线`)
      recomputeMissionStatus(mission)
      persistAndNotify()
      return
    }

    const maxWorkers = Math.max(1, Number(policy.maxConcurrentWorkers) || 2)
    let launchedAny = false
    for (const task of mission.tasks) {
      if (task.status !== 'pending') continue
      if (countActiveWorkers() >= maxWorkers) break
      const depsDone = task.dependsOn.every((depKey) => {
        const dep = mission.tasks.find((x) => x.key === depKey)
        return dep && dep.status === 'done'
      })
      if (depsDone) {
        let res = await launchSubtask(mission, task, { focus: focusFirst && !launchedAny })
        // If auto-failover swapped this task to a healthy alternate vendor, keep trying up to maxAutoFailoverRetries
        while (res?.failedOver && task.status === 'pending' && countActiveWorkers() < maxWorkers) {
          res = await launchSubtask(mission, task, { focus: false })
        }
        launchedAny = true
      }
    }
    recomputeMissionStatus(mission)
    persistAndNotify()
  }

  async function drainQueue({ focusFirst = false } = {}) {
    const policy = loadRoutingPolicy(policyPath)
    if (policy.autoPaused || circuitBreaker.tripped) return
    const runningMissions = missions.filter((m) => m.status === 'running')
    // Drain oldest queued running missions first (FIFO fairness)
    for (let i = runningMissions.length - 1; i >= 0; i--) {
      if (countActiveWorkers() >= policy.maxConcurrentWorkers) break
      await advanceMission(runningMissions[i], { focusFirst })
    }
  }

  function queueRemediationRound(mission, reviewTask, { auto = false } = {}) {
    const policy = loadRoutingPolicy(policyPath)
    const nextRound = Number(mission.remediateRounds || 0) + 1
    const origImpl = mission.tasks.find((x) => x.role === 'implement') || mission.tasks[0]
    const roster = getRoster().items

    // Prefer original implementer if still healthy; otherwise pick best available builder
    let fixAgent = origImpl ? roster.find((a) => a.id === origImpl.agentId && a.available && !a.depleted) : null
    if (!fixAgent) {
      fixAgent = pickBestAgent(roster, {
        role: 'implement',
        excludeVendors: policy.enforceCrossVendorReview !== false && reviewTask?.vendor ? [reviewTask.vendor] : [],
        policy
      })
    }
    const reReviewer = pickBestAgent(roster, {
      role: 'review',
      excludeVendors: policy.enforceCrossVendorReview !== false ? [fixAgent.vendor] : [],
      policy
    })

    const fixKey = `fix_r${nextRound}`
    const revKey = `rev_r${nextRound}`
    const critique = String(reviewTask?.lastMessage || '复核指出需要修改的问题，请检查当前工作区改动与测试。').slice(0, 2200)

    const fixTask = {
      key: fixKey,
      title: `回炉修复 #${nextRound}${auto ? ' (自动)' : ''}`,
      role: 'implement',
      agentId: fixAgent.id,
      agentLabel: fixAgent.label,
      vendor: fixAgent.vendor,
      orcaAgent: fixAgent.orcaAgent,
      model: fixAgent.model,
      surface: fixAgent.surface,
      dependsOn: reviewTask ? [reviewTask.key] : [],
      prompt: `跨厂复核（${reviewTask?.agentLabel || 'Reviewer'}）发现以下需要修复的问题，请按意见修复并补齐验证：\n\n${critique}\n\n原任务目标：${mission.goal}`,
      status: 'pending',
      orcaSessionId: null,
      lastMessage: '',
      error: null,
      startedAt: null,
      finishedAt: null
    }
    const reReviewTask = {
      key: revKey,
      title: `二次跨厂复核 #${nextRound}`,
      role: 'review',
      agentId: reReviewer.id,
      agentLabel: reReviewer.label,
      vendor: reReviewer.vendor,
      orcaAgent: reReviewer.orcaAgent,
      model: reReviewer.model,
      surface: reReviewer.surface,
      dependsOn: [fixKey],
      prompt: `请复核第 ${nextRound} 轮回炉修复是否完整解决了上一轮提出的所有问题并验证测试通过。\n\n原任务目标：${mission.goal}`,
      status: 'pending',
      orcaSessionId: null,
      lastMessage: '',
      error: null,
      startedAt: null,
      finishedAt: null
    }

    mission.tasks.push(fixTask, reReviewTask)
    mission.remediateRounds = nextRound
    mission.status = 'running'
    mission.reviewVerdict = 'remediating'
    mission.updatedAt = Date.now()
    return { fixTask, reReviewTask }
  }

  async function remediateMission(missionId, reviewTaskKey = null) {
    const mission = missions.find((m) => m.id === missionId)
    if (!mission) throw new Error('找不到该协作任务')
    const reviewTasks = mission.tasks.filter((t) => t.role === 'review')
    const targetReview =
      (reviewTaskKey ? mission.tasks.find((t) => t.key === reviewTaskKey) : null) ||
      reviewTasks[reviewTasks.length - 1] ||
      mission.tasks[mission.tasks.length - 1]
    queueRemediationRound(mission, targetReview, { auto: false })
    await advanceMission(mission, { focusFirst: true, bypassPause: true })
    return { ok: true, mission, snapshot: getSnapshot() }
  }

  async function readTerminalScreenFallback(mission, task, showRes = null) {
    try {
      let handle = showRes?.terminal?.handle || showRes?.handle || task.terminalHandle || null
      if (!handle) {
        const wtSel = task.worktreeSelector || mission.worktreeSelector
        const listArgs = ['terminal', 'list']
        if (wtSel && wtSel !== 'active') listArgs.push('--worktree', wtSel)
        const listRes = await orcaRunner(listArgs, { timeoutMs: 8000 })
        const terms = Array.isArray(listRes?.terminals) ? listRes.terminals : []
        const paneKey = String(showRes?.paneKey || showRes?.agent?.paneKey || '')
        const matched =
          (paneKey && terms.find((t) => paneKey.includes(t.tabId) || paneKey.includes(t.leafId))) ||
          terms.find((t) => t.agentIdentity === task.orcaAgent && !t.orphaned) ||
          terms.find((t) => t.agentIdentity === task.orcaAgent)
        handle = matched?.handle || null
      }
      if (!handle) return ''
      task.terminalHandle = handle
      const termRes = await orcaRunner(['terminal', 'read', '--terminal', handle, '--screen'], { timeoutMs: 8000 })
      const tail = termRes?.terminal?.tail || termRes?.tail
      if (Array.isArray(tail)) {
        const cleaned = tail
          .map((l) => String(l ?? '').trimEnd())
          .filter((l) => l.trim() && !/^[─━═]{8,}$/.test(l.trim()))
        return cleaned.join('\n').trim()
      }
      return String(termRes?.terminal?.text || termRes?.text || '').trim()
    } catch {
      return ''
    }
  }

  async function tickMissions() {
    if (ticking) return
    const runningMissions = missions.filter((m) => m.status === 'running')
    if (runningMissions.length === 0) {
      stopPoller()
      return
    }
    ticking = true
    try {
      for (const mission of runningMissions) {
        let changed = false
        for (const task of mission.tasks) {
          if (task.status !== 'working' || !task.orcaSessionId) continue
          if (task.surface === 'bridge' || String(task.orcaSessionId).startsWith('bridge:')) continue
          try {
            const showRes = await orcaRunner(['agent', 'show', task.orcaSessionId], { timeoutMs: 8000 })
            if (task.agentId === 'dsh') {
              const wtPath =
                task.isolatedWorktreePath ||
                (mission.worktreeSelector?.startsWith('path:')
                  ? mission.worktreeSelector.slice(5)
                  : mission.worktreeSelector?.startsWith('id:')
                    ? cachedWorktrees.find((w) => w.id === mission.worktreeSelector.slice(3))?.path
                    : cachedWorktrees[0]?.path)
              const runtime = readDshRuntimeModel({ sessionId: task.orcaSessionId, cwd: wtPath || '' })
              if (runtime && (task.modelUsed !== runtime.model || task.modelProvider !== runtime.provider || task.modelSource !== runtime.source)) {
                task.modelUsed = runtime.model
                task.modelProvider = runtime.provider
                task.modelSource = runtime.source
                changed = true
              }
            } else {
              // Prefer ACP's current config-option frame. It reports the live route selection;
              // catalog/default entries and the roster's configured model are not proof of use.
              const acpRuntime =
                parseAcpConfigOptionsRuntimeModel(showRes?.configOptionUpdate) ||
                parseAcpConfigOptionsRuntimeModel(showRes?.agent?.configOptionUpdate) ||
                parseAcpConfigOptionsRuntimeModel({ configOptions: showRes?.configOptions }) ||
                parseAcpConfigOptionsRuntimeModel({ configOptions: showRes?.agent?.configOptions }) ||
                parseAcpConfigOptionsRuntimeModel({ configOptions: showRes?.reportedOptions?.configOptions })
              const runtime = acpRuntime || showRes?.runtimeModel || showRes?.agent?.runtimeModel
              const modelUsed = runtime?.model || runtime?.modelUsed || showRes?.modelUsed || showRes?.reportedOptions?.model
              if (modelUsed) {
                const identity = parseModelIdentity(modelUsed)
                const provider = runtime?.provider || showRes?.modelProvider || identity?.provider || ''
                const source = runtime?.source || showRes?.modelSource || (acpRuntime ? 'acp-config-option' : 'orca-session')
                if (task.modelUsed !== (identity?.model || modelUsed) || task.modelProvider !== provider || task.modelSource !== source) {
                  task.modelUsed = identity?.model || modelUsed
                  task.modelProvider = provider
                  task.modelSource = source
                  changed = true
                }
              }
            }
            const state = String(showRes?.state || showRes?.agent?.state || '').toLowerCase()
            let readRes = null
            if (state === 'idle' || state === 'done' || state === 'completed' || state === 'stopped' || state === 'error') {
              try {
                readRes = await orcaRunner(['agent', 'read', task.orcaSessionId, '--limit', '6'], { timeoutMs: 8000 })
              } catch {
                // ignore
              }
            }
            let latestText = extractLastAssistantText(readRes, showRes)
            if (
              !latestText &&
              ['idle', 'done', 'completed', 'stopped', 'error'].includes(state) &&
              (task.surface === 'terminal' || String(showRes?.kind || showRes?.agent?.kind || '').toLowerCase() === 'terminal')
            ) {
              latestText = await readTerminalScreenFallback(mission, task, showRes)
            }
            if (latestText && latestText !== task.lastMessage) {
              task.lastMessage = latestText.slice(0, 3000)
              changed = true
            }
            // Only mark done if at least 4 seconds have elapsed since launch and state settled
            const elapsed = Date.now() - (task.startedAt || 0)
            if (elapsed >= 4000 && ['idle', 'done', 'completed', 'stopped'].includes(state)) {
              task.status = 'done'
              task.finishedAt = Date.now()
              // Capture compact git diff stat for non-review steps to feed into downstream cross-vendor review
              if (task.role !== 'review' && typeof diffCapturer === 'function') {
                const wtPath =
                  task.isolatedWorktreePath ||
                  (mission.worktreeSelector?.startsWith('path:')
                    ? mission.worktreeSelector.slice(5)
                    : mission.worktreeSelector?.startsWith('id:')
                      ? cachedWorktrees.find((w) => w.id === mission.worktreeSelector.slice(3))?.path
                      : cachedWorktrees[0]?.path)
                if (wtPath) {
                  try {
                    const diffStat = await diffCapturer(wtPath)
                    if (diffStat) task.diffStat = diffStat
                  } catch {
                    // fail-open
                  }
                }
              }
              // Auto-extract GitHub PR/Issue URLs and attach as Orca workspace references (best-effort)
              const refUrls = extractReferenceUrls(task.lastMessage)
              if (refUrls.length > 0) {
                task.referenceUrls = refUrls
                const refWtSel = task.worktreeSelector || mission.worktreeSelector
                for (const url of refUrls.slice(0, 2)) {
                  const refArgs = ['reference', 'add', url]
                  if (refWtSel && refWtSel !== 'active') refArgs.push('--worktree', refWtSel)
                  await orcaRunner(refArgs, { timeoutMs: 6000 }).catch(() => {})
                }
              }
              if (task.role === 'review') {
                task.reviewVerdict = parseReviewVerdict(task.lastMessage)
                mission.reviewVerdict = task.reviewVerdict
                const policy = loadRoutingPolicy(policyPath)
                const shouldAutoIterate = Boolean(mission.autoIterate || policy.autoFixOnReviewReject)
                const maxRounds = mission.autoIterate
                  ? Math.max(2, Number(policy.maxAutoRemediateRounds || 1))
                  : Number(policy.maxAutoRemediateRounds || 0)
                if (
                  task.reviewVerdict === 'changes_requested' &&
                  shouldAutoIterate &&
                  Number(mission.remediateRounds || 0) < maxRounds
                ) {
                  queueRemediationRound(mission, task, { auto: true })
                }
              }
              changed = true
            } else if (state === 'error' || state === 'failed') {
              const errMsg = latestText || 'Agent 执行出错'
              if (!attemptAutoFailover(mission, task, errMsg)) {
                task.status = 'failed'
                task.error = errMsg
                task.finishedAt = Date.now()
              }
              changed = true
            }
          } catch {
            // Keep working status on transient RPC error
          }
        }
        if (changed) {
          mission.updatedAt = Date.now()
          await advanceMission(mission, { focusFirst: false })
        }
      }
      // After ticking active missions, fill any freed concurrency slots across queued missions
      await drainQueue({ focusFirst: false })
    } finally {
      ticking = false
      if (!missions.some((m) => m.status === 'running')) {
        stopPoller()
      }
    }
  }

  function ensurePoller() {
    if (pollTimer) return
    pollTimer = setInterval(() => {
      tickMissions().catch(() => {})
    }, 6000)
  }

  function stopPoller() {
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
  }

  // Resume poller if any persisted mission was still running
  if (missions.some((m) => m.status === 'running')) {
    ensurePoller()
  }

  return {
    refreshEnvironment,
    getSnapshot,

    async plan({
      goal,
      strategy = 'auto',
      worktreeSelector = 'active',
      projectId = null,
      preferredAgentIds = [],
      useLlm = true
    }) {
      await refreshEnvironment(false)
      const policy = loadRoutingPolicy(policyPath)
      const roster = getRoster()
      const wt = cachedWorktrees.find(
        (w) => `id:${w.id}` === worktreeSelector || w.id === worktreeSelector || w.path === worktreeSelector
      )
      const resolvedProjId = projectId || (wt?.path ? matchProjectForWorktreePath(wt.path, projectStorePath)?.id : null)
      return planSuperAgentMission({
        goal,
        strategy,
        worktreeSelector: worktreeSelector || 'active',
        workspaceName: wt?.displayName || '',
        projectId: resolvedProjId,
        rosterItems: roster.items,
        preferredAgentIds,
        policy,
        useLlm
      })
    },

    async startMission(draftOrParams, { focusFirst = true, injectMemfw = undefined } = {}) {
      await refreshEnvironment(false)
      let mission = draftOrParams
      const wantContext =
        typeof injectMemfw === 'boolean'
          ? injectMemfw
          : draftOrParams?.injectMemfw !== false
      if (!mission?.tasks || !Array.isArray(mission.tasks)) {
        mission = await this.plan(draftOrParams)
      }
      if (draftOrParams?.autoIterate === true) {
        mission.autoIterate = true
      }
      if (wantContext) {
        // 1. Attach pre-computed async Project Brief (<1ms local disk read!)
        const wt = cachedWorktrees.find(
          (w) => `id:${w.id}` === mission.worktreeSelector || w.id === mission.worktreeSelector || w.path === mission.worktreeSelector
        )
        const targetProjId =
          mission.projectId ||
          draftOrParams?.projectId ||
          (wt?.path ? matchProjectForWorktreePath(wt.path, projectStorePath)?.id : null)
        if (targetProjId) {
          mission.projectId = targetProjId
          const brief = readProjectBrief(targetProjId, briefsDir)
          if (brief?.content) {
            mission.projectBrief = {
              projectId: targetProjId,
              sessionCount: brief.sessionCount,
              updatedAt: brief.updatedAt,
              content: brief.content
            }
          }
        }
        // 2. Attach relevant memfw long-term memories (fail-open)
        if (!mission.memfwContext) {
          const recalled = await fetchMemfwRecall({
            query: mission.goal,
            vaultRoot: memfwVaultRoot,
            limit: 3,
            memfwRunner
          })
          if (recalled.count > 0) {
            mission.memfwContext = {
              count: recalled.count,
              titles: recalled.titles,
              block: recalled.block
            }
          }
        }
      }
      // Normalize agent assignments if user edited agentId in preview
      for (const t of mission.tasks) {
        const a = ROSTER_BY_ID.get(t.agentId)
        if (a) {
          t.agentLabel = a.label
          t.vendor = a.vendor
          t.orcaAgent = a.orcaAgent
          t.model = a.model
          t.surface = a.surface
        }
      }
      mission.status = 'running'
      mission.updatedAt = Date.now()
      missions = [mission, ...missions.filter((m) => m.id !== mission.id)].slice(0, 40)
      persistAndNotify()
      await advanceMission(mission, { focusFirst })
      return mission
    },

    async sendFollowup(missionId, taskKey, text) {
      const m = missions.find((x) => x.id === missionId)
      const t = m?.tasks.find((x) => x.key === taskKey)
      if (!t?.orcaSessionId) throw new Error('该子任务尚未绑定 Orca 会话')
      const res = await orcaRunner(['agent', 'send', t.orcaSessionId, String(text || '').trim()], { timeoutMs: 15_000 })
      t.status = 'working'
      t.finishedAt = null
      m.status = 'running'
      m.updatedAt = Date.now()
      persistAndNotify()
      ensurePoller()
      return { ok: true, result: res }
    },

    async readTaskOutput(missionId, taskKey) {
      const m = missions.find((x) => x.id === missionId)
      const t = m?.tasks.find((x) => x.key === taskKey)
      if (!t?.orcaSessionId) throw new Error('该子任务尚未绑定 Orca 会话')
      const [showRes, readRes] = await Promise.allSettled([
        orcaRunner(['agent', 'show', t.orcaSessionId], { timeoutMs: 8000 }),
        orcaRunner(['agent', 'read', t.orcaSessionId, '--limit', '12'], { timeoutMs: 8000 })
      ])
      const text = extractLastAssistantText(
        readRes.status === 'fulfilled' ? readRes.value : null,
        showRes.status === 'fulfilled' ? showRes.value : null
      )
      if (text) {
        t.lastMessage = text.slice(0, 3000)
        m.updatedAt = Date.now()
        persistAndNotify()
      }
      return {
        ok: true,
        state: showRes.status === 'fulfilled' ? showRes.value?.state : null,
        text,
        entries: readRes.status === 'fulfilled' ? (readRes.value?.entries || readRes.value?.messages || []) : []
      }
    },

    async retryTask(missionId, taskKey) {
      const m = missions.find((x) => x.id === missionId)
      const t = m?.tasks.find((x) => x.key === taskKey)
      if (!m || !t) throw new Error('找不到目标子任务')
      t.status = 'pending'
      t.error = null
      t.orcaSessionId = null
      m.status = 'running'
      await advanceMission(m, { focusFirst: true })
      return m
    },

    cancelMission(missionId) {
      const m = missions.find((x) => x.id === missionId)
      if (!m) return { ok: false }
      m.status = 'cancelled'
      for (const t of m.tasks) {
        if (t.status === 'pending' || t.status === 'launching') t.status = 'cancelled'
      }
      m.updatedAt = Date.now()
      persistAndNotify()
      return { ok: true }
    },

    deleteMission(missionId) {
      missions = missions.filter((m) => m.id !== missionId)
      persistAndNotify()
      return { ok: true }
    },

    async refreshBrief(projectId, { force = true } = {}) {
      if (!projectId) return { ok: false, error: '请选择目标项目' }
      briefRefreshingId = projectId
      persistAndNotify()
      try {
        const res = await refreshProjectBrief(projectId, {
          force,
          vaultRoot: memfwVaultRoot,
          storePath: projectStorePath,
          briefsDir
        })
        return { ...res, snapshot: getSnapshot() }
      } finally {
        briefRefreshingId = null
        persistAndNotify()
      }
    },

    async registerFolder({ dirPath, name, keywords }) {
      const res = await registerLocalFolderProject({
        dirPath,
        name,
        keywords,
        registerInOrca: true,
        storePath: projectStorePath
      })
      await refreshEnvironment(true).catch(() => {})
      persistAndNotify()
      return { ...res, snapshot: getSnapshot() }
    },

    initRoutingPolicy() {
      const res = ensureRoutingPolicyFile(policyPath)
      return { ok: true, ...res, policy: loadRoutingPolicy(policyPath) }
    },

    async updateRoutingPolicy(patch) {
      const policy = saveRoutingPolicy(patch, policyPath)
      if (!policy.autoPaused && !circuitBreaker.tripped) {
        await drainQueue({ focusFirst: false })
      }
      persistAndNotify()
      return { ok: true, policy, snapshot: getSnapshot() }
    },

    async resetCircuitBreaker() {
      circuitBreaker = { tripped: false, reason: null, at: null }
      await drainQueue({ focusFirst: false })
      persistAndNotify()
      return { ok: true, snapshot: getSnapshot() }
    },

    drainQueue,
    remediateMission,

    readBrief(projectId) {
      const brief = readProjectBrief(projectId, briefsDir)
      return { ok: Boolean(brief), brief }
    },

    async saveMissionToMemfw(missionId) {
      const m = missions.find((x) => x.id === missionId)
      if (!m) return { ok: false, error: '找不到该协作任务' }
      const title = `[Conductor] ${String(m.goal || 'Mission').slice(0, 72)}`
      const stepLines = (m.tasks || []).map(
        (t, i) => `### ${i + 1}. ${t.title} (${t.agentLabel} · ${t.status})\n${(t.lastMessage || '(无输出)').slice(0, 700)}`
      )
      const body = [
        `项目: ${m.projectId || m.workspaceName || 'local'}`,
        `策略: ${m.summary || m.strategy}`,
        '',
        ...stepLines
      ].join('\n\n')

      try {
        if (typeof memfwAddRunner === 'function') {
          await memfwAddRunner({ title, body, vaultRoot: memfwVaultRoot })
        } else {
          const bin = resolveMemfwBin()
          if (!bin || !fs.existsSync(memfwVaultRoot)) {
            return { ok: false, error: 'memfw 不可用或 fleet-vault 不存在' }
          }
          await execFileAsync(
            bin,
            [
              'add',
              '-r',
              memfwVaultRoot,
              '--title',
              title,
              '--body',
              body,
              '--type',
              'mission-outcome',
              '--epistemic',
              'fact',
              '--apply'
            ],
            { env: { ...process.env, PATH: DEFAULT_PATH }, timeout: 15_000, maxBuffer: 1024 * 1024 }
          )
        }
        m.savedToMemfw = true
        m.updatedAt = Date.now()
        persistAndNotify()
        return { ok: true, title, snapshot: getSnapshot() }
      } catch (err) {
        return { ok: false, error: String(err?.stderr || err?.message || err).slice(0, 180) }
      }
    },

    startAsyncBriefScheduler() {
      if (briefTimer) return
      const runSweep = async () => {
        const projects = listProjectsWithBriefs({ storePath: projectStorePath, briefsDir }).slice(0, 6)
        for (const p of projects) {
          await refreshProjectBrief(p.id, {
            force: false,
            vaultRoot: memfwVaultRoot,
            storePath: projectStorePath,
            briefsDir
          }).catch(() => {})
        }
        persistAndNotify()
      }
      // Gentle background sweep every 15 minutes (strictly idempotent: skips unchanged projects)
      briefTimer = setInterval(() => {
        runSweep().catch(() => {})
      }, 15 * 60 * 1000)
    },

    tickMissions,
    stop() {
      stopPoller()
      if (briefTimer) {
        clearInterval(briefTimer)
        briefTimer = null
      }
    }
  }
}
