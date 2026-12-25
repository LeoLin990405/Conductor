/**
 * CLI Command Builders, Model Identity Resolution & Multi-Vendor `/slash` Adapter.
 *
 * Consolidates:
 *   1. Model Identity & DSH Runtime Resolution
 *   2. Multi-Vendor 15-CLI Capability & `/slash` Unification Adapter
 *   3. Headless CLI Command Spec Builder, Execution Profiles & DeepSeek Env Loader
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'

export const PI_SUBAGENT_EXT_PATH = fileURLToPath(new URL('./pi-subagent-ext.mjs', import.meta.url))

/**
 * Return a concise, CLI-specific instruction telling an L1 worker which tool
 * to invoke when spawning authorized L2 subagents.
 */
export function getSubagentToolHint(orcaAgent) {
  const key = String(orcaAgent || '').trim().toLowerCase()
  switch (key) {
    case 'pi':
      return '[Subagent Tool Hint: Use the registered `subagent` tool (`subagent({ tasks: [{ role: "scout"|"reviewer"|"planner"|"worker", task: "..." }, ...] })` for parallel fan-out, or `{ role, task }` for single delegation).]'
    case 'omp':
      return '[Subagent Tool Hint: Use the built-in `task` tool (paired with `wait`) to spawn parallel subagents for independent slices.]'
    case 'claude':
      return '[Subagent Tool Hint: Invoke your built-in `Agent` / `Task` tool in parallel for independent slices.]'
    case 'codex':
      return '[Subagent Tool Hint: Spawn parallel native subagents (`spawn_agent`) for independent read/analysis or disjoint-file slices.]'
    case 'zcode':
    case 'qwen-code':
    case 'minimax-code':
    case 'kimi':
    case 'mimo-code':
    case 'grok':
    case 'opencode':
    case 'dsh':
    case 'antigravity':
      return '[Subagent Tool Hint: Use your native subagent / task delegation tool in parallel for independent slices.]'
    default:
      return ''
  }
}

// ============================================================================
// Section 1: Model Identity & DSH Runtime Model Resolution
// ============================================================================

const MODEL_TOKEN_RE = /^[a-zA-Z0-9._:/@+=\[\],"-]{1,160}$/
const MAX_SESSION_LOG_BYTES = 32 * 1024 * 1024
const DSH_RUNTIME_CACHE = new Map()

function cleanToken(value, maxLen = 160) {
  const text = String(value || '').trim()
  if (!text || text.length > maxLen || !MODEL_TOKEN_RE.test(text)) return ''
  return text
}

/**
 * Parse the model identities used by Orca/ACP without guessing at boundaries.
 *
 * Orca ACP agents (including DSH) expose JSON tuple IDs such as
 * `["deepseek-account","deepseek-flash"]`. Other CLIs use opaque IDs such as
 * `zai/glm-5.3`; a slash alone must never be treated as a provider separator.
 */
export function parseModelIdentity(value) {
  if (Array.isArray(value)) {
    const provider = cleanToken(value[0])
    const model = cleanToken(value[1])
    if (!provider || !model) return null
    return { provider, model, id: JSON.stringify([provider, model]) }
  }
  if (value && typeof value === 'object') {
    if (!value.model && !value.modelId && !value.modelID && value.id) return parseModelIdentity(value.id)
    const provider = cleanToken(value.provider || value.providerId || value.providerID)
    const model = cleanToken(value.model || value.modelId || value.modelID || value.id)
    if (!model) return null
    return { provider, model, id: cleanToken(value.id) || (provider ? JSON.stringify([provider, model]) : model) }
  }
  const raw = cleanToken(String(value || '').replace(/[·•\s]*默认$/u, '').trim())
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

export function formatModelIdentity(identity) {
  const parsed = parseModelIdentity(identity)
  if (!parsed) return ''
  return parsed.provider ? `${parsed.provider}/${parsed.model}` : parsed.model
}

/**
 * Read the current model route from an ACP `config_option_update` frame.
 * DSH encodes the opaque `model.currentValue` as JSON `[provider, model]`;
 * catalog entries are ignored so a listed/default model is never mistaken for the active one.
 */
export function parseAcpConfigOptionsRuntimeModel(update) {
  if (!update || typeof update !== 'object') return null
  const configOptions = update.configOptions || (update.sessionUpdate === 'config_option_update' ? update.configOptions : null)
  if (!Array.isArray(configOptions)) return null
  const modelOption = configOptions.find((option) => option && typeof option === 'object' && (option.category === 'model' || option.id === 'model'))
  if (!modelOption || typeof modelOption.currentValue !== 'string') return null
  const identity = parseModelIdentity(modelOption.currentValue)
  if (!identity) return null
  return {
    provider: identity.provider,
    model: identity.model,
    source: 'acp-config-option'
  }
}

/** Parse DSH's durable `request/context` event, the authoritative record of the provider/model used. */
export function parseDshRuntimeModelEvent(event) {
  if (!event || typeof event !== 'object' || event.type !== 'request/context') return null
  const data = event.data && typeof event.data === 'object' ? event.data : {}
  const provider = cleanToken(data.provider)
  const model = cleanToken(data.model)
  if (!provider || !model) return null
  return {
    provider,
    model,
    source: 'dsh-session',
    ...(Number.isFinite(Number(event.time)) ? { observedAt: Number(event.time) } : {})
  }
}

/** Extract the latest authoritative provider/model record from a DSH JSONL session log. */
export function parseDshSessionRuntimeModel(rawText) {
  const lines = String(rawText || '').split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim()
    if (!line.startsWith('{')) continue
    try {
      const parsed = parseDshRuntimeModelEvent(JSON.parse(line))
      if (parsed) return parsed
    } catch {
      // Ignore malformed/truncated lines; only complete request/context records are authoritative.
    }
  }
  return null
}

function projectKey(cwd) {
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i += 1) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[a-zA-Z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}

function sessionCandidates(sessionId) {
  const raw = cleanToken(sessionId)
  if (!raw) return []
  const unwrapped = raw.startsWith('orca_session_id:') ? raw.slice('orca_session_id:'.length) : raw
  return Array.from(new Set([raw, unwrapped, unwrapped.startsWith('session-') ? unwrapped : `session-${unwrapped}`]))
}

function findSessionLog({ sessionId, cwd = '', dshHome = '' } = {}) {
  const root = path.join(dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'sessions')
  const ids = sessionCandidates(sessionId)
  if (ids.length === 0 || !fs.existsSync(root)) return null
  const projectDirs = cwd ? [path.join(root, projectKey(cwd))] : fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
    .map((entry) => path.join(root, entry.name))
  for (const projectDir of projectDirs) {
    for (const id of ids) {
      const dir = path.join(projectDir, id)
      for (const name of ['session.v4.jsonl.zstd', 'session.v4.jsonl']) {
        const file = path.join(dir, name)
        try {
          const stat = fs.lstatSync(file)
          if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > MAX_SESSION_LOG_BYTES) continue
          return file
        } catch {
          // Try the next supported artifact name/path.
        }
      }
    }
  }
  return null
}

function readSessionLog(file) {
  const compressed = file.endsWith('.zstd')
  const buffer = fs.readFileSync(file)
  if (!compressed) return buffer.toString('utf8')
  if (typeof zlib.zstdDecompressSync !== 'function') return ''
  const decoded = zlib.zstdDecompressSync(buffer, { maxOutputLength: MAX_SESSION_LOG_BYTES })
  return decoded.toString('utf8')
}

/**
 * Best-effort read of the provider/model DSH actually used for a session.
 * Returns null when the session has not issued a model request or its log is unavailable;
 * callers must keep the model unknown rather than fabricate a default.
 */
export function readDshRuntimeModel({ sessionId, cwd = '', dshHome = '' } = {}) {
  try {
    const file = findSessionLog({ sessionId, cwd, dshHome })
    if (!file) return null
    const stat = fs.statSync(file)
    const cacheKey = `${file}|${cleanToken(sessionId)}`
    const cached = DSH_RUNTIME_CACHE.get(cacheKey)
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.value
    const runtime = parseDshSessionRuntimeModel(readSessionLog(file))
    const value = runtime ? { ...runtime, sessionId: cleanToken(sessionId) } : null
    DSH_RUNTIME_CACHE.set(cacheKey, { mtimeMs: stat.mtimeMs, size: stat.size, value })
    if (DSH_RUNTIME_CACHE.size > 128) DSH_RUNTIME_CACHE.delete(DSH_RUNTIME_CACHE.keys().next().value)
    return value
  } catch {
    return null
  }
}

// ============================================================================
// Section 2: Multi-Vendor CLI Capability & Slash-Command Unification Adapter
// ============================================================================

const SLASH_CMD_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g
const MAX_ARGS_LEN = 4000

const ALL_SLASH_COMMANDS = Object.freeze(['/review', '/plan', '/compact', '/status', '/test', '/security', '/explain', '/diff', '/fix'])

const LOCAL_EMULATED_COMMANDS = Object.freeze(['/review', '/plan', '/status', '/test', '/security', '/explain', '/diff', '/fix'])

const SUBAGENT_SENSITIVE_COMMANDS = new Set(['/plan', '/review', '/security'])

/**
 * Canonical definitions for core engineering slash commands.
 */
