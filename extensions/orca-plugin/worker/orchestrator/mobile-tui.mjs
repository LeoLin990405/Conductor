/**
 * worker/orchestrator/mobile-tui.mjs — Mobile-First Interactive Terminal Client for Orca Mobile (v12.10).
 *
 * Bridges Orca Mobile's native terminal view directly into the live `local.conductor` worker over
 * `~/.conductor/supervisor-control.sock`. Zero npm dependencies, narrow-viewport friendly (36–60 cols),
 * reconnect-resilient during desktop hot-reloads, and 100% synced with the Desktop `.superagent` UI.
 */

import readline from 'node:readline'

const ANSI = Object.freeze({
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  magenta: '\x1b[35m'
})

function paint(useColor, code, text) {
  return useColor ? `${code}${text}${ANSI.reset}` : String(text)
}

function truncateLine(raw, maxLen = 72) {
  const s = String(raw || '').replace(/\s+/g, ' ').trim()
  if (s.length <= maxLen) return s
  return `${s.slice(0, Math.max(8, maxLen - 1))}…`
}

/**
 * Parse a mobile-friendly REPL input line into a structured command or plain chat message.
 */
export function parseMobileReplCommand(rawLine) {
  const line = String(rawLine || '').trim()
  if (!line) return { kind: 'empty' }
  if (!line.startsWith('/')) {
    return { kind: 'chat', text: line }
  }
  const spaceIdx = line.indexOf(' ')
  const cmd = (spaceIdx === -1 ? line : line.slice(0, spaceIdx)).toLowerCase()
  const arg = spaceIdx === -1 ? '' : line.slice(spaceIdx + 1).trim()

  if (cmd === '/q' || cmd === '/quit' || cmd === '/exit') return { kind: 'quit' }
  if (cmd === '/h' || cmd === '/help') return { kind: 'help' }
  if (cmd === '/s' || cmd === '/status') return { kind: 'status' }
  if (cmd === '/t' || cmd === '/threads') return { kind: 'threads' }
  if (cmd === '/use' || cmd === '/switch') return { kind: 'use', target: arg }
  if (cmd === '/new') return { kind: 'new', worktree: arg }
  if (cmd === '/y' || cmd === '/yes' || cmd === '/confirm') {
    return { kind: 'confirm', remember: arg.includes('--remember') }
  }
  if (cmd === '/n' || cmd === '/no' || cmd === '/reject') {
    return { kind: 'reject', reason: arg }
  }
  if (cmd === '/a' || cmd === '/answer') {
    return { kind: 'answer', text: arg, saveToMemfw: false }
  }
  if (cmd === '/a!' || cmd === '/answer!') {
    return { kind: 'answer', text: arg, saveToMemfw: true }
  }
  if (cmd === '/mem') return { kind: 'mem_show' }
  if (cmd === '/mem-ok') {
    return { kind: 'mem_confirm', allowTainted: arg.includes('--force') }
  }
  if (cmd === '/mem-skip') return { kind: 'mem_dismiss' }
  if (cmd === '/stop' || cmd === '/cancel') return { kind: 'stop' }

  // Unknown slash commands (e.g. /plan, /review, /swarm, /remember, /probe) pass straight to Super-Agent!
  return { kind: 'chat', text: line }
}

/**
 * Inspect an active thread snapshot for any pending interactive cards (dispatch, attention, memfw).
 */
export function extractPendingActions(snap, threadId = null) {
  const active = snap?.activeThread || null
  const tid = threadId || active?.id || snap?.activeThreadId || null
  const msgs = Array.isArray(active?.messages) ? active.messages : []

  let pendingDispatchMsg = null
  let pendingAttentionMsg = null
  let pendingMemoryMsg = null

  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i]
    if (!m || typeof m !== 'object') continue
    if (!pendingDispatchMsg && m.dispatchApproval && m.dispatchApproval.status === 'pending') {
      pendingDispatchMsg = m
    }
    if (!pendingAttentionMsg && m.attention && !m.attention.answeredAt && !m.attention.dismissedAt) {
      pendingAttentionMsg = m
    }
    if (!pendingMemoryMsg && m.memoryProposal && m.memoryProposal.status === 'pending') {
      pendingMemoryMsg = m
    }
  }

  const runningJobs = (Array.isArray(snap?.activeJobs) ? snap.activeJobs : []).filter(
    (j) => j && j.status === 'running' && (!tid || j.threadId === tid)
  )
  const runningThreadIds = Array.isArray(snap?.runningThreadIds) ? snap.runningThreadIds : []
  const isTurnRunning = Boolean(tid && runningThreadIds.includes(tid))

  return {
    threadId: tid,
    isTurnRunning,
    runningJobs,
    pendingDispatchMsg,
    pendingAttentionMsg,
    pendingMemoryMsg
  }
}

