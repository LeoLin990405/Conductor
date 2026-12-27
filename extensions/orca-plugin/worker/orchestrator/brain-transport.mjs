import path from 'node:path'

import { runHeadlessWorker } from '../runtime/index.mjs'
import { extractPartialReplyStream } from './freehand-runtime.mjs'
import { DEEPSEEK_FALLBACK_MODEL, DEEPSEEK_PLANNER_MODEL } from './super-agent.mjs'

const WORKER_ITEM_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    role: { type: 'string', enum: ['research', 'architect', 'implement', 'review', 'debug'] },
    label: { type: 'string', description: 'Concise Chinese slice title' },
    brief: { type: 'string', description: 'Focused single-concern task brief (5-15m target)' },
    mode: { type: 'string', enum: ['plan', 'build'] },
    effort: { type: 'string', enum: ['low', 'medium', 'high', 'max'] },
    agent: { type: 'string', description: 'auto or specific agent id (claude, codex, glm-53, etc.)' },
    subagents: {
      description: 'Default "auto" (recommended so workers spawn parallel L2 subagents); "max" for heavy slices; pass 0 ONLY for tiny single-command checks'
    },
    model: { type: 'string' },
    excludeVendors: { type: 'array', items: { type: 'string' } },
    skills: { type: 'array', items: { type: 'string' } },
    mcps: { type: 'array', items: { type: 'string' } },
    outputFile: { type: 'string', description: 'Distinct scratch filename for this slice' },
    withMemory: { type: 'boolean' },
    timeoutSec: { description: '"auto" or positive seconds' }
  },
  required: ['role', 'label', 'brief']
})

/**
 * Native OpenAI Function Calling tool schemas for the Super-Agent Pure Dispatcher v2.
 * Separating actions (`tool_calls`) from plain-text replies (`content`) at the API protocol
 * layer eliminates `<DSML>` leakage and ghost-dispatch prose hallucinations.
 */
export const SUPERVISOR_OPENAI_TOOLS = Object.freeze([
  {
    type: 'function',
    function: {
      name: 'dispatch_worker',
      description: 'Dispatch a single background worker slice (sa-worker). Use dispatch_batch for 2+ parallel slices.',
      parameters: WORKER_ITEM_SCHEMA
    }
  },
  {
    type: 'function',
    function: {
      name: 'dispatch_batch',
      description: 'Dispatch 2-5 small single-concern parallel worker slices across vendors. Default wakeupPolicy="each" for independent slices; "barrier" only for strict joins.',
      parameters: {
        type: 'object',
        properties: {
          wakeupPolicy: { type: 'string', enum: ['each', 'barrier'] },
          workers: { type: 'array', items: WORKER_ITEM_SCHEMA, minItems: 1 }
        },
        required: ['workers']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'dispatch_pipeline',
      description: 'Dispatch a multi-wave pipeline where Wave 1 runs now and subsequent waves advance automatically.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          waves: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string' },
                wakeupPolicy: { type: 'string', enum: ['each', 'barrier'] },
                advanceMode: { type: 'string', enum: ['auto', 'brain'] },
                goalHint: { type: 'string' },
                workers: { type: 'array', items: WORKER_ITEM_SCHEMA }
              }
            }
          }
        },
        required: ['waves']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'dispatch_planner',
      description: 'Delegate multi-wave planning to an independent codebase-reading Planner Agent (architect/plan). Output is deterministically validated, cross-vendor plan-reviewed, and compiled directly into auto-advancing execution waves.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          goal: { type: 'string' },
          constraints: { type: 'array', items: { type: 'string' } },
          planReview: { type: 'boolean' },
          effort: { type: 'string', enum: ['low', 'medium', 'high', 'max'] },
          agent: { type: 'string' }
        },
        required: ['goal']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'dispatch_fleet',
      description: 'Run a remote command or Ego-lite browser task on an authorized homelab host (sa-fleet).',
      parameters: {
        type: 'object',
        properties: {
          host: { type: 'string' },
          hosts: { type: 'array', items: { type: 'string' } },
          label: { type: 'string' },
          command: { type: 'string' },
          ego: { type: 'boolean' },
          timeoutSec: {}
        },
        required: ['label', 'command']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'board',
      description: 'Read or write shared session blackboard entries or scratch artifacts.',
      parameters: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['brief', 'list', 'put', 'list_artifacts', 'read_artifact'] },
          kind: { type: 'string' },
          key: { type: 'string' },
          value: { type: 'string' },
          path: { type: 'string' },
          offset: { type: 'number' },
          limit: { type: 'number' }
        },
        required: ['op']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'memory',
      description: 'Read/update thread memory ($SA_MEMORY_FILE), search memfw notes, or run hybrid search on ha500 LanceDB.',
      parameters: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['read', 'append', 'replace', 'search_memfw', 'search_lancedb'] },
          content: { type: 'string' },
          query: { type: 'string' },
          domain: { type: 'string', enum: ['memory', 'knowledge', 'all'] },
          limit: { type: 'number' }
        },
        required: ['op']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'homelab',
      description: 'Query HomeLab OS read-only MCP telemetry, fleet status, alerts, NAS probes, or HA500 LanceDB health.',
      parameters: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['overview', 'fleet', 'alerts', 'nas', 'lancedb', 'call'] },
          tool: { type: 'string', description: 'Allowlisted read-only HomeLab OS MCP tool name (required when op="call")' },
          args: { type: 'object', description: 'Optional JSON arguments for op="call"' }
        },
        required: ['op']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'ask',
      description: 'Ask the user a structured multiple-choice confirmation/clarification question.',
      parameters: {
        type: 'object',
        properties: {
          question: { type: 'string' },
          options: { type: 'array', items: { type: 'string' } },
          context: { type: 'string' }
        },
        required: ['question', 'options']
      }
    }
  }
])

