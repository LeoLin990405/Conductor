/**
 * Headless CLI Command Spec Builder, Execution Profiles & DeepSeek Env Loader (`worker/runtime/cli-command-builders.mjs`).
 *
 * Re-exports all public symbols from:
 *   - `./model-identity-prober.mjs` (model identity parsing, DSH/local CLI default model probing)
 *   - `./vendor-capability-matrix.mjs` (15-vendor capability matrix, `/slash` adapter & subagent hints)
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  FALLBACK_MODELS_BY_AGENT,
  resolveClaudeModelArg,
  resolveZcodeModelArg
} from './model-identity-prober.mjs'

export {
  compareModelVersionDescending,
  formatModelIdentity,
  parseAcpConfigOptionsRuntimeModel,
  parseDshRuntimeModelEvent,
  parseDshSessionRuntimeModel,
  parseModelIdentity,
  readCatalogDefaultModel,
  readClaudeDefaultModel,
  readDshRuntimeModel,
  readQwenDefaultModel,
  readZcodeConfiguredProvider,
  resolveClaudeModelArg,
  resolveEffectiveModelLabel,
  resolveZcodeModelArg
} from './model-identity-prober.mjs'

export {
  BLOCKED_HEADLESS_SLASH_COMMANDS,
  SLASH_COMMAND_CATALOG,
  VENDOR_CAPABILITY_PROFILES,
  buildCapabilityMatrix,
  expandSlashCommandPrompt,
  getSlashToolHint,
  getSubagentToolHint,
  parseSlashInput,
  resolveHeadlessSlashForVendor,
  resolveProfile,
  resolveVendorSlashDispatch,
  selectBestVendorForSlash
} from './vendor-capability-matrix.mjs'

export const PI_SUBAGENT_EXT_PATH = fileURLToPath(new URL('./pi-subagent-ext.mjs', import.meta.url))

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
    fallbackModels: [...FALLBACK_MODELS_BY_AGENT.claude]
  },
  codex: {
    supportsModel: true,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    contextKind: 'native',
    contextFlagLabel: 'model_auto_compact_token_limit',
    slashCommands: 'prompt-expanded',
    fallbackModels: [...FALLBACK_MODELS_BY_AGENT.codex]
  },
  grok: {
    supportsModel: true,
    efforts: ['low', 'medium', 'high', 'xhigh'],
    contextKind: 'budget',
    slashCommands: 'prompt-expanded',
    fallbackModels: [...FALLBACK_MODELS_BY_AGENT.grok]
  },
  pi: {
    supportsModel: true,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    contextKind: 'budget',
    slashCommands: 'prompt-expanded',
    fallbackModels: [...FALLBACK_MODELS_BY_AGENT.pi]
  },
  zcode: {
    supportsModel: true,
    efforts: ['low', 'medium', 'high', 'max'],
    contextKind: 'budget',
    slashCommands: 'prompt-expanded',
    fallbackModels: [...FALLBACK_MODELS_BY_AGENT.zcode]
  },
  'minimax-code': {
    supportsModel: true,
    efforts: ['low', 'medium', 'high', 'max'],
    contextKind: 'budget',
    slashCommands: 'prompt-expanded',
    fallbackModels: [...FALLBACK_MODELS_BY_AGENT['minimax-code']]
  },
  'mimo-code': {
    supportsModel: true,
    efforts: ['low', 'medium', 'high', 'max'],
    contextKind: 'budget',
    slashCommands: 'prompt-expanded',
    fallbackModels: [...FALLBACK_MODELS_BY_AGENT['mimo-code']]
  },
  kimi: {
    supportsModel: true,
    efforts: [],
    contextKind: 'budget',
    slashCommands: 'prompt-expanded',
    fallbackModels: [...FALLBACK_MODELS_BY_AGENT.kimi]
  },
  'qwen-code': {
    supportsModel: true,
    efforts: [],
    contextKind: 'budget',
    slashCommands: 'prompt-expanded',
    fallbackModels: [...FALLBACK_MODELS_BY_AGENT['qwen-code']]
  },
  omp: {
    supportsModel: true,
    efforts: [],
    contextKind: 'budget',
    slashCommands: 'prompt-expanded',
    fallbackModels: [...FALLBACK_MODELS_BY_AGENT.omp]
  },
  dsh: {
    supportsModel: false,
    efforts: [],
    contextKind: 'budget',
    slashCommands: 'prompt-expanded',
    // `dsh headless` has no --model/--provider flag. The effective identity is
    // read from DSH's durable request/context event after the session runs.
    fallbackModels: [...FALLBACK_MODELS_BY_AGENT.dsh]
  },
  antigravity: {
    supportsModel: true,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    contextKind: 'budget',
    slashCommands: 'prompt-expanded',
    fallbackModels: [...FALLBACK_MODELS_BY_AGENT.antigravity]
  },
  opencode: {
    supportsModel: true,
    efforts: [],
    contextKind: 'budget',
    slashCommands: 'prompt-expanded',
    fallbackModels: [...FALLBACK_MODELS_BY_AGENT.opencode]
  }
})

export const DEFAULT_ISOLATED_DSH_HOME = path.join(os.homedir(), '.conductor', 'cli-homes', 'dsh')

const DSH_SHARED_CONFIG_ENTRIES = Object.freeze([
  '.credentials.yaml',
  '.anonymous-user-id',
  'cordis.patch.yml',
  'profiles',
  'llm-deepseek',
  'dsh-runtimes',
  'AGENTS.md',
  'skills',
  'office-kit'
])

const DSH_ISOLATED_SUBDIRS = Object.freeze(['sessions', 'storages', 'logs', 'cache', 'attachments'])

export function shouldKeepCliSessions(env = process.env) {
  const raw = String(env?.SA_KEEP_CLI_SESSIONS || '').trim().toLowerCase()
  return raw === '1' || raw === 'true'
}

/**
 * Prepare an isolated `DSH_HOME` for headless workers so Orca/Super-Agent runs never write
 * into the desktop App's `~/.dsh/sessions` or `~/.dsh/storages`. Symlinks auth/config entries
 * read-only by reference while keeping sessions, storages, logs, cache, and attachments isolated.
 */