/**
 * Format compact thread list lines for narrow mobile screens.
 */
export function formatMobileThreadList(threadsRes, activeThreadId = null, { useColor = false, width = 52 } = {}) {
  const list = Array.isArray(threadsRes?.threads) ? threadsRes.threads : []
  const runningSet = new Set(Array.isArray(threadsRes?.runningThreadIds) ? threadsRes.runningThreadIds : [])
  const lines = [
    paint(
      useColor,
      ANSI.bold,
      `工单列表 (${list.length}) · 运行中 ${runningSet.size} · 输入 /use <序号> 切换`
    )
  ]
  if (list.length === 0) {
    lines.push('  (暂无工单，输入 /new 新建)')
    return lines.join('\n')
  }
  const maxTitle = Math.max(16, Math.min(48, width - 16))
  list.slice(0, 15).forEach((t, idx) => {
    const marker = t.id === activeThreadId ? paint(useColor, ANSI.cyan, '▶') : ' '
    const state = runningSet.has(t.id)
      ? paint(useColor, ANSI.yellow, 'RUN')
      : t.stage?.code === 'needs_answer'
        ? paint(useColor, ANSI.magenta, 'ASK')
        : t.stage?.code === 'needs_review'
          ? paint(useColor, ANSI.green, 'REV')
          : paint(useColor, ANSI.dim, 'IDLE')
    const wt = t.worktreeName ? ` [${truncateLine(t.worktreeName.split('·')[0], 14)}]` : ''
    lines.push(`${marker} ${idx + 1}. [${state}] ${truncateLine(t.title || t.id, maxTitle)}${wt}`)
  })
  return lines.join('\n')
}

/**
 * Format compact current status block for mobile screens.
 */
export function formatMobileStatusBlock(snap, { useColor = false, width = 54 } = {}) {
  const active = snap?.activeThread || null
  const pending = extractPendingActions(snap, active?.id)
  const title = truncateLine(active?.title || active?.id || '(无活动工单)', Math.max(20, width - 12))
  const wt = truncateLine(active?.worktreeName || active?.worktreeSelector || 'active', 26)
  const stateLabel = pending.isTurnRunning
    ? paint(useColor, ANSI.yellow, '思考/调度中')
    : pending.runningJobs.length > 0
      ? paint(useColor, ANSI.cyan, `后台 ${pending.runningJobs.length} 任务运行中`)
      : paint(useColor, ANSI.green, '空闲就绪')

  const lines = [
    `${paint(useColor, ANSI.bold, 'Super-Agent')} · ${stateLabel}`,
    `工单: ${title}  (${wt})`
  ]

  if (pending.runningJobs.length > 0) {
    for (const j of pending.runningJobs.slice(0, 5)) {
      const label = truncateLine(j.label || j.role || j.agentId || j.id, Math.max(18, width - 18))
      const sec = j.startedAt ? `${Math.max(0, Math.round((Date.now() - j.startedAt) / 1000))}s` : ''
      lines.push(`  • ${paint(useColor, ANSI.cyan, j.agentId || 'worker')} ${label} ${sec}`)
    }
  }
  if (pending.pendingDispatchMsg) {
    const items = pending.pendingDispatchMsg.dispatchApproval?.items || []
    lines.push(
      paint(useColor, ANSI.yellow, `! 待确认派发 (${items.length} 项)：输入 /y 放行，或 /n <理由> 取消`)
    )
  }
  if (pending.pendingAttentionMsg) {
    const q = truncateLine(pending.pendingAttentionMsg.attention?.question || '需你拍板', Math.max(20, width - 10))
    lines.push(paint(useColor, ANSI.magenta, `? 待拍板：${q}`))
    lines.push(paint(useColor, ANSI.dim, '  输入 /a <答复> 回复（/a! <答复> 顺便存入 memfw）'))
  }
  if (pending.pendingMemoryMsg) {
    const mp = pending.pendingMemoryMsg.memoryProposal
    const cnt = Array.isArray(mp?.items) ? mp.items.filter((x) => !x.committed).length : 0
    lines.push(
      paint(
        useColor,
        ANSI.green,
        `* 待确认 memfw 记忆 (${cnt} 条)：输入 /mem 查看，/mem-ok 写入，/mem-skip 跳过`
      )
    )
  }
  return lines.join('\n')
}

