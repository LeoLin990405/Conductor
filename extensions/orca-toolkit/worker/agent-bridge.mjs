import http from 'node:http'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { DEFAULT_PATH } from './cli-catalog.mjs'

const execFileAsync = promisify(execFile)

export const DEFAULT_BRIDGE_HOST = '127.0.0.1'
export const DEFAULT_BRIDGE_PORT = 8093
export const STEPFUN_UPSTREAM_BASE = 'https://api.stepfun.com/step_plan/v1'
export const MINIMAX_UPSTREAM_BASE = 'https://agent.minimax.cn/mavis/api/v1/llm/v1'
export const MINIMAX_AUTH_PATH = path.join(os.homedir(), '.minimax', 'auth', 'prod', 'cn', 'mcode-public', 'auth.json')
export const KIMI_UPSTREAM_BASE = 'https://api.kimi.com/coding/v1'
export const KIMI_OAUTH_PATH = path.join(os.homedir(), '.kimi-code', 'credentials', 'kimi-code.json')
export const KIMI_LEGACY_OAUTH_PATH = path.join(os.homedir(), '.kimi-code', 'oauth', 'kimi-code')
export const MANUS_API_BASE = 'https://api.manus.ai'
export const MANUS_ENV_PATH = path.join(os.homedir(), '.config', 'manus', 'env')
export const DEEPSEEK_UPSTREAM_BASE = 'https://api.deepseek.com/v1'
export const DEEPSEEK_ENV_PATH = path.join(os.homedir(), '.config', 'deepseek', 'env')
export const CUSTOM_CLI_CONFIG_PATH = path.join(os.homedir(), '.config', 'orca-agent-bridge', 'agents.json')

export const DEEPSEEK_MODELS = [
  {
    id: 'deepseek-flash',
    object: 'model',
    created: 1797260000,
    owned_by: 'deepseek',
    description: 'DeepSeek-V4.1-Flash-1214 (1M ctx · Parallel Tool Calling · Fast Planner/Agent)'
  },
  {
    id: 'deepseek-v4-pro',
    object: 'model',
    created: 1797260000,
    owned_by: 'deepseek',
    description: 'DeepSeek V4 Pro (Deep Reasoning)'
  }
]

export const MINIMAX_MODELS = [
  { id: 'MiniMax-M4', object: 'model', created: 1796019030, owned_by: 'minimax', description: 'MiniMax M4 (400K ctx · 128K out · Thinking)' },
  { id: 'MiniMax-M3.1-Flash', object: 'model', created: 1796019030, owned_by: 'minimax', description: 'MiniMax M3.1-Flash (512K ctx · Fast Thinking)' },
  { id: 'MiniMax-M3', object: 'model', created: 1796019030, owned_by: 'minimax', description: 'MiniMax M3 (512K ctx · Thinking)' }
]

export const KIMI_MODELS = [
  { id: 'k3.1-pro', object: 'model', created: 1796019030, owned_by: 'moonshot', description: 'Kimi K3.1 Pro (Coding Plan OAuth)' },
  { id: 'k3.1-pro-highspeed', object: 'model', created: 1796019030, owned_by: 'moonshot', description: 'Kimi K3.1 Pro Highspeed (Coding Plan OAuth)' },
  { id: 'kimi-for-coding', object: 'model', created: 1796019030, owned_by: 'moonshot', description: 'Kimi K2.8 Preview / Coding (Coding Plan OAuth)' },
  { id: 'kimi-for-coding-highspeed', object: 'model', created: 1796019030, owned_by: 'moonshot', description: 'Kimi K2.7 Code Highspeed (Coding Plan OAuth)' }
]

const MANUS_RESEARCH_PREFIX =
  'Research only: answer with sourced findings and uncertainty. Do not write or modify code, do not execute code, do not perform implementation or deployment, and do not create or modify files.\n\n'

export const MANUS_MODELS = [
  {
    id: 'manus-research',
    object: 'model',
    created: 1796019030,
    owned_by: 'manus',
    description: 'Manus Cloud Deep Research (Read-Only Sourced Findings · API v2)'
  },
  {
    id: 'manus-standard',
    object: 'model',
    created: 1796019030,
    owned_by: 'manus',
    description: 'Manus Cloud Standard Agent (Remote Sandbox Task · API v2)'
  }
]

const TOKEN_CACHE_TTL_MS = 180_000
const MAX_BODY_BYTES = 16 * 1024 * 1024

export const STEPFUN_MODELS = [
  {
    id: 'step-5',
    object: 'model',
    created: 1796019030,
    owned_by: 'stepai',
    description: 'Step-5 (1M ctx · 128K out · Vision · Reasoning)'
  },
  {
    id: 'step-5-preview',
    object: 'model',
    created: 1789564127,
    owned_by: 'stepai',
    description: 'Step-5 Preview (1M ctx · 64K out · Vision · Reasoning)'
  },
  {
    id: 'step-3.7-flash',
    object: 'model',
    created: 1778485890,
    owned_by: 'stepai',
    description: 'Step-3.7 Flash (256K ctx · Vision · Fast Reasoning)'
  },
  {
    id: 'step-3.5-flash',
    object: 'model',
    created: 1769580037,
    owned_by: 'stepai',
    description: 'Step-3.5 Flash (256K ctx · Fast Reasoning)'
  },
  {
    id: 'step-router-v1',
    object: 'model',
    created: 1777277978,
    owned_by: 'stepai',
    description: 'Step Router v1 (Auto-Routing)'
  },
  {
    id: 'step-ultracode',
    object: 'model',
    created: 1796019030,
    owned_by: 'stepcode-cli',
    description: 'StepCode CLI Native /ultracode Multi-Agent Mode'
  }
]

function writeJson(res, statusCode, payload) {
  if (res.headersSent) return
  const body = JSON.stringify(payload)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  })
  res.end(body)
}

function writeOpenAiError(res, statusCode, message, type = 'bridge_error') {
  return writeJson(res, statusCode, {
    error: { message: String(message || 'Unknown error'), type }
  })
}

function readRawBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let total = 0
    const chunks = []
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > maxBytes) {
        reject(new Error('Request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

export function extractLatestUserPrompt(messages) {
  if (!Array.isArray(messages)) return ''
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || m.role !== 'user') continue
    if (typeof m.content === 'string' && m.content.trim()) return m.content.trim()
    if (Array.isArray(m.content)) {
      const text = m.content
        .map((p) => (typeof p === 'string' ? p : p?.type === 'text' ? String(p.text || '') : ''))
        .filter(Boolean)
        .join('\n')
        .trim()
      if (text) return text
    }
  }
  return ''
}

function makeCompletionPayload(id, model, content) {
  return {
    id,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content },
        finish_reason: 'stop'
      }
    ],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
  }
}

