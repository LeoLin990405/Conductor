/**
 * Orca 1.4.326+ Native Agent Harness Adapter (`worker/runtime/orca-native-harness.mjs`)
 *
 * Bridges Conductor workers to Orca Desktop's native Structured Chat / ACP / JSONL-RPC
 * agent harnesses (`orca agent launch --surface chat` -> `agent send` -> `agent wait` -> `agent read`)
 * for all 13 native-harness agents (including `zcode` / `glm-53` and `minimax-code` / `minimax-m3`
 * unlocked in Orca 1.4.326), while seamlessly falling back to Conductor's direct headless CLI runner for:
 *   - Unregistered ephemeral git worktrees (e.g. `.conductor-worktrees/*`)
 *   - Per-worker strict MCP config grants (`--mcp-config`)
 *   - Disabled agents in Orca Settings, chat surface refusal, or offline daemon
 *
 * Also manages `~/.pi/agent/extensions/conductor-subagent.mjs` (idempotent, symlink-safe)
 * so StepFun (`pi`) supports bounded L2 subagent delegation even inside Orca's native
 * `jsonl-rpc` Chat Harness without requiring `-e`.
 *
 * Pure Node.js 20+ ESM, zero runtime npm dependencies (`runtime -> []` DAG).
 */

import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import {
  PI_SUBAGENT_EXT_PATH,
  resolveClaudeModelArg,
  resolveProfile
} from './cli-command-builders.mjs'

const execFileAsync = promisify(execFile)

const DEFAULT_ORCA_PATH = `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || '/usr/bin:/bin'}`
const DEFAULT_WAIT_SLICE_SEC = 25
const MAX_WAIT_SLICE_SEC = 60
const POST_WAIT_POLL_INTERVAL_MS = 8000
const EMPTY_READ_SETTLE_DELAYS_MS = [1000, 2000, 3000]
const TRANSIENT_ORCA_RECONNECT_RE =
  /^(?:API Error:\s*Connection lost mid-response|Connection (?:problem|lost|reset)|Stream interrupted)/i
// `pi` auto-discovery in `~/.pi/agent/extensions/` loads `.ts`/`.js` files (ignores `.mjs`).
const PI_GLOBAL_EXT_FILENAME = 'conductor-subagent.js'
const LEGACY_PI_GLOBAL_EXT_FILENAME = 'conductor-subagent.mjs'

