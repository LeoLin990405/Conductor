/**
 * Structured CLI Event Parsers, Output Extractors & Delta Progress Helpers.
 *
 * Pure zero-dependency parsing layer for all supported headless CLI stream protocols
 * (dsh-jsonl, mcode-stream-json, pi-jsonl, claude-stream-json, codex-jsonl, zcode-stream-json)
 * plus ANSI stripping, stderr noise filtering, and delta progress line normalization.
 */

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1B(?:\][^\x07\x1B]*(?:\x07|\x1B\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g

export function stripAnsi(str) {
  return String(str || '').replace(ANSI_RE, '')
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

export function extractContentBlocksText(content) {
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

export function formatCodexErrorInfo(errInfo, fallbackMsg = '') {
  const code = typeof errInfo === 'string' ? errInfo : String(errInfo?.code || errInfo?.type || '')
  const msg = String(fallbackMsg || errInfo?.message || '').trim()
  if (/cyber_policy/i.test(code) || /cyber_policy/i.test(msg)) {
    return `OpenAI cyber_policy 安全策略拦截（常见于对抗/绕过探针测试）${msg ? `: ${msg.slice(0, 140)}` : ''}`
  }
  if (code && msg) return `${code}: ${msg.slice(0, 180)}`
  return (msg || code || '').slice(0, 220)
}

export function detectStreamJsonCancelError(obj) {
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

export function parseToolInputObject(...candidates) {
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

export function formatZcodeToolProgressLine(rawName, inp = {}) {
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
      if (name === 'subagent' || name === 'task') {
        if (Array.isArray(args.tasks) && args.tasks.length > 0) {
          const roles = [...new Set(args.tasks.map((t) => String(t?.role || t?.agent || 'subagent').trim()).filter(Boolean))].slice(0, 3)
          return { progressLine: `派生子代理: ${args.tasks.length} 个并行任务 (${roles.join('/') || 'subagent'})` }
        }
        if (Array.isArray(args.chain) && args.chain.length > 0) {
          return { progressLine: `派生子代理链: ${args.chain.length} 步顺序执行` }
        }
        const subRole = String(args.role || args.agent || args.subagent_type || '').trim()
        const subTask = String(args.task || args.description || args.prompt || '').split(/\r?\n/)[0].trim().slice(0, 64)
        return {
          progressLine: subTask
            ? `派生子代理${subRole ? ` [${subRole}]` : ''}: ${subTask}`
            : `派生子代理${subRole ? ` [${subRole}]` : ''}`
        }
      }
      const target = args.file_path || args.path || args.pattern || args.command || args.query || ''
      const shortTarget = String(target || '').split(/\r?\n/)[0].trim().slice(0, 72)
      return { progressLine: shortTarget ? `调用 ${name}: ${shortTarget}` : `调用工具 ${name}` }
    }
    if (obj.type === 'tool_execution_update') {
      const name = String(obj.toolName || 'tool')
      const partialText = extractContentBlocksText(obj.partialResult?.content)
      if (partialText && (name === 'subagent' || name === 'task')) {
        const line = partialText.split(/\r?\n/).filter(Boolean).at(-1) || ''
        if (line) return { progressLine: `子代理进度: ${line.slice(0, 100)}` }
      }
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
  /(?:MISSING_CREDENTIAL|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|error:|fatal:|Prompt turn ended with reason:\s*failed|unauthorized|invalid[_\s-]*api[_\s-]*key|you['’]ve\s+reached\s+your\s+(?:free\s+)?[^\n]{0,80}?usage\s+limit|usage\s+limit|quota|rate[_\s-]*limit|HTTP\s*(?:401|403|429)|cyber_policy|stopped this response after a safety check|安全检查后停止了此次回复|PermissionCancelled|stop_reason["':\s=]+cancelled|已达到[^\n]{0,24}(?:使用|调用)?上限|使用上限|限额将在[^\n]{0,40}重置|超出[^\n]{0,20}限额|\[1308\]|配额(?:已)?耗尽|额度(?:已)?(?:耗尽|用完|触红线))/i

export function hasMeaningfulStderrActivity(chunkText) {
  const lines = stripAnsi(chunkText)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  return lines.some((l) => !CLI_STDERR_NOISE_RE.test(l))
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

const DELTA_PUNCT_OR_DIGITS_ONLY_RE = /^[\s\p{P}\p{S}\d]+$/u

export function normalizeDeltaProgressLine(raw) {
  return String(raw || '').replace(/\s+/g, ' ').trim()
}

export function isCoherentDeltaLine(cleaned) {
  if (!cleaned || cleaned.length < 4) return false
  if (DELTA_PUNCT_OR_DIGITS_ONLY_RE.test(cleaned)) return false
  return true
}

export function formatDeltaProgressLine(cleaned, kind = 'text') {
  return kind === 'thinking' ? `思考中: ${cleaned.slice(0, 90)}` : cleaned.slice(0, 120)
}