export const SLASH_COMMAND_CATALOG = Object.freeze({
  '/review': Object.freeze({
    command: '/review',
    name: 'review',
    recommendedRole: 'review',
    recommendedExecMode: 'plan',
    mutating: false,
    description: 'Independent code/diff review for correctness, regressions, and edge cases.',
    directiveHeader:
      'Perform a thorough, read-only engineering code review. Report concrete file/line findings ordered by severity (blocker, major, minor), cite exact evidence, and do not modify files.'
  }),
  '/plan': Object.freeze({
    command: '/plan',
    name: 'plan',
    recommendedRole: 'architect',
    recommendedExecMode: 'plan',
    mutating: false,
    description: 'Read-only implementation architecture and step-by-step plan before editing code.',
    directiveHeader:
      'Produce an actionable implementation plan defining scope, module boundaries, invariants, failure modes, and verification steps. Do not modify files during planning.'
  }),
  '/compact': Object.freeze({
    command: '/compact',
    name: 'compact',
    recommendedRole: 'research',
    recommendedExecMode: 'plan',
    mutating: false,
    description: 'Context compaction and durable handoff summary preserving decisions and state.',
    directiveHeader:
      'Compact the active session context into a concise handoff summary preserving decisions, verified facts, touched files, open blockers, and next concrete actions.'
  }),
  '/status': Object.freeze({
    command: '/status',
    name: 'status',
    recommendedRole: 'research',
    recommendedExecMode: 'plan',
    mutating: false,
    description: 'Read-only workspace, git, and task status inspection.',
    directiveHeader:
      'Report current repository and workspace status read-only: active branch, modified files, recent commits, and test/build health. Do not mutate files or git state.'
  }),
  '/test': Object.freeze({
    command: '/test',
    name: 'test',
    recommendedRole: 'implement',
    recommendedExecMode: 'build',
    mutating: true,
    description: 'Run or write targeted tests and report verbatim pass/fail evidence.',
    directiveHeader:
      'Execute or author targeted automated tests for the specified scope. Report exact commands run, pass/fail counts, and root causes for any failures.'
  }),
  '/security': Object.freeze({
    command: '/security',
    name: 'security',
    recommendedRole: 'review',
    recommendedExecMode: 'plan',
    mutating: false,
    description: 'Read-only security audit (auth, injection, secret leaks, boundaries).',
    directiveHeader:
      'Conduct a read-only security audit focusing on command/shell injection, path traversal, auth boundaries, unsafe deserialization, and credential/PII exposure. Cite concrete evidence and remediation guidance.'
  }),
  '/explain': Object.freeze({
    command: '/explain',
    name: 'explain',
    recommendedRole: 'research',
    recommendedExecMode: 'plan',
    mutating: false,
    description: 'Read-only explanation of symbols, call paths, and runtime behavior.',
    directiveHeader:
      'Explain the requested code path, architecture, or behavior clearly in plain language grounded in actual source files, call chains, and state transitions. Do not modify files.'
  }),
  '/diff': Object.freeze({
    command: '/diff',
    name: 'diff',
    recommendedRole: 'review',
    recommendedExecMode: 'plan',
    mutating: false,
    description: 'Read-only diff summary and regression risk analysis.',
    directiveHeader:
      'Inspect the current diff read-only and summarize behavioral changes, API deltas, regression risks, and missing test coverage without altering git state.'
  }),
  '/fix': Object.freeze({
    command: '/fix',
    name: 'fix',
    recommendedRole: 'debug',
    recommendedExecMode: 'build',
    mutating: true,
    description: 'Root-cause diagnosis, minimal code fix, and test verification.',
    directiveHeader:
      'Reproduce and diagnose the defect, apply a minimal root-cause fix respecting module boundaries, and verify the fix with targeted tests.'
  })
})

function freezeProfile(profile) {
  return Object.freeze({
    ...profile,
    aliases: Object.freeze([...(profile.aliases || [])]),
    nativeSlashCommands: Object.freeze([...(profile.nativeSlashCommands || [])]),
    promptEmulatedSlashCommands: Object.freeze([...(profile.promptEmulatedSlashCommands || [])]),
    unsupportedSlashCommands: Object.freeze([...(profile.unsupportedSlashCommands || [])])
  })
}

/**
 * Structured capability matrix per vendor/CLI aligned 1:1 with `SUPER_AGENT_ROSTER`
 * (`super-agent.mjs`) and `CLI_CAPABILITIES` (this module).
 */
export const VENDOR_CAPABILITY_PROFILES = Object.freeze({
  claude: freezeProfile({
    id: 'claude',
    vendor: 'anthropic',
    orcaAgent: 'claude',
    cliBin: 'claude',
    aliases: ['claude', 'anthropic', 'claude-code'],
    supportsHeadless: true,
    orcaNativeHarness: true,
    orcaNativeTransport: 'native-chat',
    supportsSubagents: true,
    maxParallelSubagents: 4,
    nativeSlashCommands: ['/review', '/plan', '/compact', '/security', '/status'],
    promptEmulatedSlashCommands: ['/test', '/explain', '/diff', '/fix'],
    unsupportedSlashCommands: [],
    notes: 'Supports Orca native Chat harness + headless -p stream-json with native slash commands and full parallel subagents.'
  }),
  codex: freezeProfile({
    id: 'codex',
    vendor: 'openai',
    orcaAgent: 'codex',
    cliBin: 'codex',
    aliases: ['codex', 'openai'],
    supportsHeadless: true,
    orcaNativeHarness: true,
    orcaNativeTransport: 'native-chat',
    supportsSubagents: true,
    maxParallelSubagents: 4,
    nativeSlashCommands: [],
    promptEmulatedSlashCommands: ALL_SLASH_COMMANDS,
    unsupportedSlashCommands: [],
    notes: 'Supports Orca native Chat harness + headless `codex exec --json` with native read-only sandbox and parallel subagents.'
  }),
  'glm-53': freezeProfile({
    id: 'glm-53',
    vendor: 'zhipu',
    orcaAgent: 'zcode',
    cliBin: 'zcode',
    aliases: ['glm-53', 'zcode', 'glm', 'zhipu', 'zai'],
    supportsHeadless: true,
    orcaNativeHarness: false,
    orcaNativeTransport: 'terminal-only',
    supportsSubagents: true,
    maxParallelSubagents: 3,
    nativeSlashCommands: [],
    promptEmulatedSlashCommands: ALL_SLASH_COMMANDS,
    unsupportedSlashCommands: [],
    notes: 'No Orca native Chat/ACP harness yet; runs via direct headless `zcode -p --mode yolo --output-format stream-json` with native subagents.'
  }),
  'minimax-m3': freezeProfile({
    id: 'minimax-m3',
    vendor: 'minimax',
    orcaAgent: 'minimax-code',
    cliBin: 'mcode',
    aliases: ['minimax-m3', 'minimax', 'minimax-code', 'mcode'],
    supportsHeadless: true,
    orcaNativeHarness: false,
    orcaNativeTransport: 'terminal-only',
    supportsSubagents: true,
    maxParallelSubagents: 3,
    nativeSlashCommands: [],
    promptEmulatedSlashCommands: ALL_SLASH_COMMANDS,
    unsupportedSlashCommands: [],
    notes: 'No Orca native Chat/ACP harness yet; runs via direct headless `mcode exec --output-format stream-json` with native subagents.'
  }),
  'doubao-21': freezeProfile({
    id: 'doubao-21',
    vendor: 'bytedance',
    orcaAgent: 'omp',
    cliBin: 'omp',
    aliases: ['doubao-21', 'doubao', 'omp', 'bytedance'],
    supportsHeadless: true,
    orcaNativeHarness: true,
    orcaNativeTransport: 'acp',
    supportsSubagents: true,
    maxParallelSubagents: 3,
    nativeSlashCommands: [],
    promptEmulatedSlashCommands: ALL_SLASH_COMMANDS,
    unsupportedSlashCommands: [],
    notes: 'Supports Orca native ACP harness (`omp acp`) + direct headless `omp -p --mode json` with built-in parallel `task` + `wait` subagent tools.'
  }),
  'qwen-code': freezeProfile({
    id: 'qwen-code',
    vendor: 'alibaba',
    orcaAgent: 'qwen-code',
    cliBin: 'qwen',
    aliases: ['qwen-code', 'qwen', 'alibaba', 'alibaba-token-plan'],
    supportsHeadless: true,
    orcaNativeHarness: true,
    orcaNativeTransport: 'acp',
    supportsSubagents: true,
    maxParallelSubagents: 3,
    nativeSlashCommands: [],
    promptEmulatedSlashCommands: ALL_SLASH_COMMANDS,
    unsupportedSlashCommands: [],
    notes: 'Supports Orca native ACP harness (`qwen --acp`) + direct headless `qwen -p --yolo --max-subagent-depth 1`.'
  }),
  'step-5': freezeProfile({
    id: 'step-5',
    vendor: 'stepfun',
    orcaAgent: 'pi',
    cliBin: 'pi',
    aliases: ['step-5', 'step', 'pi', 'stepfun'],
    supportsHeadless: true,
    orcaNativeHarness: true,
    orcaNativeTransport: 'jsonl-rpc',
    supportsSubagents: true,
    maxParallelSubagents: 3,
    nativeSlashCommands: [],
    promptEmulatedSlashCommands: ALL_SLASH_COMMANDS,
    unsupportedSlashCommands: [],
    notes: 'Supports Orca native `jsonl-rpc` Chat harness (via synced ~/.pi/agent/extensions/conductor-subagent.mjs) + direct headless `pi -e pi-subagent-ext.mjs`.'
  }),
  dsh: freezeProfile({
    id: 'dsh',
    vendor: 'deepseek',
    orcaAgent: 'dsh',
    cliBin: 'dsh',
    aliases: ['dsh', 'deepseek'],
    supportsHeadless: true,
    orcaNativeHarness: true,
    orcaNativeTransport: 'native-chat',
    supportsSubagents: true,
    maxParallelSubagents: 3,
    nativeSlashCommands: [],
    promptEmulatedSlashCommands: ALL_SLASH_COMMANDS,
    unsupportedSlashCommands: [],
    notes: 'Supports Orca native Chat harness (`--surface chat`) + direct headless `dsh headless --json`.'
  }),
  'local-qwen': freezeProfile({
    id: 'local-qwen',
    vendor: 'local',
    orcaAgent: 'opencode',
    cliBin: 'opencode',
    aliases: ['local-qwen', 'local', 'opencode'],
    supportsHeadless: true,
    orcaNativeHarness: true,
    orcaNativeTransport: 'native-harness',
    supportsSubagents: true,
    maxParallelSubagents: 2,
    nativeSlashCommands: [],
    promptEmulatedSlashCommands: LOCAL_EMULATED_COMMANDS,
    unsupportedSlashCommands: ['/compact'],
    notes: 'Supports Orca native OpenCode harness + direct `opencode run --auto --archived` with conservatively bounded subagents.'
  }),
  cursor: freezeProfile({
    id: 'cursor',
    vendor: 'cursor',
    orcaAgent: 'cursor',
    cliBin: 'cursor',
    aliases: ['cursor'],
    supportsHeadless: false,
    orcaNativeHarness: false,
    orcaNativeTransport: 'acp-interactive',
    supportsSubagents: false,
    maxParallelSubagents: 0,
    nativeSlashCommands: [],
    promptEmulatedSlashCommands: ['/review', '/plan', '/test', '/security', '/explain', '/diff', '/fix'],
    unsupportedSlashCommands: ['/compact', '/status'],
    notes: 'Interactive IDE/ACP agent only; lacks buildHeadlessCommandSpec headless runner support and fails closed to unsupported when headless=true.'
  }),
  grok: freezeProfile({
    id: 'grok',
    vendor: 'xai',
    orcaAgent: 'grok',
    cliBin: 'grok',
    aliases: ['grok', 'xai'],
    supportsHeadless: true,
    orcaNativeHarness: true,
    orcaNativeTransport: 'stdio-agent',
    supportsSubagents: true,
    maxParallelSubagents: 2,
    nativeSlashCommands: [],
    promptEmulatedSlashCommands: ALL_SLASH_COMMANDS,
    unsupportedSlashCommands: [],
    notes: 'Supports Orca native stdio harness (`grok agent stdio`) + direct headless `grok -p --output-format stream-json`.'
  }),
  'kimi-k31': freezeProfile({
    id: 'kimi-k31',
    vendor: 'moonshot',
    orcaAgent: 'kimi',
    cliBin: 'kimi',
    aliases: ['kimi-k31', 'kimi', 'moonshot'],
    supportsHeadless: true,
    orcaNativeHarness: true,
    orcaNativeTransport: 'acp',
    supportsSubagents: true,
    maxParallelSubagents: 3,
    nativeSlashCommands: [],
    promptEmulatedSlashCommands: ALL_SLASH_COMMANDS,
    unsupportedSlashCommands: [],
    notes: 'Supports Orca native ACP harness (`kimi acp`) + direct headless `kimi -p` with Agent/AgentSwarm subagents.'
  }),
  'mimo-code': freezeProfile({
    id: 'mimo-code',
    vendor: 'xiaomi',
    orcaAgent: 'mimo-code',
    cliBin: 'mimo',
    aliases: ['mimo-code', 'mimo', 'xiaomi'],
    supportsHeadless: true,
    orcaNativeHarness: true,
    orcaNativeTransport: 'acp',
    supportsSubagents: true,
    maxParallelSubagents: 3,
    nativeSlashCommands: [],
    promptEmulatedSlashCommands: ALL_SLASH_COMMANDS,
    unsupportedSlashCommands: [],
    notes: 'Supports Orca native ACP harness (`mimo acp`) + direct headless `mimo run --yolo --dir <cwd>` with explore/general subagents.'
  }),
  antigravity: freezeProfile({
    id: 'antigravity',
    vendor: 'google',
    orcaAgent: 'antigravity',
    cliBin: 'agy',
    aliases: ['antigravity', 'agy', 'google'],
    supportsHeadless: true,
    orcaNativeHarness: true,
    orcaNativeTransport: 'acp',
    supportsSubagents: true,
    maxParallelSubagents: 4,
    nativeSlashCommands: [],
    promptEmulatedSlashCommands: ALL_SLASH_COMMANDS,
    unsupportedSlashCommands: [],
    notes: 'Supports Orca native ACP harness (`agy acp`) + direct headless `agy --mode plan|auto -p=<prompt>` with full subagent capability.'
  }),
  'manus-research': freezeProfile({
    id: 'manus-research',
    vendor: 'manus',
    orcaAgent: null,
    cliBin: null,
    aliases: ['manus-research', 'manus'],
    supportsHeadless: false,
    orcaNativeHarness: false,
    orcaNativeTransport: 'none',
    supportsSubagents: false,
    maxParallelSubagents: 0,
    nativeSlashCommands: [],
    promptEmulatedSlashCommands: ['/plan', '/explain', '/security'],
    unsupportedSlashCommands: ['/review', '/compact', '/status', '/test', '/diff', '/fix'],
    notes: 'Cloud-only research bridge without local repository CLI execution; unsupported for headless local slash commands.'
  })
})