function sleepMs(ms, signal = null) {
  if (!ms || ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}

export function isTransientOrcaReconnectText(text) {
  const s = String(text || '').trim()
  if (!s) return false
  return TRANSIENT_ORCA_RECONNECT_RE.test(s) && s.length < 240
}

function safeRealpath(p) {
  const clean = path.resolve(String(p || ''))
  try {
    return fs.realpathSync(clean)
  } catch {
    return clean
  }
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex')
}

/**
 * Idempotently sync Conductor's bounded `pi-subagent-ext.mjs` into `~/.pi/agent/extensions/`
 * so StepFun (`pi`) sessions launched through Orca's native `jsonl-rpc` Chat Harness
 * automatically expose the `subagent` tool (with depth=1 anti-nesting & concurrency cap).
 *
 * Never modifies existing `orca-*.ts` extensions and refuses symlinks on the target file.
 */
export function ensurePiNativeSubagentExtension({
  extensionsDir = path.join(os.homedir(), '.pi', 'agent', 'extensions'),
  sourcePath = PI_SUBAGENT_EXT_PATH
} = {}) {
  try {
    if (!sourcePath || !fs.existsSync(sourcePath)) {
      return { ok: false, synced: false, reason: 'source_missing' }
    }
    const sourceContent = fs.readFileSync(sourcePath, 'utf8')
    const targetDir = path.resolve(extensionsDir)
    const targetPath = path.join(targetDir, PI_GLOBAL_EXT_FILENAME)

    fs.mkdirSync(targetDir, { recursive: true, mode: 0o755 })
    if (fs.existsSync(targetPath)) {
      const lst = fs.lstatSync(targetPath)
      if (lst.isSymbolicLink()) {
        return { ok: false, synced: false, reason: 'refused_symlink', targetPath }
      }
      const existing = fs.readFileSync(targetPath, 'utf8')
      if (sha256Text(existing) === sha256Text(sourceContent)) {
        return { ok: true, synced: false, upToDate: true, targetPath }
      }
    }

    const tmp = `${targetPath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`
    fs.writeFileSync(tmp, sourceContent, { encoding: 'utf8', mode: 0o644 })
    fs.renameSync(tmp, targetPath)
    // Remove legacy `.mjs` filename if present so ~/.pi/agent/extensions/ stays clean
    const legacyPath = path.join(targetDir, LEGACY_PI_GLOBAL_EXT_FILENAME)
    try {
      if (fs.existsSync(legacyPath) && !fs.lstatSync(legacyPath).isSymbolicLink()) {
        fs.unlinkSync(legacyPath)
      }
    } catch {
      // ignore cleanup errors
    }
    return { ok: true, synced: true, upToDate: false, targetPath }
  } catch (err) {
    return { ok: false, synced: false, reason: String(err?.message || err) }
  }
}

/**
 * Run an `orca ... --json` CLI command and parse its structured JSON payload.
 * Never throws on non-zero exit if Orca printed valid JSON; returns `{ ok, exitCode, data, stderr }`.
 */
export async function runOrcaCliJson(args, { timeoutMs = 15_000, execFileImpl = null, env = process.env } = {}) {
  const runner =
    typeof execFileImpl === 'function'
      ? execFileImpl
      : (bin, argv, opts) => execFileAsync(bin, argv, opts)

  const fullArgs = args.includes('--json') ? [...args] : [...args, '--json']
  const opts = {
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...env, PATH: DEFAULT_ORCA_PATH, NO_COLOR: '1', FORCE_COLOR: '0' }
  }

  const parseJsonText = (raw) => {
    const s = String(raw || '').trim()
    if (!s) return null
    try {
      return JSON.parse(s)
    } catch {
      const firstBrace = s.indexOf('{')
      const lastBrace = s.lastIndexOf('}')
      if (firstBrace >= 0 && lastBrace > firstBrace) {
        try {
          return JSON.parse(s.slice(firstBrace, lastBrace + 1))
        } catch {
          return null
        }
      }
      return null
    }
  }

  try {
    const res = await runner('orca', fullArgs, opts)
    const stdout = typeof res === 'string' ? res : res?.stdout || ''
    const stderr = typeof res === 'string' ? '' : res?.stderr || ''
    const data = parseJsonText(stdout)
    return {
      ok: Boolean(data ? data.ok !== false : true),
      exitCode: 0,
      data,
      stdout,
      stderr
    }
  } catch (err) {
    const stdout = String(err?.stdout || '')
    const stderr = String(err?.stderr || err?.message || '')
    const data = parseJsonText(stdout)
    const exitCode = Number.isFinite(Number(err?.code)) ? Number(err.code) : 1
    return {
      ok: false,
      exitCode,
      data,
      stdout,
      stderr,
      error: data?.error?.message || data?.error?.code || stderr.trim() || String(err?.message || err)
    }
  }
}

/**
 * Resolve a registered Orca worktree selector (`id:<repoId>::<path>` or `path:<absPath>`)
 * matching `cwd` exactly (after realpath normalization). Returns `null` when `cwd` is an
 * unregistered ephemeral directory (such as `.conductor-worktrees/*`) so the caller falls
 * back cleanly to the direct CLI runner without failing.
 */
export async function resolveOrcaWorktreeSelectorForCwd(
  cwd,
  { worktrees = null, execFileImpl = null, timeoutMs = 4000 } = {}
) {
  if (!cwd || !String(cwd).trim()) return null
  const targetReal = safeRealpath(cwd).replace(/\/+$/, '')

  let list = Array.isArray(worktrees) ? worktrees : null
  if (!list) {
    const res = await runOrcaCliJson(['worktree', 'list'], { timeoutMs, execFileImpl })
    if (!res.ok || !res.data) return null
    list = Array.isArray(res.data?.result?.worktrees)
      ? res.data.result.worktrees
      : Array.isArray(res.data?.result)
        ? res.data.result
        : []
  }

  for (const wt of list) {
    if (!wt || typeof wt !== 'object' || !wt.path) continue
    const wtReal = safeRealpath(wt.path).replace(/\/+$/, '')
    if (wtReal === targetReal) {
      return wt.id ? `id:${wt.id}` : `path:${wt.path}`
    }
  }
  return null
}

/**
 * Determine whether a worker invocation is eligible for Orca's native Chat/ACP/RPC harness
 * versus Conductor's direct headless CLI runner.
 */
