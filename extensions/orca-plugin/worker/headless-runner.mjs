import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { parseModelIdentity, readDshRuntimeModel } from './model-identity.mjs'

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
      // Ephemeral `--no-session` avoids SQLite/session file contention under concurrent workers.
      const args = ['-p', '--no-session']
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
      return { cmd: 'pi', args, stdinText: null, cwd: workDir }
    }
    case 'omp': {
      const args = ['-p']
      if (model) {
        const ompModel = !model.includes('/') && /^doubao-/i.test(model) ? `doubao/${model}` : model
        args.push('--model', ompModel)
      }
      args.push(text)
      return { cmd: 'omp', args, stdinText: null, cwd: workDir }
    }
    case 'zcode': {
      // zcode 0.18.4 rejects `--mode plan` in headless `-p` mode; enforce read-only via `--disallowed-tools`
      // and requires `--model` to be a `<provider>/<model>` ID (e.g. `zai/glm-5.3`).
      const args = ['-p', text, '--mode', 'yolo']
      if (cleanMode === 'plan') {
        args.push('--disallowed-tools', 'Edit', 'Write')
      }
      args.push('--cwd', workDir)
      if (cleanEffort) {
        const zcodeEffort = cleanEffort === 'xhigh' || cleanEffort === 'ultra' ? 'max' : cleanEffort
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
        cwd: workDir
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
      const args = ['-p', text]
      if (cleanMode === 'plan') {
        args.push('--permission-mode', 'plan')
      } else {
        args.push('--always-approve')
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
      if (model) args.push('--model', model)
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

/**
 * Parse one NDJSON event line from `claude/grok --output-format stream-json`,
 * `codex exec --json`, or `mcode exec --output-format stream-json`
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

  if (protocol === 'claude-stream-json') {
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
    if (obj.type === 'thinking' && obj.subtype === 'delta' && typeof obj.text === 'string' && obj.text.trim()) {
      return { progressLine: `思考中: ${obj.text.trim().slice(0, 90)}` }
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
  /^(?:Processing request of type\b|\[CodeGraph|memfw MCP server ready\b|ZCode Built-in stale\b|See log:\s|kimi version\s+\d)/i

const CLI_PRIORITY_ERROR_RE =
  /(?:MISSING_CREDENTIAL|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|error:|fatal:|Prompt turn ended with reason:\s*failed|unauthorized|invalid[_\s-]*api[_\s-]*key|quota|rate[_\s-]*limit|HTTP\s*(?:401|403|429)|cyber_policy)/i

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
export function runHeadlessWorker({
  agent,
  prompt,
  cwd,
  mode = null,
  effort = null,
  model = null,
  context = null,
  timeoutMs = 30 * 60 * 1000,
  idleTimeoutMs = 0,
  watchdogIntervalMs = 20_000,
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
    let failFastError = null
    let settled = false
    let killedByAbort = false
    let killedByTimeout = false
    let killedByIdle = false
    let lastEmitAt = 0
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

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            killedByTimeout = true
            terminateChild()
          }, timeoutMs)
        : null

    const idleTimer =
      idleTimeoutMs > 0
        ? setInterval(() => {
            if (settled) return
            if (Date.now() - lastActivityAt >= idleTimeoutMs) {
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

    const MAX_BUF = 512 * 1024
    child.stdout?.on('data', (chunk) => {
      lastActivityAt = Date.now()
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
          if (ev.sessionId) dshSessionId = ev.sessionId
          if (ev.initModel) initModel = ev.initModel
          if (ev.progressLine) {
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
          if (ev.errorMessage) structuredErrorMessage = ev.errorMessage
        }
        emitProgress(gotStructured)
        return
      }
      emitProgress(false)
    })
    child.stderr?.on('data', (chunk) => {
      lastActivityAt = Date.now()
      const str = String(chunk || '')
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
      const withRuntimeModel = (result) => resolve(runtimeModel ? { ...result, runtimeModel } : result)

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
        return withRuntimeModel({
          ok: false,
          exitCode: code ?? -1,
          output: finalOutput,
          error: `后台执行超时（>${Math.round(timeoutMs / 1000)}s）`,
          elapsedMs
        })
      }
      if (failFastError) {
        return withRuntimeModel({ ok: false, exitCode: code && code !== 0 ? code : 1, output: finalOutput, error: failFastError, elapsedMs })
      }
      if (errMsg) {
        return withRuntimeModel({ ok: false, exitCode: code ?? -1, output: finalOutput, error: errMsg, elapsedMs })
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
