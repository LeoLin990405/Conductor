/**
 * Multi-Vendor CLI Capability & Slash-Command Unification Adapter (Conductor v8.3).
 *
 * Pure, stateless, zero-I/O adapter aligned 1:1 with `SPEC-v83-cli-slash-capabilities.md`,
 * `CLI_CAPABILITIES` / `buildHeadlessCommandSpec` (`headless-runner.mjs`), and
 * `SUPER_AGENT_ROSTER` (`super-agent.mjs`).
 */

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
 * (`super-agent.mjs`) and `CLI_CAPABILITIES` (`headless-runner.mjs`).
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
    notes: 'Headless `grok -p --output-format stream-json` supports --permission-mode plan and prompt-emulated slash directives.'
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