export function resolveOrcaNativeHarnessEligibility({
  agent = null,
  mcpConfigPath = null,
  executionBackend = 'auto'
} = {}) {
  const modePref = String(executionBackend || 'auto').trim().toLowerCase()
  if (modePref === 'direct') {
    return { eligible: false, reason: 'backend_direct_forced', transport: 'direct-cli' }
  }
  const profile =
    resolveProfile(agent?.id) ||
    resolveProfile(agent?.orcaAgent) ||
    resolveProfile(agent?.vendor)
  if (!profile) {
    return { eligible: false, reason: 'unknown_agent_profile', transport: 'direct-cli' }
  }
  if (!profile.orcaNativeHarness) {
    return {
      eligible: false,
      reason: `no_orca_native_harness:${profile.orcaNativeTransport || 'terminal-only'}`,
      transport: profile.orcaNativeTransport || 'terminal-only'
    }
  }
  if (mcpConfigPath) {
    return {
      eligible: false,
      reason: 'strict_mcp_config_requires_direct_cli',
      transport: 'direct-cli'
    }
  }
  return {
    eligible: true,
    reason: 'orca_native_harness_ready',
    orcaAgent: profile.orcaAgent || agent?.orcaAgent || agent?.id,
    transport: profile.orcaNativeTransport || 'native-chat'
  }
}

// Orca 1.4.326 CLI contract: these native Chat agents launch with the model from their own config
// and do not accept `--model` / `--effort` on `orca agent launch`.
export const NATIVE_CONFIG_ONLY_MODEL_AGENTS = Object.freeze(new Set(['zcode', 'minimax-code']))

/**
 * Normalize model + effort arguments for `orca agent launch --surface chat`.
 * Respects Orca 1.4.326 CLI contract:
 *   - `--effort` requires `--model`
 *   - `zcode` / `minimax-code` use their own config model (omit `--model` / `--effort`)
 */
export function buildOrcaLaunchArgs({
  orcaAgent,
  worktreeSelector,
  model = null,
  effort = null,
  claudeConfigPath = undefined
} = {}) {
  const agentKey = String(orcaAgent || '').trim().toLowerCase()
  const args = ['agent', 'launch', '--agent', String(orcaAgent), '--surface', 'chat', '--worktree', String(worktreeSelector)]
  if (NATIVE_CONFIG_ONLY_MODEL_AGENTS.has(agentKey)) {
    args.push('--json')
    return { args, resolvedModel: null, modelOwnedByAgentConfig: true }
  }
  let resolvedModel = model ? String(model).trim() : ''
  if (resolvedModel && agentKey === 'claude') {
    resolvedModel = resolveClaudeModelArg(
      resolvedModel,
      claudeConfigPath !== undefined ? { configPath: claudeConfigPath } : undefined
    )
  } else if (resolvedModel && agentKey === 'pi' && !resolvedModel.includes('/') && /^step-/i.test(resolvedModel)) {
    resolvedModel = `stepfun/${resolvedModel}`
  } else if (resolvedModel && agentKey === 'omp' && !resolvedModel.includes('/') && /^doubao-/i.test(resolvedModel)) {
    resolvedModel = `doubao/${resolvedModel}`
  }

  if (resolvedModel) {
    args.push('--model', resolvedModel)
    const cleanEffort = String(effort || '').trim().toLowerCase()
    if (cleanEffort) {
      const orcaEffort = cleanEffort === 'ultra' ? 'max' : cleanEffort
      args.push('--effort', orcaEffort)
    }
  }
  args.push('--json')
  return { args, resolvedModel: resolvedModel || null }
}

/**
 * Extract the canonical `orca_session_id:<uuid>` handle from `orca agent launch --json`.
 * Orca 1.4.322 returns `outcome.kind === 'structured'` (and legacy/chat aliases `'chat'`)
 * for native Structured Chat / ACP / JSONL-RPC sessions.
 */
export function extractLaunchedChatSession(launchData) {
  const r = launchData?.result || launchData || {}
  const outcome = r?.outcome && typeof r.outcome === 'object' ? r.outcome : {}
  const kind = String(outcome.kind || r.kind || '').trim().toLowerCase()
  const rawId =
    outcome.orcaSessionId ||
    r.orcaSessionId ||
    outcome.sessionId ||
    r.sessionId ||
    ''
  const cleanId = String(rawId || '').trim()
  if (!cleanId) return { ok: false, kind: kind || 'unknown', sessionId: null }
  const sessionId = cleanId.startsWith('orca_session_id:') ? cleanId : `orca_session_id:${cleanId}`
  if (kind && kind !== 'chat' && kind !== 'structured') {
    return { ok: false, kind, sessionId, detail: String(r?.receipt?.detail || outcome.detail || '') }
  }
  return { ok: true, kind: kind || 'structured', sessionId }
}