function writeSseDelta(res, id, model, delta, finishReason = null) {
  if (res.writableEnded) return
  const chunk = {
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }]
  }
  res.write(`data: ${JSON.stringify(chunk)}\n\n`)
}

/**
 * Parse final assistant text from `step -p --mode json` JSONL output.
 */
export function parseStepJsonlOutput(stdout) {
  const lines = String(stdout || '').split(/\r?\n/)
  let lastText = ''
  for (const raw of lines) {
    const line = raw.trim()
    if (!line.startsWith('{')) continue
    try {
      const ev = JSON.parse(line)
      if (ev.type === 'message_end' && ev.message?.role === 'assistant') {
        const content = ev.message.content
        if (typeof content === 'string' && content.trim()) {
          lastText = content.trim()
        } else if (Array.isArray(content)) {
          const textParts = content
            .filter((c) => c?.type === 'text' && typeof c.text === 'string')
            .map((c) => c.text)
            .join('\n')
            .trim()
          if (textParts) lastText = textParts
        }
      }
    } catch {
      // ignore non-JSON lines
    }
  }
  return lastText
}

export function loadCustomCliAgents(configPath = CUSTOM_CLI_CONFIG_PATH) {
  try {
    if (!fs.existsSync(configPath)) return []
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'))
    const rawList = Array.isArray(parsed?.agents) ? parsed.agents : []
    return rawList
      .filter((a) => a && typeof a.id === 'string' && a.id.trim() && typeof a.command === 'string' && a.command.trim())
      .map((a) => ({
        id: a.id.trim(),
        name: String(a.name || a.id).trim(),
        command: a.command.trim(),
        args: Array.isArray(a.args) ? a.args.map(String) : ['{prompt}'],
        cwd: typeof a.cwd === 'string' && a.cwd.trim() ? a.cwd.trim() : null,
        timeoutMs: Math.max(10, Math.min(900, Number(a.timeoutSec) || 180)) * 1000
      }))
  } catch {
    return []
  }
}

export function ensureCustomCliTemplate(configPath = CUSTOM_CLI_CONFIG_PATH) {
  if (fs.existsSync(configPath)) return { created: false, path: configPath }
  fs.mkdirSync(path.dirname(configPath), { recursive: true })
  const template = {
    $comment:
      'Add any CLI-only agent here to expose it at http://127.0.0.1:8093/cli/v1 for OpenCode/Orca. Use {prompt} in args where the user prompt should be injected.',
    agents: []
  }
  fs.writeFileSync(configPath, JSON.stringify(template, null, 2) + '\n', 'utf8')
  return { created: true, path: configPath }
}

function runCliProcess({ command, args, cwd, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: cwd || os.homedir(),
      env: { ...process.env, PATH: DEFAULT_PATH, NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe']
    })

    let stdout = ''
    let stderr = ''
    let done = false

    const finish = (err, result) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      if (err) reject(err)
      else resolve(result)
    }

    const onAbort = () => {
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
      finish(new Error('Client disconnected; CLI process terminated'))
    }

    if (signal) {
      if (signal.aborted) return onAbort()
      signal.addEventListener('abort', onAbort, { once: true })
    }

    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
      finish(new Error(`CLI timed out after ${Math.round(timeoutMs / 1000)}s`))
    }, timeoutMs)

    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8')
      if (stdout.length > 4 * 1024 * 1024) stdout = stdout.slice(-2 * 1024 * 1024)
    })
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8')
      if (stderr.length > 512 * 1024) stderr = stderr.slice(-256 * 1024)
    })
    child.on('error', (err) => finish(err))
    child.on('close', (code) => finish(null, { code: code ?? 1, stdout, stderr }))
  })
}

/**
 * Securely load DEEPSEEK_API_KEY from a private 0o600 env file (~/.config/deepseek/env),
 * falling back to process.env.DEEPSEEK_API_KEY if present.
 */
export function loadDeepSeekApiKey(envPath = DEEPSEEK_ENV_PATH) {
  try {
    const st = fs.lstatSync(envPath)
    if (st.isFile() && (st.mode & 0o777) === 0o600 && st.size <= 16_384) {
      if (typeof process.getuid !== 'function' || st.uid === process.getuid()) {
        const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/)
        for (const raw of lines) {
          let line = raw.trim()
          if (!line || line.startsWith('#')) continue
          if (line.startsWith('export ')) line = line.slice(7).trim()
          const eq = line.indexOf('=')
          if (eq <= 0) continue
          const name = line.slice(0, eq).trim()
          if (name !== 'DEEPSEEK_API_KEY') continue
          let val = line.slice(eq + 1).trim()
          if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) {
            val = val.slice(1, -1).trim()
          }
          if (val) return { key: val, reason: null }
        }
      } else {
        return { key: null, reason: 'owner_mismatch' }
      }
    } else if (st.isFile()) {
      return { key: null, reason: 'permissions_or_type_invalid' }
    }
  } catch {
    // Fall through to process.env fallback
  }
  const envVal = typeof process.env.DEEPSEEK_API_KEY === 'string' ? process.env.DEEPSEEK_API_KEY.trim() : ''
  if (envVal) return { key: envVal, reason: null }
  return { key: null, reason: 'missing_key' }
}

/**
 * Securely load MANUS_API_KEY from a private 0o600 env file (mirrors Conductor src/llms/manus.py).
 */
export function loadManusApiKey(envPath = MANUS_ENV_PATH) {
  try {
    const st = fs.lstatSync(envPath)
    if (!st.isFile() || (st.mode & 0o777) !== 0o600 || st.size > 16_384) {
      return { key: null, reason: 'permissions_or_type_invalid' }
    }
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      return { key: null, reason: 'owner_mismatch' }
    }
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/)
    for (const raw of lines) {
      let line = raw.trim()
      if (!line || line.startsWith('#')) continue
      if (line.startsWith('export ')) line = line.slice(7).trim()
      const eq = line.indexOf('=')
      if (eq <= 0) continue
      const name = line.slice(0, eq).trim()
      if (name !== 'MANUS_API_KEY') continue
      let val = line.slice(eq + 1).trim()
      if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) {
        val = val.slice(1, -1).trim()
      }
      return val ? { key: val, reason: null } : { key: null, reason: 'empty_key' }
    }
    return { key: null, reason: 'missing_key' }
  } catch {
    return { key: null, reason: 'missing_file' }
  }
}

