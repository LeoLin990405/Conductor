/**
 * Unified Runtime CLI Runner, Model Identity & Multi-Vendor `/slash` Adapter.
 *
 * Consolidates:
 *   1. Model Identity & DSH Runtime Resolution (`model-identity.mjs`)
 *   2. Multi-Vendor 15-CLI Capability & `/slash` Unification Adapter (`cli-slash-adapter.mjs`)
 *   3. Headless CLI Command Spec, Structured Stream Parser & Process Runner (`headless-runner.mjs`)
 */

import { execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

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

const ALL_SLASH_COMMANDS = Object.freeze([
  '/review',
  '/plan',
  '/compact',
  '/status',
  '/test',
  '/security',
  '/explain',
  '/diff',
  '/fix'
])

const LOCAL_EMULATED_COMMANDS = Object.freeze([
  '/review',
  '/plan',
  '/status',
  '/test',
  '/security',
  '/explain',
  '/diff',
  '/fix'
])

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
    supportsSubagents: true,
    maxParallelSubagents: 4,
    nativeSlashCommands: ['/review', '/plan', '/compact', '/security', '/status'],
    promptEmulatedSlashCommands: ['/test', '/explain', '/diff', '/fix'],
    unsupportedSlashCommands: [],
    notes: 'Supports native slash commands and native --permission-mode plan / --autocompact flags in headless -p stream-json mode.'
  }),
  codex: freezeProfile({
    id: 'codex',
    vendor: 'openai',
    orcaAgent: 'codex',
    cliBin: 'codex',
    aliases: ['codex', 'openai'],
    supportsHeadless: true,
    supportsSubagents: true,
    maxParallelSubagents: 4,
    nativeSlashCommands: [],
    promptEmulatedSlashCommands: ALL_SLASH_COMMANDS,
    unsupportedSlashCommands: [],
    notes: 'Headless `codex exec --json` uses prompt-emulated slash directives with native read-only sandbox (-s read-only) and model_auto_compact_token_limit.'
  }),
  'glm-53': freezeProfile({
    id: 'glm-53',
    vendor: 'zhipu',
    orcaAgent: 'zcode',
    cliBin: 'zcode',
    aliases: ['glm-53', 'zcode', 'glm', 'zhipu', 'zai'],
    supportsHeadless: true,
    supportsSubagents: false,
    maxParallelSubagents: 1,
    nativeSlashCommands: [],
    promptEmulatedSlashCommands: ALL_SLASH_COMMANDS,
    unsupportedSlashCommands: [],
    notes: 'Headless `zcode -p --mode yolo` uses prompt-emulated slash directives and enforces plan read-only via --disallowed-tools Edit Write.'
  }),
  'minimax-m3': freezeProfile({
    id: 'minimax-m3',
    vendor: 'minimax',
    orcaAgent: 'minimax-code',
    cliBin: 'mcode',
    aliases: ['minimax-m3', 'minimax', 'minimax-code', 'mcode'],
    supportsHeadless: true,
    supportsSubagents: false,
    maxParallelSubagents: 1,
    nativeSlashCommands: [],
    promptEmulatedSlashCommands: ALL_SLASH_COMMANDS,
    unsupportedSlashCommands: [],
    notes: 'Headless `mcode exec --output-format stream-json` uses prompt-emulated slash directives with --permission off|full.'
  }),
  'doubao-21': freezeProfile({
    id: 'doubao-21',
    vendor: 'bytedance',
    orcaAgent: 'omp',
    cliBin: 'omp',
    aliases: ['doubao-21', 'doubao', 'omp', 'bytedance'],
    supportsHeadless: true,
    supportsSubagents: false,
    maxParallelSubagents: 1,
    nativeSlashCommands: [],
    promptEmulatedSlashCommands: ALL_SLASH_COMMANDS,
    unsupportedSlashCommands: [],
    notes: 'Headless `omp -p` executes prompt-emulated slash directives across the catalog.'
  }),
  'qwen-code': freezeProfile({
    id: 'qwen-code',
    vendor: 'alibaba',
    orcaAgent: 'qwen-code',
    cliBin: 'qwen',
    aliases: ['qwen-code', 'qwen', 'alibaba', 'alibaba-token-plan'],
    supportsHeadless: true,
    supportsSubagents: false,
    maxParallelSubagents: 1,
    nativeSlashCommands: [],
    promptEmulatedSlashCommands: ALL_SLASH_COMMANDS,
    unsupportedSlashCommands: [],
    notes: 'Headless `qwen -p --yolo` executes prompt-emulated slash directives across the catalog.'
  }),
  'step-5': freezeProfile({
    id: 'step-5',
    vendor: 'stepfun',
    orcaAgent: 'pi',
    cliBin: 'pi',
    aliases: ['step-5', 'step', 'pi', 'stepfun'],
    supportsHeadless: true,
    supportsSubagents: false,
    maxParallelSubagents: 1,
    nativeSlashCommands: [],
    promptEmulatedSlashCommands: ALL_SLASH_COMMANDS,
    unsupportedSlashCommands: [],
    notes: 'Headless `pi -p --no-session` enforces plan mode via --exclude-tools edit,write with prompt-emulated slash directives.'
  }),
  dsh: freezeProfile({
    id: 'dsh',
    vendor: 'deepseek',
    orcaAgent: 'dsh',
    cliBin: 'dsh',
    aliases: ['dsh', 'deepseek'],
    supportsHeadless: true,
    supportsSubagents: true,
    maxParallelSubagents: 3,
    nativeSlashCommands: [],
    promptEmulatedSlashCommands: ALL_SLASH_COMMANDS,
    unsupportedSlashCommands: [],
    notes: 'Headless `dsh headless --json` supports structured JSONL streaming, --permission-mode read-only, and prompt-emulated slash directives.'
  }),
  'local-qwen': freezeProfile({
    id: 'local-qwen',
    vendor: 'local',
    orcaAgent: 'opencode',
    cliBin: 'opencode',
    aliases: ['local-qwen', 'local', 'opencode'],
    supportsHeadless: true,
    supportsSubagents: false,
    maxParallelSubagents: 1,
    nativeSlashCommands: [],
    promptEmulatedSlashCommands: LOCAL_EMULATED_COMMANDS,
    unsupportedSlashCommands: ['/compact'],
    notes: 'Local unmetered model via `opencode run --auto --archived`; single-stream local-budget execution with no persistent session /compact.'
  }),
  cursor: freezeProfile({
    id: 'cursor',
    vendor: 'cursor',
    orcaAgent: 'cursor',
    cliBin: 'cursor',
    aliases: ['cursor'],
    supportsHeadless: false,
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
    supportsSubagents: false,
    maxParallelSubagents: 1,
    nativeSlashCommands: [],
    promptEmulatedSlashCommands: ALL_SLASH_COMMANDS,
    unsupportedSlashCommands: [],
    notes: 'Headless `grok -p --always-approve --output-format stream-json` enforces plan mode via `--disallowed-tools write,search_replace --no-plan` and prompt-emulated slash directives.'
  }),
  'kimi-k31': freezeProfile({
    id: 'kimi-k31',
    vendor: 'moonshot',
    orcaAgent: 'kimi',
    cliBin: 'kimi',
    aliases: ['kimi-k31', 'kimi', 'moonshot'],
    supportsHeadless: true,
    supportsSubagents: false,
    maxParallelSubagents: 1,
    nativeSlashCommands: [],
    promptEmulatedSlashCommands: ALL_SLASH_COMMANDS,
    unsupportedSlashCommands: [],
    notes: 'Headless `kimi -p` forbids combining -p with --plan/--yolo; read-only constraints are enforced via prompt directive.'
  }),
  'mimo-code': freezeProfile({
    id: 'mimo-code',
    vendor: 'xiaomi',
    orcaAgent: 'mimo-code',
    cliBin: 'mimo',
    aliases: ['mimo-code', 'mimo', 'xiaomi'],
    supportsHeadless: true,
    supportsSubagents: false,
    maxParallelSubagents: 1,
    nativeSlashCommands: [],
    promptEmulatedSlashCommands: ALL_SLASH_COMMANDS,
    unsupportedSlashCommands: [],
    notes: 'Headless `mimo run --yolo --dir <cwd>` uses prompt-emulated slash directives.'
  }),
  antigravity: freezeProfile({
    id: 'antigravity',
    vendor: 'google',
    orcaAgent: 'antigravity',
    cliBin: 'agy',
    aliases: ['antigravity', 'agy', 'google'],
    supportsHeadless: true,
    supportsSubagents: true,
    maxParallelSubagents: 4,
    nativeSlashCommands: [],
    promptEmulatedSlashCommands: ALL_SLASH_COMMANDS,
    unsupportedSlashCommands: [],
    notes: 'Headless `agy --mode plan|auto -p=<prompt>` uses prompt-emulated slash directives with full subagent capability.'
  }),
  'manus-research': freezeProfile({
    id: 'manus-research',
    vendor: 'manus',
    orcaAgent: null,
    cliBin: null,
    aliases: ['manus-research', 'manus'],
    supportsHeadless: false,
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

function resolveProfile(vendorOrAgentId) {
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
// Section 3: Headless CLI Command Spec, Stream Parser & Worker Process Runner
// ============================================================================

const DEFAULT_PATH = Array.from(
  new Set(
    [
      ...(process.env.PATH ? process.env.PATH.split(path.delimiter) : []),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      path.join(os.homedir(), '.local', 'bin'),
      path.join(os.homedir(), 'bin'),
      '/usr/bin',
      '/bin'
    ].filter(Boolean)
  )
).join(path.delimiter)

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1B(?:\][^\x07\x1B]*(?:\x07|\x1B\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g

export function stripAnsi(str) {
  return String(str || '').replace(ANSI_RE, '')
}

export const ROLE_EXECUTION_DEFAULTS = Object.freeze({
  research: { mode: 'plan', effort: 'medium', tier: 'fast', context: 'auto' },
  architect: { mode: 'plan', effort: 'high', tier: 'deep', context: 'auto' },
  review: { mode: 'plan', effort: 'high', tier: 'balanced', context: 'auto' },
  implement: { mode: 'build', effort: 'medium', tier: 'balanced', context: 'auto' },
  debug: { mode: 'build', effort: 'high', tier: 'balanced', context: 'auto' }
})

// Verified local CLI tier aliases (only map vendors with guaranteed official aliases)
// Keep `balanced` on `sonnet` so routine implement/debug tasks do not burn Opus/Fable by default.
export const VENDOR_TIER_MODELS = Object.freeze({
  claude: { fast: 'sonnet', balanced: 'sonnet', deep: 'fable' }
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

function readClaudeDefaultModel() {
  try {
    const cfgPath = path.join(os.homedir(), '.claude', 'settings.json')
    if (!fs.existsSync(cfgPath)) return ''
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
    return typeof parsed?.model === 'string' ? parsed.model.trim() : ''
  } catch {
    return ''
  }
}

/**
 * Resolve the effective model name for UI badges, dispatch logs, and event store
 * even when `--model` was not passed explicitly (never returns inner parens).
 */
export function resolveEffectiveModelLabel(agent = null, profile = null) {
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
  if (!fallback && orcaAgent === 'claude') fallback = readClaudeDefaultModel()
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
    fallbackModels: ['claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5-5', 'claude-haiku-5-5']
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
    fallbackModels: ['zai/glm-5.3', 'zai/glm-5.1', 'zai/glm-4.7']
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
    fallbackModels: ['qwen3-coder-plus', 'qwen3.5-plus']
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

/**
 * Resolve exact headless CLI invocation for any Super-Agent roster entry,
 * translating unified `mode`, `effort`, `model`, and `context` overrides
 * into each vendor CLI's verified native flags.
 */
export function buildHeadlessCommandSpec(
  agent,
  { prompt, cwd, outputFile = null, mode = null, effort = null, model: modelOverride = null, context = null } = {}
) {
  const workDir = cwd && fs.existsSync(cwd) ? cwd : os.homedir()
  const orcaAgent = String(agent?.orcaAgent || agent?.id || '').trim()
  const model = (modelOverride ? String(modelOverride).trim() : null) || (agent?.model ? String(agent.model).trim() : null)
  const cleanMode = mode && VALID_MODES.has(String(mode).toLowerCase()) ? String(mode).toLowerCase() : null
  const cleanEffort = effort && VALID_EFFORTS.has(String(effort).toLowerCase()) ? String(effort).toLowerCase() : null
  const cleanContext = context && VALID_CONTEXTS.has(String(context).toLowerCase()) ? String(context).toLowerCase() : 'auto'
  const ctxPreset = CONTEXT_PRESETS[cleanContext] || CONTEXT_PRESETS.auto
  const text = String(prompt || '').trim()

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
      if (model) args.push('--model', model)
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
      if (model) args.push('--model', model)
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
      const args = ['-p', '--no-session', '--mode', 'json']
      if (cleanMode === 'plan') {
        args.push('--exclude-tools', 'edit,write')
      }
      if (cleanEffort) {
        const piThinking = cleanEffort === 'ultra' ? 'max' : cleanEffort
        args.push('--thinking', piThinking)
      }
      if (model) {
        const piModel = !model.includes('/') && /^step-/i.test(model) ? `stepfun/${model}` : model
        args.push('--model', piModel)
      }
      args.push(text)
      return { cmd: 'pi', args, stdinText: null, cwd: workDir, streamProtocol: 'pi-jsonl' }
    }
    case 'omp': {
      // Ephemeral `--no-session` + `--mode json` streams real-time pi-agent-core JSONL progress.
      const effectivePrompt = cleanMode === 'plan' ? `[只读规划模式，禁止修改任何文件]\n${text}` : text
      const args = ['-p', '--no-session', '--mode', 'json']
      if (model) {
        const ompModel = !model.includes('/') && /^doubao-/i.test(model) ? `doubao/${model}` : model
        args.push('--model', ompModel)
      }
      args.push(effectivePrompt)
      return { cmd: 'omp', args, stdinText: null, cwd: workDir, streamProtocol: 'pi-jsonl' }
    }
    case 'zcode': {
      // zcode 0.18.4 rejects `--mode plan` in headless `-p` mode; enforce read-only via `--disallowed-tools`
      // and requires `--model` to be a `<provider>/<model>` ID (e.g. `zai/glm-5.3`).
      // `--output-format stream-json` (documented in zcode docs/HEADLESS.md) streams live JSONL session
      // events + a terminal `result` record so long-running GLM tasks never go silent until completion.
      const args = ['-p', text, '--mode', 'yolo']
      if (cleanMode === 'plan') {
        args.push('--disallowed-tools', 'Edit', 'Write')
      }
      args.push('--cwd', workDir, '--output-format', 'stream-json')
      if (cleanEffort) {
        // zcode only supports `low | high | max` (rejects `medium`); map medium -> high cleanly.
        const zcodeEffort =
          cleanEffort === 'xhigh' || cleanEffort === 'ultra'
            ? 'max'
            : cleanEffort === 'medium'
              ? 'high'
              : cleanEffort
        args.push('--effort', zcodeEffort)
      }
      if (model) {
        const zcodeModel = model.includes('/') ? model : `zai/${model}`
        args.push('--model', zcodeModel)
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
      const args = ['-p', text, '--yolo']
      if (model) args.push('-m', model)
      return {
        cmd: 'qwen',
        args,
        stdinText: null,
        cwd: workDir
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

export function extractProgressTail(rawText, maxLines = 6, maxChars = 420) {
  const lines = stripAnsi(rawText)
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => {
      const t = l.trim()
      if (!t) return false
      if (/^[─━═]{8,}$/.test(t)) return false
      // Defense-in-depth: never leak raw NDJSON protocol events to user-facing progress pills
      if (t.startsWith('{"type":')) return false
      return true
    })
  const tail = lines.slice(-maxLines).join('\n').trim()
  return tail.length > maxChars ? tail.slice(-maxChars) : tail
}

function extractContentBlocksText(content) {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const blk of content) {
    if (blk?.type === 'text' && typeof blk.text === 'string' && blk.text.trim()) {
      parts.push(blk.text.trim())
    }
  }
  return parts.join('\n').trim()
}

function formatCodexErrorInfo(errInfo, fallbackMsg = '') {
  const code = typeof errInfo === 'string' ? errInfo : String(errInfo?.code || errInfo?.type || '')
  const msg = String(fallbackMsg || errInfo?.message || '').trim()
  if (/cyber_policy/i.test(code) || /cyber_policy/i.test(msg)) {
    return `OpenAI cyber_policy 安全策略拦截（常见于对抗/绕过探针测试）${msg ? `: ${msg.slice(0, 140)}` : ''}`
  }
  if (code && msg) return `${code}: ${msg.slice(0, 180)}`
  return (msg || code || '').slice(0, 220)
}

function detectStreamJsonCancelError(obj) {
  if (!obj || typeof obj !== 'object') return ''
  const stopReason = String(
    obj.stop_reason || obj.stopReason || obj.message?.stop_reason || obj.message?.stopReason || ''
  ).trim().toLowerCase()
  const toolNotRun = String(
    obj.toolNotRun || obj.tool_not_run || obj.message?.toolNotRun || obj.message?.tool_not_run || ''
  ).trim().toLowerCase()
  const rawErrFields = [
    obj.subtype,
    obj.reason,
    typeof obj.error === 'string' ? obj.error : obj.error?.type,
    obj.error?.code,
    obj.error?.message,
    typeof obj.result === 'string' && /PermissionCancelled/i.test(obj.result) ? obj.result : ''
  ]
    .filter(Boolean)
    .map((v) => String(v).trim())
  const permCancelHit = rawErrFields.find((s) => /PermissionCancelled/i.test(s))
  if (permCancelHit) {
    return /PermissionCancelled/i.test(permCancelHit) && permCancelHit.startsWith('PermissionCancelled')
      ? permCancelHit.slice(0, 280)
      : `PermissionCancelled: ${permCancelHit.slice(0, 260)}`
  }
  if (stopReason === 'cancelled') {
    const detail = rawErrFields.find(Boolean) || 'stop_reason=cancelled'
    return `PermissionCancelled (${detail})`.slice(0, 280)
  }
  if (toolNotRun === 'cancelled') {
    const detail = rawErrFields.find(Boolean) || 'toolNotRun=cancelled'
    return `PermissionCancelled (${detail})`.slice(0, 280)
  }
  const blockLists = [
    Array.isArray(obj.message?.content) ? obj.message.content : null,
    Array.isArray(obj.content) ? obj.content : null,
    Array.isArray(obj.tool_results) ? obj.tool_results : null
  ].filter(Boolean)
  for (const blocks of blockLists) {
    for (const blk of blocks) {
      if (!blk || typeof blk !== 'object') continue
      const bToolNotRun = String(blk.toolNotRun || blk.tool_not_run || '').trim().toLowerCase()
      const bStopReason = String(blk.stop_reason || blk.stopReason || '').trim().toLowerCase()
      const bText =
        typeof blk.content === 'string'
          ? blk.content
          : Array.isArray(blk.content)
            ? extractContentBlocksText(blk.content)
            : String(blk.error?.message || blk.error || blk.text || '')
      if (/PermissionCancelled/i.test(bText)) {
        return `PermissionCancelled: ${bText.replace(/\s+/g, ' ').trim().slice(0, 260)}`
      }
      if (bToolNotRun === 'cancelled') {
        const msg = bText.replace(/\s+/g, ' ').trim()
        return msg ? `PermissionCancelled (toolNotRun=cancelled): ${msg.slice(0, 220)}` : 'PermissionCancelled (toolNotRun=cancelled)'
      }
      if (bStopReason === 'cancelled') {
        const msg = bText.replace(/\s+/g, ' ').trim()
        return msg ? `PermissionCancelled (stop_reason=cancelled): ${msg.slice(0, 220)}` : 'PermissionCancelled (stop_reason=cancelled)'
      }
    }
  }
  return ''
}

function parseToolInputObject(...candidates) {
  for (const cand of candidates) {
    if (!cand) continue
    if (typeof cand === 'object' && !Array.isArray(cand)) return cand
    if (typeof cand === 'string') {
      const trimmed = cand.trim()
      if (!trimmed) continue
      if (trimmed.startsWith('{')) {
        try {
          const parsed = JSON.parse(trimmed)
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
        } catch {
          const m = trimmed.match(
            /"(?:command|cmd|file_path|filePath|path|target_file|pattern|glob|query|url)"\s*:\s*"([^"\\]{1,120})/i
          )
          if (m) return { _fallbackTarget: m[1] }
        }
      }
    }
  }
  return {}
}

function formatZcodeToolProgressLine(rawName, inp = {}) {
  const name = String(rawName || '').trim()
  const target =
    inp.command ||
    inp.cmd ||
    inp.file_path ||
    inp.filePath ||
    inp.path ||
    inp.target_file ||
    inp.pattern ||
    inp.glob ||
    inp.query ||
    inp.url ||
    inp._fallbackTarget ||
    ''
  const shortTarget = String(target || '').split(/\r?\n/)[0].trim().slice(0, 72)
  if (!name || name.toLowerCase() === 'tool') {
    return shortTarget ? `🔧 tool: ${shortTarget}` : ''
  }
  if (/^(?:bash|shell|exec|command|run_command|command_execution|terminal)$/i.test(name)) {
    return shortTarget ? `⚡ Bash: ${shortTarget}` : '⚡ Bash'
  }
  if (/^(?:read|read_file|view_file|view|file_read)$/i.test(name)) {
    return shortTarget ? `📖 Read: ${shortTarget}` : '📖 Read'
  }
  if (/^(?:edit|edit_file|replace|str_replace|multi_edit|patch|notebook_edit)$/i.test(name)) {
    return shortTarget ? `✏️ Edit: ${shortTarget}` : '✏️ Edit'
  }
  if (/^(?:write|write_file|create_file)$/i.test(name)) {
    return shortTarget ? `✏️ Write: ${shortTarget}` : '✏️ Write'
  }
  if (/^(?:mcp__|mcp[:_-])/i.test(name)) {
    const cleanMcp = name.replace(/^mcp(?:__|[:_-])/i, '').replace(/__/g, '/')
    return shortTarget ? `🔌 MCP ${cleanMcp}: ${shortTarget}` : `🔌 MCP ${cleanMcp}`
  }
  if (/^(?:grep|glob|find|search|ripgrep|list_dir|ls)$/i.test(name)) {
    const capName = name.charAt(0).toUpperCase() + name.slice(1)
    return shortTarget ? `🔍 ${capName}: ${shortTarget}` : `🔍 ${capName}`
  }
  return shortTarget ? `🔧 ${name}: ${shortTarget}` : `🔧 ${name}`
}

/**
 * Parse one NDJSON event line from `claude/grok --output-format stream-json`,
 * `codex exec --json`, `mcode exec --output-format stream-json`, `dsh headless --json`,
 * or `pi/omp --mode json`
 * into a crisp human-readable progress line + assistant text / final result / structured error.
 */
export function parseStructuredCliEvent(line, protocol = '') {
  const clean = String(line || '').trim()
  if (!clean.startsWith('{')) return null
  let obj
  try {
    obj = JSON.parse(clean)
  } catch {
    return null
  }
  if (!obj || typeof obj !== 'object') return null

  if (protocol === 'dsh-jsonl') {
    if (obj.type === 'session' && typeof obj.sessionId === 'string') {
      return { progressLine: '已建立 DeepSeek Harness 会话…', sessionId: obj.sessionId }
    }
    if (obj.type === 'status') {
      if (obj.phase === 'turn_start') return { progressLine: '开始推演任务…' }
      if (obj.phase === 'step_start') return { progressLine: `执行步骤 ${Number(obj.step || 0) + 1}…` }
      if (obj.phase === 'step_end') return { progressLine: '步骤完成，正在整理结果…' }
      if (obj.phase === 'turn_end') return { progressLine: obj.reason === 'failed' ? 'DeepSeek Harness 执行失败' : '已完成输出，正在整理结果…' }
    }
    if (obj.type === 'thinking' && typeof obj.text === 'string' && obj.text.trim()) {
      return { progressLine: `思考中: ${obj.text.trim().slice(0, 90)}` }
    }
    if (obj.type === 'text' && typeof obj.text === 'string') {
      return obj.text.trim() ? { progressLine: obj.text.trim().split(/\r?\n/).at(-1).slice(0, 120), assistantText: obj.text } : { ignored: true }
    }
    if (obj.type === 'final') {
      const text = String(obj.text || '').trim()
      return text ? { progressLine: '已完成输出，正在整理结果…', finalResult: text } : { ignored: true }
    }
    if (obj.type === 'tool_call') {
      const name = String(obj.tool || 'tool')
      const input = obj.input && typeof obj.input === 'object' ? obj.input : {}
      const target = input.file_path || input.path || input.pattern || input.command || input.query || ''
      const shortTarget = String(target || '').split(/\r?\n/)[0].trim().slice(0, 72)
      return { progressLine: shortTarget ? `调用 ${name}: ${shortTarget}` : `调用工具 ${name}` }
    }
    if (obj.type === 'tool_result') {
      return obj.status === 'error'
        ? { progressLine: `工具执行失败: ${String(obj.error || obj.result || '').slice(0, 120)}` }
        : { ignored: true }
    }
    return null
  }

  if (protocol === 'mcode-stream-json') {
    if (obj.type === 'exec.started' || obj.type === 'session.started') {
      return { progressLine: '已建立 MiniMax Code 会话…' }
    }
    if (obj.type === 'turn.started') {
      return { progressLine: '开始推演任务…' }
    }
    if (obj.type === 'turn.failed' || obj.type === 'exec.failed' || obj.type === 'error') {
      const errText = String(obj.error?.message || obj.message || obj.error || 'MiniMax 执行失败').trim()
      return { progressLine: `MiniMax 报错: ${errText.slice(0, 120)}`, errorMessage: errText.slice(0, 320) }
    }
    if (obj.type === 'turn.completed') {
      const mId = obj.model?.modelId ? String(obj.model.modelId).trim() : ''
      if (mId) return { progressLine: `模型已就绪: ${mId}`, initModel: mId }
      return { ignored: true }
    }
    if (obj.type === 'exec.completed') {
      const r = obj.result || {}
      const mId = r.model?.modelId ? String(r.model.modelId).trim() : ''
      if (r.status && r.status !== 'succeeded' && r.status !== 'ok') {
        const errText = String(r.error?.message || r.error || `MiniMax status=${r.status}`).trim()
        return { progressLine: `执行失败: ${errText.slice(0, 120)}`, errorMessage: errText.slice(0, 320) }
      }
      const out = typeof r.output === 'string' ? r.output.trim() : ''
      if (out) {
        return { progressLine: '已完成输出，正在整理结果…', finalResult: out, ...(mId ? { initModel: mId } : {}) }
      }
      return mId ? { progressLine: `模型已就绪: ${mId}`, initModel: mId } : { ignored: true }
    }
    const item = obj.item || null
    if (item && typeof item === 'object') {
      const itType = String(item.type || '')
      const txt = String(item.content || item.text || item.contentDelta || '').trim()
      if (itType === 'reasoning' && txt) {
        return { progressLine: `思考: ${txt.split(/\r?\n/).filter(Boolean).at(-1).slice(0, 96)}` }
      }
      if ((itType === 'tool_use' || itType === 'tool_call') && (item.name || item.toolName)) {
        const nm = item.name || item.toolName
        const inp = item.input || item.arguments || {}
        const target = inp.file_path || inp.path || inp.command || inp.query || ''
        const shortTarget = String(target || '').split(/\r?\n/)[0].trim().slice(0, 72)
        return { progressLine: shortTarget ? `调用 ${nm}: ${shortTarget}` : `调用工具 ${nm}` }
      }
      if (itType === 'command_execution' && item.command) {
        return { progressLine: `执行命令: ${String(item.command).split(/\r?\n/)[0].slice(0, 80)}` }
      }
      if (itType === 'agent_message' && txt) {
        const lastLn = txt.split(/\r?\n/).filter(Boolean).at(-1) || ''
        if (obj.type === 'item.completed') {
          return { progressLine: lastLn.slice(0, 120), assistantText: txt }
        }
        return { progressLine: lastLn.slice(0, 120) }
      }
    }
    return null
  }

  if (protocol === 'pi-jsonl') {
    if (obj.type === 'session') {
      return { progressLine: '已建立会话…' }
    }
    if (obj.type === 'agent_start') {
      return { progressLine: '开始执行任务…' }
    }
    if (obj.type === 'turn_start') {
      return { progressLine: '开始推演任务…' }
    }
    if (obj.type === 'message_start') {
      const mId = typeof obj.message?.model === 'string' ? obj.message.model.trim() : ''
      return mId ? { progressLine: `模型已就绪: ${mId}`, initModel: mId } : { ignored: true }
    }
    if (obj.type === 'message_update') {
      const ev = obj.assistantMessageEvent
      if (!ev || typeof ev !== 'object') return { ignored: true }
      if (ev.type === 'thinking_delta' && typeof ev.delta === 'string' && ev.delta.length > 0) {
        const trimmed = ev.delta.trim()
        return {
          ...(trimmed ? { progressLine: `思考中: ${trimmed.slice(0, 90)}` } : {}),
          deltaText: ev.delta,
          deltaKind: 'thinking',
          silentDelta: true
        }
      }
      if (ev.type === 'text_delta' && typeof ev.delta === 'string' && ev.delta.length > 0) {
        const trimmed = ev.delta.trim()
        const lastLn = trimmed ? trimmed.split(/\r?\n/).filter(Boolean).at(-1) || '' : ''
        return {
          ...(lastLn ? { progressLine: lastLn.slice(0, 120) } : {}),
          deltaText: ev.delta,
          deltaKind: 'text',
          silentDelta: true
        }
      }
      if (ev.type === 'text_end' && typeof ev.content === 'string' && ev.content.trim()) {
        const txt = ev.content.trim()
        const lastLn = txt.split(/\r?\n/).filter(Boolean).at(-1) || ''
        return { progressLine: lastLn.slice(0, 120), assistantText: txt }
      }
      if (ev.type === 'toolcall_start' && ev.toolName) {
        return { progressLine: `准备调用工具 ${ev.toolName}` }
      }
      if (ev.type === 'toolcall_end' && ev.toolCall?.name) {
        const inp = ev.toolCall.arguments && typeof ev.toolCall.arguments === 'object' ? ev.toolCall.arguments : {}
        const target = inp.file_path || inp.path || inp.pattern || inp.command || inp.query || ''
        const shortTarget = String(target || '').split(/\r?\n/)[0].trim().slice(0, 72)
        return { progressLine: shortTarget ? `调用 ${ev.toolCall.name}: ${shortTarget}` : `调用工具 ${ev.toolCall.name}` }
      }
      if (ev.type === 'error') {
        const errText = String(ev.error?.errorMessage || ev.error?.message || ev.error || ev.reason || '模型流式报错').trim()
        return { progressLine: `报错: ${errText.slice(0, 120)}`, errorMessage: errText.slice(0, 320) }
      }
      return { ignored: true }
    }
    if (obj.type === 'tool_execution_start') {
      const name = String(obj.toolName || 'tool')
      const args = obj.args && typeof obj.args === 'object' ? obj.args : {}
      const target = args.file_path || args.path || args.pattern || args.command || args.query || ''
      const shortTarget = String(target || '').split(/\r?\n/)[0].trim().slice(0, 72)
      return { progressLine: shortTarget ? `调用 ${name}: ${shortTarget}` : `调用工具 ${name}` }
    }
    if (obj.type === 'tool_execution_update') {
      const name = String(obj.toolName || 'tool')
      return { progressLine: `工具执行中: ${name}` }
    }
    if (obj.type === 'tool_execution_end') {
      if (obj.isError) {
        const name = String(obj.toolName || 'tool')
        return { progressLine: `工具执行失败: ${name}` }
      }
      return { ignored: true }
    }
    if (obj.type === 'message_end') {
      const msg = obj.message
      if (msg && msg.role === 'assistant') {
        const mId = typeof msg.model === 'string' ? msg.model.trim() : ''
        if (msg.stopReason === 'error' || msg.errorMessage) {
          const errText = String(msg.errorMessage || msg.error || '模型返回错误').trim()
          return {
            progressLine: `执行失败: ${errText.slice(0, 120)}`,
            errorMessage: errText.slice(0, 320),
            ...(mId ? { initModel: mId } : {})
          }
        }
        const txt = extractContentBlocksText(msg.content)
        if (txt) {
          const lastLn = txt.split(/\r?\n/).filter(Boolean).at(-1) || ''
          return {
            progressLine: lastLn.slice(0, 120),
            assistantText: txt,
            ...(mId ? { initModel: mId } : {})
          }
        }
        return mId ? { progressLine: `模型已就绪: ${mId}`, initModel: mId } : { ignored: true }
      }
      return { ignored: true }
    }
    if (obj.type === 'turn_end') {
      const msg = obj.message
      if (msg && msg.role === 'assistant') {
        if (msg.stopReason === 'error' || msg.errorMessage) {
          const errText = String(msg.errorMessage || msg.error || '回合执行失败').trim()
          return { progressLine: `执行失败: ${errText.slice(0, 120)}`, errorMessage: errText.slice(0, 320) }
        }
        const txt = extractContentBlocksText(msg.content)
        if (txt) return { progressLine: '步骤完成，正在整理结果…', assistantText: txt }
      }
      return { ignored: true }
    }
    if (obj.type === 'agent_end') {
      const msgs = Array.isArray(obj.messages) ? obj.messages : []
      for (let i = msgs.length - 1; i >= 0; i -= 1) {
        const msg = msgs[i]
        if (!msg || msg.role !== 'assistant') continue
        const mId = typeof msg.model === 'string' ? msg.model.trim() : ''
        const txt = extractContentBlocksText(msg.content)
        if ((msg.stopReason === 'error' || msg.errorMessage) && !txt) {
          const errText = String(msg.errorMessage || msg.error || '模型执行失败').trim()
          return {
            progressLine: `执行失败: ${errText.slice(0, 120)}`,
            errorMessage: errText.slice(0, 320),
            ...(mId ? { initModel: mId } : {})
          }
        }
        if (txt) {
          if (obj.willRetry) {
            return { progressLine: '正在重试推演…', assistantText: txt, ...(mId ? { initModel: mId } : {}) }
          }
          return {
            progressLine: '已完成输出，正在整理结果…',
            finalResult: txt,
            clearTransientError: true,
            ...(mId ? { initModel: mId } : {})
          }
        }
      }
      return { ignored: true }
    }
    if (obj.type === 'agent_settled') {
      if (obj.aborted === true) {
        return { progressLine: '会话已中止', errorMessage: 'pi/omp session aborted (agent_settled aborted=true)' }
      }
      return { ignored: true }
    }
    if (obj.type === 'auto_retry_start') {
      const msg = String(obj.errorMessage || '').trim()
      return {
        progressLine: `自动重试 (${obj.attempt || 1}/${obj.maxAttempts || '?'})${msg ? `: ${msg.slice(0, 80)}` : ''}`
      }
    }
    if (obj.type === 'auto_retry_end') {
      if (obj.success === false) {
        const errText = String(obj.finalError || obj.errorMessage || 'auto_retry_end failed').trim()
        return { progressLine: `重试耗尽: ${errText.slice(0, 120)}`, errorMessage: errText.slice(0, 320) }
      }
      return { progressLine: '重试成功，继续执行…', clearTransientError: true }
    }
    if (obj.type === 'error') {
      const errText = String(obj.error?.message || obj.message || obj.error || '执行报错').trim()
      return { progressLine: `报错: ${errText.slice(0, 120)}`, errorMessage: errText.slice(0, 320) }
    }
    return null
  }

  if (protocol === 'claude-stream-json') {
    const cancelErr = detectStreamJsonCancelError(obj)
    if (cancelErr) {
      return {
        progressLine: `执行被权限中止: ${cancelErr.slice(0, 120)}`,
        errorMessage: cancelErr.slice(0, 320)
      }
    }
    if (obj.type === 'system' && obj.subtype === 'init' && typeof obj.model === 'string' && obj.model) {
      return { progressLine: `模型已就绪: ${obj.model}`, initModel: obj.model }
    }
    if (obj.type === 'system' && (obj.subtype === 'hook_started' || obj.subtype === 'hook_response')) {
      return { ignored: true }
    }
    if (obj.type === 'user') {
      return { ignored: true }
    }
    if (obj.type === 'error') {
      const errText = String(obj.error?.message || obj.message || obj.error || '执行报错').trim()
      return { progressLine: `报错: ${errText.slice(0, 120)}`, errorMessage: errText.slice(0, 320) }
    }
    if (obj.type === 'result') {
      const resStr =
        typeof obj.result === 'string'
          ? obj.result.trim()
          : typeof obj.text === 'string'
            ? obj.text.trim()
            : extractContentBlocksText(obj.message?.content || obj.content)
      if (obj.is_error) {
        const errText = resStr || String(obj.error?.message || obj.error || '模型返回错误').trim()
        return { progressLine: `执行失败: ${errText.slice(0, 120)}`, errorMessage: errText.slice(0, 320) }
      }
      if (resStr) {
        return { progressLine: '已完成输出，正在整理结果…', finalResult: resStr }
      }
      return { ignored: true }
    }
    if (obj.type === 'thinking' && obj.subtype === 'delta' && typeof obj.text === 'string' && obj.text.length > 0) {
      const trimmed = obj.text.trim()
      return {
        ...(trimmed ? { progressLine: `思考中: ${trimmed.slice(0, 90)}` } : {}),
        deltaText: obj.text,
        deltaKind: 'thinking',
        silentDelta: true
      }
    }
    if (obj.type === 'assistant' || obj.type === 'message') {
      const blocks = Array.isArray(obj.message?.content)
        ? obj.message.content
        : Array.isArray(obj.content)
          ? obj.content
          : null
      const fullText = blocks
        ? extractContentBlocksText(blocks)
        : typeof obj.text === 'string'
          ? obj.text.trim()
          : typeof obj.message?.text === 'string'
            ? obj.message.text.trim()
            : ''
      if (blocks) {
        for (let i = blocks.length - 1; i >= 0; i -= 1) {
          const blk = blocks[i]
          if (blk?.type === 'tool_use' && blk.name) {
            const inp = blk.input || {}
            const target = inp.file_path || inp.path || inp.pattern || inp.command || inp.query || ''
            const shortTarget = String(target || '').split(/\r?\n/)[0].trim().slice(0, 72)
            return {
              progressLine: shortTarget ? `调用 ${blk.name}: ${shortTarget}` : `调用工具 ${blk.name}`,
              ...(fullText ? { assistantText: fullText } : {})
            }
          }
        }
      }
      if (fullText) {
        const lastLn = fullText.split(/\r?\n/).filter(Boolean).at(-1) || ''
        return { progressLine: lastLn.slice(0, 120), assistantText: fullText }
      }
    }
    if (obj.type === 'tool_use' && obj.name) {
      const inp = obj.input || {}
      const target = inp.file_path || inp.path || inp.pattern || inp.command || inp.query || ''
      const shortTarget = String(target || '').split(/\r?\n/)[0].trim().slice(0, 72)
      return { progressLine: shortTarget ? `调用 ${obj.name}: ${shortTarget}` : `调用工具 ${obj.name}` }
    }
    return null
  }

  if (protocol === 'codex-jsonl') {
    if (obj.type === 'thread.started') {
      return { progressLine: '已建立 Codex 会话…' }
    }
    if (obj.type === 'turn.started') {
      return { progressLine: '开始推演任务…' }
    }
    if (obj.type === 'turn.failed' || obj.type === 'error') {
      const errMsg = formatCodexErrorInfo(
        obj.codex_error_info || obj.error?.codex_error_info,
        obj.error?.message || obj.message || (typeof obj.error === 'string' ? obj.error : '')
      )
      return {
        progressLine: `Codex 失败: ${(errMsg || 'turn.failed').slice(0, 120)}`,
        errorMessage: errMsg || 'Codex turn.failed'
      }
    }
    if (obj.type === 'event_msg' && obj.payload && typeof obj.payload === 'object') {
      const p = obj.payload
      if (p.type === 'error' || p.codex_error_info || p.error) {
        const errMsg = formatCodexErrorInfo(p.codex_error_info || p.error?.codex_error_info, p.message || p.error?.message || p.error)
        if (errMsg) return { progressLine: `Codex 报错: ${errMsg.slice(0, 120)}`, errorMessage: errMsg }
      }
      if (p.type === 'task_complete' && (p.last_agent_message || p.message)) {
        const txt = String(p.last_agent_message || p.message || '').trim()
        if (txt) return { progressLine: '已完成输出，正在整理结果…', finalResult: txt }
      }
    }
    const item = obj.item || null
    if (item && typeof item === 'object') {
      const t = String(item.type || '')
      if (t === 'error') {
        const errMsg = formatCodexErrorInfo(item.codex_error_info, item.message || item.text)
        return { progressLine: `Codex 报错: ${errMsg.slice(0, 120)}`, errorMessage: errMsg }
      }
      if (t === 'command_execution' && item.command) {
        return { progressLine: `执行命令: ${String(item.command).split(/\r?\n/)[0].slice(0, 80)}` }
      }
      if (t === 'file_change') {
        const paths = Array.isArray(item.changes) ? item.changes.map((c) => c?.path).filter(Boolean).slice(0, 3).join(', ') : ''
        return { progressLine: paths ? `修改文件: ${paths}` : '正在修改文件…' }
      }
      if (t === 'reasoning' && typeof item.text === 'string' && item.text.trim()) {
        return { progressLine: `思考: ${item.text.trim().split(/\r?\n/).at(-1).slice(0, 96)}` }
      }
      if (t === 'agent_message' && typeof item.text === 'string' && item.text.trim()) {
        return {
          progressLine: item.text.trim().split(/\r?\n/).filter(Boolean).at(-1).slice(0, 120),
          finalResult: item.text.trim()
        }
      }
    }
    return null
  }

  if (protocol === 'zcode-stream-json') {
    const p = obj.payload && typeof obj.payload === 'object' ? obj.payload : {}
    if (obj.type === 'session.created' || obj.type === 'session.resumed') {
      const mId = String(p.model || obj.model || p.modelId || '').trim()
      return mId
        ? { progressLine: `模型已就绪: ${mId}`, initModel: mId }
        : { progressLine: '已建立 ZCode 会话…' }
    }
    if (obj.type === 'turn.started') {
      return { progressLine: '开始推演任务…' }
    }
    if (obj.type === 'streamRecovery.updated') {
      return { progressLine: 'ZCode 流恢复重试中…' }
    }
    if (obj.type === 'model.streaming') {
      const isThinking =
        (typeof p.reasoning === 'string' && p.reasoning.length > 0) ||
        (typeof p.thinking === 'string' && p.thinking.length > 0) ||
        /^(?:reasoning|thinking)$/i.test(String(p.kind || p.channel || p.partType || ''))
      const rawDelta =
        typeof p.reasoning === 'string' && p.reasoning.length > 0
          ? p.reasoning
          : typeof p.thinking === 'string' && p.thinking.length > 0
            ? p.thinking
            : typeof p.text === 'string'
              ? p.text
              : typeof p.delta === 'string'
                ? p.delta
                : typeof p.content === 'string'
                  ? p.content
                  : ''
      if (rawDelta.length > 0) {
        const trimmed = rawDelta.trim()
        const lastLn = trimmed ? trimmed.split(/\r?\n/).filter(Boolean).at(-1) || '' : ''
        return {
          ...(lastLn ? { progressLine: isThinking ? `思考中: ${lastLn.slice(0, 90)}` : lastLn.slice(0, 120) } : {}),
          deltaText: rawDelta,
          deltaKind: isThinking ? 'thinking' : 'text',
          silentDelta: true
        }
      }
      return { ignored: true, silentDelta: true }
    }
    if (obj.type === 'tool.updated') {
      const rawName =
        p.toolName ||
        p.name ||
        (typeof p.tool === 'string' ? p.tool : p.tool?.name || p.tool?.toolName) ||
        p.toolCall?.name ||
        p.toolCall?.toolName ||
        p.call?.name ||
        p.call?.toolName ||
        obj.toolName ||
        obj.name ||
        ''
      const mcpServer = String(p.mcpServer || p.serverName || p.tool?.serverName || '').trim()
      const effectiveName = mcpServer && rawName && !/^mcp/i.test(String(rawName)) ? `mcp__${mcpServer}__${rawName}` : rawName
      const inp = parseToolInputObject(
        p.input,
        p.arguments,
        p.args,
        p.tool?.input,
        p.tool?.arguments,
        p.toolCall?.input,
        p.toolCall?.arguments,
        p.call?.input,
        p.call?.arguments
      )
      const lineText = formatZcodeToolProgressLine(effectiveName, inp)
      return lineText ? { progressLine: lineText } : { ignored: true }
    }
    if (obj.type === 'turn.failed' || obj.type === 'permission.denied' || obj.type === 'error') {
      const errText = String(p.error?.message || p.message || p.error || obj.error?.message || obj.message || obj.error || 'ZCode 执行失败').trim()
      return { progressLine: `ZCode 失败: ${errText.slice(0, 120)}`, errorMessage: errText.slice(0, 320) }
    }
    if (obj.type === 'message.upserted') {
      const role = String(p.role || p.message?.role || obj.role || '').toLowerCase()
      if (role === 'assistant') {
        const txt = extractContentBlocksText(p.content || p.parts || p.message?.content || p.text || '')
        if (txt) {
          const lastLn = txt.split(/\r?\n/).filter(Boolean).at(-1) || ''
          return { progressLine: lastLn.slice(0, 120), assistantText: txt }
        }
      }
      return { ignored: true }
    }
    if (obj.type === 'turn.completed') {
      const txt = typeof p.response === 'string' ? p.response.trim() : ''
      return txt ? { progressLine: '步骤完成，正在整理结果…', assistantText: txt } : { ignored: true }
    }
    if (obj.type === 'result') {
      const responses = Array.isArray(obj.turnResponses) ? obj.turnResponses.filter((r) => typeof r === 'string' && r.trim()) : []
      const resStr = (typeof obj.response === 'string' && obj.response.trim())
        ? obj.response.trim()
        : responses.length > 0
          ? responses.at(-1).trim()
          : typeof obj.result === 'string'
            ? obj.result.trim()
            : ''
      if (obj.is_error || obj.error) {
        const errText = String(obj.error?.message || obj.error || resStr || 'ZCode 返回错误').trim()
        return { progressLine: `执行失败: ${errText.slice(0, 120)}`, errorMessage: errText.slice(0, 320) }
      }
      if (resStr) {
        return { progressLine: '已完成输出，正在整理结果…', finalResult: resStr, terminalResult: true }
      }
      return { progressLine: '已完成输出，正在整理结果…', terminalResult: true }
    }
    if (obj.type === 'session.updated' || obj.type === 'session.closed' || obj.type === 'checkpoint.created') {
      return { ignored: true }
    }
    return null
  }

  return null
}

/**
 * Fallback clean text extractor for NDJSON/stream-json outputs so raw `system/init` and
 * echoed `user` prompt frames NEVER masquerade as the worker's final deliverable.
 */
export function extractReadableOutput(rawText, protocol = 'claude-stream-json') {
  const clean = stripAnsi(String(rawText || '')).trim()
  if (!clean) return ''
  const lines = clean.split(/\r?\n/)
  const jsonLines = lines.filter((l) => l.trim().startsWith('{"type":'))
  if (jsonLines.length === 0) return clean

  let finalResult = ''
  const assistantTexts = []
  let structuredErr = ''
  for (const ln of lines) {
    const t = ln.trim()
    if (!t.startsWith('{')) continue
    const ev =
      parseStructuredCliEvent(t, protocol || 'claude-stream-json') ||
      parseStructuredCliEvent(t, 'zcode-stream-json') ||
      parseStructuredCliEvent(t, 'pi-jsonl') ||
      parseStructuredCliEvent(t, 'dsh-jsonl') ||
      parseStructuredCliEvent(t, 'mcode-stream-json') ||
      parseStructuredCliEvent(t, 'codex-jsonl')
    if (!ev) continue
    if (ev.finalResult) finalResult = ev.finalResult
    if (ev.assistantText) assistantTexts.push(ev.assistantText)
    if (ev.errorMessage) structuredErr = ev.errorMessage
  }
  if (finalResult) return finalResult
  if (assistantTexts.length > 0) return assistantTexts.at(-1)
  if (structuredErr) return structuredErr
  // Preserve non-JSON plain lines, but never surface sa-worker side-channel metadata as deliverable text.
  const nonJson = lines.filter((l) => {
    const trimmed = l.trim()
    return !trimmed.startsWith('{"type":') && !/^\[sa-worker(?:\]|:)/.test(trimmed)
  }).join('\n').trim()
  return nonJson || clean
}

const CLI_STDERR_NOISE_RE =
  /^(?:Processing request of type\b|\[CodeGraph|memfw MCP server ready\b|ZCode Built-in (?:stale|skipped)\b|See log:\s|kimi version\s+\d|\[sa-worker(?:\]|:))/i

const CLI_PRIORITY_ERROR_RE =
  /(?:MISSING_CREDENTIAL|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|error:|fatal:|Prompt turn ended with reason:\s*failed|unauthorized|invalid[_\s-]*api[_\s-]*key|you['’]ve\s+reached\s+your\s+(?:free\s+)?[^\n]{0,80}?usage\s+limit|usage\s+limit|quota|rate[_\s-]*limit|HTTP\s*(?:401|403|429)|cyber_policy|PermissionCancelled|stop_reason["':\s=]+cancelled|已达到[^\n]{0,24}(?:使用|调用)?上限|使用上限|限额将在[^\n]{0,40}重置|超出[^\n]{0,20}限额|\[1308\]|配额(?:已)?耗尽|额度(?:已)?(?:耗尽|用完|触红线))/i

const QUOTA_EXHAUSTION_ERROR_RE =
  /(?:you['’]ve\s+reached\s+your\s+(?:free\s+)?[^\n]{0,80}?usage\s+limit|usage\s+limit(?:\s+(?:reached|exceeded|for\s+now))?|quota\s*(?:exceeded|exhausted|depleted|limit)|insufficient[_\s-]*quota|credit(?:s)?\s+(?:exhausted|depleted|limit)|(?:exceeded|reached|hit)\s+(?:your\s+)?(?:rate|usage|quota)\s+limit|rate[_\s-]*limit(?:ed|\s+exceeded|\s+reached)?|too\s+many\s+requests|HTTP\s*429\b|配额(?:已)?耗尽|额度(?:已)?(?:耗尽|用完|触红线)|已达到[^\n]{0,24}(?:使用|调用)?上限|使用上限|限额将在[^\n]{0,40}重置|超出[^\n]{0,20}限额|\[1308\])/i

export const DEFAULT_QUOTA_COOLDOWN_MS = 30 * 60 * 1000
const MIN_QUOTA_COOLDOWN_MS = 15 * 60 * 1000
const MAX_QUOTA_COOLDOWN_MS = 6 * 60 * 60 * 1000

/**
 * Split and normalize vendor/agent exclude tokens (supports comma/semicolon/whitespace-separated lists)
 * and expand aliases via `VENDOR_CAPABILITY_PROFILES` so e.g. `grok` <-> `xai`, `glm` <-> `zhipu` match reliably.
 */
export function normalizeExcludeVendorTokens(rawValues) {
  const set = new Set()
  const list = Array.isArray(rawValues) ? rawValues : rawValues ? [rawValues] : []
  for (const item of list) {
    if (item === null || item === undefined) continue
    for (const part of String(item).split(/[,;\s]+/)) {
      const raw = part.trim().toLowerCase()
      if (!raw) continue
      set.add(raw)
      const resolved = resolveProfile(raw)
      if (resolved) {
        set.add(resolved.id.toLowerCase())
        if (resolved.vendor) set.add(resolved.vendor.toLowerCase())
        if (resolved.orcaAgent) set.add(resolved.orcaAgent.toLowerCase())
        if (resolved.cliBin) set.add(resolved.cliBin.toLowerCase())
      }
    }
  }
  return set
}

export function isAgentExcluded(agent, excludedTokens) {
  if (!agent || typeof agent !== 'object') return false
  const excludedSet =
    excludedTokens instanceof Set ? excludedTokens : normalizeExcludeVendorTokens(excludedTokens)
  if (excludedSet.size === 0) return false
  const profile = resolveProfile(agent.id) || resolveProfile(agent.orcaAgent) || resolveProfile(agent.vendor)
  const tokens = [
    agent.id,
    agent.vendor,
    agent.orcaAgent,
    profile?.id,
    profile?.vendor,
    profile?.orcaAgent,
    profile?.cliBin
  ]
    .filter(Boolean)
    .map((t) => String(t).trim().toLowerCase())
  return tokens.some((tok) => excludedSet.has(tok))
}

/**
 * Detect vendor quota / usage-limit exhaustion errors (including Grok's curly apostrophe `You’ve`
 * and Chinese vendor limits such as `[1308][已达到 5 小时的使用上限…]`).
 */
export function isQuotaExhaustionError(errorText) {
  const clean = stripAnsi(String(errorText || '')).trim()
  if (!clean) return false
  return QUOTA_EXHAUSTION_ERROR_RE.test(clean)
}

function parseSingleResetTimestampMs(raw) {
  const s = String(raw || '').trim()
  if (!s) return null
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const normalized = s.replace(' ', 'T').replace(/([+-]\d{2})(\d{2})$/, '$1:$2')
    const ms = Date.parse(normalized)
    return Number.isFinite(ms) ? ms : null
  }
  const m = s.match(/^(\d{4})[-/](\d{2})[-/](\d{2})[T\s](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/)
  if (!m) return null
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  const hour = Number(m[4])
  const minute = Number(m[5])
  const second = Number(m[6] || 0)
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null
  }
  const d = new Date(year, month - 1, day, hour, minute, second, 0)
  if (
    Number.isNaN(d.getTime()) ||
    d.getFullYear() !== year ||
    d.getMonth() !== month - 1 ||
    d.getDate() !== day
  ) {
    return null
  }
  return d.getTime()
}

function extractResetTimestampMs(errorText, nowMs = Date.now()) {
  const clean = stripAnsi(String(errorText || '')).trim()
  if (!clean) return null
  const contextualPatterns = [
    /(?:将在|将于|reset(?:s)?(?:\s+(?:at|on|after))?|until|available\s+(?:at|after)|retry[\s-]*after)[^\n\d]{0,16}(\d{4}[-/]\d{2}[-/]\d{2}[T\s]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)/gi,
    /(\d{4}[-/]\d{2}[-/]\d{2}[T\s]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)[^\n]{0,16}(?:重置|恢复|解封)/gi
  ]
  for (const re of contextualPatterns) {
    for (const match of clean.matchAll(re)) {
      const ts = parseSingleResetTimestampMs(match[1])
      if (ts !== null && ts > nowMs) return ts
    }
  }
  const tsPattern = /\d{4}[-/]\d{2}[-/]\d{2}[T\s]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/gi
  let bestFutureTs = null
  for (const match of clean.matchAll(tsPattern)) {
    const ts = parseSingleResetTimestampMs(match[0])
    if (ts !== null && ts > nowMs) {
      bestFutureTs = ts
    }
  }
  return bestFutureTs
}

/**
 * Parse an upstream quota reset timestamp (ISO-8601 or `YYYY-MM-DD HH:MM:SS`) into a bounded
 * cooldown duration in ms (`15m..6h`), falling back to `DEFAULT_QUOTA_COOLDOWN_MS`.
 */
export function parseQuotaResetMs(errorText, nowMs = Date.now()) {
  const refNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now()
  const resetTs = extractResetTimestampMs(errorText, refNow)
  if (resetTs === null) return DEFAULT_QUOTA_COOLDOWN_MS
  const delta = resetTs - refNow
  if (!Number.isFinite(delta) || delta <= 0) return DEFAULT_QUOTA_COOLDOWN_MS
  return Math.max(MIN_QUOTA_COOLDOWN_MS, Math.min(MAX_QUOTA_COOLDOWN_MS, delta))
}

export function getVendorCooldownPath() {
  if (process.env.SA_VENDOR_COOLDOWN_PATH) return process.env.SA_VENDOR_COOLDOWN_PATH
  const home = process.env.HOME || os.homedir()
  return path.join(home, '.conductor', 'vendor-cooldowns.json')
}

/**
 * Read active (non-expired) persisted vendor cooldown entries from disk.
 */
export function readActiveVendorCooldowns({ cooldownPath = getVendorCooldownPath(), nowMs = Date.now() } = {}) {
  const active = {}
  try {
    if (!cooldownPath || !fs.existsSync(cooldownPath)) return active
    const parsed = JSON.parse(fs.readFileSync(cooldownPath, 'utf8'))
    const entries = parsed && typeof parsed.vendors === 'object' && parsed.vendors ? parsed.vendors : {}
    for (const [key, entry] of Object.entries(entries)) {
      if (!entry || typeof entry !== 'object') continue
      const expiresAt = Number(entry.expiresAt)
      if (!Number.isFinite(expiresAt) || expiresAt <= nowMs) continue
      const normKey = String(key || entry.vendor || entry.agentId || '').trim().toLowerCase()
      if (!normKey) continue
      active[normKey] = { ...entry, vendor: String(entry.vendor || normKey).trim().toLowerCase(), expiresAt }
    }
  } catch {
    // ignore corrupt/unreadable cooldown file
  }
  return active
}

/**
 * Atomically record a vendor/agent quota cooldown so concurrent `sa-worker` processes
 * immediately stop hammering a depleted vendor.
 */
export function recordVendorCooldown({
  vendor = '',
  agentId = '',
  reason = '',
  ttlMs = null,
  cooldownPath = getVendorCooldownPath(),
  nowMs = Date.now()
} = {}) {
  const profile = resolveProfile(agentId) || resolveProfile(vendor)
  const normVendor = String(vendor || profile?.vendor || agentId || '').trim().toLowerCase()
  const normAgentId = String(agentId || profile?.id || '').trim().toLowerCase()
  if (!normVendor) return null
  const envTtl = Number(process.env.SA_QUOTA_COOLDOWN_MS)
  const hasExplicitResetTs = extractResetTimestampMs(reason, nowMs) !== null
  const effectiveTtl =
    Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0
      ? Number(ttlMs)
      : hasExplicitResetTs
        ? parseQuotaResetMs(reason, nowMs)
        : Number.isFinite(envTtl) && envTtl > 0
          ? envTtl
          : DEFAULT_QUOTA_COOLDOWN_MS
  const existing = readActiveVendorCooldowns({ cooldownPath, nowMs })
  const entry = {
    vendor: normVendor,
    agentId: normAgentId || normVendor,
    reason: stripAnsi(String(reason || 'quota exhausted')).replace(/\s+/g, ' ').trim().slice(0, 240),
    recordedAt: nowMs,
    expiresAt: nowMs + effectiveTtl
  }
  existing[normVendor] = entry
  try {
    fs.mkdirSync(path.dirname(cooldownPath), { recursive: true, mode: 0o700 })
    const tmp = `${cooldownPath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`
    fs.writeFileSync(
      tmp,
      JSON.stringify({ version: 1, updatedAt: new Date(nowMs).toISOString(), vendors: existing }, null, 2) + '\n',
      { encoding: 'utf8', mode: 0o600 }
    )
    try {
      fs.chmodSync(tmp, 0o600)
    } catch {
      // ignore
    }
    fs.renameSync(tmp, cooldownPath)
  } catch {
    // ignore disk errors; in-memory return still usable
  }
  return entry
}

export function isAgentInVendorCooldown(agent, activeCooldowns) {
  if (!agent || !activeCooldowns || typeof activeCooldowns !== 'object') return false
  const keys = Object.keys(activeCooldowns)
  if (keys.length === 0) return false
  const cooledTokens = new Set()
  for (const key of keys) {
    const entry = activeCooldowns[key]
    for (const tok of normalizeExcludeVendorTokens([key, entry?.vendor, entry?.agentId])) {
      cooledTokens.add(tok)
    }
  }
  return isAgentExcluded(agent, cooledTokens)
}

function hasMeaningfulStderrActivity(chunkText) {
  const lines = stripAnsi(chunkText)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  return lines.some((l) => !CLI_STDERR_NOISE_RE.test(l))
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

/**
 * Extract the most informative single-line error reason from CLI stderr/stdout,
 * skipping noisy MCP startup chatter so failover metadata & infra classification stay accurate.
 */
export function extractBestCliError(stderrText = '', stdoutText = '', fallback = '') {
  const combined = [stripAnsi(stderrText), stripAnsi(stdoutText)]
    .join('\n')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !CLI_STDERR_NOISE_RE.test(l))
  if (combined.length === 0) return String(fallback || '').replace(/\s+/g, ' ').trim().slice(0, 360)
  const hit = [...combined].reverse().find((l) => CLI_PRIORITY_ERROR_RE.test(l))
  if (hit) {
    const clean = hit.replace(/\s+/g, ' ').trim()
    if (/Prompt turn ended with reason:\s*failed/i.test(clean) && !/配额|quota|429/i.test(clean)) {
      return `${clean} (常见于 OAuth 月度配额耗尽或上游 429)`.slice(0, 360)
    }
    return clean.slice(0, 360)
  }
  return combined.slice(-2).join(' | ').replace(/\s+/g, ' ').slice(0, 360)
}

/**
 * Execute a silent background worker CLI process with live streaming progress,
 * clean timeout & abort handling, and clean final output extraction.
 */
/**
 * Parse POSIX `ps` elapsed CPU time (`MM:SS.cc`, `HH:MM:SS`, or `D-HH:MM:SS`) into seconds.
 */
export function parsePsCpuSeconds(raw) {
  const s = String(raw || '').trim()
  if (!s) return 0
  let days = 0
  let rest = s
  const dashIdx = s.indexOf('-')
  if (dashIdx !== -1) {
    days = Number(s.slice(0, dashIdx)) || 0
    rest = s.slice(dashIdx + 1)
  }
  const parts = rest.split(':').map((p) => Number(p))
  if (parts.some((n) => !Number.isFinite(n))) return 0
  let sec = days * 86400
  if (parts.length === 3) {
    sec += parts[0] * 3600 + parts[1] * 60 + parts[2]
  } else if (parts.length === 2) {
    sec += parts[0] * 60 + parts[1]
  } else if (parts.length === 1) {
    sec += parts[0]
  }
  return Math.max(0, Number(sec.toFixed(3)))
}

/**
 * Snapshot cumulative CPU seconds and live process count for `rootPid` and all recursive descendants.
 * Used by `runHeadlessWorker`'s idle & sliding-timeout watchdogs so active non-streaming CLIs
 * are never falsely killed while genuinely burning CPU.
 */
export function probeChildProcessTreeCpu(rootPid) {
  const target = Number(rootPid)
  if (!Number.isInteger(target) || target <= 0 || process.platform === 'win32') {
    return { alive: false, procCount: 0, totalCpuSec: 0 }
  }
  try {
    const raw = execFileSync('ps', ['-eo', 'pid=,ppid=,time='], {
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore']
    })
    const childrenByParent = new Map()
    const cpuByPid = new Map()
    for (const line of String(raw || '').split(/\r?\n/)) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\S+)/.exec(line)
      if (!m) continue
      const pid = Number(m[1])
      const ppid = Number(m[2])
      const cpuSec = parsePsCpuSeconds(m[3])
      cpuByPid.set(pid, cpuSec)
      if (!childrenByParent.has(ppid)) childrenByParent.set(ppid, [])
      childrenByParent.get(ppid).push(pid)
    }
    if (!cpuByPid.has(target)) {
      return { alive: false, procCount: 0, totalCpuSec: 0 }
    }
    const visited = new Set()
    const queue = [target]
    let totalCpuSec = 0
    while (queue.length > 0) {
      const cur = queue.shift()
      if (visited.has(cur)) continue
      visited.add(cur)
      totalCpuSec += cpuByPid.get(cur) || 0
      const kids = childrenByParent.get(cur) || []
      for (const k of kids) {
        if (!visited.has(k)) queue.push(k)
      }
    }
    return {
      alive: true,
      procCount: visited.size,
      totalCpuSec: Number(totalCpuSec.toFixed(3))
    }
  } catch {
    return { alive: false, procCount: 0, totalCpuSec: 0 }
  }
}

const DELTA_PUNCT_OR_DIGITS_ONLY_RE = /^[\s\p{P}\p{S}\d]+$/u

function normalizeDeltaProgressLine(raw) {
  return String(raw || '').replace(/\s+/g, ' ').trim()
}

function isCoherentDeltaLine(cleaned) {
  if (!cleaned || cleaned.length < 4) return false
  if (DELTA_PUNCT_OR_DIGITS_ONLY_RE.test(cleaned)) return false
  return true
}

function formatDeltaProgressLine(cleaned, kind = 'text') {
  return kind === 'thinking' ? `思考中: ${cleaned.slice(0, 90)}` : cleaned.slice(0, 120)
}

export function runHeadlessWorker({
  agent,
  prompt,
  cwd,
  mode = null,
  effort = null,
  model = null,
  context = null,
  timeoutMs = 30 * 60 * 1000,
  slidingTimeout = false,
  maxTimeoutMs = 0,
  slidingExtendStepMs = 10 * 60 * 1000,
  slidingActivityWindowMs = 3 * 60 * 1000,
  idleTimeoutMs = 0,
  maxIdleCpuExtensions = 6,
  minIdleCpuDeltaSec = 0.5,
  watchdogIntervalMs = 20_000,
  deltaFlushIntervalMs = 4000,
  deltaMinChars = 48,
  probeProcessTree = null,
  signal = null,
  onProgress = null,
  spawnImpl = spawn
} = {}) {
  const tmpOutFile =
    agent?.orcaAgent === 'codex' || agent?.orcaAgent === 'minimax-code'
      ? path.join(os.tmpdir(), `sa-${agent.orcaAgent}-out-${process.pid}-${crypto.randomBytes(4).toString('hex')}.txt`)
      : null

  const spec = buildHeadlessCommandSpec(agent, { prompt, cwd, outputFile: tmpOutFile, mode, effort, model, context })
  if (!spec) {
    return Promise.resolve({
      ok: false,
      exitCode: -1,
      output: '',
      error: `Agent ${agent?.label || agent?.orcaAgent || agent?.id} 暂不支持静默后台执行`,
      elapsedMs: 0
    })
  }

  return new Promise((resolve) => {
    const startedAt = Date.now()
    let lastActivityAt = startedAt
    let stdoutBuf = ''
    let stderrBuf = ''
    let streamLineBuf = ''
    let structuredProgressLines = []
    let structuredFinalResult = ''
    let lastAssistantText = ''
    let structuredErrorMessage = ''
    let dshSessionId = ''
    let initModel = ''
    let connRefusedHits = 0
    let receivedStructuredContent = false
    let receivedTerminalResult = false
    let sawStreamEvents = false
    let failFastError = null
    let settled = false
    let killedByAbort = false
    let killedByTimeout = false
    let killedByIdle = false
    let lastEmitAt = 0
    let idleCpuExtensions = 0
    let slidingExtensions = 0
    let lastCpuSample = null
    const effectiveProbe =
      typeof probeProcessTree === 'function'
        ? probeProcessTree
        : spawnImpl === spawn && process.platform !== 'win32'
          ? probeChildProcessTreeCpu
          : null
    const effectiveMaxTimeoutMs =
      slidingTimeout && timeoutMs > 0
        ? Math.max(
            timeoutMs,
            maxTimeoutMs > 0 ? Number(maxTimeoutMs) : Math.min(7200_000, Math.max(timeoutMs * 2, 4800_000))
          )
        : timeoutMs
    let deadlineAt = timeoutMs > 0 ? startedAt + timeoutMs : 0
    const hardDeadlineAt = effectiveMaxTimeoutMs > 0 ? startedAt + effectiveMaxTimeoutMs : 0
    const effectiveSlidingStepMs = Math.max(50, Number(slidingExtendStepMs) || 10 * 60 * 1000)
    const effectiveSlidingWindowMs = Math.max(50, Number(slidingActivityWindowMs) || 3 * 60 * 1000)
    const effectiveMinCpuDelta = Math.max(0.05, Number(minIdleCpuDeltaSec) || 0.5)
    const isLocalEndpointAgent = Boolean(
      agent?.id === 'local-qwen' ||
      spec.cmd === 'opencode' ||
      String(agent?.model || '').startsWith('local-qwen/')
    )
    const isPosix = process.platform !== 'win32'
    const useProcessGroup = isPosix && spawnImpl === spawn

    const childEnv = {
      ...process.env,
      PATH: DEFAULT_PATH,
      FORCE_COLOR: '0',
      NO_COLOR: '1',
      QWEN_CODE_SUPPRESS_YOLO_WARNING: '1',
      ...(spec.envPatch || {})
    }
    // Ensure pi/omp never pick up stray DEEPSEEK_API_KEY
    if (spec.cmd === 'pi' || spec.cmd === 'omp') {
      delete childEnv.DEEPSEEK_API_KEY
    } else if (spec.cmd === 'dsh' && !childEnv.DEEPSEEK_API_KEY) {
      const dsKey = loadDeepSeekEnvKey()
      if (dsKey) childEnv.DEEPSEEK_API_KEY = dsKey
    }

    const wantsStdin = spec.stdinText !== null && spec.stdinText !== undefined
    let child
    try {
      child = spawnImpl(spec.cmd, spec.args, {
        cwd: spec.cwd,
        env: childEnv,
        stdio: [wantsStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        ...(isPosix ? { detached: true } : {})
      })
    } catch (err) {
      cleanupTmp()
      return resolve({
        ok: false,
        exitCode: -1,
        output: '',
        error: String(err?.message || err),
        elapsedMs: Date.now() - startedAt
      })
    }

    function cleanupTmp() {
      if (tmpOutFile) {
        try {
          if (fs.existsSync(tmpOutFile)) fs.unlinkSync(tmpOutFile)
        } catch {
          // ignore
        }
      }
    }

    function killChildProcess(sig) {
      let sent = false
      if (useProcessGroup && child?.pid) {
        try {
          process.kill(-child.pid, sig)
          sent = true
        } catch {
          // fall back to direct child.kill
        }
      }
      if (!sent) {
        try {
          child.kill(sig)
        } catch {
          // ignore
        }
      }
    }

    function terminateChild(hardDelayMs = 3000) {
      killChildProcess('SIGTERM')
      const hardTimer = setTimeout(() => {
        killChildProcess('SIGKILL')
      }, hardDelayMs)
      hardTimer.unref?.()
    }

    const onAbort = () => {
      killedByAbort = true
      terminateChild()
    }
    if (signal) {
      if (signal.aborted) {
        onAbort()
      } else {
        signal.addEventListener('abort', onAbort, { once: true })
      }
    }

    function sampleCpuProgress() {
      if (!effectiveProbe || !child?.pid) return { alive: false, procCount: 0, deltaCpuSec: 0 }
      const snap = effectiveProbe(child.pid)
      if (!snap || !snap.alive) return { alive: false, procCount: 0, deltaCpuSec: 0 }
      const prevSec = lastCpuSample ? Number(lastCpuSample.totalCpuSec || 0) : 0
      const curSec = Number(snap.totalCpuSec || 0)
      const deltaCpuSec = Math.max(0, Number((curSec - prevSec).toFixed(3)))
      lastCpuSample = { totalCpuSec: curSec, procCount: Number(snap.procCount || 1) }
      return { alive: true, procCount: Number(snap.procCount || 1), deltaCpuSec }
    }

    function pushWatchdogProgress(msg) {
      if (!msg) return
      structuredProgressLines.push(msg)
      if (structuredProgressLines.length > 24) structuredProgressLines = structuredProgressLines.slice(-24)
      if (typeof onProgress === 'function') {
        lastEmitAt = Date.now()
        try {
          onProgress({ tail: msg, elapsedMs: Date.now() - startedAt })
        } catch {
          // ignore
        }
      }
    }

    const useSlidingDeadline = Boolean(slidingTimeout && timeoutMs > 0 && hardDeadlineAt > deadlineAt)
    const timer =
      timeoutMs > 0 && !useSlidingDeadline
        ? setTimeout(() => {
            killedByTimeout = true
            terminateChild()
          }, timeoutMs)
        : null

    const deadlineTimer = useSlidingDeadline
      ? setInterval(() => {
          if (settled) return
          const now = Date.now()
          if (now < deadlineAt) return
          const recentlyActive = now - lastActivityAt <= effectiveSlidingWindowMs
          let cpuActive = false
          if (!recentlyActive) {
            const cpu = sampleCpuProgress()
            cpuActive = cpu.alive && cpu.deltaCpuSec >= effectiveMinCpuDelta
          }
          if ((recentlyActive || cpuActive) && deadlineAt < hardDeadlineAt) {
            deadlineAt = Math.min(hardDeadlineAt, deadlineAt + effectiveSlidingStepMs)
            slidingExtensions += 1
            pushWatchdogProgress(
              `[watchdog] 检测到持续进展，自动顺延上限至 ${Math.round((deadlineAt - startedAt) / 1000)}s`
            )
            return
          }
          killedByTimeout = true
          terminateChild()
        }, Math.max(25, Math.min(15_000, Number(watchdogIntervalMs) || Math.floor(timeoutMs / 4) || 1000)))
      : null
    deadlineTimer?.unref?.()

    const idleTimer =
      idleTimeoutMs > 0
        ? setInterval(() => {
            if (settled) return
            const now = Date.now()
            if (now - lastActivityAt >= idleTimeoutMs) {
              if (idleCpuExtensions < Math.max(0, Number(maxIdleCpuExtensions) || 0)) {
                const cpu = sampleCpuProgress()
                if (cpu.alive && cpu.deltaCpuSec >= effectiveMinCpuDelta) {
                  lastActivityAt = now
                  idleCpuExtensions += 1
                  pushWatchdogProgress(
                    `[watchdog] 进程树持续活跃（CPU +${cpu.deltaCpuSec.toFixed(1)}s，进程数 ${cpu.procCount}），继续等待…`
                  )
                  return
                }
              }
              killedByIdle = true
              terminateChild()
            }
          }, Math.max(50, Math.min(20_000, Number(watchdogIntervalMs) || 20_000)))
        : null
    idleTimer?.unref?.()

    const emitProgress = (force = false) => {
      if (typeof onProgress !== 'function') return
      const now = Date.now()
      if (!force && now - lastEmitAt < 650) return
      let tailText = ''
      if (spec.streamProtocol) {
        if (structuredProgressLines.length > 0) {
          tailText = structuredProgressLines.slice(-4).join('\n')
        } else if (stderrBuf.trim()) {
          tailText = extractProgressTail(stderrBuf)
        } else {
          return
        }
      } else {
        tailText = extractProgressTail(stdoutBuf || stderrBuf)
      }
      if (!tailText) return
      lastEmitAt = now
      try {
        onProgress({
          tail: tailText,
          elapsedMs: now - startedAt
        })
      } catch {
        // ignore callback errors
      }
    }

    const effectiveDeltaFlushMs =
      deltaFlushIntervalMs === null || deltaFlushIntervalMs === undefined
        ? 4000
        : Math.max(0, Number(deltaFlushIntervalMs) || 0)
    const effectiveDeltaMinChars = Math.max(8, Number(deltaMinChars) || 48)
    let deltaBuf = ''
    let deltaBufKind = ''
    let deltaBufStartedAt = 0
    let lastDeltaFlushAt = 0
    let pendingDeltaLine = ''

    function resetDeltaCoalescer() {
      deltaBuf = ''
      deltaBufKind = ''
      deltaBufStartedAt = 0
      pendingDeltaLine = ''
    }

    function pushDeltaProgressLine(formattedLine, now) {
      if (!formattedLine) return false
      structuredProgressLines.push(formattedLine)
      if (structuredProgressLines.length > 24) structuredProgressLines = structuredProgressLines.slice(-24)
      lastDeltaFlushAt = now
      pendingDeltaLine = ''
      return true
    }

    function ingestSilentDelta(ev, now) {
      const rawDelta = typeof ev.deltaText === 'string' ? ev.deltaText : ''
      if (!rawDelta) return false
      const kind = ev.deltaKind === 'thinking' ? 'thinking' : 'text'
      let emitted = false

      if (deltaBufKind && deltaBufKind !== kind) {
        const prevClean = normalizeDeltaProgressLine(deltaBuf)
        if (isCoherentDeltaLine(prevClean)) {
          pendingDeltaLine = formatDeltaProgressLine(prevClean, deltaBufKind)
        }
        deltaBuf = ''
        deltaBufStartedAt = 0
      }

      if (!deltaBuf) deltaBufStartedAt = now
      deltaBufKind = kind
      deltaBuf += rawDelta
      if (deltaBuf.length > 2048) deltaBuf = deltaBuf.slice(-2048)

      const canEmitNow = lastDeltaFlushAt === 0 || now - lastDeltaFlushAt >= effectiveDeltaFlushMs

      if (/[\r\n]/.test(deltaBuf)) {
        const parts = deltaBuf.split(/\r?\n/)
        const completed = parts.slice(0, -1)
        deltaBuf = parts.at(-1) || ''
        deltaBufStartedAt = deltaBuf ? now : 0
        const coherent = [...completed].reverse().map(normalizeDeltaProgressLine).find(isCoherentDeltaLine)
        if (coherent) {
          const formatted = formatDeltaProgressLine(coherent, kind)
          if (canEmitNow) {
            emitted = pushDeltaProgressLine(formatted, now)
          } else {
            pendingDeltaLine = formatted
          }
        }
        return emitted
      }

      const curClean = normalizeDeltaProgressLine(deltaBuf)
      const longEnough = curClean.length >= effectiveDeltaMinChars
      const staleEnough =
        deltaBufStartedAt > 0 &&
        effectiveDeltaFlushMs > 0 &&
        now - deltaBufStartedAt >= effectiveDeltaFlushMs &&
        isCoherentDeltaLine(curClean)

      if ((longEnough || staleEnough) && canEmitNow && isCoherentDeltaLine(curClean)) {
        emitted = pushDeltaProgressLine(formatDeltaProgressLine(curClean, kind), now)
        deltaBuf = ''
        deltaBufStartedAt = 0
        return emitted
      }

      if (pendingDeltaLine && canEmitNow) {
        emitted = pushDeltaProgressLine(pendingDeltaLine, now)
        return emitted
      }

      return false
    }

    const MAX_BUF = 512 * 1024
    child.stdout?.on('data', (chunk) => {
      const now = Date.now()
      lastActivityAt = now
      const str = String(chunk || '')
      stdoutBuf += str
      if (stdoutBuf.length > MAX_BUF) stdoutBuf = stdoutBuf.slice(-MAX_BUF)
      if (isLocalEndpointAgent && !receivedStructuredContent && /ECONNREFUSED/i.test(str)) {
        connRefusedHits += (str.match(/ECONNREFUSED/gi) || []).length
        if (connRefusedHits >= 2 && !failFastError) {
          failFastError = 'ECONNREFUSED: 本地推理服务未启动或拒绝连接，已快速熔断'
          terminateChild(1000)
        }
      }
      if (spec.streamProtocol) {
        streamLineBuf += str
        const lines = streamLineBuf.split(/\r?\n/)
        streamLineBuf = lines.pop() || ''
        let gotStructured = false
        for (const ln of lines) {
          const ev = parseStructuredCliEvent(ln, spec.streamProtocol)
          if (!ev) continue
          sawStreamEvents = true
          if (ev.sessionId) dshSessionId = ev.sessionId
          if (ev.initModel) initModel = ev.initModel
          if (ev.silentDelta) {
            if (ingestSilentDelta(ev, now)) gotStructured = true
          } else if (ev.progressLine) {
            resetDeltaCoalescer()
            structuredProgressLines.push(ev.progressLine)
            if (structuredProgressLines.length > 24) structuredProgressLines = structuredProgressLines.slice(-24)
            gotStructured = true
          }
          if (ev.assistantText) {
            lastAssistantText = ev.assistantText
            receivedStructuredContent = true
          }
          if (ev.finalResult) {
            structuredFinalResult = ev.finalResult
            receivedStructuredContent = true
          }
          if (ev.terminalResult) {
            receivedTerminalResult = true
          }
          if (ev.clearTransientError) {
            structuredErrorMessage = ''
          }
          if (ev.errorMessage) structuredErrorMessage = ev.errorMessage
        }
        if (gotStructured) {
          emitProgress(true)
        } else if (!sawStreamEvents && stderrBuf.trim()) {
          emitProgress(false)
        }
        return
      }
      emitProgress(false)
    })
    child.stderr?.on('data', (chunk) => {
      const str = String(chunk || '')
      if (hasMeaningfulStderrActivity(str)) {
        lastActivityAt = Date.now()
      }
      stderrBuf += str
      if (stderrBuf.length > MAX_BUF) stderrBuf = stderrBuf.slice(-MAX_BUF)
      if (isLocalEndpointAgent && !receivedStructuredContent && /ECONNREFUSED/i.test(str)) {
        connRefusedHits += (str.match(/ECONNREFUSED/gi) || []).length
        if (connRefusedHits >= 2 && !failFastError) {
          failFastError = 'ECONNREFUSED: 本地推理服务未启动或拒绝连接，已快速熔断'
          terminateChild(1000)
        }
      }
      emitProgress(false)
    })

    if (spec.stdinText !== null && spec.stdinText !== undefined) {
      try {
        child.stdin?.write(spec.stdinText)
        child.stdin?.end()
      } catch {
        // ignore EPIPE
      }
    } else {
      try {
        child.stdin?.end()
      } catch {
        // ignore
      }
    }

    const finish = (code, errMsg = null) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (deadlineTimer) clearInterval(deadlineTimer)
      if (idleTimer) clearInterval(idleTimer)
      if (signal) signal.removeEventListener('abort', onAbort)

      let finalOutput = ''
      if (tmpOutFile && fs.existsSync(tmpOutFile)) {
        try {
          finalOutput = fs.readFileSync(tmpOutFile, 'utf8').trim()
        } catch {
          // fallback to stdout
        }
      }
      cleanupTmp()

      if (spec.streamProtocol && streamLineBuf.trim()) {
        const tailEv = parseStructuredCliEvent(streamLineBuf, spec.streamProtocol)
        if (tailEv?.sessionId) dshSessionId = tailEv.sessionId
        if (tailEv?.initModel) initModel = tailEv.initModel
        if (tailEv?.assistantText) lastAssistantText = tailEv.assistantText
        if (tailEv?.finalResult) structuredFinalResult = tailEv.finalResult
        if (tailEv?.terminalResult) receivedTerminalResult = true
        if (tailEv?.clearTransientError) structuredErrorMessage = ''
        if (tailEv?.errorMessage) structuredErrorMessage = tailEv.errorMessage
      }
      if (!finalOutput && structuredFinalResult) {
        finalOutput = structuredFinalResult
      }
      if (!finalOutput && lastAssistantText) {
        finalOutput = lastAssistantText
      }
      if (!finalOutput) {
        finalOutput = spec.streamProtocol
          ? extractReadableOutput(stdoutBuf, spec.streamProtocol)
          : stripAnsi(stdoutBuf).trim()
      }
      const cleanErr = stripAnsi(stderrBuf).trim()
      const elapsedMs = Date.now() - startedAt
      const runtimeModel = spec.cmd === 'dsh' && dshSessionId
        ? readDshRuntimeModel({ sessionId: dshSessionId, cwd: spec.cwd })
        : initModel
          ? { model: parseModelIdentity(initModel)?.model || initModel, source: 'cli-init' }
          : null
      const withRuntimeModel = (result) =>
        resolve({
          ...result,
          ...(runtimeModel ? { runtimeModel } : {}),
          ...(slidingExtensions > 0 ? { slidingExtensions } : {}),
          ...(idleCpuExtensions > 0 ? { idleCpuExtensions } : {})
        })

      if (killedByAbort) {
        return withRuntimeModel({ ok: false, cancelled: true, exitCode: code ?? -1, output: finalOutput, error: '已取消执行', elapsedMs })
      }
      if (killedByIdle) {
        return withRuntimeModel({
          ok: false,
          idleTimedOut: true,
          exitCode: code ?? -1,
          output: finalOutput,
          error: `无活动超时（连续 ${Math.round(idleTimeoutMs / 1000)}s 无输出）`,
          elapsedMs
        })
      }
      if (killedByTimeout) {
        const effectiveLimitSec = Math.round(
          (useSlidingDeadline && deadlineAt > startedAt ? deadlineAt - startedAt : timeoutMs) / 1000
        )
        return withRuntimeModel({
          ok: false,
          exitCode: code ?? -1,
          output: finalOutput,
          error: `后台执行超时（>${effectiveLimitSec}s）`,
          elapsedMs
        })
      }
      if (failFastError) {
        return withRuntimeModel({ ok: false, exitCode: code && code !== 0 ? code : 1, output: finalOutput, error: failFastError, elapsedMs })
      }
      if (errMsg) {
        return withRuntimeModel({ ok: false, exitCode: code ?? -1, output: finalOutput, error: errMsg, elapsedMs })
      }
      if (
        spec.streamProtocol === 'zcode-stream-json' &&
        sawStreamEvents &&
        code === 0 &&
        !receivedTerminalResult &&
        !structuredFinalResult &&
        !lastAssistantText
      ) {
        return withRuntimeModel({
          ok: false,
          exitCode: 1,
          output: '',
          error: 'ZCode stream-json exited 0 without terminal result record',
          elapsedMs
        })
      }
      if (code === 0 && !structuredErrorMessage && (finalOutput || cleanErr)) {
        return withRuntimeModel({
          ok: true,
          exitCode: 0,
          output: finalOutput || cleanErr,
          error: null,
          elapsedMs
        })
      }
      return withRuntimeModel({
        ok: false,
        exitCode: code && code !== 0 ? code : 1,
        output: finalOutput,
        error: structuredErrorMessage || extractBestCliError(cleanErr, finalOutput, `进程退出码 ${code}`),
        elapsedMs
      })
    }

    child.on('error', (err) => finish(-1, String(err?.message || err)))
    child.on('close', (code) => finish(code))
  })
}