/**
 * Extract the request ID returned by `orca agent send --json`.
 * Orca 1.4.322 places it under `result.receipt.requestId` and `result.mutation.requestId`.
 */
export function extractSendRequestId(sendData) {
  const r = sendData?.result || sendData || {}
  return String(
    r?.receipt?.requestId ||
      r?.mutation?.requestId ||
      r?.requestId ||
      r?.request?.id ||
      sendData?.requestId ||
      ''
  ).trim()
}

/**
 * Extract the latest assistant message and a short progress line from `orca agent read --json`.
 */
export function parseOrcaAgentReadEntries(readData) {
  const r = readData?.result || readData || {}
  const entries = Array.isArray(r.entries) ? r.entries : []
  const state = String(r.state || '').trim().toLowerCase()
  let lastAssistantText = ''
  let lastAssistantIdx = -1
  let lastErrorText = ''
  let lastErrorIdx = -1
  let lastProgressLine = ''

  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const e = entries[i]
    if (!e || typeof e !== 'object') continue
    if (!lastErrorText && e.kind === 'error' && typeof e.text === 'string' && e.text.trim()) {
      lastErrorText = e.text.trim()
      lastErrorIdx = i
    }
    if (!lastAssistantText && e.kind === 'message' && e.role === 'assistant' && typeof e.text === 'string' && e.text.trim()) {
      lastAssistantText = e.text.trim()
      lastAssistantIdx = i
    }
    if (!lastProgressLine) {
      if (e.kind === 'error' && typeof e.text === 'string' && e.text.trim()) {
        lastProgressLine = `错误：${e.text.trim().slice(0, 100)}`
      } else if (e.kind === 'tool' && e.name) {
        lastProgressLine = `调用工具 ${e.name}${e.state ? ` (${e.state})` : ''}`
      } else if (e.kind === 'message' && e.role === 'assistant' && typeof e.text === 'string' && e.text.trim()) {
        const ln = e.text.trim().split(/\r?\n/).filter(Boolean).at(-1) || ''
        if (ln) lastProgressLine = ln.slice(0, 120)
      }
    }
  }

  const endedWithError = Boolean(lastErrorText && lastErrorIdx > lastAssistantIdx)
  return { state, lastAssistantText, lastErrorText, endedWithError, lastProgressLine, entryCount: entries.length }
}

const SAFETY_STOP_ERROR_RE =
  /(?:cyber_policy|stopped this response after a safety check|安全检查后停止了此次回复|content[_\s-]?policy)/i

/**
 * List live/recent Orca Desktop native agent sessions belonging to `cwd`'s worktree.
 * Always fails open to `[]` when Orca Desktop is offline or worktree is unregistered.
 */
export async function listOrcaWorktreeSessions(
  cwd,
  { worktrees = null, execFileImpl = null, timeoutMs = 4000 } = {}
) {
  if (!cwd || !String(cwd).trim()) return []
  const selector =
    (await resolveOrcaWorktreeSelectorForCwd(cwd, { worktrees, execFileImpl, timeoutMs })) ||
    `path:${safeRealpath(cwd)}`
  const res = await runOrcaCliJson(['agent', 'list', '--worktree', selector], { timeoutMs, execFileImpl })
  if (!res.ok || !res.data) return []
  const raw = res.data?.result?.agents || res.data?.result?.sessions || res.data?.result || []
  if (!Array.isArray(raw)) return []
  return raw
    .filter((s) => s && typeof s === 'object' && (s.orcaSessionId || s.id))
    .map((s) => {
      const rawId = String(s.orcaSessionId || s.id).trim()
      return {
        sessionId: rawId.startsWith('orca_session_id:') ? rawId : `orca_session_id:${rawId}`,
        agent: String(s.agent || '').trim().toLowerCase(),
        title: String(s.title || '').trim(),
        state: String(s.state || s.status || '').trim().toLowerCase(),
        updatedAt: Number.isFinite(Number(s.updatedAt)) ? Number(s.updatedAt) : 0
      }
    })
}