function extractManusEvents(payload) {
  const containers = []
  if (payload && typeof payload === 'object') {
    if (payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)) containers.push(payload.data)
    containers.push(payload)
  }
  for (const c of containers) {
    for (const k of ['messages', 'events', 'items']) {
      if (Array.isArray(c[k])) return c[k].filter((x) => x && typeof x === 'object')
    }
  }
  if (Array.isArray(payload?.data)) return payload.data.filter((x) => x && typeof x === 'object')
  return []
}

function extractManusStatus(events) {
  for (const ev of events) {
    if (ev.type === 'status_update') {
      const val = ev.status_update?.agent_status ?? ev.agent_status
      if (typeof val === 'string') return val.toLowerCase()
    }
  }
  return ''
}

function extractManusAssistantText(events) {
  const parts = []
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]
    const kind = String(ev.type || ev.role || '').toLowerCase()
    if (!['assistant_message', 'agent_message', 'assistant', 'message'].includes(kind)) continue
    const body = ev.assistant_message || ev.agent_message || ev
    const text =
      typeof body === 'string'
        ? body
        : ['text', 'content', 'message', 'result'].map((k) => body?.[k]).find((v) => typeof v === 'string' && v.trim()) || ''
    if (text && parts[parts.length - 1] !== text) parts.push(text)
  }
  return parts.join('\n').trim()
}

export function readMinimaxOAuthToken(authPath = MINIMAX_AUTH_PATH) {
  try {
    if (!fs.existsSync(authPath)) return { token: null, expiresAtMs: 0, reason: 'missing_file' }
    const raw = JSON.parse(fs.readFileSync(authPath, 'utf8'))
    const recs = raw?.records && typeof raw.records === 'object' ? Object.values(raw.records) : []
    for (const rec of recs) {
      if (rec && typeof rec.accessToken === 'string' && rec.accessToken.trim()) {
        return {
          token: rec.accessToken.trim(),
          expiresAtMs: Number(rec.expiresAtMs || 0),
          reason: null
        }
      }
    }
    return { token: null, expiresAtMs: 0, reason: 'no_token_record' }
  } catch (err) {
    return { token: null, expiresAtMs: 0, reason: String(err?.message || 'parse_error') }
  }
}

export function readKimiOAuthToken(oauthPath = KIMI_OAUTH_PATH) {
  const candidates = oauthPath === KIMI_OAUTH_PATH ? [KIMI_OAUTH_PATH, KIMI_LEGACY_OAUTH_PATH] : [oauthPath]
  let lastReason = 'missing_file'
  for (const p of candidates) {
    try {
      if (!fs.existsSync(p)) continue
      const rawText = fs.readFileSync(p, 'utf8').trim()
      if (!rawText) {
        lastReason = 'empty_oauth_file'
        continue
      }
      const parsed = JSON.parse(rawText)
      const tok = String(parsed?.access_token || parsed?.accessToken || parsed?.token || '').trim()
      const rawExp = Number(parsed?.expires_at || parsed?.expiresAt || 0)
      const expiresAtMs = rawExp > 0 ? (rawExp > 1e12 ? rawExp : rawExp * 1000) : 0
      if (tok) return { token: tok, expiresAtMs, reason: null }
      lastReason = 'missing_access_token'
    } catch (err) {
      lastReason = String(err?.message || 'parse_error')
    }
  }
  return { token: null, expiresAtMs: 0, reason: lastReason }
}