const ALIAS_TO_PROFILE_ID = (() => {
  const map = new Map()
  for (const [id, profile] of Object.entries(VENDOR_CAPABILITY_PROFILES)) {
    map.set(id.toLowerCase(), id)
    if (profile.vendor) map.set(profile.vendor.toLowerCase(), id)
    if (profile.orcaAgent) map.set(profile.orcaAgent.toLowerCase(), id)
    if (profile.cliBin) map.set(profile.cliBin.toLowerCase(), id)
    for (const alias of profile.aliases) map.set(String(alias).toLowerCase(), id)
  }
  return map
})()

export function resolveProfile(vendorOrAgentId) {
  const key = String(vendorOrAgentId || '').trim().toLowerCase()
  if (!key) return null
  const id = ALIAS_TO_PROFILE_ID.get(key)
  return id ? VENDOR_CAPABILITY_PROFILES[id] : null
}

function sanitizeArgs(rawArgs) {
  if (rawArgs === null || rawArgs === undefined) return ''
  return String(rawArgs)
    .replace(/\r\n/g, '\n')
    .replace(CONTROL_CHARS_RE, '')
    .trim()
    .slice(0, MAX_ARGS_LEN)
}

/**
 * Safely parse `/command args...` input while rejecting shell metacharacters,
 * path separators, newlines, and traversal sequences in command names.
 */
export function parseSlashInput(text) {
  const raw = typeof text === 'string' ? text : text === null || text === undefined ? '' : String(text)
  const trimmed = raw.trim()
  if (!trimmed.startsWith('/')) {
    return { isSlash: false, command: null, args: '', raw }
  }

  // Split command token on horizontal spaces/tabs only so newline injection in the command token is caught.
  const spaceIdx = trimmed.search(/[ \t]/)
  const firstToken = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)
  const restRaw = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1)
  const rawName = firstToken.slice(1)

  if (!rawName || !SLASH_CMD_NAME_RE.test(rawName)) {
    return {
      isSlash: false,
      command: null,
      args: '',
      raw,
      rejectedReason: 'invalid_command_syntax'
    }
  }

  const command = `/${rawName.toLowerCase()}`
  const args = sanitizeArgs(restRaw)
  return {
    isSlash: true,
    command,
    args,
    raw
  }
}

function buildNativeSlashCliArgs(profile, { command, args, execMode, headless }) {
  const payload = args ? `${command} ${args}` : command
  if (!headless) {
    return [payload]
  }
  if (profile.id === 'claude') {
    const cliArgs = ['-p']
    if (execMode === 'plan') {
      cliArgs.push('--permission-mode', 'plan')
    } else {
      cliArgs.push('--dangerously-skip-permissions')
    }
    if (command === '/compact') {
      cliArgs.push('--autocompact', '120000')
    }
    cliArgs.push('--output-format', 'stream-json', '--verbose', payload)
    return cliArgs
  }
  return [payload]
}

function compilePromptDirective(cmdSpec, args) {
  const target = args ? args : '(current workspace)'
  const modeRule = !cmdSpec.mutating
    ? 'Strict read-only mode (EXEC_MODE=plan): do NOT modify, create, or delete repository files.'
    : 'Execution mode (EXEC_MODE=build): make minimal, verified changes and report exact test evidence.'

  return [
    `[CONDUCTOR SLASH DIRECTIVE: ${cmdSpec.command}]`,
    `[ROLE: ${cmdSpec.recommendedRole} | EXEC_MODE: ${cmdSpec.recommendedExecMode} | MUTATING: ${cmdSpec.mutating ? 'true' : 'false'}]`,
    `Objective: ${cmdSpec.directiveHeader}`,
    `Constraints: ${modeRule}`,
    '<<<USER_ARGS',
    target,
    'USER_ARGS>>>'
  ].join('\n')
}

function computeFallbackVendors(command, headless, excludeIds = []) {
  const excluded = new Set(excludeIds.map((k) => String(k || '').toLowerCase()))
  const scored = []
  for (const profile of Object.values(VENDOR_CAPABILITY_PROFILES)) {
    if (excluded.has(profile.id)) continue
    if (headless && !profile.supportsHeadless) continue
    const isNative = profile.nativeSlashCommands.includes(command)
    const isEmulated = profile.promptEmulatedSlashCommands.includes(command)
    if (!isNative && !isEmulated) continue
    scored.push({
      id: profile.id,
      tier: isNative ? 2 : 1,
      subagents: profile.supportsSubagents ? 1 : 0,
      maxParallel: profile.maxParallelSubagents
    })
  }
  scored.sort((a, b) => {
    if (b.tier !== a.tier) return b.tier - a.tier
    if (b.subagents !== a.subagents) return b.subagents - a.subagents
    if (b.maxParallel !== a.maxParallel) return b.maxParallel - a.maxParallel
    return a.id.localeCompare(b.id)
  })
  return scored.map((s) => s.id)
}

/**
 * Resolve how a slash command should be dispatched for a specific agent/vendor.
 * Fails closed (`mode: 'unsupported'`) with ranked `fallbackVendors` when headless
 * support or command support is absent.
 */