/**
 * Read the current state & latest assistant output of an Orca Desktop native session.
 */
export async function readOrcaSessionFinalResult(
  sessionId,
  { limit = 12, execFileImpl = null, timeoutMs = 6000 } = {}
) {
  const cleanId = String(sessionId || '').trim()
  if (!cleanId) {
    return { ok: false, state: '', lastAssistantText: '', lastProgressLine: '', isTransientDisconnect: false }
  }
  const canonicalId = cleanId.startsWith('orca_session_id:') ? cleanId : `orca_session_id:${cleanId}`
  const res = await runOrcaCliJson(['agent', 'read', canonicalId, '--limit', String(Math.max(2, Number(limit) || 12))], {
    timeoutMs,
    execFileImpl
  })
  if (!res.ok || !res.data) {
    return { ok: false, state: '', lastAssistantText: '', lastProgressLine: '', isTransientDisconnect: false }
  }
  const parsed = parseOrcaAgentReadEntries(res.data)
  return {
    ok: true,
    state: parsed.state,
    lastAssistantText: parsed.lastAssistantText,
    lastProgressLine: parsed.lastProgressLine,
    isTransientDisconnect: isTransientOrcaReconnectText(parsed.lastAssistantText)
  }
}

/**
 * Execute one worker task over Orca Desktop's native Structured Chat / ACP / JSONL-RPC
 * harness (`orca agent launch --surface chat` -> `send` -> `wait` -> `read`).
 *
 * Returns `{ fallbackToDirect: true, fallbackReason }` whenever the native path is
 * unavailable before a turn begins (unregistered worktree, disabled agent, chat refused,
 * daemon unreachable), allowing the caller to transparently fall back to direct CLI.
 */