const KNOWN_NATIVE_TOOL_NAMES = new Set([
  'dispatch_worker',
  'dispatch_batch',
  'dispatch_pipeline',
  'dispatch_planner',
  'dispatch_fleet',
  'board',
  'memory',
  'homelab',
  'ask',
  'bash'
])

/**
 * Convert native OpenAI `tool_calls` array into canonical newline-delimited Freehand action JSON
 * so all downstream validation, routing, security guards, and barriers stay 100% unified.
 */
export function serializeOpenAiToolCallsToFreehandText(toolCalls = []) {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return ''
  const lines = []
  for (const tc of toolCalls) {
    const name = String(tc?.name || tc?.function?.name || '').trim()
    if (!name || !KNOWN_NATIVE_TOOL_NAMES.has(name)) continue
    const rawArgs = tc?.args ?? tc?.arguments ?? tc?.function?.arguments ?? '{}'
    let parsed = null
    if (typeof rawArgs === 'string') {
      try {
        parsed = JSON.parse(rawArgs || '{}')
      } catch {
        continue
      }
    } else if (rawArgs && typeof rawArgs === 'object') {
      parsed = rawArgs
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    lines.push(JSON.stringify({ action: name, ...parsed }))
  }
  return lines.join('\n')
}

export async function readOpenAiSseStream(resp, onChunk) {
  const reader = resp.body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buf = ''
  let contentAccum = ''
  let reasoningAccum = ''
  const toolCallsByIndex = new Map()

  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    const lines = buf.split(/\r?\n/)
    buf = lines.pop() || ''
    for (const rawLine of lines) {
      const line = rawLine.trim()
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (!payload || payload === '[DONE]') continue
      try {
        const obj = JSON.parse(payload)
        const delta = obj?.choices?.[0]?.delta || {}
        if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
          reasoningAccum += delta.reasoning_content
          onChunk?.({ contentAccum, reasoningAccum, hasToolCalls: toolCallsByIndex.size > 0 })
        }
        if (typeof delta.content === 'string' && delta.content) {
          contentAccum += delta.content
          onChunk?.({ contentAccum, reasoningAccum, hasToolCalls: toolCallsByIndex.size > 0 })
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            if (!tc || typeof tc !== 'object') continue
            const idx = Number.isInteger(tc.index) ? tc.index : 0
            const prev = toolCallsByIndex.get(idx) || { id: '', name: '', args: '' }
            if (typeof tc.id === 'string' && tc.id) prev.id += tc.id
            if (typeof tc.function?.name === 'string' && tc.function.name) prev.name += tc.function.name
            if (typeof tc.function?.arguments === 'string' && tc.function.arguments) prev.args += tc.function.arguments
            toolCallsByIndex.set(idx, prev)
          }
          onChunk?.({ contentAccum, reasoningAccum, hasToolCalls: true })
        }
      } catch {
        // ignore partial/keepalive frames
      }
    }
  }
  const toolCalls = Array.from(toolCallsByIndex.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => ({ id: v.id.trim(), name: v.name.trim(), args: v.args.trim() }))
    .filter((v) => v.name)
  const first = toolCalls[0] || null
  return {
    content: contentAccum.trim(),
    toolName: first?.name || '',
    toolArgs: first?.args || '',
    toolCalls
  }
}

/**
 * Call the configured Supervisor Brain (default DeepSeek-1214 via local 8093 bridge,
 * supporting native OpenAI `tools` Function Calling + real SSE token streaming with
 * automatic graceful fallback to JSON-in-content protocol).
 */