export function resolveVendorSlashDispatch({
  agentId = null,
  vendor = null,
  slashCommand = '',
  args = '',
  headless = true
} = {}) {
  const rawSlash = String(slashCommand || '').trim()
  const parsedInput = rawSlash.startsWith('/')
    ? parseSlashInput(rawSlash)
    : parseSlashInput(rawSlash ? `/${rawSlash}` : '')

  const profile = resolveProfile(agentId) || resolveProfile(vendor)
  const resolvedVendor = profile ? profile.vendor : vendor ? String(vendor).trim() : null
  const resolvedAgentId = agentId ? String(agentId).trim() : profile?.id || null

  if (!parsedInput.isSlash || !parsedInput.command) {
    return {
      ok: false,
      mode: 'unsupported',
      command: null,
      vendor: resolvedVendor,
      agentId: resolvedAgentId,
      cliArgs: [],
      promptDirective: null,
      recommendedRole: null,
      recommendedExecMode: null,
      reason: parsedInput.rejectedReason === 'invalid_command_syntax'
        ? 'invalid_slash_command: command contains unsafe or invalid syntax'
        : 'invalid_slash_command: empty or non-slash command',
      fallbackVendors: []
    }
  }

  const command = parsedInput.command
  const explicitArgs = sanitizeArgs(args)
  const effectiveArgs =
    explicitArgs && parsedInput.args
      ? `${parsedInput.args} ${explicitArgs}`.slice(0, MAX_ARGS_LEN)
      : explicitArgs || parsedInput.args

  const cmdSpec = SLASH_COMMAND_CATALOG[command]
  if (!cmdSpec) {
    return {
      ok: false,
      mode: 'unsupported',
      command,
      vendor: resolvedVendor,
      agentId: resolvedAgentId,
      cliArgs: [],
      promptDirective: null,
      recommendedRole: null,
      recommendedExecMode: null,
      reason: `Unknown slash command: ${command}`,
      fallbackVendors: []
    }
  }

  if (!profile) {
    return {
      ok: false,
      mode: 'unsupported',
      command,
      vendor: resolvedVendor,
      agentId: resolvedAgentId,
      cliArgs: [],
      promptDirective: null,
      recommendedRole: cmdSpec.recommendedRole,
      recommendedExecMode: cmdSpec.recommendedExecMode,
      reason: `Unknown vendor/agent profile: ${agentId || vendor || '(empty)'}`,
      fallbackVendors: computeFallbackVendors(command, Boolean(headless))
    }
  }

  if (headless && !profile.supportsHeadless) {
    return {
      ok: false,
      mode: 'unsupported',
      command,
      vendor: profile.vendor,
      agentId: resolvedAgentId,
      cliArgs: [],
      promptDirective: null,
      recommendedRole: cmdSpec.recommendedRole,
      recommendedExecMode: cmdSpec.recommendedExecMode,
      reason: `${profile.id} (${profile.vendor}) does not support headless CLI execution; use a headless fallback vendor.`,
      fallbackVendors: computeFallbackVendors(command, true, [profile.id])
    }
  }

  if (profile.unsupportedSlashCommands.includes(command)) {
    return {
      ok: false,
      mode: 'unsupported',
      command,
      vendor: profile.vendor,
      agentId: resolvedAgentId,
      cliArgs: [],
      promptDirective: null,
      recommendedRole: cmdSpec.recommendedRole,
      recommendedExecMode: cmdSpec.recommendedExecMode,
      reason: `${profile.id} (${profile.vendor}) does not support ${command}.`,
      fallbackVendors: computeFallbackVendors(command, Boolean(headless), [profile.id])
    }
  }

  if (profile.nativeSlashCommands.includes(command)) {
    const cliArgs = buildNativeSlashCliArgs(profile, {
      command,
      args: effectiveArgs,
      execMode: cmdSpec.recommendedExecMode,
      headless: Boolean(headless)
    })
    return {
      ok: true,
      mode: 'native_slash',
      command,
      vendor: profile.vendor,
      agentId: resolvedAgentId,
      cliArgs,
      promptDirective: null,
      recommendedRole: cmdSpec.recommendedRole,
      recommendedExecMode: cmdSpec.recommendedExecMode,
      reason: `${profile.id} supports ${command} natively (${headless ? 'headless' : 'interactive'}).`,
      fallbackVendors: []
    }
  }

  const promptDirective = compilePromptDirective(cmdSpec, effectiveArgs)
  return {
    ok: true,
    mode: 'prompt_emulated',
    command,
    vendor: profile.vendor,
    agentId: resolvedAgentId,
    cliArgs: [],
    promptDirective,
    recommendedRole: cmdSpec.recommendedRole,
    recommendedExecMode: cmdSpec.recommendedExecMode,
    reason: `${profile.id} executes ${command} via structured prompt emulation (${cmdSpec.recommendedExecMode} mode).`,
    fallbackVendors: []
  }
}

function buildNormalizedExcludeSet(excludeVendors) {
  const set = new Set()
  if (!Array.isArray(excludeVendors)) return set
  for (const item of excludeVendors) {
    const raw = String(item || '').trim().toLowerCase()
    if (!raw) continue
    set.add(raw)
    const resolved = resolveProfile(raw)
    if (resolved) {
      set.add(resolved.id)
      set.add(resolved.vendor)
      if (resolved.orcaAgent) set.add(resolved.orcaAgent)
    }
  }
  return set
}

/**
 * Pick the highest-capability available vendor from a live Conductor `roster`.
 * Prefers `native_slash` > `prompt_emulated`, respects `available`, `depleted`,
 * `remainingPct > 0`, and `excludeVendors`.
 */
export function selectBestVendorForSlash({
  slashCommand = '',
  roster = [],
  headless = true,
  excludeVendors = [],
  args = ''
} = {}) {
  const list = Array.isArray(roster) ? roster : []
  const excluded = buildNormalizedExcludeSet(excludeVendors)
  const eligible = []

  for (let idx = 0; idx < list.length; idx += 1) {
    const entry = list[idx]
    if (!entry || typeof entry !== 'object') continue
    if (!entry.available || entry.depleted) continue

    if (entry.remainingPct !== null && entry.remainingPct !== undefined) {
      const pct = Number(entry.remainingPct)
      if (!Number.isFinite(pct) || pct <= 0) continue
    }

    const profile = resolveProfile(entry.id) || resolveProfile(entry.orcaAgent) || resolveProfile(entry.vendor)
    const entryTokens = [entry.id, entry.vendor, entry.orcaAgent, profile?.id, profile?.vendor]
      .filter(Boolean)
      .map((t) => String(t).trim().toLowerCase())
    if (entryTokens.some((tok) => excluded.has(tok))) continue

    const dispatch = resolveVendorSlashDispatch({
      agentId: entry.id || null,
      vendor: entry.vendor || entry.orcaAgent || null,
      slashCommand,
      args,
      headless
    })
    if (!dispatch.ok) continue

    const modeScore = dispatch.mode === 'native_slash' ? 2 : 1
    const roleMatch =
      Array.isArray(entry.roles) && dispatch.recommendedRole && entry.roles.includes(dispatch.recommendedRole) ? 1 : 0
    const useSubagentTieBreak = SUBAGENT_SENSITIVE_COMMANDS.has(dispatch.command)
    const subagentScore = useSubagentTieBreak && profile?.supportsSubagents ? 1 : 0
    const parallelScore = useSubagentTieBreak ? profile?.maxParallelSubagents || 0 : 0
    const quotaScore =
      entry.remainingPct !== null && entry.remainingPct !== undefined && Number.isFinite(Number(entry.remainingPct))
        ? Number(entry.remainingPct)
        : 50

    eligible.push({
      idx,
      entry,
      dispatch,
      modeScore,
      roleMatch,
      subagentScore,
      parallelScore,
      quotaScore
    })
  }

  if (eligible.length === 0) {
    return {
      ok: false,
      selected: null,
      candidates: [],
      reason: `No eligible vendor in roster supports ${slashCommand || '(empty)'} (${headless ? 'headless' : 'interactive'}).`
    }
  }

  eligible.sort((a, b) => {
    if (b.modeScore !== a.modeScore) return b.modeScore - a.modeScore
    if (b.roleMatch !== a.roleMatch) return b.roleMatch - a.roleMatch
    if (b.subagentScore !== a.subagentScore) return b.subagentScore - a.subagentScore
    if (b.parallelScore !== a.parallelScore) return b.parallelScore - a.parallelScore
    if (b.quotaScore !== a.quotaScore) return b.quotaScore - a.quotaScore
    return a.idx - b.idx
  })

  const winner = eligible[0]
  return {
    ok: true,
    selected: {
      agentId: winner.dispatch.agentId,
      vendor: winner.dispatch.vendor,
      mode: winner.dispatch.mode,
      dispatch: winner.dispatch
    },
    candidates: eligible.map((c) => ({
      agentId: c.dispatch.agentId,
      vendor: c.dispatch.vendor,
      mode: c.dispatch.mode,
      remainingPct:
        c.entry.remainingPct !== null && c.entry.remainingPct !== undefined && Number.isFinite(Number(c.entry.remainingPct))
          ? Number(c.entry.remainingPct)
          : null
    })),
    reason: `Selected ${winner.dispatch.agentId} (${winner.dispatch.vendor}) using ${winner.dispatch.mode} mode.`
  }
}

/**
 * Build a clean, strictly JSON-serializable capability matrix for UI panels and diagnostics.
 */
export function buildCapabilityMatrix(roster = []) {
  const commands = [...ALL_SLASH_COMMANDS]
  const rosterList = Array.isArray(roster) ? roster : []

  const buildRowForProfile = (profile, rosterEntry = null) => {
    const slashSupport = {}
    for (const cmd of commands) {
      const d = resolveVendorSlashDispatch({
        agentId: rosterEntry?.id || profile.id,
        vendor: profile.vendor,
        slashCommand: cmd,
        headless: true
      })
      slashSupport[cmd] = d.mode
    }
    const available =
      rosterEntry === null
        ? null
        : Boolean(rosterEntry.available && !rosterEntry.depleted)
    const remainingPct =
      rosterEntry &&
      rosterEntry.remainingPct !== null &&
      rosterEntry.remainingPct !== undefined &&
      Number.isFinite(Number(rosterEntry.remainingPct))
        ? Number(rosterEntry.remainingPct)
        : null

    return {
      id: String(rosterEntry?.id || profile.id),
      vendor: profile.vendor,
      cliBin: profile.cliBin,
      available,
      remainingPct,
      supportsHeadless: profile.supportsHeadless,
      supportsSubagents: profile.supportsSubagents,
      maxParallelSubagents: profile.maxParallelSubagents,
      slashSupport,
      notes: profile.notes
    }
  }

  const vendors =
    rosterList.length > 0
      ? rosterList
          .map((entry) => {
            if (!entry || typeof entry !== 'object') return null
            const profile = resolveProfile(entry.id) || resolveProfile(entry.orcaAgent) || resolveProfile(entry.vendor)
            if (profile) return buildRowForProfile(profile, entry)
            const slashSupport = {}
            for (const cmd of commands) slashSupport[cmd] = 'unsupported'
            return {
              id: String(entry.id || 'unknown'),
              vendor: String(entry.vendor || 'unknown'),
              cliBin: null,
              available: Boolean(entry.available && !entry.depleted),
              remainingPct:
                entry.remainingPct !== null &&
                entry.remainingPct !== undefined &&
                Number.isFinite(Number(entry.remainingPct))
                  ? Number(entry.remainingPct)
                  : null,
              supportsHeadless: false,
              supportsSubagents: false,
              maxParallelSubagents: 0,
              slashSupport,
              notes: 'Unregistered vendor/agent profile.'
            }
          })
          .filter(Boolean)
      : Object.values(VENDOR_CAPABILITY_PROFILES).map((profile) => buildRowForProfile(profile, null))

  return {
    commands,
    vendors
  }
}