export async function runOrcaNativeHarnessWorker({
  agent,
  prompt,
  cwd,
  mode = null,
  effort = null,
  model = null,
  maxSubagents = 0,
  timeoutMs = 30 * 60 * 1000,
  executionBackend = 'auto',
  mcpConfigPath = null,
  signal = null,
  onProgress = null,
  worktrees = null,
  execFileImpl = null,
  piExtensionsDir = undefined,
  piSourcePath = PI_SUBAGENT_EXT_PATH
} = {}) {
  const startedAt = Date.now()
  const elig = resolveOrcaNativeHarnessEligibility({ agent, mcpConfigPath, executionBackend })
  if (!elig.eligible) {
    return { fallbackToDirect: true, fallbackReason: elig.reason }
  }

  if (signal?.aborted) {
    return {
      ok: false,
      exitCode: -1,
      output: '',
      error: '任务已取消 (aborted)',
      elapsedMs: 0,
      harness: 'orca-native-chat'
    }
  }

  const worktreeSelector = await resolveOrcaWorktreeSelectorForCwd(cwd, { worktrees, execFileImpl })
  if (!worktreeSelector) {
    return { fallbackToDirect: true, fallbackReason: 'worktree_not_registered_in_orca' }
  }

  // For StepFun (`pi`), ensure Conductor's managed subagent extension is synced into `~/.pi/agent/extensions/`
  // so native Orca `jsonl-rpc` Chat sessions also have the `subagent` tool available.
  if (elig.orcaAgent === 'pi' && Number(maxSubagents) > 0) {
    ensurePiNativeSubagentExtension({
      ...(piExtensionsDir ? { extensionsDir: piExtensionsDir } : {}),
      sourcePath: piSourcePath
    })
  }

  const { args: launchArgs, resolvedModel } = buildOrcaLaunchArgs({
    orcaAgent: elig.orcaAgent,
    worktreeSelector,
    model,
    effort
  })

  const launchRes = await runOrcaCliJson(launchArgs, { timeoutMs: 25_000, execFileImpl })
  if (!launchRes.ok || !launchRes.data) {
    return {
      fallbackToDirect: true,
      fallbackReason: `orca_launch_failed:${String(launchRes.error || 'unknown').slice(0, 140)}`
    }
  }

  const session = extractLaunchedChatSession(launchRes.data)
  if (!session.ok || !session.sessionId) {
    return {
      fallbackToDirect: true,
      fallbackReason: `orca_launch_non_chat:${session.kind || 'unknown'}${session.detail ? `:${session.detail.slice(0, 100)}` : ''}`
    }
  }

  onProgress?.({
    tail: `已接入 Orca 原生 ${elig.transport} 会话 (${elig.orcaAgent})`,
    elapsedMs: Date.now() - startedAt,
    orcaSessionId: session.sessionId,
    orcaAgent: elig.orcaAgent
  })

  const cleanMode = String(mode || '').trim().toLowerCase()
  const rawPrompt = String(prompt || '').trim()
  // Append read-only guard after the task prompt so Orca's native sidebar auto-titler
  // derives a clean human title from the task instead of `[只读规划模式...]`.
  const readOnlySubagentHint =
    elig.orcaAgent === 'antigravity'
      ? '如派生子代理请仅使用只读类型（`TypeName: "research"`）'
      : '如派生子代理请仅使用只读角色（如 scout / reviewer / planner）'
  const effectivePrompt =
    cleanMode === 'plan' && !rawPrompt.includes('只读规划模式')
      ? `${rawPrompt}\n\n[只读规划模式，严禁修改任何仓库文件；${readOnlySubagentHint}]`
      : rawPrompt

  const sendRes = await runOrcaCliJson(['agent', 'send', session.sessionId, effectivePrompt], {
    timeoutMs: 25_000,
    execFileImpl
  })
  const requestId = extractSendRequestId(sendRes.data)

  if (!sendRes.ok || !requestId) {
    return {
      fallbackToDirect: true,
      fallbackReason: `orca_send_failed:${String(sendRes.error || 'missing_request_id').slice(0, 140)}`
    }
  }

  // Wait loop in bounded slices so we can stream progress heartbeats from `orca agent read`
  // (preventing parent idle-watchdog false kills while Orca runs long tool commands) and respect AbortSignal.
  const deadlineAt = timeoutMs > 0 ? startedAt + timeoutMs : 0
  let waitOutcome = null
  const emitHeartbeat = (detail = '') => {
    const elapsedMs = Date.now() - startedAt
    const sec = Math.max(1, Math.round(elapsedMs / 1000))
    const label = detail ? `Orca 会话运行中 (${sec}s) · ${detail}` : `Orca 会话运行中 (${sec}s)…`
    onProgress?.({ tail: label, elapsedMs, heartbeat: true })
  }

  while (true) {
    if (signal?.aborted) {
      return {
        ok: false,
        exitCode: -1,
        output: '',
        error: '任务已取消 (aborted)',
        elapsedMs: Date.now() - startedAt,
        harness: 'orca-native-chat',
        orcaSessionId: session.sessionId
      }
    }

    const remainingMs = deadlineAt > 0 ? deadlineAt - Date.now() : DEFAULT_WAIT_SLICE_SEC * 1000
    if (deadlineAt > 0 && remainingMs <= 0) {
      return {
        ok: false,
        exitCode: -1,
        output: '',
        error: `Orca 原生会话超时 (${Math.round(timeoutMs / 1000)}s)`,
        elapsedMs: Date.now() - startedAt,
        harness: 'orca-native-chat',
        orcaSessionId: session.sessionId
      }
    }

    const sliceSec = Math.max(5, Math.min(MAX_WAIT_SLICE_SEC, Math.ceil(remainingMs / 1000), DEFAULT_WAIT_SLICE_SEC))
    const waitRes = await runOrcaCliJson(['agent', 'wait', requestId, '--timeout', String(sliceSec)], {
      timeoutMs: (sliceSec + 15) * 1000,
      execFileImpl
    })

    const waitStatus = String(
      waitRes.data?.result?.status ||
        waitRes.data?.result?.outcome?.status ||
        waitRes.data?.status ||
        ''
    ).trim().toLowerCase()

    if (waitRes.exitCode === 0 && (waitStatus === 'done' || !waitStatus)) {
      waitOutcome = waitRes.data?.result || waitRes.data || {}
      break
    }

    if (waitRes.exitCode === 2 || waitStatus === 'timed_out') {
      // Still running — read latest progress from Orca session transcript & ALWAYS emit a live heartbeat
      const pollRead = await runOrcaCliJson(['agent', 'read', session.sessionId, '--limit', '8'], {
        timeoutMs: 10_000,
        execFileImpl
      })
      if (pollRead.ok && pollRead.data) {
        const parsed = parseOrcaAgentReadEntries(pollRead.data)
        emitHeartbeat(parsed.lastProgressLine || '')
        if (parsed.state === 'done' && parsed.lastAssistantText && !isTransientOrcaReconnectText(parsed.lastAssistantText)) {
          waitOutcome = { status: 'done', fromRead: true }
          break
        }
      } else {
        emitHeartbeat('等待 Orca 会话响应…')
      }
      continue
    }

    // Hard terminal wait failure (refused / fenced / unproven)
    return {
      ok: false,
      exitCode: waitRes.exitCode || 1,
      output: '',
      error: `Orca 原生会话等待失败 (${waitStatus || waitRes.error || 'unknown'})`,
      elapsedMs: Date.now() - startedAt,
      harness: 'orca-native-chat',
      orcaSessionId: session.sessionId
    }
  }

  // Post-wait settle loop: absorbs (a) Orca auto-continue after transient API disconnect where
  // `state === 'working'` persists after `wait` returns early, and (b) brief journal flush lag.
  const pollDelayMs = typeof execFileImpl === 'function' ? 10 : POST_WAIT_POLL_INTERVAL_MS
  const settleDelays = typeof execFileImpl === 'function' ? [5, 5, 5] : EMPTY_READ_SETTLE_DELAYS_MS
  let parsedFinal = null
  let emptyRetries = 0
  let workingPolls = 0

  while (true) {
    if (signal?.aborted) {
      return {
        ok: false,
        exitCode: -1,
        output: '',
        error: '任务已取消 (aborted)',
        elapsedMs: Date.now() - startedAt,
        harness: 'orca-native-chat',
        orcaSessionId: session.sessionId
      }
    }

    const finalRead = await runOrcaCliJson(['agent', 'read', session.sessionId, '--limit', '20'], {
      timeoutMs: 15_000,
      execFileImpl
    })
    parsedFinal = finalRead.ok && finalRead.data ? parseOrcaAgentReadEntries(finalRead.data) : null

    const stillWorking =
      parsedFinal?.state === 'working' &&
      (deadlineAt === 0 || Date.now() < deadlineAt) &&
      workingPolls < 360
    if (stillWorking) {
      workingPolls += 1
      emitHeartbeat(parsedFinal.lastProgressLine || '断线自动续跑中…')
      await sleepMs(pollDelayMs, signal)
      continue
    }

    if (!parsedFinal?.lastAssistantText && emptyRetries < settleDelays.length) {
      await sleepMs(settleDelays[emptyRetries], signal)
      emptyRetries += 1
      continue
    }
    break
  }

  const turnOutcome = String(waitOutcome?.outcome || waitOutcome?.turnOutcome || '').trim().toLowerCase()
  const failedTurn = Boolean(turnOutcome && !['success', 'completed', 'done', 'ok'].includes(turnOutcome))
  const endedWithError = Boolean(parsedFinal?.endedWithError)
  const rawErrText = String(parsedFinal?.lastErrorText || '').trim()
  const safetyStop = Boolean(rawErrText && SAFETY_STOP_ERROR_RE.test(rawErrText))
  const transientErrOnly = isTransientOrcaReconnectText(parsedFinal?.lastAssistantText)

  if (failedTurn || endedWithError || !parsedFinal?.lastAssistantText || transientErrOnly) {
    const errMsg = transientErrOnly
      ? `Orca 原生会话上游断连未恢复: ${parsedFinal.lastAssistantText.slice(0, 140)}`
      : safetyStop
        ? `厂商安全策略拦截（建议自动切其他厂商）: ${rawErrText.slice(0, 180)}`
        : endedWithError && rawErrText
          ? `Orca 原生会话执行出错: ${rawErrText.slice(0, 200)}`
          : failedTurn
            ? `Orca 原生会话回合未成功结束 (${turnOutcome})`
            : 'Orca 原生会话未返回有效正文'
    return {
      ok: false,
      exitCode: 1,
      output: transientErrOnly ? '' : parsedFinal?.lastAssistantText || '',
      error: errMsg,
      ...(safetyStop ? { safetyStop: true, failureKind: 'vendor_safety_stop' } : {}),
      elapsedMs: Date.now() - startedAt,
      harness: 'orca-native-chat',
      orcaSessionId: session.sessionId
    }
  }

  return {
    ok: true,
    exitCode: 0,
    output: parsedFinal.lastAssistantText,
    error: null,
    elapsedMs: Date.now() - startedAt,
    harness: 'orca-native-chat',
    orcaSessionId: session.sessionId,
    ...(resolvedModel
      ? { runtimeModel: { model: resolvedModel, source: 'orca-native-chat' } }
      : {})
  }
}