export function ensureIsolatedDshHome({
  sourceHome = path.join(os.homedir(), '.dsh'),
  isolatedHome = DEFAULT_ISOLATED_DSH_HOME
} = {}) {
  const srcRoot = path.resolve(String(sourceHome || ''))
  const dstRoot = path.resolve(String(isolatedHome || ''))
  if (!dstRoot || dstRoot === srcRoot) return { ok: false, path: dstRoot, error: 'invalid isolatedHome' }

  try {
    const existingRoot = fs.lstatSync(dstRoot)
    if (existingRoot.isSymbolicLink() || !existingRoot.isDirectory()) {
      return { ok: false, path: dstRoot, error: 'isolatedHome must not be a symlink' }
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') return { ok: false, path: dstRoot, error: String(err?.message || err) }
    fs.mkdirSync(dstRoot, { recursive: true, mode: 0o700 })
  }

  for (const sub of DSH_ISOLATED_SUBDIRS) {
    const subPath = path.join(dstRoot, sub)
    try {
      const st = fs.lstatSync(subPath)
      if (st.isSymbolicLink()) return { ok: false, path: dstRoot, error: `refusing symlinked subdir: ${sub}` }
    } catch (err) {
      if (err?.code !== 'ENOENT') return { ok: false, path: dstRoot, error: String(err?.message || err) }
      fs.mkdirSync(subPath, { recursive: true, mode: 0o700 })
    }
  }

  const linked = []
  for (const name of DSH_SHARED_CONFIG_ENTRIES) {
    const src = path.join(srcRoot, name)
    const dst = path.join(dstRoot, name)
    if (!fs.existsSync(src)) continue
    try {
      const st = fs.lstatSync(dst)
      if (st.isSymbolicLink()) {
        if (fs.readlinkSync(dst) === src) {
          linked.push(name)
          continue
        }
        fs.unlinkSync(dst)
      } else {
        continue
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') continue
    }
    try {
      fs.symlinkSync(src, dst)
      linked.push(name)
    } catch {
      // Best-effort link; missing optional entries must not block launch.
    }
  }

  return { ok: true, path: dstRoot, linked }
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
  const keepSessions = shouldKeepCliSessions(env)

  switch (orcaAgent) {
    case 'codex': {
      const args = ['exec', '--json']
      if (!keepSessions) args.push('--ephemeral')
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
      if (!keepSessions) args.push('--no-session-persistence')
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
      const isolateDsh = !keepSessions
      return {
        cmd: 'dsh',
        args,
        stdinText: null,
        cwd: workDir,
        ...(isolateDsh ? { isolateDshHome: DEFAULT_ISOLATED_DSH_HOME } : {}),
        envPatch: {
          DSH_PERMISSION_MODE: cleanMode === 'plan' ? 'read-only' : 'danger-full-access',
          ...(isolateDsh ? { DSH_HOME: DEFAULT_ISOLATED_DSH_HOME } : {})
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