// ============================================================================
// Section 3: Headless CLI Command Spec, Execution Profiles & Capabilities
// ============================================================================

export const ROLE_EXECUTION_DEFAULTS = Object.freeze({
  research: { mode: 'plan', effort: 'medium', tier: 'fast', context: 'auto' },
  architect: { mode: 'plan', effort: 'high', tier: 'deep', context: 'auto' },
  review: { mode: 'plan', effort: 'high', tier: 'balanced', context: 'auto' },
  implement: { mode: 'build', effort: 'medium', tier: 'balanced', context: 'auto' },
  debug: { mode: 'build', effort: 'high', tier: 'balanced', context: 'auto' }
})

// Verified local CLI tier aliases (only map vendors with guaranteed official aliases).
// Follow each CLI's native default model for fast/balanced turns (e.g. Claude defaults to Opus 5.5+
// rather than forcibly downgrading routine implement/debug/review/research tasks to Sonnet);
// keep `deep` on `opus` (auto-tracks latest Claude Opus 5.5 -> 5.6 -> 6.x) instead of pinning `fable`.
export const VENDOR_TIER_MODELS = Object.freeze({
  claude: { deep: 'opus' }
})

function readCodexDefaultModel() {
  try {
    const cfgPath = path.join(os.homedir(), '.codex', 'config.toml')
    if (!fs.existsSync(cfgPath)) return ''
    const raw = fs.readFileSync(cfgPath, 'utf8')
    const m = raw.match(/^\s*model\s*=\s*["']([^"'\n]+)["']/m)
    return m?.[1]?.trim() || ''
  } catch {
    return ''
  }
}

const DEFAULT_CLAUDE_SETTINGS_PATH = path.join(os.homedir(), '.claude', 'settings.json')
const DEFAULT_QWEN_SETTINGS_PATH = path.join(os.homedir(), '.qwen', 'settings.json')

export function readClaudeDefaultModel({ configPath = DEFAULT_CLAUDE_SETTINGS_PATH } = {}) {
  const cfgPath = String(configPath || '').trim()
  if (!cfgPath) return ''
  try {
    const st = fs.lstatSync(cfgPath)
    if (st.isSymbolicLink() || !st.isFile() || st.size > 512 * 1024) return ''
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
    return typeof parsed?.model === 'string' ? parsed.model.trim() : ''
  } catch {
    return ''
  }
}

/**
 * Resolve a requested Claude `--model` argument against `~/.claude/settings.json`.
 * If a generic tier alias (`opus`) is requested while the user's local Claude settings
 * explicitly pin a concrete Opus version (e.g. `claude-opus-5-6`), honor the user's
 * concrete Opus model instead of letting the CLI alias downgrade to an older default.
 */
export function resolveClaudeModelArg(model, { configPath = DEFAULT_CLAUDE_SETTINGS_PATH } = {}) {
  const raw = String(model || '').trim()
  if (!raw) return null
  if (raw.toLowerCase() === 'opus') {
    const localDefault = readClaudeDefaultModel({ configPath })
    if (localDefault && /^claude-opus-/i.test(localDefault)) {
      return localDefault
    }
  }
  return raw
}

/**
 * Read non-secret local Qwen Code default model (`model.name`) from `~/.qwen/settings.json`.
 * Refuses symlinks, caps file size at 512KB, and never reads API keys or envKey fields.
 */
export function readQwenDefaultModel({ configPath = DEFAULT_QWEN_SETTINGS_PATH } = {}) {
  const cfgPath = String(configPath || '').trim()
  if (!cfgPath) return ''
  try {
    const st = fs.lstatSync(cfgPath)
    if (st.isSymbolicLink() || !st.isFile() || st.size > 512 * 1024) return ''
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
    const raw =
      typeof parsed?.model === 'string'
        ? parsed.model
        : parsed?.model && typeof parsed.model === 'object'
          ? parsed.model.name || parsed.model.id || ''
          : ''
    const clean = String(raw || '').trim()
    return /^[a-zA-Z0-9._:/-]{2,80}$/.test(clean) ? clean : ''
  } catch {
    return ''
  }
}

const DEFAULT_MODEL_CATALOG_PATH = path.join(os.homedir(), '.conductor', 'model-catalog.json')
let _catalogCache = { path: '', mtimeMs: -1, size: -1, modelsByAgent: Object.create(null) }

/**
 * Parse numeric version tuple from a model ID (e.g. `claude-opus-5-6` -> [5, 6], `gpt-6.3-astra` -> [6, 3])
 * so auto-discovered models rank newest versions first without hardcoded model lists.
 */
export function compareModelVersionDescending(a, b) {
  const extract = (id) =>
    (String(id || '').match(/\d+/g) || [])
      .map((n) => Number(n))
      .filter((n) => Number.isFinite(n) && n < 20000000) // ignore YYYYMMDD date stamps when shorter semver exists
      .slice(0, 4)
  const va = extract(a)
  const vb = extract(b)
  const len = Math.max(va.length, vb.length)
  for (let i = 0; i < len; i += 1) {
    const diff = (vb[i] ?? -1) - (va[i] ?? -1)
    if (diff !== 0) return diff
  }
  return String(a || '').localeCompare(String(b || ''))
}

/**
 * Read the best active auto-discovered default model for `agentId` from `~/.conductor/model-catalog.json`.
 * Pure `worker/runtime` helper (zero cross-domain imports, symlink-refused, mtime+size cache).
 */
export function readCatalogDefaultModel(agentId, { catalogPath = DEFAULT_MODEL_CATALOG_PATH } = {}) {
  const aid = String(agentId || '').trim().toLowerCase()
  if (!aid || !catalogPath) return ''
  try {
    const st = fs.lstatSync(catalogPath)
    if (st.isSymbolicLink() || !st.isFile() || st.size > 2 * 1024 * 1024) return ''
    if (_catalogCache.path === catalogPath && _catalogCache.mtimeMs === st.mtimeMs && _catalogCache.size === st.size) {
      return _catalogCache.modelsByAgent[aid] || ''
    }
    const parsed = JSON.parse(fs.readFileSync(catalogPath, 'utf8'))
    const rawModels = parsed?.models && typeof parsed.models === 'object' ? parsed.models : {}
    const grouped = Object.create(null)
    for (const entry of Object.values(rawModels)) {
      if (!entry || typeof entry !== 'object') continue
      const entryAgent = String(entry.agentId || '').trim().toLowerCase()
      const modelId = String(entry.modelId || '').trim()
      if (!entryAgent || !modelId) continue
      const status = String(entry.status || '').toLowerCase()
      if (status === 'deprecated' || status === 'dismissed') continue
      if (!grouped[entryAgent]) grouped[entryAgent] = []
      grouped[entryAgent].push({ modelId, isDefault: Boolean(entry.isDefault) })
    }
    const bestByAgent = Object.create(null)
    for (const [agentKey, list] of Object.entries(grouped)) {
      list.sort((x, y) => {
        if (x.isDefault !== y.isDefault) return x.isDefault ? -1 : 1
        return compareModelVersionDescending(x.modelId, y.modelId)
      })
      bestByAgent[agentKey] = list[0]?.modelId || ''
    }
    _catalogCache = { path: catalogPath, mtimeMs: st.mtimeMs, size: st.size, modelsByAgent: bestByAgent }
    return bestByAgent[aid] || ''
  } catch {
    return ''
  }
}

const DEFAULT_ZCODE_CONFIG_DIR = path.join(os.homedir(), '.zcode', 'v2')
let _zcodeProviderCache = { dir: '', mtimeKey: '', value: null }

/**
 * Read non-secret local ZCode provider selection (`bigmodel` vs `zai`) from `~/.zcode/v2/`
 * (`setting.json` + `provider_config.json` ONLY; never reads `credentials.json`).
 */
export function readZcodeConfiguredProvider({ configDir = DEFAULT_ZCODE_CONFIG_DIR } = {}) {
  const dir = String(configDir || '').trim()
  if (!dir) return { domain: '', providerId: '', modelId: '' }
  try {
    const settingPath = path.join(dir, 'setting.json')
    const providerPath = path.join(dir, 'provider_config.json')
    const safeStat = (p) => {
      try {
        const st = fs.lstatSync(p)
        if (st.isSymbolicLink() || !st.isFile() || st.size > 512 * 1024) return null
        return st
      } catch {
        return null
      }
    }
    const stSet = safeStat(settingPath)
    const stProv = safeStat(providerPath)
    const mtimeKey = `${stSet ? `${stSet.mtimeMs}:${stSet.size}` : '-'}|${stProv ? `${stProv.mtimeMs}:${stProv.size}` : '-'}`
    if (_zcodeProviderCache.dir === dir && _zcodeProviderCache.mtimeKey === mtimeKey && _zcodeProviderCache.value) {
      return _zcodeProviderCache.value
    }
    let domain = ''
    let providerId = ''
    let modelId = ''
    if (stSet) {
      const parsed = JSON.parse(fs.readFileSync(settingPath, 'utf8'))
      domain = String(parsed?.providerFamilyDomain || '').trim().toLowerCase()
    }
    if (stProv) {
      const parsed = JSON.parse(fs.readFileSync(providerPath, 'utf8'))
      const sel = parsed?.ModelSelection || parsed?.modelSelection || null
      if (sel && typeof sel === 'object') {
        providerId = String(sel.providerId || '').trim()
        modelId = String(sel.modelId || '').trim()
      }
    }
    const value = { domain, providerId, modelId }
    _zcodeProviderCache = { dir, mtimeKey, value }
    return value
  } catch {
    return { domain: '', providerId: '', modelId: '' }
  }
}

/**
 * Normalize a requested ZCode `--model` value against the user's authenticated ZCode provider
 * domain (`bigmodel` vs `zai`). Prevents `Error: Unknown model provider: zai` when ZCode is
 * signed into domestic BigModel (`account:bigmodel-*`) while Orca's catalog lists `zai/glm-*`.
 * Returns `null` when `--model` should be omitted so ZCode uses its native saved default.
 */