export async function callSupervisorBrain({
  brainId = 'deepseek-flash',
  brains = [],
  systemPrompt,
  messages,
  cwd,
  fetchImpl = globalThis.fetch,
  headlessRunner = runHeadlessWorker,
  deepseekUrl = 'http://127.0.0.1:8093/deepseek/v1/chat/completions',
  timeoutMs = 60_000,
  signal = null,
  onStreamDelta = null,
  useNativeTools = true
}) {
  const brain = brains.find((b) => b.id === brainId) || brains[0]

  if (brain.kind === 'headless-brain') {
    const flatPrompt = [
      systemPrompt,
      '',
      ...messages.map((m) => `${m.role === 'user' ? '用户' : '主管'}: ${m.content}`)
    ].join('\n\n')
    const res = await headlessRunner({
      agent: { id: brain.id, label: brain.label, orcaAgent: brain.orcaAgent },
      prompt: flatPrompt,
      cwd,
      timeoutMs: Math.max(timeoutMs, 90_000),
      signal
    })
    if (res?.ok && res.output) return res.output
    throw new Error(res?.error || `${brain.label} 无响应`)
  }

  // DeepSeek HTTP path (with automatic flash -> v4-pro fallback)
  const models =
    brain.model === DEEPSEEK_PLANNER_MODEL
      ? [DEEPSEEK_PLANNER_MODEL, DEEPSEEK_FALLBACK_MODEL]
      : [brain.model, DEEPSEEK_PLANNER_MODEL]

  // Strip internal underscore metadata keys before sending messages over HTTP
  const wireMessages = messages.map((m) => ({ role: m.role, content: m.content }))
  const wantStream = typeof onStreamDelta === 'function'

  let lastErr = null
  for (const model of models) {
    const toolModes = useNativeTools !== false ? [true, false] : [false]
    for (const sendTools of toolModes) {
      try {
        const reqBody = {
          model,
          temperature: 0.2,
          stream: wantStream,
          messages: [{ role: 'system', content: systemPrompt }, ...wireMessages],
          ...(sendTools ? { tools: SUPERVISOR_OPENAI_TOOLS, tool_choice: 'auto' } : {})
        }
        const resp = await fetchImpl(deepseekUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(reqBody),
          signal: signal || (typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined)
        })
        if (!resp?.ok) {
          lastErr = new Error(`HTTP ${resp?.status || 0}`)
          if (sendTools && (resp?.status === 400 || resp?.status === 422)) continue
          break
        }

        const ct = String(resp.headers?.get?.('content-type') || '').toLowerCase()
        if (wantStream && ct.includes('text/event-stream') && typeof resp.body?.getReader === 'function') {
          let lastEmitAt = 0
          let lastPhase = ''
          let lastEmittedLen = -1
          let latestAccum = { contentAccum: '', reasoningAccum: '', hasToolCalls: false }
          const emitExtracted = ({ contentAccum, reasoningAccum, hasToolCalls }, { force = false } = {}) => {
            const extracted = hasToolCalls
              ? { phase: 'thinking', content: '' }
              : extractPartialReplyStream(contentAccum)
            const totalChars = contentAccum.length + reasoningAccum.length
            const phaseChanged = extracted.phase !== lastPhase
            const now = Date.now()
            if (!force && !phaseChanged && now - lastEmitAt < 32) return
            if (force && totalChars === lastEmittedLen && !phaseChanged) return
            lastEmitAt = now
            lastPhase = extracted.phase
            lastEmittedLen = totalChars
            const reasoningTail = reasoningAccum
              ? reasoningAccum
                  .trim()
                  .split(/\r?\n/)
                  .map((l) => l.trim().replace(/^#{1,6}\s+/, '').replace(/[*`~_]+/g, ''))
                  .filter(Boolean)
                  .at(-1)
                  ?.slice(0, 96) || ''
              : ''
            onStreamDelta({
              phase: extracted.phase,
              content: extracted.content,
              reasoningTail,
              chars: totalChars,
              force: force || phaseChanged
            })
          }
          const streamed = await readOpenAiSseStream(resp, (state) => {
            latestAccum = state
            emitExtracted(state, { force: false })
          })
          // Flush final tail so short replies and final tokens never drop before completion
          if (latestAccum.contentAccum || latestAccum.reasoningAccum) {
            emitExtracted(latestAccum, { force: true })
          }
          if (Array.isArray(streamed.toolCalls) && streamed.toolCalls.length > 0) {
            const serialized = serializeOpenAiToolCallsToFreehandText(streamed.toolCalls)
            if (serialized) return serialized
          }
          if (streamed.content) return streamed.content
          lastErr = new Error('empty streamed completion')
          break
        }

        const data = await resp.json()
        const msg = data?.choices?.[0]?.message
        if (Array.isArray(msg?.tool_calls) && msg.tool_calls.length > 0) {
          const serialized = serializeOpenAiToolCallsToFreehandText(msg.tool_calls)
          if (serialized) return serialized
        }
        const content = String(msg?.content || '').trim()
        if (content) return content
        lastErr = new Error('empty completion')
        break
      } catch (err) {
        lastErr = err
        if (signal?.aborted) throw err
        break
      }
    }
  }
  throw lastErr || new Error('Supervisor brain unavailable')
}

/**
 * Preflight user chat text for Freehand orchestration modifiers (`/goal`, `/swarm`, `/audit`,
 * `/skill`), instant local runtime commands (`/stop`, `/brief`, standalone `/status` & `/compact`),
 * canonical 9 cross-vendor commands, and local markdown commands / Skill Hub templates.
 */