export async function startAgentBridge({
  host = DEFAULT_BRIDGE_HOST,
  port = DEFAULT_BRIDGE_PORT,
  upstreamBase = STEPFUN_UPSTREAM_BASE,
  minimaxUpstreamBase = MINIMAX_UPSTREAM_BASE,
  minimaxAuthPath = MINIMAX_AUTH_PATH,
  minimaxRefreshFn = null,
  kimiUpstreamBase = KIMI_UPSTREAM_BASE,
  kimiOAuthPath = KIMI_OAUTH_PATH,
  kimiRefreshFn = null,
  manusApiBase = MANUS_API_BASE,
  manusEnvPath = MANUS_ENV_PATH,
  manusPollIntervalMs = 2500,
  deepseekUpstreamBase = DEEPSEEK_UPSTREAM_BASE,
  deepseekEnvPath = DEEPSEEK_ENV_PATH,
  customConfigPath = CUSTOM_CLI_CONFIG_PATH,
  getCwd = null
} = {}) {
  const startedAt = Date.now()
  let cachedToken = null
  let tokenExpiresAt = 0
  let inflightTokenPromise = null
  let inflightMinimaxRefresh = null
  let inflightKimiRefresh = null
  let requestCount = 0
  let lastError = null
  let lastAuthCheck = null
  let lastManusCheck = null

  async function fetchStepToken({ forceRefresh = false } = {}) {
    const now = Date.now()
    if (!forceRefresh && cachedToken && now < tokenExpiresAt) {
      return cachedToken
    }
    if (inflightTokenPromise) return inflightTokenPromise
    inflightTokenPromise = (async () => {
      try {
        const { stdout } = await execFileAsync(
          'step',
          ['auth', 'print-bearer-token', '--provider', 'step', '--min-expiry', '5m'],
          {
            env: { ...process.env, PATH: DEFAULT_PATH },
            timeout: 15_000,
            maxBuffer: 256 * 1024
          }
        )
        const tok = String(stdout || '').trim()
        if (!tok) throw new Error('Empty OAuth token returned by step CLI')
        cachedToken = tok
        tokenExpiresAt = Date.now() + TOKEN_CACHE_TTL_MS
        return tok
      } finally {
        inflightTokenPromise = null
      }
    })()
    return inflightTokenPromise
  }

  async function checkStepAuthStatus() {
    try {
      const { stdout } = await execFileAsync(
        'step',
        ['auth', 'check', '--provider', 'step', '--json'],
        {
          env: { ...process.env, PATH: DEFAULT_PATH },
          timeout: 12_000,
          maxBuffer: 256 * 1024
        }
      )
      const parsed = JSON.parse(String(stdout || '{}').trim() || '{}')
      lastAuthCheck = {
        checkedAt: Date.now(),
        ready: parsed.status === 'ready',
        status: parsed.status || 'unknown',
        authType: parsed.authType || 'unknown'
      }
    } catch (err) {
      lastAuthCheck = {
        checkedAt: Date.now(),
        ready: false,
        status: 'unavailable',
        error: String(err?.message || err).slice(0, 140)
      }
    }
    return lastAuthCheck
  }

  async function checkManusStatus() {
    const { key, reason } = loadManusApiKey(manusEnvPath)
    if (!key) {
      lastManusCheck = {
        checkedAt: Date.now(),
        configured: false,
        ready: false,
        status: reason || 'missing_key',
        credits: null
      }
      return lastManusCheck
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10_000)
    try {
      const res = await fetch(`${manusApiBase}/v2/usage.availableCredits`, {
        method: 'GET',
        headers: { 'x-manus-api-key': key },
        signal: controller.signal
      })
      const data = await res.json().catch(() => ({}))
      if (res.status === 401 || res.status === 403 || data?.ok === false) {
        lastManusCheck = {
          checkedAt: Date.now(),
          configured: true,
          ready: false,
          status: 'unauthenticated',
          credits: null,
          error: data?.error?.message || `HTTP ${res.status}`
        }
      } else if (res.ok) {
        const credits = typeof data?.data?.total_credits === 'number' ? data.data.total_credits : null
        lastManusCheck = {
          checkedAt: Date.now(),
          configured: true,
          ready: true,
          status: 'ready',
          credits
        }
      } else {
        lastManusCheck = {
          checkedAt: Date.now(),
          configured: true,
          ready: false,
          status: `http_${res.status}`,
          credits: null
        }
      }
    } catch (err) {
      lastManusCheck = {
        checkedAt: Date.now(),
        configured: true,
        ready: false,
        status: 'network_error',
        credits: null,
        error: String(err?.message || err).slice(0, 120)
      }
    } finally {
      clearTimeout(timer)
    }
    return lastManusCheck
  }

  async function handleManusChat(req, res, parsed) {
    const rawModel = String(parsed?.model || 'manus-research')
    const model = rawModel.includes('/') ? rawModel.split('/').pop() : rawModel
    const stream = Boolean(parsed?.stream)
    const prompt = extractLatestUserPrompt(parsed?.messages)
    if (!prompt) {
      return writeOpenAiError(res, 400, 'No user message provided', 'invalid_request_error')
    }

    const { key, reason } = loadManusApiKey(manusEnvPath)
    if (!key) {
      return writeOpenAiError(
        res,
        401,
        `未检测到有效的 Manus API Key（${reason}）。请将 MANUS_API_KEY=... 写入 ${manusEnvPath} 并设置 chmod 600 后重试。`,
        'authentication_error'
      )
    }

    const controller = new AbortController()
    let remoteTaskId = null
    const stopRemoteTask = () => {
      if (!remoteTaskId) return
      const tid = remoteTaskId
      remoteTaskId = null
      fetch(`${manusApiBase}/v2/task.stop`, {
        method: 'POST',
        headers: { 'x-manus-api-key': key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ task_id: tid })
      }).catch(() => {})
    }
    req.on('close', () => {
      if (!res.writableEnded) {
        controller.abort()
        stopRemoteTask()
      }
    })

    const manusReq = async (method, subPath, payload = null) => {
      const r = await fetch(`${manusApiBase}${subPath}`, {
        method,
        headers: {
          'x-manus-api-key': key,
          ...(payload ? { 'Content-Type': 'application/json' } : {})
        },
        body: payload ? JSON.stringify(payload) : undefined,
        signal: controller.signal
      })
      const body = await r.json().catch(() => ({}))
      return { status: r.status, ok: r.ok && body?.ok !== false, body }
    }

    const contentPrompt = model === 'manus-standard' ? prompt : `${MANUS_RESEARCH_PREFIX}${prompt}`
    const completionId = `chatcmpl-manus-${crypto.randomBytes(6).toString('hex')}`

    let created
    try {
      created = await manusReq('POST', '/v2/task.create', {
        message: { content: contentPrompt },
        agent_profile: 'standard',
        locale: 'zh-CN',
        interactive_mode: false,
        hide_in_task_list: true,
        share_visibility: 'private'
      })
    } catch (err) {
      if (controller.signal.aborted) return
      return writeOpenAiError(res, 502, `连接 Manus API 失败：${err?.message || err}`, 'upstream_error')
    }

    if (created.status === 401 || created.status === 403) {
      const msg =
        created.body?.error?.message ||
        `HTTP ${created.status}`
      return writeOpenAiError(
        res,
        401,
        `Manus API Key 无效或已删除（${msg}）。请在 Manus 控制台生成新 Key 并更新 ${manusEnvPath}（chmod 600）后重试。`,
        'authentication_error'
      )
    }

    const taskId = String(created.body?.task_id || '').trim()
    const taskUrl = String(created.body?.task_url || '').trim()
    if (!created.ok || !taskId) {
      return writeOpenAiError(
        res,
        502,
        `Manus task.create 失败 (HTTP ${created.status})：${created.body?.error?.message || '未返回 task_id'}`,
        'upstream_error'
      )
    }
    remoteTaskId = taskId

    if (stream) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      })
      writeSseDelta(res, completionId, rawModel, { role: 'assistant', content: '' }, null)
    }

    const keepalive = stream
      ? setInterval(() => {
          if (!res.writableEnded) res.write(': manus polling\n\n')
        }, 8000)
      : null

    const deadline = Date.now() + 900_000 // 15 min max for deep research
    try {
      while (!controller.signal.aborted && Date.now() < deadline) {
        const msgRes = await manusReq(
          'GET',
          `/v2/task.listMessages?task_id=${encodeURIComponent(taskId)}&order=desc&limit=100`
        )
        const events = extractManusEvents(msgRes.body)
        const status = extractManusStatus(events)

        if (status === 'error') {
          throw new Error('Manus 远端任务执行失败')
        }
        if (status === 'waiting') {
          throw new Error('Manus 任务正在等待人工输入（请通过任务链接查看）')
        }
        if (status === 'stopped') {
          const detRes = await manusReq('GET', `/v2/task.detail?task_id=${encodeURIComponent(taskId)}`)
          const detail = detRes.body?.task || detRes.body?.data || detRes.body || {}
          if (detail.status === 'error') throw new Error('Manus 远端任务执行失败')
          if (detail.status === 'stopped' && detail.has_running_background_jobs === false) {
            const answer = extractManusAssistantText(events) || String(detail.result || '').trim() || '(Manus 已完成但未返回文本正文)'
            const fullOut = taskUrl ? `${answer}\n\n---\n_Manus Task: ${taskUrl}_` : answer
            remoteTaskId = null
            if (keepalive) clearInterval(keepalive)
            if (stream) {
              writeSseDelta(res, completionId, rawModel, { content: fullOut }, null)
              writeSseDelta(res, completionId, rawModel, {}, 'stop')
              res.write('data: [DONE]\n\n')
              res.end()
            } else {
              writeJson(res, 200, makeCompletionPayload(completionId, rawModel, fullOut))
            }
            return
          }
        }
        await new Promise((r) => setTimeout(r, manusPollIntervalMs))
      }
      throw new Error('Manus 深度调研任务超时')
    } catch (err) {
      if (keepalive) clearInterval(keepalive)
      stopRemoteTask()
      if (controller.signal.aborted || res.writableEnded) return
      lastError = `Manus bridge error: ${err?.message || err}`
      if (stream) {
        writeSseDelta(res, completionId, rawModel, { content: `⚠️ Manus 调用失败：${err?.message || err}` }, null)
        writeSseDelta(res, completionId, rawModel, {}, 'stop')
        res.write('data: [DONE]\n\n')
        res.end()
      } else {
        writeOpenAiError(res, 502, err?.message || err, 'manus_bridge_error')
      }
    }
  }

  async function proxyStepfun(req, res, subPath, bodyBuf) {
    const controller = new AbortController()
    req.on('close', () => {
      if (!res.writableEnded) controller.abort()
    })

    const upstreamUrl = `${upstreamBase}${subPath}`
    const doFetch = async (token) => {
      const headers = {
        Authorization: `Bearer ${token}`,
        'User-Agent': 'stepcode/1.0'
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        headers['Content-Type'] = req.headers['content-type'] || 'application/json'
      }
      return fetch(upstreamUrl, {
        method: req.method,
        headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : bodyBuf,
        signal: controller.signal
      })
    }

    let token
    try {
      token = await fetchStepToken()
    } catch (err) {
      lastError = `StepFun auth failed: ${err?.message || err}`
      return writeOpenAiError(
        res,
        401,
        'StepFun OAuth 凭证不可用，请在终端执行 `step login` 登录后重试。',
        'authentication_error'
      )
    }

    let upstreamRes
    try {
      upstreamRes = await doFetch(token)
      if (upstreamRes.status === 401) {
        // Retry once with freshly refreshed token
        try {
          await upstreamRes.body?.cancel?.()
        } catch {
          // ignore
        }
        token = await fetchStepToken({ forceRefresh: true })
        upstreamRes = await doFetch(token)
      }
    } catch (err) {
      if (controller.signal.aborted) return
      lastError = `StepFun upstream error: ${err?.message || err}`
      return writeOpenAiError(res, 502, `阶跃星辰上游连接失败：${err?.message || err}`, 'upstream_error')
    }

    const outHeaders = {}
    const ct = upstreamRes.headers.get('content-type')
    if (ct) outHeaders['Content-Type'] = ct
    if (ct && ct.includes('text/event-stream')) {
      outHeaders['Cache-Control'] = 'no-cache'
      outHeaders['Connection'] = 'keep-alive'
    }
    res.writeHead(upstreamRes.status, outHeaders)

    if (!upstreamRes.body) {
      return res.end()
    }

    const reader = upstreamRes.body.getReader()
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        if (res.writableEnded) break
        res.write(Buffer.from(value))
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        lastError = `StepFun stream error: ${err?.message || err}`
      }
    } finally {
      if (!res.writableEnded) res.end()
    }
  }

  async function refreshMinimaxOAuth() {
    if (inflightMinimaxRefresh) return inflightMinimaxRefresh
    inflightMinimaxRefresh = (async () => {
      try {
        if (typeof minimaxRefreshFn === 'function') {
          await minimaxRefreshFn()
        } else {
          await execFileAsync(
            'mcode',
            ['exec', '--mode', 'lightweight', '--model', 'minimax/MiniMax-M3.1-Flash', 'ok'],
            {
              env: { ...process.env, PATH: DEFAULT_PATH },
              timeout: 35_000,
              maxBuffer: 512 * 1024
            }
          )
        }
      } finally {
        inflightMinimaxRefresh = null
      }
    })()
    return inflightMinimaxRefresh
  }

  async function getMinimaxToken({ forceRefresh = false } = {}) {
    let info = readMinimaxOAuthToken(minimaxAuthPath)
    const needsRefresh =
      forceRefresh ||
      !info.token ||
      (info.expiresAtMs > 0 && info.expiresAtMs - Date.now() < 60_000)
    if (needsRefresh) {
      await refreshMinimaxOAuth()
      info = readMinimaxOAuthToken(minimaxAuthPath)
    }
    if (!info.token) {
      throw new Error(`未检测到 MiniMax OAuth 令牌（${info.reason || 'unauthenticated'}），请在终端运行 mcode login`)
    }
    return info.token
  }

  function getMinimaxAuthSummary() {
    const info = readMinimaxOAuthToken(minimaxAuthPath)
    const expired = info.expiresAtMs > 0 && info.expiresAtMs <= Date.now()
    return {
      configured: Boolean(info.token),
      ready: Boolean(info.token) && !expired,
      status: !info.token ? info.reason || 'missing' : expired ? 'expired_auto_refresh' : 'ready',
      expiresAtMs: info.expiresAtMs || null
    }
  }

  function getKimiAuthSummary() {
    const info = readKimiOAuthToken(kimiOAuthPath)
    const expired = info.expiresAtMs > 0 && info.expiresAtMs <= Date.now()
    return {
      configured: Boolean(info.token),
      ready: Boolean(info.token),
      status: !info.token ? 'needs_login' : expired ? 'expired_auto_refresh' : 'ready',
      expiresAtMs: info.expiresAtMs || null,
      reason: info.reason || null
    }
  }

  function getDeepSeekAuthSummary() {
    const { key, reason } = loadDeepSeekApiKey(deepseekEnvPath)
    return {
      configured: Boolean(key),
      ready: Boolean(key),
      status: key ? 'ready' : reason || 'missing_key',
      reason: reason || null
    }
  }

  async function proxyDeepSeek(req, res, subPath, bodyBuf) {
    const { key, reason } = loadDeepSeekApiKey(deepseekEnvPath)
    if (!key) {
      lastError = `DeepSeek auth error: ${reason || 'missing_key'}`
      return writeOpenAiError(
        res,
        401,
        `未检测到有效的 DeepSeek API Key（${reason || 'missing_key'}）。请将 DEEPSEEK_API_KEY=... 写入 ${deepseekEnvPath} 并设置 chmod 600。`,
        'authentication_error'
      )
    }

    const controller = new AbortController()
    req.on('close', () => {
      if (!res.writableEnded) controller.abort()
    })

    const headers = {
      Authorization: `Bearer ${key}`,
      Accept: req.headers.accept || 'application/json'
    }
    if (req.headers['content-type']) headers['Content-Type'] = req.headers['content-type']
    else if (bodyBuf.length > 0) headers['Content-Type'] = 'application/json'

    let upstreamRes
    try {
      upstreamRes = await fetch(`${deepseekUpstreamBase}${subPath}`, {
        method: req.method,
        headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : bodyBuf,
        signal: controller.signal
      })
    } catch (err) {
      if (controller.signal.aborted) return
      lastError = `DeepSeek upstream error: ${err?.message || err}`
      return writeOpenAiError(res, 502, `连接 DeepSeek API 失败：${err?.message || err}`, 'upstream_error')
    }

    const outHeaders = {}
    const ct = upstreamRes.headers.get('content-type')
    if (ct) outHeaders['Content-Type'] = ct
    if (ct && ct.includes('text/event-stream')) {
      outHeaders['Cache-Control'] = 'no-cache'
      outHeaders.Connection = 'keep-alive'
    }
    res.writeHead(upstreamRes.status, outHeaders)

    if (!upstreamRes.body) {
      res.end()
      return
    }
    const reader = upstreamRes.body.getReader()
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        if (res.writableEnded) break
        res.write(Buffer.from(value))
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        lastError = `DeepSeek stream error: ${err?.message || err}`
      }
    } finally {
      if (!res.writableEnded) res.end()
    }
  }

  async function proxyMinimax(req, res, subPath, bodyBuf) {
    let token
    try {
      token = await getMinimaxToken({ forceRefresh: false })
    } catch (err) {
      lastError = `MiniMax auth error: ${err?.message || err}`
      return writeOpenAiError(res, 401, err?.message || 'MiniMax 未登录', 'authentication_error')
    }

    const controller = new AbortController()
    req.on('close', () => {
      if (!res.writableEnded) controller.abort()
    })

    const doFetch = async (tok) => {
      const headers = {
        Authorization: `Bearer ${tok}`,
        'anthropic-version': String(req.headers['anthropic-version'] || '2023-06-01')
      }
      if (req.headers['anthropic-beta']) headers['anthropic-beta'] = String(req.headers['anthropic-beta'])
      if (req.headers['content-type']) headers['Content-Type'] = String(req.headers['content-type'])
      else if (bodyBuf.length > 0) headers['Content-Type'] = 'application/json'
      return fetch(`${minimaxUpstreamBase}${subPath}`, {
        method: req.method,
        headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : bodyBuf,
        signal: controller.signal
      })
    }

    let upstreamRes
    try {
      upstreamRes = await doFetch(token)
      if (upstreamRes.status === 401) {
        try {
          await upstreamRes.body?.cancel?.()
        } catch {
          // ignore
        }
        token = await getMinimaxToken({ forceRefresh: true })
        upstreamRes = await doFetch(token)
      }
    } catch (err) {
      if (controller.signal.aborted) return
      lastError = `MiniMax upstream error: ${err?.message || err}`
      return writeOpenAiError(res, 502, `MiniMax 上游连接失败：${err?.message || err}`, 'upstream_error')
    }

    const outHeaders = {}
    const ct = upstreamRes.headers.get('content-type')
    if (ct) outHeaders['Content-Type'] = ct
    if (ct && ct.includes('text/event-stream')) {
      outHeaders['Cache-Control'] = 'no-cache'
      outHeaders['Connection'] = 'keep-alive'
    }
    res.writeHead(upstreamRes.status, outHeaders)
    if (!upstreamRes.body) return res.end()
    const reader = upstreamRes.body.getReader()
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done || res.writableEnded) break
        res.write(Buffer.from(value))
      }
    } catch (err) {
      if (!controller.signal.aborted) lastError = `MiniMax stream error: ${err?.message || err}`
    } finally {
      if (!res.writableEnded) res.end()
    }
  }

  async function refreshKimiOAuth() {
    if (inflightKimiRefresh) return inflightKimiRefresh
    inflightKimiRefresh = (async () => {
      try {
        if (typeof kimiRefreshFn === 'function') {
          await kimiRefreshFn()
        } else {
          // Invoking `kimi -p ok` triggers Kimi CLI's native refresh_token exchange and updates ~/.kimi-code/credentials/kimi-code.json
          await execFileAsync(
            'kimi',
            ['-p', 'ok'],
            {
              env: { ...process.env, PATH: DEFAULT_PATH },
              timeout: 20_000,
              maxBuffer: 256 * 1024
            }
          ).catch(() => {})
        }
      } finally {
        inflightKimiRefresh = null
      }
    })()
    return inflightKimiRefresh
  }

  async function getKimiToken({ forceRefresh = false } = {}) {
    let info = readKimiOAuthToken(kimiOAuthPath)
    const needsRefresh =
      forceRefresh ||
      (info.token && info.expiresAtMs > 0 && info.expiresAtMs - Date.now() < 60_000)
    if (needsRefresh) {
      await refreshKimiOAuth()
      info = readKimiOAuthToken(kimiOAuthPath)
    }
    return info
  }

  async function proxyKimi(req, res, subPath, bodyBuf) {
    const info = await getKimiToken({ forceRefresh: false })
    if (!info.token) {
      return writeOpenAiError(
        res,
        401,
        `Kimi Code OAuth 凭证为空或未登录（${info.reason || 'needs_login'}）。请先在终端执行 kimi login 后重试。`,
        'authentication_error'
      )
    }

    const controller = new AbortController()
    req.on('close', () => {
      if (!res.writableEnded) controller.abort()
    })

    const doFetch = async (tok) => {
      const headers = {
        Authorization: `Bearer ${tok}`,
        'User-Agent': 'KimiCLI/2.10.0'
      }
      if (req.headers['content-type']) headers['Content-Type'] = String(req.headers['content-type'])
      else if (bodyBuf.length > 0) headers['Content-Type'] = 'application/json'
      return fetch(`${kimiUpstreamBase}${subPath}`, {
        method: req.method,
        headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : bodyBuf,
        signal: controller.signal
      })
    }

    let upstreamRes
    try {
      upstreamRes = await doFetch(info.token)
      if (upstreamRes.status === 401) {
        const refreshed = await getKimiToken({ forceRefresh: true })
        if (refreshed.token) {
          upstreamRes = await doFetch(refreshed.token)
        }
      }
    } catch (err) {
      if (controller.signal.aborted) return
      lastError = `Kimi upstream error: ${err?.message || err}`
      return writeOpenAiError(res, 502, `Kimi 上游连接失败：${err?.message || err}`, 'upstream_error')
    }

    const outHeaders = {}
    const ct = upstreamRes.headers.get('content-type')
    if (ct) outHeaders['Content-Type'] = ct
    if (ct && ct.includes('text/event-stream')) {
      outHeaders['Cache-Control'] = 'no-cache'
      outHeaders['Connection'] = 'keep-alive'
    }
    res.writeHead(upstreamRes.status, outHeaders)
    if (!upstreamRes.body) return res.end()
    const reader = upstreamRes.body.getReader()
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done || res.writableEnded) break
        res.write(Buffer.from(value))
      }
    } catch (err) {
      if (!controller.signal.aborted) lastError = `Kimi stream error: ${err?.message || err}`
    } finally {
      if (!res.writableEnded) res.end()
    }
  }

  async function handleCliChat(req, res, { model, command, args, cwd, timeoutMs, parseOutput, stream }) {
    const controller = new AbortController()
    req.on('close', () => {
      if (!res.writableEnded) controller.abort()
    })

    const completionId = `chatcmpl-bridge-${crypto.randomBytes(6).toString('hex')}`
    if (stream) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      })
      writeSseDelta(res, completionId, model, { role: 'assistant', content: '' }, null)
    }

    let keepalive = null
    if (stream) {
      keepalive = setInterval(() => {
        if (!res.writableEnded) res.write(': keepalive\n\n')
      }, 8000)
    }

    try {
      const result = await runCliProcess({
        command,
        args,
        cwd: cwd || (typeof getCwd === 'function' ? getCwd() : null) || os.homedir(),
        timeoutMs,
        signal: controller.signal
      })

      if (keepalive) clearInterval(keepalive)
      if (controller.signal.aborted || res.writableEnded) return

      const text = parseOutput
        ? parseOutput(result.stdout, result.stderr, result.code)
        : (result.stdout.trim() || result.stderr.trim() || `(exit code ${result.code})`)

      if (stream) {
        writeSseDelta(res, completionId, model, { content: text }, null)
        writeSseDelta(res, completionId, model, {}, 'stop')
        res.write('data: [DONE]\n\n')
        res.end()
      } else {
        writeJson(res, 200, makeCompletionPayload(completionId, model, text))
      }
    } catch (err) {
      if (keepalive) clearInterval(keepalive)
      if (controller.signal.aborted || res.writableEnded) return
      lastError = `CLI bridge error (${model}): ${err?.message || err}`
      if (stream) {
        writeSseDelta(res, completionId, model, { content: `⚠️ 调用失败：${err?.message || err}` }, null)
        writeSseDelta(res, completionId, model, {}, 'stop')
        res.write('data: [DONE]\n\n')
        res.end()
      } else {
        writeOpenAiError(res, 502, err?.message || err, 'cli_bridge_error')
      }
    }
  }

  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || '/').split('?')[0]

    // Health endpoint (zero secrets!)
    if (req.method === 'GET' && (urlPath === '/health' || urlPath === '/v1/health')) {
      const customAgents = loadCustomCliAgents(customConfigPath)
      return writeJson(res, 200, {
        ok: true,
        service: 'orca-agent-bridge',
        host,
        port,
        startedAt,
        requestCount,
        lastError,
        stepfun: {
          baseURL: `http://${host}:${port}/stepfun/v1`,
          modelsCount: STEPFUN_MODELS.length,
          auth: lastAuthCheck
        },
        minimax: {
          baseURL: `http://${host}:${port}/minimax/v1`,
          modelsCount: MINIMAX_MODELS.length,
          auth: getMinimaxAuthSummary()
        },
        kimi: {
          baseURL: `http://${host}:${port}/kimi/v1`,
          modelsCount: KIMI_MODELS.length,
          auth: getKimiAuthSummary()
        },
        manus: {
          baseURL: `http://${host}:${port}/manus/v1`,
          modelsCount: MANUS_MODELS.length,
          envPath: manusEnvPath,
          auth: lastManusCheck
        },
        deepseek: {
          baseURL: `http://${host}:${port}/deepseek/v1`,
          modelsCount: DEEPSEEK_MODELS.length,
          envPath: deepseekEnvPath,
          auth: getDeepSeekAuthSummary()
        },
        customCli: {
          baseURL: `http://${host}:${port}/cli/v1`,
          configPath: customConfigPath,
          agents: customAgents.map((a) => ({ id: a.id, name: a.name }))
        }
      })
    }

    // --- StepFun routes (/stepfun/v1/...) ---
    if (urlPath === '/stepfun/v1/models' && req.method === 'GET') {
      requestCount += 1
      return writeJson(res, 200, { object: 'list', data: STEPFUN_MODELS })
    }

    if (urlPath.startsWith('/stepfun/v1/')) {
      requestCount += 1
      const subPath = urlPath.slice('/stepfun/v1'.length)
      let bodyBuf = Buffer.alloc(0)
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        try {
          bodyBuf = await readRawBody(req)
        } catch (err) {
          return writeOpenAiError(res, 400, err?.message || 'Invalid body', 'invalid_request_error')
        }
      }

      // Special route: step-ultracode uses native `step -p --mode json` CLI
      if (subPath === '/chat/completions' && req.method === 'POST') {
        let parsed = null
        try {
          parsed = JSON.parse(bodyBuf.toString('utf8'))
        } catch {
          return writeOpenAiError(res, 400, 'Malformed JSON body', 'invalid_request_error')
        }
        if (parsed?.model === 'step-ultracode') {
          const prompt = extractLatestUserPrompt(parsed.messages)
          if (!prompt) {
            return writeOpenAiError(res, 400, 'No user message provided', 'invalid_request_error')
          }
          const finalPrompt = /^\s*(ultracode|ultraloop)\s*:/i.test(prompt) ? prompt : `ultracode: ${prompt}`
          return handleCliChat(req, res, {
            model: 'step-ultracode',
            command: 'step',
            args: ['-p', '--mode', 'json', '--model', 'step/step-5-preview', finalPrompt],
            timeoutMs: 300_000,
            stream: Boolean(parsed.stream),
            parseOutput: (stdout, stderr, code) => {
              const extracted = parseStepJsonlOutput(stdout)
              if (extracted) return extracted
              if (code !== 0 && stderr.trim()) return `StepCode Ultracode 执行出错 (exit ${code})：\n${stderr.trim()}`
              return stdout.trim() || '(StepCode Ultracode 无输出)'
            }
          })
        }
      }

      return proxyStepfun(req, res, subPath, bodyBuf)
    }

    // --- MiniMax Coding Plan OAuth Anthropic proxy (/minimax/v1/...) ---
    if (urlPath === '/minimax/v1/models' && req.method === 'GET') {
      requestCount += 1
      return writeJson(res, 200, { object: 'list', data: MINIMAX_MODELS })
    }

    if (urlPath.startsWith('/minimax/v1/')) {
      requestCount += 1
      const subPath = urlPath.slice('/minimax/v1'.length)
      let bodyBuf = Buffer.alloc(0)
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        try {
          bodyBuf = await readRawBody(req)
        } catch (err) {
          return writeOpenAiError(res, 400, err?.message || 'Invalid body', 'invalid_request_error')
        }
      }
      return proxyMinimax(req, res, subPath, bodyBuf)
    }

    // --- Kimi Coding Plan OAuth OpenAI proxy (/kimi/v1/...) ---
    if (urlPath === '/kimi/v1/models' && req.method === 'GET') {
      requestCount += 1
      return writeJson(res, 200, { object: 'list', data: KIMI_MODELS })
    }

    if (urlPath.startsWith('/kimi/v1/')) {
      requestCount += 1
      const subPath = urlPath.slice('/kimi/v1'.length)
      let bodyBuf = Buffer.alloc(0)
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        try {
          bodyBuf = await readRawBody(req)
        } catch (err) {
          return writeOpenAiError(res, 400, err?.message || 'Invalid body', 'invalid_request_error')
        }
      }
      return proxyKimi(req, res, subPath, bodyBuf)
    }

    // --- DeepSeek API routes (/deepseek/v1/...) — DeepSeek-V4.1-Flash-1214 & V4 Pro ---
    if (urlPath === '/deepseek/v1/models' && req.method === 'GET') {
      requestCount += 1
      return writeJson(res, 200, { object: 'list', data: DEEPSEEK_MODELS })
    }

    if (urlPath.startsWith('/deepseek/v1/')) {
      requestCount += 1
      const subPath = urlPath.slice('/deepseek/v1'.length)
      let bodyBuf = Buffer.alloc(0)
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        try {
          bodyBuf = await readRawBody(req)
        } catch (err) {
          return writeOpenAiError(res, 400, err?.message || 'Invalid body', 'invalid_request_error')
        }
      }
      return proxyDeepSeek(req, res, subPath, bodyBuf)
    }

    // --- Manus Cloud API v2 routes (/manus/v1/...) ---
    if (urlPath === '/manus/v1/models' && req.method === 'GET') {
      requestCount += 1
      return writeJson(res, 200, { object: 'list', data: MANUS_MODELS })
    }

    if (urlPath === '/manus/v1/chat/completions' && req.method === 'POST') {
      requestCount += 1
      let parsed = null
      try {
        const raw = await readRawBody(req)
        parsed = JSON.parse(raw.toString('utf8'))
      } catch (err) {
        return writeOpenAiError(res, 400, err?.message || 'Malformed JSON', 'invalid_request_error')
      }
      return handleManusChat(req, res, parsed)
    }

    // --- Generic Custom CLI Bridge routes (/cli/v1/...) ---
    if (urlPath === '/cli/v1/models' && req.method === 'GET') {
      requestCount += 1
      const customAgents = loadCustomCliAgents(customConfigPath)
      return writeJson(res, 200, {
        object: 'list',
        data: customAgents.map((a) => ({
          id: a.id,
          object: 'model',
          created: Math.floor(startedAt / 1000),
          owned_by: 'custom-cli',
          description: a.name
        }))
      })
    }

    if (urlPath === '/cli/v1/chat/completions' && req.method === 'POST') {
      requestCount += 1
      let parsed = null
      try {
        const raw = await readRawBody(req)
        parsed = JSON.parse(raw.toString('utf8'))
      } catch (err) {
        return writeOpenAiError(res, 400, err?.message || 'Malformed JSON', 'invalid_request_error')
      }
      const modelId = String(parsed?.model || '').trim()
      const customAgents = loadCustomCliAgents(customConfigPath)
      const spec = customAgents.find((a) => a.id === modelId)
      if (!spec) {
        return writeOpenAiError(
          res,
          404,
          `未在 ${customConfigPath} 中找到自定义 CLI 模型 "${modelId}"`,
          'model_not_found'
        )
      }
      const prompt = extractLatestUserPrompt(parsed.messages)
      if (!prompt) {
        return writeOpenAiError(res, 400, 'No user message provided', 'invalid_request_error')
      }
      const resolvedArgs = spec.args.map((arg) => arg.replaceAll('{prompt}', prompt))
      return handleCliChat(req, res, {
        model: spec.id,
        command: spec.command,
        args: resolvedArgs,
        cwd: spec.cwd,
        timeoutMs: spec.timeoutMs,
        stream: Boolean(parsed.stream)
      })
    }

    return writeOpenAiError(res, 404, `Not found: ${urlPath}`, 'not_found')
  })

  await new Promise((resolve, reject) => {
    const onErr = (err) => reject(err)
    server.once('error', onErr)
    server.listen(port, host, () => {
      server.removeListener('error', onErr)
      resolve()
    })
  })

  // Kick off non-blocking initial auth checks
  checkStepAuthStatus().catch(() => {})
  checkManusStatus().catch(() => {})

  return {
    host,
    port,
    server,
    checkStepAuthStatus,
    checkManusStatus,
    getStatus: async ({ refreshAuth = false } = {}) => {
      if (refreshAuth || !lastAuthCheck) {
        await checkStepAuthStatus()
      }
      if (refreshAuth || !lastManusCheck) {
        await checkManusStatus()
      }
      const customAgents = loadCustomCliAgents(customConfigPath)
      return {
        ok: true,
        running: Boolean(server.listening),
        host,
        port,
        startedAt,
        requestCount,
        lastError,
        stepfun: {
          baseURL: `http://${host}:${port}/stepfun/v1`,
          models: STEPFUN_MODELS.map((m) => ({ id: m.id, description: m.description })),
          auth: lastAuthCheck
        },
        minimax: {
          baseURL: `http://${host}:${port}/minimax/v1`,
          models: MINIMAX_MODELS.map((m) => ({ id: m.id, description: m.description })),
          auth: getMinimaxAuthSummary()
        },
        kimi: {
          baseURL: `http://${host}:${port}/kimi/v1`,
          models: KIMI_MODELS.map((m) => ({ id: m.id, description: m.description })),
          auth: getKimiAuthSummary()
        },
        manus: {
          baseURL: `http://${host}:${port}/manus/v1`,
          envPath: manusEnvPath,
          models: MANUS_MODELS.map((m) => ({ id: m.id, description: m.description })),
          auth: lastManusCheck
        },
        deepseek: {
          baseURL: `http://${host}:${port}/deepseek/v1`,
          envPath: deepseekEnvPath,
          models: DEEPSEEK_MODELS.map((m) => ({ id: m.id, description: m.description })),
          auth: getDeepSeekAuthSummary()
        },
        customCli: {
          baseURL: `http://${host}:${port}/cli/v1`,
          configPath: customConfigPath,
          agents: customAgents.map((a) => ({ id: a.id, name: a.name, command: a.command }))
        }
      }
    },
    close: () =>
      new Promise((resolve) => {
        try {
          server.close(() => resolve())
        } catch {
          resolve()
        }
      })
  }
}