export function resolveZcodeModelArg(model, { configDir = DEFAULT_ZCODE_CONFIG_DIR } = {}) {
  const raw = String(model || '').trim()
  if (!raw) return null
  const cfg = readZcodeConfiguredProvider({ configDir })
  const isBigModel = cfg.domain === 'bigmodel' || /^account:bigmodel/i.test(cfg.providerId)
  if (!isBigModel) {
    return raw.includes('/') ? raw : `zai/${raw}`
  }
  const hasSlash = raw.includes('/')
  const isZaiPrefixed = /^zai\//i.test(raw)
  if (hasSlash && !isZaiPrefixed) {
    return raw
  }
  const bare = isZaiPrefixed ? raw.slice(4).trim() : raw
  if (!bare) return null
  if (!cfg.providerId || (cfg.modelId && bare.toLowerCase() === cfg.modelId.toLowerCase())) {
    return null
  }
  return `${cfg.providerId}/${bare}`
}

/**
 * Resolve the effective model name for UI badges, dispatch logs, and event store
 * even when `--model` was not passed explicitly (never returns inner parens).
 * Priority: explicit profile.model -> live agent.defaultModel -> local CLI settings ->
 * live auto-discovered model-catalog.json -> static offline fallbackModels[0].
 */
export function resolveEffectiveModelLabel(agent = null, profile = null, opts = null) {
  const explicit = String(profile?.model || '').trim()
  if (explicit) {
    const identity = parseModelIdentity(explicit)
    return identity
      ? { model: identity.model, provider: identity.provider, isDefault: false }
      : { model: explicit, provider: '', isDefault: false }
  }
  const orcaAgent = String(agent?.orcaAgent || agent?.id || '').trim().toLowerCase()
  const agentDefault = String(agent?.defaultModel || '').trim()
  let fallback = agentDefault
  if (!fallback && orcaAgent === 'codex') fallback = readCodexDefaultModel()
  if (!fallback && orcaAgent === 'claude') {
    fallback = readClaudeDefaultModel(
      opts?.claudeConfigPath !== undefined ? { configPath: opts.claudeConfigPath } : undefined
    )
  }
  if (!fallback && (orcaAgent === 'qwen-code' || orcaAgent === 'qwen')) {
    fallback = readQwenDefaultModel(
      opts?.qwenConfigPath !== undefined ? { configPath: opts.qwenConfigPath } : undefined
    )
  }
  if (!fallback && orcaAgent) {
    fallback = readCatalogDefaultModel(
      orcaAgent,
      opts?.catalogPath !== undefined ? { catalogPath: opts.catalogPath } : undefined
    )
  }
  if (!fallback) {
    const cap = CLI_CAPABILITIES[orcaAgent]
    if (Array.isArray(cap?.fallbackModels) && cap.fallbackModels.length > 0) {
      fallback = cap.fallbackModels[0]
    }
  }
  return { model: fallback || '', isDefault: Boolean(fallback) }
}

export const CONTEXT_PRESETS = Object.freeze({
  auto: { id: 'auto', label: '上下文: 默认', nativeTokens: null, memoryBudgetChars: 2600 },
  compact: { id: 'compact', label: '精简 (128K)', nativeTokens: 120000, memoryBudgetChars: 1400 },
  standard: { id: 'standard', label: '标准 (256K)', nativeTokens: 240000, memoryBudgetChars: 3600 },
  large: { id: 'large', label: '大窗 (500K)', nativeTokens: 500000, memoryBudgetChars: 8000 },
  max_1m: { id: 'max_1m', label: '超大 (1M)', nativeTokens: 900000, memoryBudgetChars: 14000 }
})

/**
 * Honest per-CLI capability matrix verified against local CLI `--help` & `orca agent models`.
 * `contextKind: 'native'` passes real CLI window/autocompact flags; `'budget'` only controls
 * the injected memory/context budget sent to the worker (never fabricates fake CLI flags).
 */
export const CLI_CAPABILITIES = Object.freeze({
  claude: {
    supportsModel: true,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    contextKind: 'native',
    contextFlagLabel: '--autocompact',
    slashCommands: 'native+prompt',
    fallbackModels: ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5-5', 'claude-haiku-5-5']
  },
  codex: {
    supportsModel: true,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    contextKind: 'native',
    contextFlagLabel: 'model_auto_compact_token_limit',
    slashCommands: 'prompt-expanded',
    fallbackModels: ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra']
  },
  grok: {
    supportsModel: true,
    efforts: ['low', 'medium', 'high', 'xhigh'],
    contextKind: 'budget',
    slashCommands: 'prompt-expanded',
    fallbackModels: ['grok-4.7', 'grok-4.7-build-fast', 'grok-4.6']
  },
  pi: {
    supportsModel: true,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    contextKind: 'budget',
    slashCommands: 'prompt-expanded',
    fallbackModels: ['stepfun/step-5', 'stepfun/step-ultracode', 'stepfun/step-3.7-flash']
  },
  zcode: {
    supportsModel: true,
    efforts: ['low', 'medium', 'high', 'max'],
    contextKind: 'budget',
    slashCommands: 'prompt-expanded',
    fallbackModels: ['zai/glm-5.4', 'zai/glm-5.3', 'zai/glm-5.1', 'zai/glm-4.7']
  },
  'minimax-code': {
    supportsModel: true,
    efforts: ['low', 'medium', 'high', 'max'],
    contextKind: 'budget',
    slashCommands: 'prompt-expanded',
    fallbackModels: ['minimax/MiniMax-M4', 'minimax/MiniMax-M3']
  },
  'mimo-code': {
    supportsModel: true,
    efforts: ['low', 'medium', 'high', 'max'],
    contextKind: 'budget',
    slashCommands: 'prompt-expanded',
    fallbackModels: ['xiaomi/mimo-v2-pro', 'xiaomi/mimo-v2-omni']
  },
  kimi: {
    supportsModel: true,
    efforts: [],
    contextKind: 'budget',
    slashCommands: 'prompt-expanded',
    fallbackModels: ['kimi-k3.1', 'kimi-k2.5']
  },
  'qwen-code': {
    supportsModel: true,
    efforts: [],
    contextKind: 'budget',
    slashCommands: 'prompt-expanded',
    fallbackModels: ['qwen3.8-max', 'qwen4-max', 'qwen3.7-plus', 'qwen3.6-plus', 'qwen3.5-plus']
  },
  omp: {
    supportsModel: true,
    efforts: [],
    contextKind: 'budget',
    slashCommands: 'prompt-expanded',
    fallbackModels: ['doubao-seed-evolving', 'doubao-seed-2-2-turbo', 'doubao-seed-2.2-turbo', 'doubao-seed-2.1-pro']
  },
  dsh: {
    supportsModel: false,
    efforts: [],
    contextKind: 'budget',
    slashCommands: 'prompt-expanded',
    // `dsh headless` has no --model/--provider flag. The effective identity is
    // read from DSH's durable request/context event after the session runs.
    fallbackModels: []
  },
  antigravity: {
    supportsModel: true,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    contextKind: 'budget',
    slashCommands: 'prompt-expanded',
    fallbackModels: []
  },
  opencode: {
    supportsModel: true,
    efforts: [],
    contextKind: 'budget',
    slashCommands: 'prompt-expanded',
    fallbackModels: []
  }
})

/**
 * Universal headless `/slash` command expander across all 13 CLIs:
 * When a prompt starts with `/cmd [args]`, searches project & user command/skill templates
 * (`.claude/commands`, `.agents/commands`, `~/.claude/commands`, `~/.codex/prompts`,
 * `~/.agents/skills/<cmd>/SKILL.md`, `~/.gemini/config/skills/<cmd>/SKILL.md`) and expands
 * `$ARGUMENTS` cleanly so non-TUI CLIs and `sa-fleet` remote workers run slash workflows reliably.
 */
export function expandSlashCommandPrompt(prompt, { cwd = '', homeDir = os.homedir() } = {}) {
  const raw = String(prompt || '').trim()
  const m = raw.match(/^\/([a-zA-Z0-9][a-zA-Z0-9._:-]{0,63})(?:\s+([\s\S]*))?$/)
  if (!m) return { prompt: raw, expanded: false, commandName: null, templatePath: null }
  const cmdName = m[1]
  const restArgs = String(m[2] || '').trim()
  if (cmdName.includes('..') || cmdName.includes('/') || cmdName.includes('\\')) {
    return { prompt: raw, expanded: false, commandName: null, templatePath: null }
  }
  const safeFile = `${cmdName.replace(/:/g, path.sep)}.md`
  const candidates = []
  if (cwd) {
    candidates.push(
      path.join(cwd, '.claude', 'commands', safeFile),
      path.join(cwd, '.agents', 'commands', safeFile),
      path.join(cwd, '.codex', 'prompts', safeFile),
      path.join(cwd, '.agents', 'skills', cmdName, 'SKILL.md')
    )
  }
  if (homeDir) {
    candidates.push(
      path.join(homeDir, '.claude', 'commands', safeFile),
      path.join(homeDir, '.codex', 'prompts', safeFile),
      path.join(homeDir, '.agents', 'skills', cmdName, 'SKILL.md'),
      path.join(homeDir, '.gemini', 'config', 'skills', cmdName, 'SKILL.md')
    )
  }
  for (const cand of candidates) {
    try {
      if (!fs.existsSync(cand) || !fs.statSync(cand).isFile()) continue
      const tpl = fs.readFileSync(cand, 'utf8').trim()
      if (!tpl) continue
      const body = tpl.includes('$ARGUMENTS')
        ? tpl.replace(/\$ARGUMENTS/g, restArgs)
        : restArgs
          ? `${tpl}\n\n---\nUser arguments:\n${restArgs}`
          : tpl
      return {
        prompt: `[Expanded slash command /${cmdName} from ${path.basename(cand)}]\n${body}`,
        expanded: true,
        commandName: cmdName,
        templatePath: cand
      }
    } catch {
      // try next candidate
    }
  }
  return { prompt: raw, expanded: false, commandName: cmdName, templatePath: null }
}

const VALID_MODES = new Set(['plan', 'build'])
export const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
const VALID_TIERS = new Set(['fast', 'balanced', 'deep'])
export const VALID_CONTEXTS = new Set(Object.keys(CONTEXT_PRESETS))

/**
 * Resolve unified sub-agent execution profile (planning mode, reasoning effort, model override,
 * and context preset) from explicit CLI flags -> per-role policy profile -> role defaults.
 */