export function formatMobileHelpText({ useColor = false } = {}) {
  return [
    paint(useColor, ANSI.bold, 'Super-Agent 手机终端指令（Orca Mobile 适配）：'),
    '  直接输入文字    发送给 Super-Agent（桌面 .superagent 实时同步）',
    '  /t              列出工单（编号 1, 2, 3…）',
    '  /use <序号>     切换工单（如 /use 1）',
    '  /new [路径]     新建工单',
    '  /s              查看当前状态、后台 Worker 与待办确认',
    '  /y / /n [理由]  确认/拒绝派发（无待派发时自动对应 memfw 提案）',
    '  /a <内容>       回答拍板问题（/a! <内容> 同时写入 memfw）',
    '  /mem            查看待确认 memfw 记忆明细',
    '  /mem-ok         确认写入选中的非污点 memfw 记忆（含污点加 --force）',
    '  /mem-skip       跳过本次 memfw 记忆提案',
    '  /stop           中止当前回合与后台任务',
    '  /q              退出手机终端（后台任务继续运行）'
  ].join('\n')
}

/**
 * Interactive mobile-first terminal chat loop backed by `supervisor-control.sock`.
 */
export async function runMobileTui({
  invoke,
  stdin = process.stdin,
  stdout = process.stdout,
  initialThreadId = null,
  worktreeSelector = null,
  startNew = false,
  pollActiveMs = 1000,
  pollIdleMs = 3000
} = {}) {
  const useColor = Boolean(stdout?.isTTY)
  const getWidth = () => Math.max(36, Math.min(100, Number(stdout?.columns) || 54))
  const writeLine = (text = '') => {
    stdout.write(`${text}\n`)
  }

  let activeThreadId = initialThreadId || null
  let cachedThreads = []
  let disconnected = false
  let stopped = false
  let rlClosed = false
  let pollTimer = null
  let polling = false

  // Incremental diff cursors per thread to avoid re-printing old history
  const seenMsgState = new Map() // msgId -> { len, status, dispatchStatus, attKey, memStatus }
  const seenJobState = new Map() // jobId -> status

  const resetCursorsForSnapshot = (snap) => {
    seenMsgState.clear()
    seenJobState.clear()
    const msgs = Array.isArray(snap?.activeThread?.messages) ? snap.activeThread.messages : []
    for (const m of msgs) {
      if (!m?.id) continue
      seenMsgState.set(m.id, {
        len: String(m.content || '').length,
        status: m.status || '',
        dispatchStatus: m.dispatchApproval?.status || '',
        attKey: m.attention ? `${m.attention.answeredAt || 0}:${m.attention.dismissedAt || 0}` : '',
        memStatus: m.memoryProposal?.status || ''
      })
    }
    for (const j of Array.isArray(snap?.activeJobs) ? snap.activeJobs : []) {
      if (j?.id) seenJobState.set(j.id, j.status || '')
    }
  }

  const rl = readline.createInterface({
    input: stdin,
    output: stdout,
    prompt: paint(useColor, ANSI.cyan, 'sa> ')
  })
  const safePrompt = (preserveCursor = false) => {
    if (stopped || rlClosed) return
    try {
      rl.prompt(preserveCursor)
    } catch {
      rlClosed = true
    }
  }
  const bufferedLines = []
  let lineHandler = (line) => {
    bufferedLines.push(line)
  }
  rl.on('line', (line) => lineHandler(line))
  rl.on('close', () => {
    rlClosed = true
  })

  const emitAsyncNotice = (text) => {
    if (!text) return
    if (stdout?.isTTY) {
      readline.clearLine(stdout, 0)
      readline.cursorTo(stdout, 0)
    }
    writeLine(text)
    safePrompt(true)
  }

  const printRecentHistory = (snap, count = 3) => {
    const msgs = Array.isArray(snap?.activeThread?.messages) ? snap.activeThread.messages : []
    const recent = msgs.slice(-count)
    if (recent.length === 0) return
    writeLine(paint(useColor, ANSI.dim, `── 最近 ${recent.length} 条记录 ──`))
    for (const m of recent) {
      const roleTag =
        m.role === 'user'
          ? paint(useColor, ANSI.bold, '你')
          : paint(useColor, ANSI.green, 'Super-Agent')
      const body = String(m.content || '').trim()
      const preview = body.length > 420 ? `${body.slice(0, 420)}…` : body || `(${m.status || 'running'})`
      writeLine(`${roleTag}: ${preview}`)
    }
    writeLine(paint(useColor, ANSI.dim, '──────────────'))
  }

  const renderIncrementalUpdates = (snap) => {
    if (!snap?.activeThread) return
    const msgs = Array.isArray(snap.activeThread.messages) ? snap.activeThread.messages : []
    const blocks = []

    for (const m of msgs) {
      if (!m?.id) continue
      const prev = seenMsgState.get(m.id)
      const content = String(m.content || '')
      const status = m.status || ''
      const dispatchStatus = m.dispatchApproval?.status || ''
      const attKey = m.attention ? `${m.attention.answeredAt || 0}:${m.attention.dismissedAt || 0}` : ''
      const memStatus = m.memoryProposal?.status || ''

      if (!prev) {
        if (m.role === 'assistant' && content.trim()) {
          blocks.push(`${paint(useColor, ANSI.green, 'Super-Agent')}:\n${content.trim()}`)
        }
      } else if (m.role === 'assistant') {
        const grown = content.length > prev.len
        const finishedNow = status !== prev.status && status !== 'running' && status !== 'queued'
        if (finishedNow && content.trim()) {
          // Print newly arrived tail cleanly (or full reply if not printed yet)
          const delta = prev.len > 0 ? content.slice(prev.len) : content
          if (delta.trim()) {
            blocks.push(prev.len > 0 ? delta.trimEnd() : `${paint(useColor, ANSI.green, 'Super-Agent')}:\n${content.trim()}`)
          }
        } else if (grown && content.length - prev.len >= 40) {
          const delta = content.slice(prev.len)
          if (prev.len === 0) {
            blocks.push(`${paint(useColor, ANSI.green, 'Super-Agent')}:\n${delta.trimStart()}`)
          } else {
            blocks.push(delta)
          }
        }
      }

      if (dispatchStatus === 'pending' && prev?.dispatchStatus !== 'pending') {
        const items = m.dispatchApproval?.items || []
        const summary = items.map((it) => `${it.agentId || 'worker'}:${truncateLine(it.label || it.role || '', 24)}`).join(', ')
        blocks.push(
          paint(useColor, ANSI.yellow, `[待确认派发] ${summary || `${items.length} 项`}\n  输入 /y 确认派发 · /n <理由> 取消`)
        )
      }
      if (m.attention && !m.attention.answeredAt && !m.attention.dismissedAt && (!prev || prev.attKey !== attKey)) {
        blocks.push(
          paint(
            useColor,
            ANSI.magenta,
            `[需你拍板] ${m.attention.question || '请确认下一步'}\n  输入 /a <答复> 继续（/a! <答复> 并存入 memfw）`
          )
        )
      }
      if (memStatus === 'pending' && prev?.memStatus !== 'pending') {
        const cnt = Array.isArray(m.memoryProposal?.items) ? m.memoryProposal.items.filter((x) => !x.committed).length : 0
        blocks.push(
          paint(useColor, ANSI.green, `[待确认 memfw] 共 ${cnt} 条记忆草案 · 输入 /mem 查看，/mem-ok 写入，/mem-skip 跳过`)
        )
      }

      seenMsgState.set(m.id, {
        len:
          m.role === 'assistant' && prev && content.length > prev.len && content.length - prev.len < 40 && (status === 'running' || status === 'queued')
            ? prev.len
            : content.length,
        status,
        dispatchStatus,
        attKey,
        memStatus
      })
    }

    const jobs = (Array.isArray(snap.activeJobs) ? snap.activeJobs : []).filter(
      (j) => j && (!activeThreadId || j.threadId === activeThreadId)
    )
    for (const j of jobs) {
      const prevSt = seenJobState.get(j.id)
      if (prevSt !== j.status) {
        const tag =
          j.status === 'running'
            ? paint(useColor, ANSI.cyan, 'RUN')
            : j.status === 'done'
              ? paint(useColor, ANSI.green, 'DONE')
              : paint(useColor, ANSI.red, String(j.status || 'END').toUpperCase())
        blocks.push(`  [worker ${tag}] ${j.agentId || 'agent'} · ${truncateLine(j.label || j.role || j.id, 36)}`)
        seenJobState.set(j.id, j.status)
      }
    }

    if (blocks.length > 0) {
      emitAsyncNotice(blocks.join('\n'))
    }
  }

  const schedulePoll = (isActive) => {
    if (stopped) return
    if (pollTimer) clearTimeout(pollTimer)
    pollTimer = setTimeout(runPollTick, isActive ? pollActiveMs : pollIdleMs)
    pollTimer.unref?.()
  }

  const runPollTick = async () => {
    if (stopped || polling) return
    polling = true
    let busy = false
    try {
      const snap = await invoke('snapshot', { threadId: activeThreadId })
      if (disconnected) {
        disconnected = false
        emitAsyncNotice(paint(useColor, ANSI.green, '[已重新连接 Super-Agent，热更新同步完成]'))
      }
      if (!activeThreadId && snap?.activeThread?.id) {
        activeThreadId = snap.activeThread.id
      }
      renderIncrementalUpdates(snap)
      const pending = extractPendingActions(snap, activeThreadId)
      busy = pending.isTurnRunning || pending.runningJobs.length > 0
    } catch {
      if (!disconnected) {
        disconnected = true
        emitAsyncNotice(paint(useColor, ANSI.yellow, '[连接中断：如正在热更新 Conductor，将自动重连…]'))
      }
      busy = true
    } finally {
      polling = false
      schedulePoll(busy)
    }
  }

  // Initial connect & bootstrap
  try {
    if (startNew) {
      const created = await invoke('newThread', { worktreeSelector: worktreeSelector || 'active' })
      activeThreadId = created?.threadId || null
    }
    const listRes = await invoke('listThreads')
    cachedThreads = Array.isArray(listRes?.threads) ? listRes.threads : []
    if (!activeThreadId) {
      activeThreadId = listRes?.activeThreadId || cachedThreads[0]?.id || null
    }
    const snap = await invoke('snapshot', { threadId: activeThreadId })
    if (snap?.activeThread?.id) activeThreadId = snap.activeThread.id
    resetCursorsForSnapshot(snap)
    writeLine(formatMobileStatusBlock(snap, { useColor, width: getWidth() }))
    printRecentHistory(snap, 3)
    writeLine(paint(useColor, ANSI.dim, '输入消息直接对话，输入 /h 查看手机快捷指令，/q 退出。'))
  } catch (err) {
    writeLine(paint(useColor, ANSI.red, `[sa-ctl chat] 无法连接本地 Super-Agent: ${err?.message || err}`))
    rl.close()
    return { ok: false }
  }

  schedulePoll(false)
  safePrompt(false)

  return await new Promise((resolve) => {
    let lineQueue = Promise.resolve()
    const finish = () => {
      if (stopped) return
      stopped = true
      if (pollTimer) {
        clearTimeout(pollTimer)
        pollTimer = null
      }
      if (!rlClosed) {
        rlClosed = true
        try { rl.close() } catch {}
      }
      resolve({ ok: true, threadId: activeThreadId })
    }

    rl.on('close', () => {
      rlClosed = true
      lineQueue.finally(() => finish())
    })
    rl.on('SIGINT', () => {
      writeLine('')
      finish()
    })

    const handleInputLine = async (rawLine) => {
      if (stopped) return
      const parsed = parseMobileReplCommand(rawLine)
      if (parsed.kind === 'empty') {
        safePrompt(false)
        return
      }
      if (parsed.kind === 'quit') {
        writeLine(paint(useColor, ANSI.dim, '已退出手机终端（后台 Worker 仍继续在 Mac 上运行）。'))
        finish()
        return
      }
      if (parsed.kind === 'help') {
        writeLine(formatMobileHelpText({ useColor }))
        safePrompt(false)
        return
      }

      try {
        if (parsed.kind === 'status') {
          const snap = await invoke('snapshot', { threadId: activeThreadId, refresh: true })
          writeLine(formatMobileStatusBlock(snap, { useColor, width: getWidth() }))
        } else if (parsed.kind === 'threads') {
          const res = await invoke('listThreads')
          cachedThreads = Array.isArray(res?.threads) ? res.threads : []
          writeLine(formatMobileThreadList(res, activeThreadId, { useColor, width: getWidth() }))
        } else if (parsed.kind === 'use') {
          if (!parsed.target) {
            writeLine('用法: /use <序号或 threadId>（先输 /t 看列表）')
          } else {
            if (cachedThreads.length === 0) {
              const res = await invoke('listThreads')
              cachedThreads = Array.isArray(res?.threads) ? res.threads : []
            }
            const idx = /^\d+$/.test(parsed.target) ? Number(parsed.target) - 1 : -1
            const picked = idx >= 0 ? cachedThreads[idx] : cachedThreads.find((t) => t.id === parsed.target || t.id.startsWith(parsed.target))
            const targetId = picked?.id || parsed.target
            const snap = await invoke('snapshot', { threadId: targetId })
            if (!snap?.activeThread) {
              writeLine(paint(useColor, ANSI.red, `未找到工单: ${parsed.target}`))
            } else {
              activeThreadId = snap.activeThread.id
              resetCursorsForSnapshot(snap)
              writeLine(formatMobileStatusBlock(snap, { useColor, width: getWidth() }))
              printRecentHistory(snap, 3)
            }
          }
        } else if (parsed.kind === 'new') {
          const res = await invoke('newThread', { worktreeSelector: parsed.worktree || worktreeSelector || 'active' })
          if (res?.threadId) {
            activeThreadId = res.threadId
            resetCursorsForSnapshot(res.snapshot)
            writeLine(paint(useColor, ANSI.green, `已新建工单: ${res.threadId}`))
            writeLine(formatMobileStatusBlock(res.snapshot, { useColor, width: getWidth() }))
          }
        } else if (parsed.kind === 'confirm') {
          const snap = await invoke('snapshot', { threadId: activeThreadId })
          const pending = extractPendingActions(snap, activeThreadId)
          if (pending.pendingDispatchMsg) {
            const res = await invoke('confirmDispatch', { threadId: activeThreadId, rememberRole: parsed.remember })
            writeLine(res?.ok ? paint(useColor, ANSI.green, '已确认派发，后台开始执行…') : paint(useColor, ANSI.red, res?.error || '确认失败'))
            schedulePoll(true)
          } else if (pending.pendingMemoryMsg) {
            const mp = pending.pendingMemoryMsg.memoryProposal
            const safeItems = (mp.items || []).map((it) => ({
              ...it,
              selected: !it.committed && !it.tainted && it.selected !== false
            }))
            const res = await invoke('confirmMemfwProposal', {
              threadId: activeThreadId,
              msgId: pending.pendingMemoryMsg.id,
              proposalId: mp.id,
              items: safeItems,
              allowTaintedConfirm: false
            })
            writeLine(
              res?.ok
                ? paint(useColor, ANSI.green, `已写入 memfw ${res.writtenCount || 0} 条`)
                : paint(useColor, ANSI.red, res?.error || '写入失败')
            )
          } else {
            writeLine('当前没有待确认的派发或记忆提案。')
          }
        } else if (parsed.kind === 'reject') {
          const snap = await invoke('snapshot', { threadId: activeThreadId })
          const pending = extractPendingActions(snap, activeThreadId)
          if (pending.pendingDispatchMsg) {
            const res = await invoke('rejectDispatch', { threadId: activeThreadId, reason: parsed.reason })
            writeLine(res?.ok ? paint(useColor, ANSI.yellow, '已取消本次派发。') : paint(useColor, ANSI.red, res?.error || '取消失败'))
          } else if (pending.pendingMemoryMsg) {
            const mp = pending.pendingMemoryMsg.memoryProposal
            const res = await invoke('dismissMemfwProposal', {
              threadId: activeThreadId,
              msgId: pending.pendingMemoryMsg.id,
              proposalId: mp.id
            })
            writeLine(res?.ok ? paint(useColor, ANSI.yellow, '已跳过本次 memfw 记忆提案。') : paint(useColor, ANSI.red, res?.error || '跳过失败'))
          } else {
            writeLine('当前没有可拒绝的派发或记忆提案。')
          }
        } else if (parsed.kind === 'answer') {
          if (!parsed.text) {
            writeLine('用法: /a <你的拍板决定>  （或 /a! <内容> 顺便存入 memfw）')
          } else {
            const res = await invoke('answerAttention', {
              threadId: activeThreadId,
              answer: parsed.text,
              saveToMemfw: parsed.saveToMemfw
            })
            writeLine(res?.ok ? paint(useColor, ANSI.green, '已提交拍板答复，Super-Agent 继续推进…') : paint(useColor, ANSI.red, res?.error || '提交失败'))
            schedulePoll(true)
          }
        } else if (parsed.kind === 'mem_show') {
          const snap = await invoke('snapshot', { threadId: activeThreadId })
          const pending = extractPendingActions(snap, activeThreadId)
          if (!pending.pendingMemoryMsg) {
            writeLine('当前无待确认的 memfw 记忆提案。')
          } else {
            const mp = pending.pendingMemoryMsg.memoryProposal
            writeLine(paint(useColor, ANSI.bold, `待确认 memfw 提案 (${mp.id})：`))
            for (const [i, it] of (mp.items || []).entries()) {
              const flag = it.committed ? '[已写]' : it.tainted ? '[污点!]' : it.selected !== false ? '[选]' : '[ ]'
              writeLine(`  ${i + 1}. ${flag} (${it.destination || 'memfw'}/${it.type}) ${it.title}`)
              writeLine(`     ${truncateLine(it.body, Math.max(24, getWidth() - 6))}`)
            }
            writeLine(paint(useColor, ANSI.dim, '输入 /mem-ok 写入选中安全项，/mem-skip 跳过'))
          }
        } else if (parsed.kind === 'mem_confirm') {
          const snap = await invoke('snapshot', { threadId: activeThreadId })
          const pending = extractPendingActions(snap, activeThreadId)
          if (!pending.pendingMemoryMsg) {
            writeLine('当前无待确认的 memfw 记忆提案。')
          } else {
            const mp = pending.pendingMemoryMsg.memoryProposal
            const items = (mp.items || []).map((it) => ({
              ...it,
              selected: !it.committed && (parsed.allowTainted ? true : !it.tainted && it.selected !== false)
            }))
            const res = await invoke('confirmMemfwProposal', {
              threadId: activeThreadId,
              msgId: pending.pendingMemoryMsg.id,
              proposalId: mp.id,
              items,
              allowTaintedConfirm: Boolean(parsed.allowTainted)
            })
            writeLine(
              res?.ok
                ? paint(useColor, ANSI.green, `已确认写入 ${res.writtenCount || 0} 条${res.blockedTaintedIds?.length ? `（跳过 ${res.blockedTaintedIds.length} 条污点项）` : ''}`)
                : paint(useColor, ANSI.red, res?.error || '写入失败')
            )
          }
        } else if (parsed.kind === 'mem_dismiss') {
          const snap = await invoke('snapshot', { threadId: activeThreadId })
          const pending = extractPendingActions(snap, activeThreadId)
          if (!pending.pendingMemoryMsg) {
            writeLine('当前无待确认的 memfw 记忆提案。')
          } else {
            const mp = pending.pendingMemoryMsg.memoryProposal
            const res = await invoke('dismissMemfwProposal', {
              threadId: activeThreadId,
              msgId: pending.pendingMemoryMsg.id,
              proposalId: mp.id
            })
            writeLine(res?.ok ? paint(useColor, ANSI.yellow, '已跳过本次记忆提案。') : paint(useColor, ANSI.red, res?.error || '跳过失败'))
          }
        } else if (parsed.kind === 'stop') {
          await invoke('cancel', { threadId: activeThreadId || '' }).catch(() => {})
          await invoke('cancelAllJobs', { threadId: activeThreadId || null }).catch(() => {})
          writeLine(paint(useColor, ANSI.yellow, '已发送停止指令（当前回合 + 后台 Worker）。'))
        } else if (parsed.kind === 'chat') {
          const sent = await invoke('send', {
            threadId: activeThreadId,
            text: parsed.text,
            worktreeSelector: !activeThreadId ? worktreeSelector || 'active' : undefined
          })
          if (sent?.threadId) activeThreadId = sent.threadId
          writeLine(paint(useColor, ANSI.dim, '…已发送给 Super-Agent（桌面端同步中）'))
          schedulePoll(true)
        }
      } catch (err) {
        writeLine(paint(useColor, ANSI.red, `[错误] ${err?.message || err}`))
      }

      safePrompt(false)
    }

    const enqueueLine = (rawLine) => {
      lineQueue = lineQueue.then(() => handleInputLine(rawLine)).catch(() => {})
    }
    lineHandler = enqueueLine
    for (const queued of bufferedLines.splice(0)) {
      enqueueLine(queued)
    }
    if (rlClosed) {
      lineQueue.finally(() => finish())
    }
  })
}
