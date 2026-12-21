import path from 'node:path'

import { runHeadlessWorker } from '../runtime/index.mjs'
import { extractPartialReplyStream } from './freehand-runtime.mjs'
import { DEEPSEEK_FALLBACK_MODEL, DEEPSEEK_PLANNER_MODEL } from './super-agent.mjs'

export async function readOpenAiSseStream(resp, onChunk) {
  const reader = resp.body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buf = ''
  let contentAccum = ''
  let reasoningAccum = ''
  let toolName = ''
  let toolArgsAccum = ''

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
          onChunk?.({ contentAccum, reasoningAccum })
        }
        if (typeof delta.content === 'string' && delta.content) {
          contentAccum += delta.content
          onChunk?.({ contentAccum, reasoningAccum })
        }
        if (Array.isArray(delta.tool_calls) && delta.tool_calls[0]) {
          const tc = delta.tool_calls[0]
          if (tc.function?.name) toolName += tc.function.name
          if (tc.function?.arguments) toolArgsAccum += tc.function.arguments
        }
      } catch {
        // ignore partial/keepalive frames
      }
    }
  }
  return { content: contentAccum.trim(), toolName: toolName.trim(), toolArgs: toolArgsAccum.trim() }
}

/**
 * Call the configured Supervisor Brain (default DeepSeek-1214 via local 8093 bridge,
 * supporting real SSE token streaming with seamless JSON fallback).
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
  onStreamDelta = null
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
    try {
      const resp = await fetchImpl(deepseekUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          temperature: 0.2,
          stream: wantStream,
          messages: [{ role: 'system', content: systemPrompt }, ...wireMessages]
        }),
        signal: signal || (typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined)
      })
      if (!resp?.ok) {
        lastErr = new Error(`HTTP ${resp?.status || 0}`)
        continue
      }

      const ct = String(resp.headers?.get?.('content-type') || '').toLowerCase()
      if (wantStream && ct.includes('text/event-stream') && typeof resp.body?.getReader === 'function') {
        let lastEmitAt = 0
        let lastPhase = ''
        let lastEmittedLen = -1
        let latestAccum = { contentAccum: '', reasoningAccum: '' }
        const emitExtracted = ({ contentAccum, reasoningAccum }, { force = false } = {}) => {
          const extracted = extractPartialReplyStream(contentAccum)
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
        if (streamed.content) return streamed.content
        if (streamed.toolName === 'bash' && streamed.toolArgs) {
          try {
            const parsedArgs = JSON.parse(streamed.toolArgs)
            if (parsedArgs?.command) return JSON.stringify({ action: 'bash', ...parsedArgs })
          } catch {
            // ignore
          }
        }
        lastErr = new Error('empty streamed completion')
        continue
      }

      const data = await resp.json()
      const msg = data?.choices?.[0]?.message
      const content = String(msg?.content || '').trim()
      if (content) return content
      const tc = Array.isArray(msg?.tool_calls) ? msg.tool_calls[0] : null
      if (tc?.function?.name === 'bash' && tc?.function?.arguments) {
        try {
          const parsedArgs =
            typeof tc.function.arguments === 'string' ? JSON.parse(tc.function.arguments) : tc.function.arguments
          if (parsedArgs?.command) {
            return JSON.stringify({ action: 'bash', ...parsedArgs })
          }
        } catch {
          // ignore malformed tool_calls
        }
      }
      lastErr = new Error('empty completion')
    } catch (err) {
      lastErr = err
      if (signal?.aborted) throw err
    }
  }
  throw lastErr || new Error('Supervisor brain unavailable')
}

/**
 * Preflight user chat text for Freehand orchestration modifiers (`/goal`, `/swarm`, `/audit`,
 * `/skill`), instant local runtime commands (`/stop`, `/brief`, standalone `/status` & `/compact`),
 * canonical 9 cross-vendor commands, and local markdown commands / Skill Hub templates.
 */