export function resolveWorkerExecutionProfile({
  agent = null,
  role = 'implement',
  mode = null,
  effort = null,
  tier = null,
  model = null,
  context = null,
  roleProfile = null
} = {}) {
  const cleanRole = String(role || 'implement').trim().toLowerCase()
  const defaults = ROLE_EXECUTION_DEFAULTS[cleanRole] || ROLE_EXECUTION_DEFAULTS.implement
  const rp = roleProfile && typeof roleProfile === 'object' ? roleProfile : {}

  const pick = (explicit, saved, fallback, allowed) => {
    const e = String(explicit || '').trim().toLowerCase()
    if (e && e !== 'auto' && allowed.has(e)) return e
    const s = String(saved || '').trim().toLowerCase()
    if (s && s !== 'auto' && allowed.has(s)) return s
    return fallback
  }

  const resolvedMode = pick(mode, rp.mode, defaults.mode, VALID_MODES)
  const resolvedEffort = pick(effort, rp.effort, defaults.effort, VALID_EFFORTS)
  const resolvedTier = pick(tier, rp.tier, defaults.tier, VALID_TIERS)
  const resolvedContext = pick(context, rp.context, defaults.context || 'auto', VALID_CONTEXTS)

  const orcaAgent = String(agent?.orcaAgent || agent?.id || '').trim().toLowerCase()
  const modelRe = /^[a-zA-Z0-9._:/[\]=",-]{1,160}$/
  const explicitModel = typeof model === 'string' && modelRe.test(model.trim()) ? model.trim() : null
  const savedModel = typeof rp.model === 'string' && modelRe.test(rp.model.trim()) ? rp.model.trim() : null
  const agentDefaultModel = typeof agent?.model === 'string' && agent.model.trim() ? agent.model.trim() : null
  const tierModel = VENDOR_TIER_MODELS[orcaAgent]?.[resolvedTier] || null
  const resolvedModel = explicitModel || savedModel || agentDefaultModel || tierModel || null

  return {
    role: cleanRole,
    mode: resolvedMode,
    effort: resolvedEffort,
    tier: resolvedTier,
    model: resolvedModel,
    context: resolvedContext
  }
}

const MAX_MCP_CONFIG_BYTES = 4 * 1024 * 1024

function isGlobalMcpEnvEnabled(env = process.env) {
  const raw = String(env?.SA_WORKER_ALLOW_MCP || '').trim().toLowerCase()
  return raw === '1' || raw === 'true'
}

/**
 * Resolve the effective Claude MCP isolation policy label for audit logs and `--dry-run`.
 * Returns `'custom_config' | 'global_opt_in' | 'strict'`.
 */
export function resolveClaudeMcpIsolationMode({ allowGlobalMcp = false, mcpConfigPath = null, env = process.env } = {}) {
  if (mcpConfigPath !== undefined && mcpConfigPath !== null && String(mcpConfigPath).trim() !== '') {
    return 'custom_config'
  }
  if (allowGlobalMcp === true || isGlobalMcpEnvEnabled(env)) {
    return 'global_opt_in'
  }
  return 'strict'
}

/**
 * Build Claude CLI MCP isolation flags for headless workers.
 *
 * Precedence:
 *   1. Explicit `mcpConfigPath` -> `['--strict-mcp-config', '--mcp-config', effectivePath]`
 *      (uses canonical `fs.realpathSync` target when `validateExists: true`)
 *   2. `allowGlobalMcp === true` or `SA_WORKER_ALLOW_MCP=1|true` -> `[]` (legacy opt-in)
 *   3. Default headless isolation -> `['--strict-mcp-config']` (zero global MCP servers)
 */
export function resolveClaudeMcpArgs({
  allowGlobalMcp = false,
  mcpConfigPath = null,
  validateExists = false,
  env = process.env
} = {}) {
  if (mcpConfigPath !== undefined && mcpConfigPath !== null) {
    if (typeof mcpConfigPath !== 'string') {
      throw new Error('invalid mcpConfigPath: must be a non-empty file path string')
    }
    if (mcpConfigPath.includes('\0') || /[\r\n]/.test(mcpConfigPath)) {
      throw new Error('invalid mcpConfigPath: path must not contain NUL bytes or newlines')
    }
    const trimmed = mcpConfigPath.trim()
    if (!trimmed) {
      throw new Error('invalid mcpConfigPath: must be a non-empty file path')
    }
    if (trimmed.startsWith('-')) {
      throw new Error('invalid mcpConfigPath: path must not start with "-"')
    }
    const resolvedPath = path.resolve(trimmed)
    let effectivePath = resolvedPath
    if (validateExists) {
      let realPath
      try {
        realPath = fs.realpathSync(resolvedPath)
      } catch (err) {
        throw new Error(`invalid mcpConfigPath: file not found or inaccessible (${resolvedPath}): ${err?.code || err?.message || err}`)
      }
      let stat
      try {
        stat = fs.statSync(realPath)
      } catch (err) {
        throw new Error(`invalid mcpConfigPath: cannot stat file (${resolvedPath}): ${err?.code || err?.message || err}`)
      }
      if (!stat.isFile()) {
        throw new Error(`invalid mcpConfigPath: must be a regular JSON file, not a directory or special file (${resolvedPath})`)
      }
      if (stat.size > MAX_MCP_CONFIG_BYTES) {
        throw new Error(`invalid mcpConfigPath: file exceeds max size (${MAX_MCP_CONFIG_BYTES} bytes): ${resolvedPath}`)
      }
      let raw
      try {
        fs.accessSync(realPath, fs.constants.R_OK)
        raw = fs.readFileSync(realPath, 'utf8')
      } catch (err) {
        throw new Error(`invalid mcpConfigPath: unreadable file (${resolvedPath}): ${err?.code || err?.message || err}`)
      }
      let parsed
      try {
        parsed = JSON.parse(raw)
      } catch {
        throw new Error(
          `invalid mcpConfigPath: invalid JSON in --mcp-config (${resolvedPath}): file must contain a valid JSON object`
        )
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`invalid mcpConfigPath: JSON root must be an object (${resolvedPath})`)
      }
      effectivePath = realPath
    }
    return ['--strict-mcp-config', '--mcp-config', effectivePath]
  }
  if (allowGlobalMcp === true || isGlobalMcpEnvEnabled(env)) {
    return []
  }
  return ['--strict-mcp-config']
}

/**
 * Resolve exact headless CLI invocation for any Super-Agent roster entry,
 * translating unified `mode`, `effort`, `model`, and `context` overrides
 * into each vendor CLI's verified native flags.
 */
