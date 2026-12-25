/**
 * Conductor Managed `pi` Subagent Extension (`worker/runtime/pi-subagent-ext.mjs`)
 *
 * Loaded on-demand by Conductor via `pi -p --no-session --mode json -e <this-file>`
 * whenever a StepFun (`step-5` / `pi`) worker has `SA_MAX_SUBAGENTS > 0` and
 * `SA_SUBAGENT_DEPTH < 1`.
 *
 * Zero external npm dependencies (pure Node.js 20+ ESM + plain JSON Schema).
 *
 * Safety & Stability Invariants:
 *   1. Anti-Nesting: child `pi` ALWAYS launches with `--no-extensions --no-session`
 *      and `SA_SUBAGENT_DEPTH=1`, `SA_MAX_SUBAGENTS=0` (L2 can never spawn L3).
 *   2. Read-Only Plan Inheritance: if `SA_SUBAGENT_MODE === 'plan'` OR role is
 *      `scout | reviewer | planner`, child `pi` ALWAYS gets `--exclude-tools edit,write`
 *      plus an explicit read-only directive.
 *   3. Bounded Concurrency & Batch Cap: concurrency strictly <= `SA_MAX_SUBAGENTS` (1..6),
 *      batch size capped <= `MAX_BATCH_TASKS` (8).
 *   4. Workspace Containment: optional child `cwd` must stay inside parent `ctx.cwd`.
 *   5. Process-Group Abort Cleanup: POSIX `detached: true` + `-pid` SIGTERM->SIGKILL
 *      cascade on parent AbortSignal / per-child timeout — zero orphan child processes.
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_MAX_SUBAGENTS = 3
const HARD_MAX_CONCURRENCY = 6
const MAX_BATCH_TASKS = 8
const DEFAULT_CHILD_TIMEOUT_MS = 10 * 60 * 1000
const MIN_CHILD_TIMEOUT_MS = 5 * 1000
const MAX_CHILD_TIMEOUT_MS = 20 * 60 * 1000
const PER_TASK_OUTPUT_CAP = 24 * 1024

export const PI_SUBAGENT_ROLES = Object.freeze({
  scout: Object.freeze({
    readOnly: true,
    directive:
      '[Subagent Role: scout — Read-only codebase reconnaissance. Inspect files, search symbols, and return concise file paths, line ranges, and factual findings. Do NOT modify any files.]'
  }),
  reviewer: Object.freeze({
    readOnly: true,
    directive:
      '[Subagent Role: reviewer — Independent read-only code/plan review. Verify claims against actual files and tests, list concrete defects with file:line evidence, and do NOT modify any files.]'
  }),
  planner: Object.freeze({
    readOnly: true,
    directive:
      '[Subagent Role: planner — Read-only architecture and task-slicing analysis. Produce concrete file scopes, risks, and verification steps. Do NOT modify any files.]'
  }),
  worker: Object.freeze({
    readOnly: false,
    directive:
      '[Subagent Role: worker — Focused execution slice. Complete only your assigned scope, keep edits strictly within your assigned files, verify your work, and return a concise factual summary.]'
  }),
  general: Object.freeze({
    readOnly: false,
    directive:
      '[Subagent Role: general — Focused helper subagent. Complete your assigned task cleanly and return a concise factual result.]'
  })
})

function clampInt(raw, fallback, minVal, maxVal) {
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(minVal, Math.min(maxVal, Math.floor(n)))
}

export function resolveSubagentConfig(env = process.env) {
  const depth = clampInt(env?.SA_SUBAGENT_DEPTH, 0, 0, 10)
  const rawMax = env?.SA_MAX_SUBAGENTS
  const maxConcurrency =
    rawMax !== undefined && rawMax !== null && String(rawMax).trim() !== ''
      ? clampInt(rawMax, DEFAULT_MAX_SUBAGENTS, 0, HARD_MAX_CONCURRENCY)
      : DEFAULT_MAX_SUBAGENTS
  const parentMode = String(env?.SA_SUBAGENT_MODE || 'build').trim().toLowerCase() === 'plan' ? 'plan' : 'build'
  const fallbackModel = String(env?.SA_SUBAGENT_MODEL || '').trim() || null
  const childTimeoutMs = clampInt(
    env?.SA_SUBAGENT_TIMEOUT_MS,
    DEFAULT_CHILD_TIMEOUT_MS,
    MIN_CHILD_TIMEOUT_MS,
    MAX_CHILD_TIMEOUT_MS
  )
  const piBin = String(env?.SA_PI_BIN || 'pi').trim() || 'pi'
  const enabled = depth < 1 && maxConcurrency > 0
  return {
    enabled,
    depth,
    maxConcurrency,
    maxBatchTasks: Math.min(MAX_BATCH_TASKS, Math.max(maxConcurrency, maxConcurrency * 2)),
    parentMode,
    fallbackModel,
    childTimeoutMs,
    piBin
  }
}

export function resolveSafeSubagentCwd(baseCwd, requestedCwd) {
  const base = path.resolve(String(baseCwd || process.cwd()))
  if (!requestedCwd || !String(requestedCwd).trim()) {
    return { ok: true, cwd: base }
  }
  const target = path.resolve(base, String(requestedCwd).trim())
  let realBase = base
  let realTarget = target
  try {
    if (fs.existsSync(base)) realBase = fs.realpathSync(base)
    if (fs.existsSync(target)) realTarget = fs.realpathSync(target)
  } catch {
    // fall back to lexical path resolution
  }
  const rel = path.relative(realBase, realTarget)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return {
      ok: false,
      error: `Subagent cwd "${requestedCwd}" escapes workspace root "${base}"`
    }
  }
  if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
    return {
      ok: false,
      error: `Subagent cwd "${requestedCwd}" does not exist or is not a directory`
    }
  }
  return { ok: true, cwd: target }
}

export function buildSubagentChildArgs({
  role = 'general',
  task = '',
  parentMode = 'build',
  model = null,
  thinkingLevel = null
} = {}) {
  const normRole = Object.prototype.hasOwnProperty.call(PI_SUBAGENT_ROLES, String(role || '').trim().toLowerCase())
    ? String(role).trim().toLowerCase()
    : 'general'
  const roleSpec = PI_SUBAGENT_ROLES[normRole]
  const enforceReadOnly = parentMode === 'plan' || roleSpec.readOnly

  const args = ['-p', '--no-session', '--no-extensions', '--mode', 'json']
  if (enforceReadOnly) {
    args.push('--exclude-tools', 'edit,write')
  }
  if (model && String(model).trim()) {
    args.push('--model', String(model).trim())
  }
  const cleanThinking = String(thinkingLevel || '').trim().toLowerCase()
  if (cleanThinking && cleanThinking !== 'off') {
    const childThinking =
      normRole === 'scout' && (cleanThinking === 'xhigh' || cleanThinking === 'max' || cleanThinking === 'high')
        ? 'medium'
        : cleanThinking
    args.push('--thinking', childThinking)
  }

  const readOnlyGuard = enforceReadOnly
    ? '\n[Read-Only Guard: You are running in read-only mode. Do NOT modify, create, or delete any repository files.]'
    : ''
  const promptText = `${roleSpec.directive}${readOnlyGuard}\n\nTask:\n${String(task || '').trim()}`
  args.push('--', promptText)

  return {
    role: normRole,
    readOnly: enforceReadOnly,
    args
  }
}

function extractBlocksText(content) {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim()
}

export function extractAssistantTextFromPiJsonl(rawStdout) {
  const lines = String(rawStdout || '').split(/\r?\n/)
  let lastText = ''
  let lastError = ''
  let turns = 0
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    let obj
    try {
      obj = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (obj.type === 'message_end' && obj.message?.role === 'assistant') {
      turns += 1
      const txt = extractBlocksText(obj.message.content)
      if (txt) lastText = txt
      if (obj.message.stopReason === 'error' || obj.message.errorMessage) {
        lastError = String(obj.message.errorMessage || obj.message.error || 'subagent assistant error')
      }
    } else if (obj.type === 'agent_end' && Array.isArray(obj.messages)) {
      for (let i = obj.messages.length - 1; i >= 0; i -= 1) {
        const msg = obj.messages[i]
        if (!msg || msg.role !== 'assistant') continue
        const txt = extractBlocksText(msg.content)
        if (txt) {
          lastText = txt
          break
        }
        if (msg.stopReason === 'error' || msg.errorMessage) {
          lastError = String(msg.errorMessage || msg.error || 'subagent failed')
        }
      }
    }
  }
  return { text: lastText, error: lastError, turns }
}

function truncateText(text, maxBytes = PER_TASK_OUTPUT_CAP) {
  const s = String(text || '')
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s
  const sliced = s.slice(0, Math.floor(maxBytes * 0.85))
  return `${sliced}\n\n[... truncated subagent output to ${maxBytes} bytes ...]`
}

export async function mapWithConcurrencyLimit(items, concurrency, workerFn) {
  const list = Array.isArray(items) ? items : []
  if (list.length === 0) return []
  const limit = Math.max(1, Math.min(list.length, Number(concurrency) || 1))
  const results = new Array(list.length)
  let nextIdx = 0

  const runners = Array.from({ length: limit }, async () => {
    while (true) {
      const idx = nextIdx
      nextIdx += 1
      if (idx >= list.length) break
      results[idx] = await workerFn(list[idx], idx)
    }
  })

  await Promise.all(runners)
  return results
}

export async function runPiSubagentTask({
  role = 'general',
  task = '',
  cwd,
  parentMode = 'build',
  model = null,
  thinkingLevel = null,
  timeoutMs = DEFAULT_CHILD_TIMEOUT_MS,
  piBin = 'pi',
  signal = null,
  onProgress = null,
  spawnImpl = spawn,
  env = process.env
} = {}) {
  const startedAt = Date.now()
  if (signal?.aborted) {
    return {
      ok: false,
      role,
      status: 'aborted',
      output: '',
      error: 'Subagent aborted before starting',
      elapsedMs: 0,
      turns: 0
    }
  }

  const built = buildSubagentChildArgs({ role, task, parentMode, model, thinkingLevel })
  const childEnv = {
    ...env,
    FORCE_COLOR: '0',
    NO_COLOR: '1',
    SA_SUBAGENT_DEPTH: '1',
    SA_MAX_SUBAGENTS: '0',
    SA_SUBAGENT_MODE: built.readOnly ? 'plan' : 'build'
  }
  delete childEnv.DEEPSEEK_API_KEY

  const isPosix = process.platform !== 'win32'
  const useProcessGroup = isPosix && spawnImpl === spawn

  return new Promise((resolve) => {
    let settled = false
    let stdoutBuf = ''
    let stderrBuf = ''
    let lineBuf = ''
    let lastText = ''
    let lastError = ''
    let turns = 0
    let aborted = false
    let timedOut = false
    let child

    try {
      child = spawnImpl(piBin, built.args, {
        cwd,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(useProcessGroup ? { detached: true } : {})
      })
    } catch (err) {
      return resolve({
        ok: false,
        role: built.role,
        status: 'failed',
        output: '',
        error: `Failed to spawn ${piBin}: ${String(err?.message || err)}`,
        elapsedMs: Date.now() - startedAt,
        turns: 0
      })
    }

    const killTree = (sig) => {
      let sent = false
      if (useProcessGroup && child?.pid) {
        try {
          process.kill(-child.pid, sig)
          sent = true
        } catch {
          // fallback to direct kill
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

    let hardKillTimer = null
    const terminate = () => {
      killTree('SIGTERM')
      if (!hardKillTimer) {
        hardKillTimer = setTimeout(() => killTree('SIGKILL'), 2000)
        hardKillTimer.unref?.()
      }
    }

    const onAbort = () => {
      aborted = true
      terminate()
    }
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }

    const timeoutTimer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true
            terminate()
          }, timeoutMs)
        : null
    timeoutTimer?.unref?.()

    const finish = (code) => {
      if (settled) return
      settled = true
      if (timeoutTimer) clearTimeout(timeoutTimer)
      if (hardKillTimer) clearTimeout(hardKillTimer)
      if (signal) signal.removeEventListener('abort', onAbort)

      const parsed = extractAssistantTextFromPiJsonl(stdoutBuf)
      const finalText = parsed.text || lastText || ''
      const finalErr = parsed.error || lastError || ''
      const totalTurns = Math.max(turns, parsed.turns)
      const elapsedMs = Date.now() - startedAt

      if (aborted) {
        return resolve({
          ok: false,
          role: built.role,
          status: 'aborted',
          output: truncateText(finalText),
          error: 'Subagent aborted by parent signal',
          elapsedMs,
          turns: totalTurns
        })
      }
      if (timedOut) {
        return resolve({
          ok: false,
          role: built.role,
          status: 'timeout',
          output: truncateText(finalText),
          error: `Subagent timed out after ${Math.round(timeoutMs / 1000)}s`,
          elapsedMs,
          turns: totalTurns
        })
      }
      if (code === 0 && !finalErr) {
        return resolve({
          ok: true,
          role: built.role,
          status: 'completed',
          output: truncateText(finalText || '(no output)'),
          error: null,
          elapsedMs,
          turns: totalTurns
        })
      }
      const errDetail = finalErr || stderrBuf.trim().slice(-400) || `Subagent exited with code ${code}`
      return resolve({
        ok: false,
        role: built.role,
        status: 'failed',
        output: truncateText(finalText),
        error: errDetail,
        elapsedMs,
        turns: totalTurns
      })
    }

    const processJsonLine = (line) => {
      const trimmed = line.trim()
      if (!trimmed.startsWith('{')) return
      let ev
      try {
        ev = JSON.parse(trimmed)
      } catch {
        return
      }
      if (ev.type === 'tool_execution_start' && ev.toolName) {
        const argTarget = ev.args?.path || ev.args?.file_path || ev.args?.command || ''
        const brief = String(argTarget).split(/\r?\n/)[0].slice(0, 60)
        onProgress?.(`[${built.role}] ${ev.toolName}${brief ? `: ${brief}` : ''}`)
      } else if (ev.type === 'message_end' && ev.message?.role === 'assistant') {
        turns += 1
        const txt = extractBlocksText(ev.message.content)
        if (txt) lastText = txt
        if (ev.message.stopReason === 'error' || ev.message.errorMessage) {
          lastError = String(ev.message.errorMessage || ev.message.error || 'subagent error')
        }
        onProgress?.(`[${built.role}] turn ${turns} done`)
      }
    }

    child.stdout?.on('data', (chunk) => {
      const s = String(chunk || '')
      stdoutBuf += s
      if (stdoutBuf.length > 512 * 1024) stdoutBuf = stdoutBuf.slice(-512 * 1024)
      lineBuf += s
      const parts = lineBuf.split(/\r?\n/)
      lineBuf = parts.pop() || ''
      for (const p of parts) processJsonLine(p)
    })

    child.stderr?.on('data', (chunk) => {
      stderrBuf += String(chunk || '')
      if (stderrBuf.length > 64 * 1024) stderrBuf = stderrBuf.slice(-64 * 1024)
    })

    child.on('error', (err) => {
      lastError = String(err?.message || err)
      finish(1)
    })
    child.on('close', (code) => {
      if (lineBuf.trim()) processJsonLine(lineBuf)
      finish(code ?? 1)
    })
  })
}

export function createConcurrencySemaphore(limit) {
  const cap = Math.max(1, Number(limit) || 1)
  let active = 0
  const waiters = []
  return {
    async run(fn) {
      if (active >= cap) {
        await new Promise((resolve) => waiters.push(resolve))
      }
      active += 1
      try {
        return await fn()
      } finally {
        active -= 1
        const next = waiters.shift()
        if (next) next()
      }
    }
  }
}

export default function conductorPiSubagentExtension(pi) {
  const cfg = resolveSubagentConfig(process.env)
  if (!cfg.enabled) return
  if (globalThis.__conductorPiSubagentRegistered && pi?.__isRealPi !== false) return
  if (pi?.__isRealPi !== false) globalThis.__conductorPiSubagentRegistered = true
  const semaphore = createConcurrencySemaphore(cfg.maxConcurrency)

  pi.on('tool_result', (event) => {
    if (event?.toolName !== 'subagent') return
    if (event?.details?.isError) return { isError: true }
  })

  pi.registerTool({
    name: 'subagent',
    label: 'Subagent',
    description: [
      `Delegate independent tasks to isolated subagent \`pi\` processes (concurrency cap: ${cfg.maxConcurrency}, max batch: ${cfg.maxBatchTasks}, parent mode: ${cfg.parentMode}).`,
      'Modes: (1) single: { role, task, cwd? }; (2) parallel: { tasks: [{ role, task, cwd? }, ...] }; (3) chain: { chain: [{ role, task, cwd? }, ...] } supporting `{previous}`.',
      'Built-in roles: scout (read-only recon), reviewer (read-only audit), planner (read-only design), worker (focused edits in disjoint files; forced read-only when parent mode is plan), general.'
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        role: {
          type: 'string',
          description: 'Role preset for single mode: scout | reviewer | planner | worker | general'
        },
        task: {
          type: 'string',
          description: 'Task instructions for single subagent mode'
        },
        cwd: {
          type: 'string',
          description: 'Optional relative subdirectory inside the current workspace'
        },
        tasks: {
          type: 'array',
          description: `Parallel subagent tasks (up to ${cfg.maxBatchTasks} items, max ${cfg.maxConcurrency} concurrent)`,
          items: {
            type: 'object',
            properties: {
              role: { type: 'string', description: 'scout | reviewer | planner | worker | general' },
              task: { type: 'string', description: 'Task instructions' },
              cwd: { type: 'string', description: 'Optional relative subdirectory inside workspace' }
            },
            required: ['task']
          }
        },
        chain: {
          type: 'array',
          description: 'Sequential subagent chain (use {previous} in task to inject previous step output)',
          items: {
            type: 'object',
            properties: {
              role: { type: 'string', description: 'scout | reviewer | planner | worker | general' },
              task: { type: 'string', description: 'Task instructions (may include {previous})' },
              cwd: { type: 'string', description: 'Optional relative subdirectory inside workspace' }
            },
            required: ['task']
          }
        }
      }
    },

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const liveCfg = resolveSubagentConfig(process.env)
      if (!liveCfg.enabled) {
        return {
          content: [{ type: 'text', text: 'Subagent delegation is disabled (depth limit or budget=0).' }],
          details: { isError: true, mode: 'disabled' }
        }
      }

      const baseCwd = ctx?.cwd || process.cwd()
      const inheritedModel = ctx?.model?.provider && ctx?.model?.id
        ? `${ctx.model.provider}/${ctx.model.id}`
        : liveCfg.fallbackModel
      const inheritedThinking = ctx?.thinkingLevel || null

      const hasSingle = Boolean(params?.task && String(params.task).trim())
      const hasParallel = Array.isArray(params?.tasks) && params.tasks.length > 0
      const hasChain = Array.isArray(params?.chain) && params.chain.length > 0
      const modeCount = Number(hasSingle) + Number(hasParallel) + Number(hasChain)

      if (modeCount !== 1) {
        return {
          content: [
            {
              type: 'text',
              text: 'Invalid subagent call: provide exactly one of `task` (single), `tasks` (parallel array), or `chain` (sequential array).'
            }
          ],
          details: { isError: true, mode: 'invalid' }
        }
      }

      // 1. Parallel mode
      if (hasParallel) {
        if (params.tasks.length > liveCfg.maxBatchTasks) {
          return {
            content: [
              {
                type: 'text',
                text: `Too many parallel subagent tasks (${params.tasks.length}). Max allowed per batch is ${liveCfg.maxBatchTasks} (concurrency ${liveCfg.maxConcurrency}).`
              }
            ],
            details: { isError: true, mode: 'parallel' }
          }
        }

        const resolvedCwds = []
        for (const item of params.tasks) {
          const check = resolveSafeSubagentCwd(baseCwd, item?.cwd)
          if (!check.ok) {
            return {
              content: [{ type: 'text', text: check.error }],
              details: { isError: true, mode: 'parallel' }
            }
          }
          resolvedCwds.push(check.cwd)
        }

        const states = params.tasks.map((t) => ({ role: t.role || 'general', status: 'pending', note: '' }))
        const emitParallelProgress = (latestNote = '') => {
          if (typeof onUpdate !== 'function') return
          const done = states.filter((s) => s.status === 'done' || s.status === 'failed').length
          const running = states.filter((s) => s.status === 'running').length
          const summary = `Parallel: ${done}/${states.length} done, ${running} running${latestNote ? ` · ${latestNote}` : ''}`
          onUpdate({
            content: [{ type: 'text', text: summary }],
            details: { mode: 'parallel', total: states.length, done, running }
          })
        }

        emitParallelProgress('launching')
        const results = await mapWithConcurrencyLimit(params.tasks, liveCfg.maxConcurrency, async (item, idx) => {
          return semaphore.run(async () => {
            states[idx].status = 'running'
            emitParallelProgress(`[${item.role || 'general'}] started`)
            const res = await runPiSubagentTask({
              role: item.role || 'general',
              task: item.task,
              cwd: resolvedCwds[idx],
              parentMode: liveCfg.parentMode,
              model: inheritedModel,
              thinkingLevel: inheritedThinking,
              timeoutMs: liveCfg.childTimeoutMs,
              piBin: liveCfg.piBin,
              signal,
              onProgress: (note) => emitParallelProgress(note)
            })
            states[idx].status = res.ok ? 'done' : 'failed'
            emitParallelProgress(`[${res.role}] ${res.status}`)
            return res
          })
        })

        const okCount = results.filter((r) => r.ok).length
        const formatted = results.map((r, i) => {
          const sec = (r.elapsedMs / 1000).toFixed(1)
          const body = r.ok ? r.output : `ERROR: ${r.error}${r.output ? `\n\nPartial output:\n${r.output}` : ''}`
          return `### Subagent #${i + 1} [${r.role}] (${r.status}, ${sec}s)\n\n${body}`
        })
        return {
          content: [
            {
              type: 'text',
              text: `Parallel subagents: ${okCount}/${results.length} succeeded\n\n${formatted.join('\n\n---\n\n')}`
            }
          ],
          details: {
            mode: 'parallel',
            isError: okCount === 0,
            succeeded: okCount,
            total: results.length
          }
        }
      }

      // 2. Chain mode
      if (hasChain) {
        if (params.chain.length > liveCfg.maxBatchTasks) {
          return {
            content: [
              {
                type: 'text',
                text: `Chain too long (${params.chain.length} steps). Max allowed is ${liveCfg.maxBatchTasks}.`
              }
            ],
            details: { isError: true, mode: 'chain' }
          }
        }
        const results = []
        let previous = ''
        for (let i = 0; i < params.chain.length; i += 1) {
          const step = params.chain[i]
          const check = resolveSafeSubagentCwd(baseCwd, step?.cwd)
          if (!check.ok) {
            return {
              content: [{ type: 'text', text: check.error }],
              details: { isError: true, mode: 'chain', step: i + 1 }
            }
          }
          const taskText = String(step.task || '').replace(/\{previous\}/g, previous)
          onUpdate?.({
            content: [{ type: 'text', text: `Chain: step ${i + 1}/${params.chain.length} [${step.role || 'general'}] running...` }],
            details: { mode: 'chain', step: i + 1, total: params.chain.length }
          })
          const res = await semaphore.run(() =>
            runPiSubagentTask({
              role: step.role || 'general',
              task: taskText,
              cwd: check.cwd,
              parentMode: liveCfg.parentMode,
              model: inheritedModel,
              thinkingLevel: inheritedThinking,
              timeoutMs: liveCfg.childTimeoutMs,
              piBin: liveCfg.piBin,
              signal,
              onProgress: (note) =>
                onUpdate?.({
                  content: [{ type: 'text', text: `Chain ${i + 1}/${params.chain.length}: ${note}` }],
                  details: { mode: 'chain', step: i + 1, total: params.chain.length }
                })
            })
          )
          results.push(res)
          if (!res.ok) {
            return {
              content: [
                {
                  type: 'text',
                  text: `Chain stopped at step ${i + 1}/${params.chain.length} [${res.role}]: ${res.error}${res.output ? `\n\nPartial output:\n${res.output}` : ''}`
                }
              ],
              details: { mode: 'chain', isError: true, failedStep: i + 1 }
            }
          }
          previous = res.output
        }
        return {
          content: [{ type: 'text', text: previous || '(no output)' }],
          details: { mode: 'chain', isError: false, steps: results.length }
        }
      }

      // 3. Single mode
      const cwdCheck = resolveSafeSubagentCwd(baseCwd, params.cwd)
      if (!cwdCheck.ok) {
        return {
          content: [{ type: 'text', text: cwdCheck.error }],
          details: { isError: true, mode: 'single' }
        }
      }
      const res = await semaphore.run(() =>
        runPiSubagentTask({
          role: params.role || 'general',
          task: params.task,
          cwd: cwdCheck.cwd,
          parentMode: liveCfg.parentMode,
          model: inheritedModel,
          thinkingLevel: inheritedThinking,
          timeoutMs: liveCfg.childTimeoutMs,
          piBin: liveCfg.piBin,
          signal,
          onProgress: (note) =>
            onUpdate?.({
              content: [{ type: 'text', text: note }],
              details: { mode: 'single', role: params.role || 'general' }
            })
        })
      )
      if (!res.ok) {
        return {
          content: [
            {
              type: 'text',
              text: `Subagent [${res.role}] ${res.status}: ${res.error}${res.output ? `\n\nPartial output:\n${res.output}` : ''}`
            }
          ],
          details: { mode: 'single', isError: true, role: res.role, status: res.status }
        }
      }
      return {
        content: [{ type: 'text', text: res.output }],
        details: { mode: 'single', isError: false, role: res.role, status: res.status }
      }
    }
  })
}