export function buildHeadlessCommandSpec(
  agent,
  {
    prompt,
    cwd,
    outputFile = null,
    mode = null,
    effort = null,
    model: modelOverride = null,
    context = null,
    allowGlobalMcp = false,
    mcpConfigPath = null,
    claudeConfigPath = undefined,
    zcodeConfigDir = undefined,
    maxSubagents = null,
    piSubagentExtPath = PI_SUBAGENT_EXT_PATH,
    env = process.env
  } = {}
) {
  const workDir = cwd && fs.existsSync(cwd) ? cwd : os.homedir()
  const orcaAgent = String(agent?.orcaAgent || agent?.id || '').trim()
  const model = (modelOverride ? String(modelOverride).trim() : null) || (agent?.model ? String(agent.model).trim() : null)
  const cleanMode = mode && VALID_MODES.has(String(mode).toLowerCase()) ? String(mode).toLowerCase() : null
  const cleanEffort = effort && VALID_EFFORTS.has(String(effort).toLowerCase()) ? String(effort).toLowerCase() : null
  const cleanContext = context && VALID_CONTEXTS.has(String(context).toLowerCase()) ? String(context).toLowerCase() : 'auto'
  const ctxPreset = CONTEXT_PRESETS[cleanContext] || CONTEXT_PRESETS.auto
  const text = String(prompt || '').trim()
  const rawSub =
    maxSubagents !== null && maxSubagents !== undefined
      ? Number(maxSubagents)
      : env?.SA_MAX_SUBAGENTS !== undefined && String(env.SA_MAX_SUBAGENTS).trim() !== ''
        ? Number(env.SA_MAX_SUBAGENTS)
        : 0
  const effectiveSubagents = Number.isFinite(rawSub) && rawSub > 0 ? Math.min(6, Math.floor(rawSub)) : 0
  const subagentDepth = Number.isFinite(Number(env?.SA_SUBAGENT_DEPTH)) ? Math.max(0, Math.floor(Number(env.SA_SUBAGENT_DEPTH))) : 0

  switch (orcaAgent) {
    case 'codex': {
      const args = ['exec', '--json']
      if (cleanMode === 'plan') {
        args.push('-s', 'read-only', '-c', 'approval_policy="never"')
      } else {
        args.push('--dangerously-bypass-approvals-and-sandbox')
      }
      args.push('--skip-git-repo-check', '-C', workDir)
      if (cleanEffort) {
        args.push('-c', `model_reasoning_effort="${cleanEffort}"`)
      }
      if (ctxPreset.nativeTokens) {
        args.push('-c', `model_auto_compact_token_limit=${ctxPreset.nativeTokens}`)
      }
      if (model) args.push('-m', model)
      if (outputFile) args.push('-o', outputFile)
      args.push('-')
      return { cmd: 'codex', args, stdinText: text, cwd: workDir, outputFile, streamProtocol: 'codex-jsonl' }
    }
    case 'claude': {
      const args = ['-p']
      if (cleanMode === 'plan') {
        args.push('--permission-mode', 'plan')
      } else {
        args.push('--dangerously-skip-permissions')
      }
      args.push('--output-format', 'stream-json', '--verbose')
      if (cleanEffort) {
        const claudeEffort = cleanEffort === 'ultra' ? 'max' : cleanEffort
        args.push('--effort', claudeEffort)
      }
      if (ctxPreset.nativeTokens) {
        args.push('--autocompact', String(ctxPreset.nativeTokens))
      }
      if (model) {
        const claudeModel = resolveClaudeModelArg(
          model,
          claudeConfigPath !== undefined ? { configPath: claudeConfigPath } : undefined
        )
        if (claudeModel) args.push('--model', claudeModel)
      }
      args.push(...resolveClaudeMcpArgs({ allowGlobalMcp, mcpConfigPath, env }))
      return {
        cmd: 'claude',
        args,
        stdinText: text,
        cwd: workDir,
        streamProtocol: 'claude-stream-json'
      }
    }
    case 'antigravity': {
      // agy treats `-p` as taking its value (`-p=<prompt>`); placing `--dangerously-skip-permissions`
      // after `-p` makes agy consume the flag itself as the prompt and error out.
      const args = ['--dangerously-skip-permissions', '--output-format', 'text']
      args.push('--mode', cleanMode === 'plan' ? 'plan' : 'auto')
      if (cleanEffort) {
        const agyEffort = cleanEffort === 'ultra' ? 'max' : cleanEffort
        args.push('--effort', agyEffort)
      }
      if (model) {
        const claudeModel = resolveClaudeModelArg(
          model,
          claudeConfigPath !== undefined ? { configPath: claudeConfigPath } : undefined
        )
        if (claudeModel) args.push('--model', claudeModel)
      }
      args.push(`-p=${text}`)
      return {
        cmd: 'agy',
        args,
        stdinText: null,
        cwd: workDir
      }
    }
    case 'pi': {
      // Ephemeral `--no-session` avoids SQLite/session file contention under concurrent workers;
      // `--mode json` streams real-time JSONL progress so active workers never hit false idle timeouts.
      // When L2 subagents are authorized (and depth < 1), load Conductor's managed `-e pi-subagent-ext.mjs`.
      const args = ['-p', '--no-session', '--mode', 'json']
      const enablePiSubagent = effectiveSubagents > 0 && subagentDepth < 1 && Boolean(piSubagentExtPath)
      if (enablePiSubagent) {
        args.push('-e', piSubagentExtPath)
      }
      if (cleanMode === 'plan') {
        args.push('--exclude-tools', 'edit,write')
      }
      if (cleanEffort) {
        const piThinking = cleanEffort === 'ultra' ? 'max' : cleanEffort
        args.push('--thinking', piThinking)
      }
      let piModel = null
      if (model) {
        piModel = !model.includes('/') && /^step-/i.test(model) ? `stepfun/${model}` : model
        args.push('--model', piModel)
      }
      args.push(text)
      const envPatch = enablePiSubagent
        ? {
            SA_MAX_SUBAGENTS: String(effectiveSubagents),
            SA_SUBAGENT_MODE: cleanMode || 'build',
            SA_SUBAGENT_DEPTH: '0',
            ...(piModel ? { SA_SUBAGENT_MODEL: piModel } : {})
          }
        : undefined
      return {
        cmd: 'pi',
        args,
        stdinText: null,
        cwd: workDir,
        ...(envPatch ? { envPatch } : {}),
        streamProtocol: 'pi-jsonl'
      }
    }
    case 'omp': {
      // Ephemeral `--no-session` + `--mode json` streams real-time pi-agent-core JSONL progress.
      // `omp` ships built-in parallel `task` + `wait` subagent tools enabled by default.
      const effectivePrompt = cleanMode === 'plan' ? `[只读规划模式，禁止修改任何文件]\n${text}` : text
      const args = ['-p', '--no-session', '--mode', 'json']
      if (model) {
        const ompModel = !model.includes('/') && /^doubao-/i.test(model) ? `doubao/${model}` : model
        args.push('--model', ompModel)
      }
      args.push(effectivePrompt)
      return {
        cmd: 'omp',
        args,
        stdinText: null,
        cwd: workDir,
        ...(effectiveSubagents > 0 ? { envPatch: { SA_MAX_SUBAGENTS: String(effectiveSubagents) } } : {}),
        streamProtocol: 'pi-jsonl'
      }
    }
    case 'zcode': {
      // zcode 0.18.4 rejects `--mode plan` in headless `-p` mode; enforce read-only via `--disallowed-tools`.
      // `--output-format stream-json` (documented in zcode docs/HEADLESS.md) streams live JSONL session
      // events + a terminal `result` record so long-running GLM tasks never go silent until completion.
      const args = ['-p', text, '--mode', 'yolo']
      if (cleanMode === 'plan') {
        args.push('--disallowed-tools', 'Edit', 'Write')
      }
      args.push('--cwd', workDir, '--output-format', 'stream-json')
      if (cleanEffort) {
        // zcode only supports `low | high | max` (rejects `medium`): keep read-only `plan` medium
        // slices lightweight (`low`) to avoid 20+ minute research stalls, while `build` medium -> `high`.
        const zcodeEffort =
          cleanEffort === 'xhigh' || cleanEffort === 'ultra'
            ? 'max'
            : cleanEffort === 'medium'
              ? cleanMode === 'plan'
                ? 'low'
                : 'high'
              : cleanEffort
        args.push('--effort', zcodeEffort)
      }
      if (model) {
        const zcodeModel = resolveZcodeModelArg(
          model,
          zcodeConfigDir !== undefined ? { configDir: zcodeConfigDir } : undefined
        )
        if (zcodeModel) args.push('--model', zcodeModel)
      }
      return {
        cmd: 'zcode',
        args,
        stdinText: null,
        cwd: workDir,
        streamProtocol: 'zcode-stream-json'
      }
    }
    case 'dsh': {
      const args = ['headless', '--json']
      if (cleanMode === 'plan') {
        args.push('--permission-mode', 'read-only')
      }
      args.push(text)
      return {
        cmd: 'dsh',
        args,
        stdinText: null,
        cwd: workDir,
        envPatch: {
          DSH_PERMISSION_MODE: cleanMode === 'plan' ? 'read-only' : 'danger-full-access'
        },
        streamProtocol: 'dsh-jsonl'
      }
    }
    case 'grok': {
      const effectivePrompt = cleanMode === 'plan' ? `[只读规划模式，禁止修改任何文件]\n${text}` : text
      const args = ['-p', effectivePrompt, '--always-approve']
      if (cleanMode === 'plan') {
        args.push('--disallowed-tools', 'write,search_replace', '--no-plan')
      }
      args.push('--output-format', 'stream-json')
      if (cleanEffort) {
        const grokEffort = cleanEffort === 'max' || cleanEffort === 'ultra' ? 'xhigh' : cleanEffort
        args.push('--reasoning-effort', grokEffort)
      }
      if (model) args.push('-m', model)
      return {
        cmd: 'grok',
        args,
        stdinText: null,
        cwd: workDir,
        streamProtocol: 'claude-stream-json'
      }
    }
    case 'qwen-code': {
      const effectivePrompt = cleanMode === 'plan' ? `[只读规划模式，禁止修改任何文件]\n${text}` : text
      const args = ['-p', effectivePrompt, '--yolo', '-o', 'stream-json']
      if (effectiveSubagents > 0) {
        // Keep L2 subagents available while preventing uncontrolled L3+ nesting explosions.
        args.push('--max-subagent-depth', '1')
      }
      if (model) args.push('-m', model)
      return {
        cmd: 'qwen',
        args,
        stdinText: null,
        cwd: workDir,
        envPatch: {
          QWEN_CODE_SUPPRESS_YOLO_WARNING: '1',
          ...(effectiveSubagents > 0 ? { SA_MAX_SUBAGENTS: String(effectiveSubagents) } : {})
        },
        streamProtocol: 'claude-stream-json'
      }
    }
    case 'minimax-code': {
      // Official MiniMax Code CLI (`mcode exec`) headless mode
      const effectivePrompt = cleanMode === 'plan' ? `[只读规划模式，禁止修改任何文件]\n${text}` : text
      const args = [
        'exec',
        '--cwd',
        workDir,
        '--prompt-mode',
        'coding',
        '--permission',
        cleanMode === 'plan' ? 'off' : 'full',
        '--output-format',
        'stream-json'
      ]
      if (cleanEffort) {
        const mcodeEffort = cleanEffort === 'xhigh' || cleanEffort === 'ultra' ? 'max' : cleanEffort
        args.push('--effort', mcodeEffort)
      }
      if (model) {
        const mcodeModel = model.includes('/') ? model : `minimax/${model}`
        args.push('--model', mcodeModel)
      }
      if (outputFile) args.push('-o', outputFile)
      args.push(effectivePrompt)
      return {
        cmd: 'mcode',
        args,
        stdinText: null,
        cwd: workDir,
        outputFile,
        streamProtocol: 'mcode-stream-json'
      }
    }
    case 'mimo-code': {
      // mimo is OpenCode-derived: headless subcommand is `mimo run` (`-p` is `--password`, NOT `--prompt`!)
      const effectivePrompt = cleanMode === 'plan' ? `[只读规划模式，禁止修改任何文件]\n${text}` : text
      const args = ['run', '--yolo', '--dir', workDir]
      if (cleanEffort) {
        const mimoVariant = cleanEffort === 'xhigh' || cleanEffort === 'ultra' ? 'max' : cleanEffort
        args.push('--variant', mimoVariant)
      }
      if (model) args.push('-m', model)
      args.push(effectivePrompt)
      return {
        cmd: 'mimo',
        args,
        stdinText: null,
        cwd: workDir
      }
    }
    case 'kimi': {
      // kimi 2.10.0 explicitly forbids combining `-p` (`--prompt`) with `--auto`, `--plan`, or `--yolo`
      const effectivePrompt = cleanMode === 'plan' ? `[只读规划模式，禁止修改任何文件]\n${text}` : text
      const args = ['-p', effectivePrompt]
      if (model) args.push('-m', model)
      return {
        cmd: 'kimi',
        args,
        stdinText: null,
        cwd: workDir
      }
    }
    case 'opencode': {
      const args = ['run', '--auto', '--archived']
      if (model) args.push('-m', model)
      args.push(text)
      return { cmd: 'opencode', args, stdinText: null, cwd: workDir }
    }
    default:
      return null
  }
}

/**
 * Read DEEPSEEK_API_KEY from ~/.config/deepseek/env (or DEEPSEEK_ENV_FILE) purely in memory
 * so `dsh headless` spawned from non-interactive GUI workers inherits the configured key
 * without ever logging or serializing credentials.
 */
export function loadDeepSeekEnvKey(envFilePath = process.env.DEEPSEEK_ENV_FILE || path.join(os.homedir(), '.config', 'deepseek', 'env')) {
  try {
    if (!envFilePath || !fs.existsSync(envFilePath)) return ''
    const raw = fs.readFileSync(envFilePath, 'utf8')
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim()
      if (!t || t.startsWith('#')) continue
      const m = t.match(/^(?:export\s+)?DEEPSEEK_API_KEY\s*=\s*(.+)$/)
      if (!m) continue
      let val = m[1].trim()
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1)
      }
      if (val) return val
    }
  } catch {
    // ignore unreadable env file
  }
  return ''
}
