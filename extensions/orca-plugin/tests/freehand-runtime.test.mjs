import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  buildFreehandSystemPrompt,
  classifyBashStep,
  clearThreadMemoryFile,
  compactFreehandLoopMessages,
  computeTicketStage,
  ensureThreadWorkspace,
  extractPartialReplyStream,
  extractStructuredTraceEvents,
  formatMeter,
  parseFreehandAction,
  parseFreehandActions,
  parseSaWorkerMetadata,
  readThreadMemoryFile,
  resolveAdaptiveTimeoutPolicy,
  runFreehandBash,
  sanitizeFreehandShellCommand,
  statThreadMemoryFile,
  validateDispatcherCommand,
  writeThreadMemoryFile
} from '../worker/orchestrator/freehand-runtime.mjs'
import { computeStatusBarPayload } from '../worker/main.mjs'
import { createSupervisorChatManager } from '../worker/orchestrator/supervisor-chat.mjs'
import { loadRoutingPolicy, pickBestAgent, saveRoutingPolicy } from '../worker/orchestrator/super-agent.mjs'

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sa-freehand-test-'))
}

test('buildFreehandSystemPrompt stays minimalist (~200 words) and exposes all 4 Freehand primitives', () => {
  const prompt = buildFreehandSystemPrompt({
    worktreeName: 'DemoApp',
    worktreePath: '/tmp/DemoApp',
    memoryFile: '/tmp/threads/t1/memory.md',
    scratchDir: '/tmp/threads/t1/scratch'
  })
  const wordCount = prompt.split(/\s+/).filter(Boolean).length
  assert.ok(wordCount <= 260, `Freehand prompt should stay concise, got ${wordCount} words`)
  assert.match(prompt, /"action":"bash"/)
  assert.match(prompt, /"action":"reply"/)
  assert.match(prompt, /\$SA_MEMORY_FILE/)
  assert.match(prompt, /sa-worker/)
  assert.match(prompt, /\[METER\]/)
})

test('parseFreehandAction handles bash with clamped timeout_s, reply, legacy delegate, and prose', () => {
  const b1 = parseFreehandAction('```json\n{"action":"bash","command":"git status -sb","timeout_s":3,"label":"查状态"}\n```')
  assert.equal(b1.action, 'bash')
  assert.equal(b1.command, 'git status -sb')
  assert.equal(b1.timeoutSec, 5) // clamped min
  assert.equal(b1.label, '查状态')

  const b2 = parseFreehandAction('{"action":"bash","command":"sa-worker --list","timeout_s":9999}')
  assert.equal(b2.timeoutSec, 7200) // clamped max (2h adaptive ceiling)

  const bAuto = parseFreehandAction('{"action":"bash","command":"sa-worker --role implement \\"hi\\"","timeout_s":"auto"}')
  assert.equal(bAuto.timeoutSec, null)

  const r = parseFreehandAction('{"action":"reply","content":"完成"}')
  assert.deepEqual(r, { action: 'reply', content: '完成' })

  const prose = parseFreehandAction('直接用自然语言回答')
  assert.deepEqual(prose, { action: 'reply', content: '直接用自然语言回答' })

  const stepMeta = classifyBashStep('sa-worker --agent claude "review diff"')
  assert.equal(stepMeta.isWorker, true)
  assert.match(stepMeta.agentLabel, /claude/)
})

test('formatMeter reports step, elapsed, ctx, memory, and top non-depleted CodexBar quotas', () => {
  const line = formatMeter({
    step: 3,
    maxSteps: 15,
    elapsedMs: 14200,
    ctxChars: 4250,
    memoryBytes: 512,
    memoryLines: 14,
    roster: [
      { id: 'claude', available: true, depleted: false, remainingPct: 91 },
      { id: 'cursor', available: true, depleted: true, remainingPct: 0 },
      { id: 'codex', available: true, depleted: false, remainingPct: 82 }
    ]
  })
  assert.match(line, /step=3\/15/)
  assert.match(line, /elapsed=14s/)
  assert.match(line, /ctx=4\.3k chars/)
  assert.match(line, /memory=512B \(14L\)/)
  assert.match(line, /claude:91%, codex:82%/)
  assert.doesNotMatch(line, /cursor/)
})

test('runFreehandBash writes editable $SA_MEMORY_FILE, archives huge output to scratch, and enforces timeout/abort', async () => {
  const baseDir = makeTmpDir()
  const ws = ensureThreadWorkspace('th_test', baseDir)
  assert.equal(fs.statSync(ws.memoryFile).mode & 0o777, 0o600)

  // 1. Model edits its own memory file directly through bash
  const r1 = await runFreehandBash({
    command: 'printf "## Decisions\\n- Use Freehand\\n" > "$SA_MEMORY_FILE" && echo "mem-ok"',
    cwd: baseDir,
    timeoutSec: 15,
    stepIndex: 1,
    memoryFile: ws.memoryFile,
    scratchDir: ws.scratchDir,
    rosterFile: ws.rosterFile
  })
  assert.equal(r1.ok, true)
  assert.equal(r1.output, 'mem-ok')
  const mem = readThreadMemoryFile('th_test', baseDir)
  assert.match(mem.content, /Use Freehand/)
  assert.ok(mem.bytes > 10)

  // Clear memory works cleanly
  clearThreadMemoryFile('th_test', baseDir)
  assert.equal(readThreadMemoryFile('th_test', baseDir).bytes, 0)

  // 2. Huge output gets saved to scratchDir/step-2.log and truncated inline
  const r2 = await runFreehandBash({
    command: 'node -e "console.log(\'A\'.repeat(12000))"',
    cwd: baseDir,
    timeoutSec: 15,
    stepIndex: 2,
    memoryFile: ws.memoryFile,
    scratchDir: ws.scratchDir,
    rosterFile: ws.rosterFile
  })
  assert.equal(r2.ok, true)
  assert.ok(r2.logPath && fs.existsSync(r2.logPath))
  assert.match(r2.output, /truncated/)

  // 3. AbortSignal cancels cleanly
  const ac = new AbortController()
  const p3 = runFreehandBash({
    command: 'sleep 10',
    cwd: baseDir,
    timeoutSec: 30,
    stepIndex: 3,
    memoryFile: ws.memoryFile,
    scratchDir: ws.scratchDir,
    rosterFile: ws.rosterFile,
    signal: ac.signal
  })
  await new Promise((r) => setTimeout(r, 80))
  ac.abort()
  const r3 = await p3
  assert.equal(r3.ok, false)
  assert.equal(r3.cancelled, true)
})

test('Freehand multi-step supervisor loop executes bash, updates editable memory + Meter, and replies cleanly', async () => {
  const baseDir = makeTmpDir()
  const storePath = path.join(baseDir, 'threads.json')
  const threadsBaseDir = path.join(baseDir, 'threads')
  const seenUserMsgs = []
  let turn = 0

  const mgr = createSupervisorChatManager({
    storePath,
    threadsBaseDir,
    maxFreehandSteps: 6,
    superAgent: {
      refreshEnvironment: async () => {},
      getSnapshot: () => ({
        roster: [
          { id: 'claude', label: 'Claude', vendor: 'anthropic', orcaAgent: 'claude', available: true, depleted: false, remainingPct: 91, roles: ['review'] },
          { id: 'codex', label: 'Codex', vendor: 'openai', orcaAgent: 'codex', available: true, depleted: false, remainingPct: 82, roles: ['implement'] }
        ],
        worktrees: [{ id: 'wt1', displayName: 'DemoApp', branch: 'main', path: baseDir }],
        projects: [],
        policy: { quotaHardStopPct: 95 },
        circuitBreaker: { tripped: false }
      })
    },
    diffStatReader: async () => ' worker/freehand-runtime.mjs | 42 ++++++++\n 1 file changed',
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body)
      seenUserMsgs.push(body.messages.at(-1)?.content || '')
      turn += 1
      if (turn === 1) {
        return {
          ok: true,
          json: async () => ({
            choices: [{
              message: {
                content: JSON.stringify({
                  action: 'bash',
                  command: 'printf "key=v41\\n" > "$SA_MEMORY_FILE" && echo "checked repo"',
                  timeout_s: 30,
                  label: '检查仓库并写记忆'
                })
              }
            }]
          })
        }
      }
      return {
        ok: true,
        json: async () => ({
          choices: [{
            message: {
              content: JSON.stringify({
                action: 'reply',
                content: '已完成检查并记录关键状态到自管记忆文件。'
              })
            }
          }]
        })
      }
    }
  })

  const sent = await mgr.sendMessage({ text: '检查当前仓库', worktreeSelector: 'id:wt1', engine: 'freehand' })
  const deadline = Date.now() + 4000
  let snap = null
  while (Date.now() < deadline) {
    snap = mgr.getSnapshot(sent.threadId)
    if (!snap.runningThreadIds.includes(sent.threadId)) break
    await new Promise((r) => setTimeout(r, 20))
  }

  assert.ok(snap && !snap.runningThreadIds.includes(sent.threadId))
  const asst = snap.activeThread.messages[1]
  assert.equal(asst.status, 'done')
  assert.equal(asst.engine, 'freehand')
  assert.equal(asst.delegations.length, 1)
  assert.equal(asst.delegations[0].title, '检查仓库并写记忆')
  assert.equal(asst.delegations[0].exitCode, 0)
  assert.match(asst.diffStat, /freehand-runtime\.mjs/)
  assert.ok(asst.meter && asst.meter.bashCalls === 1 && asst.meter.memoryBytes > 0)

  // Step 2 prompt must have received the live [METER] reflecting updated memoryBytes > 0
  assert.match(seenUserMsgs[0], /\[METER\] step=1\/6/)
  assert.match(seenUserMsgs[1], /\[BASH exit=0/)
  assert.match(seenUserMsgs[1], /memory=8B/)

  // readMemory RPC reflects model-written file
  const mem = mgr.readMemory(sent.threadId)
  assert.equal(mem.content.trim(), 'key=v41')

  mgr.stop()
})

test('Freehand loop synthesizes final summary cleanly when step budget is exhausted', async () => {
  const baseDir = makeTmpDir()
  const mgr = createSupervisorChatManager({
    storePath: path.join(baseDir, 'threads.json'),
    threadsBaseDir: path.join(baseDir, 'threads'),
    maxFreehandSteps: 2,
    superAgent: {
      refreshEnvironment: async () => {},
      getSnapshot: () => ({
        roster: [],
        worktrees: [{ id: 'wt1', displayName: 'DemoApp', branch: 'main', path: baseDir }],
        projects: [],
        policy: {},
        circuitBreaker: { tripped: false }
      })
    },
    diffStatReader: async () => '',
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body)
      const last = body.messages.at(-1)?.content || ''
      if (last.includes('Step budget reached')) {
        return {
          ok: true,
          json: async () => ({
            choices: [{ message: { content: JSON.stringify({ action: 'reply', content: '步数已达上限，已完成 2 步探测。' }) } }]
          })
        }
      }
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify({ action: 'bash', command: 'echo step-ok', timeout_s: 15 }) } }]
        })
      }
    }
  })

  const sent = await mgr.sendMessage({ text: '探索仓库', engine: 'freehand' })
  const deadline = Date.now() + 4000
  let snap = null
  while (Date.now() < deadline) {
    snap = mgr.getSnapshot(sent.threadId)
    if (!snap.runningThreadIds.includes(sent.threadId)) break
    await new Promise((r) => setTimeout(r, 20))
  }

  const asst = snap.activeThread.messages[1]
  assert.equal(asst.status, 'done')
  assert.equal(asst.delegations.length, 2)
  assert.match(asst.content, /步数已达上限/)
  mgr.stop()
})

test('writeThreadMemoryFile, statThreadMemoryFile, and compactFreehandLoopMessages keep context bounded', () => {
  const baseDir = makeTmpDir()
  const w = writeThreadMemoryFile('th_mem', '## Constraints\n- Keep zero popup tabs\n', baseDir)
  assert.equal(w.ok, true)
  assert.equal(fs.statSync(w.path).mode & 0o777, 0o600)
  const st = statThreadMemoryFile('th_mem', baseDir)
  assert.equal(st.bytes, w.bytes)

  const msgs = [
    { role: 'user', content: '[Editable Memory File]\nkeep me' },
    { role: 'user', content: 'original user goal' },
    { role: 'assistant', content: '{"action":"bash","command":"cmd1"}' },
    { role: 'user', content: '[BASH exit=0 elapsed=1s]\n' + 'X'.repeat(3000), _logPath: '/tmp/step-1.log' },
    { role: 'assistant', content: '{"action":"bash","command":"cmd2"}' },
    { role: 'user', content: '[BASH exit=0 elapsed=1s]\nstep2-out' },
    { role: 'assistant', content: '{"action":"bash","command":"cmd3"}' },
    { role: 'user', content: '[BASH exit=0 elapsed=1s]\nstep3-out' }
  ]
  compactFreehandLoopMessages(msgs, { keepRecentResults: 2 })
  assert.equal(msgs[0].content, '[Editable Memory File]\nkeep me')
  assert.equal(msgs[1].content, 'original user goal')
  assert.match(msgs[3].content, /compacted earlier tool output/)
  assert.match(msgs[3].content, /\/tmp\/step-1\.log/)
  assert.match(msgs[5].content, /step2-out/)
  assert.match(msgs[7].content, /step3-out/)
})

test('supervisor writeMemory and retryLastTurn work cleanly end-to-end', async () => {
  const baseDir = makeTmpDir()
  let calls = 0
  const mgr = createSupervisorChatManager({
    storePath: path.join(baseDir, 'threads.json'),
    threadsBaseDir: path.join(baseDir, 'threads'),
    superAgent: {
      refreshEnvironment: async () => {},
      getSnapshot: () => ({
        roster: [],
        worktrees: [{ id: 'wt1', displayName: 'DemoApp', branch: 'main', path: baseDir }],
        projects: [],
        policy: {},
        circuitBreaker: { tripped: false }
      })
    },
    diffStatReader: async () => '',
    fetchImpl: async () => {
      calls += 1
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify({ action: 'reply', content: `reply #${calls}` }) } }]
        })
      }
    }
  })

  const sent = await mgr.sendMessage({ text: '分析架构', engine: 'freehand' })
  while (mgr.getSnapshot(sent.threadId).runningThreadIds.includes(sent.threadId)) {
    await new Promise((r) => setTimeout(r, 15))
  }
  assert.equal(mgr.getSnapshot(sent.threadId).activeThread.messages[1].content, 'reply #1')

  const wm = mgr.writeMemory(sent.threadId, 'Pinned rule: zero bloat')
  assert.equal(wm.ok, true)
  assert.equal(mgr.readMemory(sent.threadId).content, 'Pinned rule: zero bloat')

  await mgr.retryLastTurn(sent.threadId)
  while (mgr.getSnapshot(sent.threadId).runningThreadIds.includes(sent.threadId)) {
    await new Promise((r) => setTimeout(r, 15))
  }
  const snap2 = mgr.getSnapshot(sent.threadId)
  assert.equal(snap2.activeThread.messages.length, 2)
  assert.equal(snap2.activeThread.messages[1].content, 'reply #2')
  mgr.stop()
})

test('roleBindings persist 0600, drive pickBestAgent with depleted fallback, and appear in Freehand prompt', () => {
  const baseDir = makeTmpDir()
  const policyPath = path.join(baseDir, 'routing-policy.json')

  const saved = saveRoutingPolicy(
    { roleBindings: { architect: 'claude', implement: 'glm-53', research: 'manus-research' } },
    policyPath
  )
  assert.equal(fs.statSync(policyPath).mode & 0o777, 0o600)
  assert.equal(saved.roleBindings.architect, 'claude')
  assert.equal(saved.roleBindings.implement, 'glm-53')
  assert.equal(saved.roleBindings.review, 'auto')

  const loaded = loadRoutingPolicy(policyPath)
  assert.equal(loaded.roleBindings.research, 'manus-research')

  const roster = [
    { id: 'codex', vendor: 'openai', available: true, depleted: false, score: 95, roles: ['implement', 'review', 'debug'] },
    { id: 'claude', vendor: 'anthropic', available: true, depleted: false, score: 80, roles: ['architect', 'implement', 'review'] },
    { id: 'glm-53', vendor: 'zhipu', available: true, depleted: false, score: 70, roles: ['implement', 'review'] },
    { id: 'manus-research', vendor: 'manus', cloudOnly: true, available: true, depleted: false, score: 60, roles: ['research'] }
  ]

  // Pinned implement -> picks glm-53 even though codex has higher raw score
  assert.equal(pickBestAgent(roster, { role: 'implement', policy: loaded }).id, 'glm-53')
  // Pinned research -> allows explicit cloud-only manus-research
  assert.equal(pickBestAgent(roster, { role: 'research', policy: loaded }).id, 'manus-research')
  // If pinned glm-53 is depleted -> automatically falls back to healthy codex
  const depletedRoster = roster.map((a) => (a.id === 'glm-53' ? { ...a, depleted: true } : a))
  assert.equal(pickBestAgent(depletedRoster, { role: 'implement', policy: loaded }).id, 'codex')

  // Prompt injects concise pinned role line only when customized
  const promptPinned = buildFreehandSystemPrompt({
    worktreeName: 'DemoApp',
    worktreePath: '/tmp/DemoApp',
    memoryFile: '/tmp/m.md',
    scratchDir: '/tmp/s',
    roleBindings: loaded.roleBindings
  })
  assert.match(promptPinned, /Pinned role bindings.*architect=claude.*implement=glm-53/)
  assert.ok(promptPinned.split(/\s+/).length <= 320)
})

test('parseFreehandAction parses DeepSeek-1214 native DSML XML bash & reply tool calls', () => {
  const dsmlBash = `<｜｜DSML｜｜ calls>
<｜｜DSML｜｜ invoke name="bash">
<｜｜DSML｜｜ parameter name="command" string="true">cd /tmp &amp;&amp; ls -la</｜｜DSML｜｜ parameter>
<｜｜DSML｜｜ parameter name="timeout_s" string="false">60</｜｜DSML｜｜ parameter>
<｜｜DSML｜｜ parameter name="label" string="true">查看项目结构与README</｜｜DSML｜｜ parameter>
</｜｜DSML｜｜ invoke>
</｜｜DSML｜｜ calls>`
  const parsed = parseFreehandAction(dsmlBash)
  assert.deepEqual(parsed, {
    action: 'bash',
    command: 'cd /tmp && ls -la',
    timeoutSec: 60,
    label: '查看项目结构与README'
  })

  const dsmlReply = `<｜DSML｜invoke name="reply"><｜DSML｜parameter name="content">已完成分析。</｜DSML｜parameter></｜DSML｜invoke>`
  assert.deepEqual(parseFreehandAction(dsmlReply), {
    action: 'reply',
    content: '已完成分析。'
  })
})

test('validateDispatcherCommand blocks direct repo reading/editing and enforces pure-dispatcher delegation', async () => {
  // Allowed: sa-worker, sa-fleet, and $SA_MEMORY_FILE / $SA_SCRATCH_DIR operations
  assert.equal(validateDispatcherCommand('sa-worker --agent auto --role research "检查 README 和 git log"').ok, true)
  assert.equal(validateDispatcherCommand('sa-fleet --host mac-mini "uptime && df -h"').ok, true)
  assert.equal(validateDispatcherCommand('cat "$SA_MEMORY_FILE"').ok, true)
  assert.equal(validateDispatcherCommand('tail -n 60 "$SA_SCRATCH_DIR/step-1.log"').ok, true)
  assert.equal(validateDispatcherCommand('cat <<\'EOF\' > "$SA_MEMORY_FILE"\n- keep clean\nEOF').ok, true)
  assert.equal(validateDispatcherCommand('cat << \'EOF\' > "$SA_SCRATCH_DIR/brief.md"\n# brief\nEOF').ok, true)
  assert.equal(validateDispatcherCommand('cat <<- "EOF" >> "$SA_SCRATCH_DIR/notes.md"\nhi\nEOF').ok, true)
  assert.equal(validateDispatcherCommand('mkdir -p "$SA_SCRATCH_DIR"').ok, true)

  // Blocked: direct repo inspection / editing
  assert.equal(validateDispatcherCommand('cd /tmp/workspace/sample-app && ls -la && git log --oneline -15 && cat README*').ok, false)
  assert.equal(validateDispatcherCommand('rg -n "Hermes" src/').ok, false)
  assert.equal(validateDispatcherCommand('cat package.json').ok, false)
  assert.equal(validateDispatcherCommand('sa-worker --role research "ok" && git diff').ok, false)

  // End-to-end loop: direct repo read is intercepted without spawning bashRunner, nudging model to use sa-worker
  const baseDir = makeTmpDir()
  const executedCmds = []
  let turn = 0
  const mgr = createSupervisorChatManager({
    storePath: path.join(baseDir, 'threads.json'),
    threadsBaseDir: path.join(baseDir, 'threads'),
    superAgent: {
      refreshEnvironment: async () => {},
      getSnapshot: () => ({
        roster: [],
        worktrees: [{ id: 'wt1', displayName: 'sample-app', branch: 'main', path: baseDir }],
        projects: [],
        policy: {},
        circuitBreaker: { tripped: false }
      })
    },
    diffStatReader: async () => '',
    fetchImpl: async (_url, init) => {
      turn += 1
      const body = JSON.parse(init.body)
      if (turn === 1) {
        return {
          ok: true,
          json: async () => ({
            choices: [{ message: { content: JSON.stringify({ action: 'bash', command: 'ls -la && cat README.md' }) } }]
          })
        }
      }
      if (turn === 2) {
        assert.match(body.messages.at(-1).content, /DISPATCHER_POLICY/)
        return {
          ok: true,
          json: async () => ({
            choices: [{
              message: {
                content: JSON.stringify({
                  action: 'bash',
                  command: 'sa-worker --agent auto --role research "只读盘点 sample-app 结构"',
                  label: '派发调研 Agent 盘点项目'
                })
              }
            }]
          })
        }
      }
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify({ action: 'reply', content: '已通过专业调研 Agent 完成盘点。' }) } }]
        })
      }
    },
    bashRunner: async ({ command }) => {
      executedCmds.push(command)
      return { ok: true, exitCode: 0, output: '调研完成：共 4 个模块', elapsedMs: 50 }
    }
  })

  const sent = await mgr.sendMessage({ text: '重构这个项目', worktreeSelector: 'id:wt1' })
  while (mgr.getSnapshot(sent.threadId).runningThreadIds.includes(sent.threadId)) {
    await new Promise((r) => setTimeout(r, 15))
  }
  const asst = mgr.getSnapshot(sent.threadId).activeThread.messages[1]
  assert.equal(asst.status, 'done')
  assert.equal(executedCmds.length, 1)
  assert.match(executedCmds[0], /^sa-worker /)
  assert.equal(asst.delegations.length, 1)
  assert.equal(asst.delegations[0].title, '派发调研 Agent 盘点项目')
  assert.equal(asst.intro, '')
  mgr.stop()
})

test('parseSaWorkerMetadata resolves concrete delegated agent & failover and updates pill live', async () => {
  const m1 = parseSaWorkerMetadata('[sa-worker] agent=grok (Grok, vendor=xai, mode=plan, effort=medium, model=grok-4.7-build-fast, timeout=900s)\n[sa-worker:progress] scanning files')
  assert.deepEqual(m1, {
    agentId: 'grok',
    agentLabel: 'Grok',
    vendor: 'xai',
    execMode: 'plan',
    effort: 'medium',
    modelUsed: 'grok-4.7-build-fast',
    failoverNote: null
  })

  const m2 = parseSaWorkerMetadata(
    '[sa-worker] agent=grok (Grok, vendor=xai, timeout=900s)\n[sa-worker] failover: grok failed (HTTP 429) -> claude (Claude)'
  )
  assert.equal(m2.agentId, 'claude')
  assert.equal(m2.agentLabel, 'Claude')
  assert.match(m2.failoverNote, /grok failed \(HTTP 429\) → Claude/)

  // Verify live update during bashRunner onProgress + DISPATCHER_POLICY intro broadcast
  const baseDir = makeTmpDir()
  const observedIntros = []
  const observedAgents = []
  let turn = 0
  const mgr = createSupervisorChatManager({
    storePath: path.join(baseDir, 'threads.json'),
    threadsBaseDir: path.join(baseDir, 'threads'),
    onChange: (snap) => {
      const m = snap?.activeThread?.messages?.at(-1)
      if (m?.intro) observedIntros.push(m.intro)
      const d = m?.delegations?.[0]
      if (d?.agentLabel) observedAgents.push(`${d.agentId}:${d.agentLabel}`)
    },
    superAgent: {
      refreshEnvironment: async () => {},
      getSnapshot: () => ({
        roster: [],
        worktrees: [{ id: 'wt1', displayName: 'sample-app', branch: 'main', path: baseDir }],
        projects: [],
        policy: {},
        circuitBreaker: { tripped: false }
      })
    },
    diffStatReader: async () => '',
    fetchImpl: async () => {
      turn += 1
      if (turn === 1) {
        return {
          ok: true,
          json: async () => ({
            choices: [{ message: { content: JSON.stringify({ action: 'bash', command: 'git status' }) } }]
          })
        }
      }
      if (turn === 2) {
        return {
          ok: true,
          json: async () => ({
            choices: [{
              message: {
                content: JSON.stringify({
                  action: 'bash',
                  command: 'sa-worker --agent auto --role research "检查结构"',
                  label: '派发调研 worker'
                })
              }
            }]
          })
        }
      }
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify({ action: 'reply', content: '已完成。' }) } }]
        })
      }
    },
    bashRunner: async ({ onProgress }) => {
      onProgress?.({
        tail: '[sa-worker] agent=grok (Grok, vendor=xai, timeout=300s)',
        elapsedMs: 120,
        workerMeta: { agentId: 'grok', agentLabel: 'Grok', vendor: 'xai', failoverNote: null }
      })
      return {
        ok: true,
        exitCode: 0,
        output: '调研报告完成',
        elapsedMs: 250,
        workerMeta: { agentId: 'grok', agentLabel: 'Grok', vendor: 'xai', failoverNote: null }
      }
    }
  })

  const sent = await mgr.sendMessage({ text: '调研仓库', worktreeSelector: 'id:wt1' })
  while (mgr.getSnapshot(sent.threadId).runningThreadIds.includes(sent.threadId)) {
    await new Promise((r) => setTimeout(r, 15))
  }
  const asst = mgr.getSnapshot(sent.threadId).activeThread.messages[1]
  assert.ok(observedIntros.some((s) => s.includes('已拦截直接读/改操作（git）')))
  assert.ok(observedAgents.includes('grok:Grok'))
  assert.equal(asst.delegations[0].agentId, 'grok')
  assert.equal(asst.delegations[0].agentLabel, 'Grok')
  assert.equal(asst.delegations[0].vendor, 'xai')
  assert.equal(asst.intro, '')
  mgr.stop()
})

test('v4.7 DSH Ticket stages, structured ask Attention, and SSE token streaming work end-to-end', async () => {
  // 1. parseFreehandAction supports JSON & DSML ask
  const askJson = parseFreehandAction(
    JSON.stringify({
      action: 'ask',
      question: '仓库里没有 Hermes 目录，请确认你要重构哪一层？',
      options: ['替换 LLM Provider 层', '重写整个 Agent 运行时'],
      context: '已由 Grok 独立核实。'
    })
  )
  assert.deepEqual(askJson, {
    action: 'ask',
    question: '仓库里没有 Hermes 目录，请确认你要重构哪一层？',
    options: ['替换 LLM Provider 层', '重写整个 Agent 运行时'],
    context: '已由 Grok 独立核实。'
  })

  // 2. extractPartialReplyStream decodes live JSON reply content incrementally
  const p1 = extractPartialReplyStream('{"action":"reply","content":"已完成\\n第一')
  assert.equal(p1.phase, 'reply')
  assert.equal(p1.content, '已完成\n第一')
  const p2 = extractPartialReplyStream('{"action":"bash","label":"派发调研 Agent","command":"sa-worker')
  assert.equal(p2.phase, 'planning_bash')
  assert.equal(p2.content, '派发调研 Agent')

  // 3. computeTicketStage enforces mutually-exclusive DSH priority
  assert.equal(computeTicketStage({ messages: [] }).code, 'empty')
  assert.equal(
    computeTicketStage({ messages: [{ role: 'assistant', status: 'awaiting_answer', attention: { question: '选哪个？' } }] }).code,
    'needs_answer'
  )
  assert.equal(
    computeTicketStage({ messages: [{ role: 'assistant', status: 'done', diffStat: '1 file changed' }] }).code,
    'needs_review'
  )
  assert.equal(
    computeTicketStage({ messages: [{ role: 'assistant', status: 'done', diffStat: '1 file changed', reviewedAt: Date.now() }] }).code,
    'idle'
  )

  // 4. End-to-end: Turn 1 asks structured Attention -> Turn 2 answers via SSE stream -> markReviewed clears attention
  const baseDir = makeTmpDir()
  const deltas = []
  let callCount = 0
  const makeSseResponse = (chunks) => {
    const encoder = new TextEncoder()
    let idx = 0
    return {
      ok: true,
      headers: { get: (h) => (String(h).toLowerCase() === 'content-type' ? 'text/event-stream' : null) },
      body: {
        getReader: () => ({
          read: async () => {
            if (idx >= chunks.length) return { value: undefined, done: true }
            const line = `data: ${JSON.stringify({ choices: [{ delta: { content: chunks[idx++] } }] })}\n\n`
            await new Promise((r) => setTimeout(r, 75))
            return { value: encoder.encode(line), done: false }
          }
        })
      }
    }
  }

  const mgr = createSupervisorChatManager({
    storePath: path.join(baseDir, 'threads.json'),
    threadsBaseDir: path.join(baseDir, 'threads'),
    onDelta: (d) => deltas.push(d),
    superAgent: {
      refreshEnvironment: async () => {},
      getSnapshot: () => ({
        roster: [],
        worktrees: [{ id: 'wt1', displayName: 'sample-app', branch: 'main', path: baseDir }],
        projects: [],
        policy: {},
        circuitBreaker: { tripped: false }
      })
    },
    diffStatReader: async () => (callCount >= 2 ? ' src/runtime.go | 12 ++--\n 1 file changed' : ''),
    fetchImpl: async () => {
      callCount += 1
      if (callCount === 1) {
        return {
          ok: true,
          json: async () => ({
            choices: [{
              message: {
                content: JSON.stringify({
                  action: 'ask',
                  question: '要改用微软 FreeHand 还是 Google？',
                  options: ['微软 FreeHand', 'Google Gemini'],
                  context: '两者架构差异很大。'
                })
              }
            }]
          })
        }
      }
      return makeSseResponse([
        '{"action":"reply","content":"',
        '已按微软 FreeHand ',
        '完成重构并验证。"}'
      ])
    }
  })

  const sent = await mgr.sendMessage({ text: '重构 Freehand', worktreeSelector: 'id:wt1' })
  while (mgr.getSnapshot(sent.threadId).runningThreadIds.includes(sent.threadId)) {
    await new Promise((r) => setTimeout(r, 15))
  }
  const snap1 = mgr.getSnapshot(sent.threadId)
  assert.equal(snap1.activeThread.stage.code, 'needs_answer')
  assert.equal(snap1.overview.attentionCount, 1)
  assert.equal(snap1.activeThread.messages[1].attention.options.length, 2)

  // Answer structured Attention card -> streams reply via SSE -> lands in needs_review (because diffStat present)
  await mgr.answerAttention({ threadId: sent.threadId, answer: '微软 FreeHand' })
  while (mgr.getSnapshot(sent.threadId).runningThreadIds.includes(sent.threadId)) {
    await new Promise((r) => setTimeout(r, 15))
  }
  const snap2 = mgr.getSnapshot(sent.threadId)
  assert.equal(snap2.activeThread.messages[1].attention.answer, '微软 FreeHand')
  assert.equal(snap2.activeThread.messages[3].content, '已按微软 FreeHand 完成重构并验证。')
  assert.equal(snap2.activeThread.stage.code, 'needs_review')
  assert.ok(deltas.some((d) => d.type === 'stream' && d.phase === 'reply' && d.content.includes('微软 FreeHand')))

  // Mark reviewed -> moves cleanly to idle, attentionCount drops to 0
  const rev = mgr.markReviewed(sent.threadId)
  assert.equal(rev.snapshot.activeThread.stage.code, 'idle')
  assert.equal(rev.snapshot.overview.attentionCount, 0)
  mgr.stop()
})

test('v4.7.1 adaptive timeout policy, OS-activity watchdog renewal, hung-kill, and live +15m extension', async () => {
  // 1. Role-adaptive defaults
  const pResearch = resolveAdaptiveTimeoutPolicy('sa-worker --agent auto --role research "scan"', 'auto')
  assert.equal(pResearch.idleSec, 300)
  assert.equal(pResearch.maxSec, 1800)
  assert.equal(pResearch.mode, 'adaptive')

  const pImpl = resolveAdaptiveTimeoutPolicy('sa-worker --agent auto --role implement "refactor"', null)
  assert.equal(pImpl.idleSec, 420)
  assert.equal(pImpl.maxSec, 3600)

  const pFleet = resolveAdaptiveTimeoutPolicy('sa-fleet --host mac-mini "uptime"', null)
  assert.equal(pFleet.idleSec, 180)
  assert.equal(pFleet.maxSec, 1800)

  const pWatchdogOnly = resolveAdaptiveTimeoutPolicy('sa-worker --role implement "long"', 0)
  assert.equal(pWatchdogOnly.maxSec, 7200)
  assert.equal(pWatchdogOnly.mode, 'watchdog-only')

  // 2. Buffered-stdout worker survives past idleTimeoutMs when CPU activity advances
  const baseDir = makeTmpDir()
  const ws = ensureThreadWorkspace('th_watchdog', baseDir)
  let fakeCpu = 0
  const aliveRes = await runFreehandBash({
    command: 'node -e "setTimeout(() => console.log(\'alive-done\'), 320)"',
    cwd: baseDir,
    idleTimeoutMs: 180,
    maxTimeoutMs: 3000,
    watchdogIntervalMs: 60,
    memoryFile: ws.memoryFile,
    scratchDir: ws.scratchDir,
    rosterFile: ws.rosterFile,
    activityProbeImpl: async () => {
      fakeCpu += 0.5
      return { cpuSec: fakeCpu, procCount: 1, latestMtimeMs: 0 }
    }
  })
  assert.equal(aliveRes.ok, true)
  assert.equal(aliveRes.output, 'alive-done')

  // 3. Truly hung process (no stdout + frozen CPU) gets terminated by idle watchdog promptly
  const hungRes = await runFreehandBash({
    command: 'sleep 10',
    cwd: baseDir,
    idleTimeoutMs: 180,
    maxTimeoutMs: 5000,
    watchdogIntervalMs: 60,
    memoryFile: ws.memoryFile,
    scratchDir: ws.scratchDir,
    rosterFile: ws.rosterFile,
    activityProbeImpl: async () => ({ cpuSec: 0, procCount: 1, latestMtimeMs: 0 })
  })
  assert.equal(hungRes.ok, false)
  assert.equal(hungRes.idleTimedOut, true)
  assert.match(hungRes.error, /无活动看门狗超时/)

  // 4. Live +15m extension via registerExtender & supervisorChat.extendTurnTimeout
  let extenderRef = null
  const extPromise = runFreehandBash({
    command: 'node -e "setTimeout(() => console.log(\'extended-ok\'), 280)"',
    cwd: baseDir,
    idleTimeoutMs: 5000,
    maxTimeoutMs: 200,
    watchdogIntervalMs: 60,
    memoryFile: ws.memoryFile,
    scratchDir: ws.scratchDir,
    rosterFile: ws.rosterFile,
    registerExtender: (ext) => {
      extenderRef = ext
    },
    activityProbeImpl: async () => ({ cpuSec: 1, procCount: 1, latestMtimeMs: 0 })
  })
  await new Promise((r) => setTimeout(r, 70))
  assert.ok(extenderRef)
  const extResult = extenderRef.extend(900)
  assert.equal(extResult.ok, true)
  assert.ok(extResult.maxSec >= 900)
  const extDone = await extPromise
  assert.equal(extDone.ok, true)
  assert.equal(extDone.output, 'extended-ok')
})

test('v4.7.2 status bar surfaces DSH attentionCount (needs_answer / needs_review) with bell tone', () => {
  const sb1 = computeStatusBarPayload({
    connection: { status: 'offline', baseUrl: 'http://127.0.0.1:8000' },
    superAgentStatus: {
      runningWorkers: 0,
      attentionCount: 1,
      needsAnswerCount: 1,
      needsReviewCount: 0,
      blockedCount: 0
    }
  })
  assert.equal(sb1.text, 'Super 1待决')
  assert.equal(sb1.icon, 'bell')
  assert.equal(sb1.tone, 'warning')
  assert.match(sb1.tooltip, /1 需拍板/)

  const sb2 = computeStatusBarPayload({
    connection: { status: 'offline', baseUrl: 'http://127.0.0.1:8000' },
    superAgentStatus: {
      runningWorkers: 2,
      attentionCount: 2,
      needsAnswerCount: 1,
      needsReviewCount: 1,
      blockedCount: 0
    }
  })
  assert.equal(sb2.text, 'Super 2跑·2待决')
  assert.match(sb2.tooltip, /1 需拍板 \/ 1 待审阅/)
})

test('v4.8 roleProfiles persist 0600 in routing policy', () => {
  const baseDir = makeTmpDir()
  const pPath = path.join(baseDir, 'routing-policy.json')
  saveRoutingPolicy({ roleProfiles: { architect: { mode: 'plan', effort: 'max', tier: 'deep' } } }, pPath)
  const loaded = loadRoutingPolicy(pPath)
  assert.deepEqual(loaded.roleProfiles.architect, { mode: 'plan', effort: 'max', tier: 'deep', model: '', context: 'auto' })
  assert.deepEqual(loaded.roleProfiles.implement, { mode: 'auto', effort: 'auto', tier: 'auto', model: '', context: 'auto' })
})

test('v4.8.1 active worktree respects focusedWorkspace (never falls back to first repo) and injects workspace brief + memfw recall', async () => {
  const baseDir = makeTmpDir()
  const otherDir = path.join(baseDir, 'sample-app')
  const alphaDir = path.join(baseDir, 'DemoApp')
  fs.mkdirSync(otherDir, { recursive: true })
  fs.mkdirSync(alphaDir, { recursive: true })
  fs.writeFileSync(path.join(alphaDir, 'README.md'), '# DemoApp\nConductor multi-agent harness with Hermes & FreeHand.\n', 'utf8')

  let seenPromptMsgs = null
  const mgr = createSupervisorChatManager({
    storePath: path.join(baseDir, 'threads.json'),
    threadsBaseDir: path.join(baseDir, 'threads'),
    getFocusedWorkspace: () => ({ workspaceId: 'wt-alpha', path: alphaDir, displayName: 'DemoApp', project: 'DemoApp' }),
    memfwRecaller: async () => ({
      count: 2,
      titles: ['FreeHand 架构决定', 'Hermes 替换计划'],
      block: '- FreeHand 架构决定: 采用微软 FreeHand 单工具循环\n- Hermes 替换计划: 迁移 DemoApp 旧模块'
    }),
    superAgent: {
      refreshEnvironment: async () => {},
      getSnapshot: () => ({
        roster: [],
        worktrees: [
          { id: 'wt-omb', displayName: 'sample-app · main', branch: 'main', path: otherDir },
          { id: 'wt-alpha', displayName: 'DemoApp · main', branch: 'main', path: alphaDir }
        ],
        projects: [],
        policy: {},
        circuitBreaker: { tripped: false }
      })
    },
    diffStatReader: async () => '',
    fetchImpl: async (_url, init) => {
      seenPromptMsgs = JSON.parse(init.body).messages
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify({ action: 'reply', content: '已定位 DemoApp 并读取前情记忆。' }) } }]
        })
      }
    }
  })

  const sent = await mgr.sendMessage({ text: '迭代这个项目，替换 Hermes', worktreeSelector: 'active' })
  while (mgr.getSnapshot(sent.threadId).runningThreadIds.includes(sent.threadId)) {
    await new Promise((r) => setTimeout(r, 15))
  }
  const snap = mgr.getSnapshot(sent.threadId)
  const asst = snap.activeThread.messages[1]
  assert.equal(asst.worktreePath, alphaDir)
  assert.match(asst.worktreeName, /DemoApp/)
  assert.equal(asst.meter.recalledMemories, 2)
  const groundingMsg = seenPromptMsgs.find((m) => m.role === 'user' && String(m.content).includes('[Workspace Grounding:'))
  assert.ok(groundingMsg, 'should inject Workspace Grounding + memfw recall')
  assert.match(groundingMsg.content, /DemoApp/)
  assert.match(groundingMsg.content, /README\.md excerpt/)
  assert.match(groundingMsg.content, /Recalled Long-Term Memories \(2\)/)
  assert.match(groundingMsg.content, /微软 FreeHand/)
  mgr.stop()
})

test('v5.1.2 parseFreehandActions extracts back-to-back multi-JSON calls and validateDispatcherCommand allows parallel subshells', () => {
  // Exact regression from DeepSeek-1214 outputting 2 back-to-back JSON objects in one turn
  const dualJson = [
    '{"action":"bash","command":"sa-worker --agent auto --role research --mode plan --effort medium --tier fast \\"调研微软 FreeHand\\"","timeout_s":null,"label":"调研微软FreeHand"}',
    '',
    '{"action":"bash","command":"sa-worker --agent auto --role research --mode plan --effort medium --tier balanced \\"梳理现有agent运行时模块\\"","timeout_s":null,"label":"梳理现有agent运行时模块"}'
  ].join('\n')

  const actions = parseFreehandActions(dualJson)
  assert.equal(actions.length, 2)
  assert.equal(actions[0].action, 'bash')
  assert.equal(actions[0].label, '调研微软FreeHand')
  assert.equal(actions[1].action, 'bash')
  assert.equal(actions[1].label, '梳理现有agent运行时模块')

  // Backward-compatible single wrapper still returns first action
  assert.equal(parseFreehandAction(dualJson)?.label, '调研微软FreeHand')

  // JSON array of actions also works
  const arrActions = parseFreehandActions(JSON.stringify([
    { action: 'bash', command: 'sa-worker --role research "a"', label: '任务A' },
    { action: 'bash', command: 'sa-worker --role research "b"', label: '任务B' }
  ]))
  assert.equal(arrActions.length, 2)

  // Malformed protocol JSON must return [] (NEVER fall back to raw prose reply!)
  const broken = parseFreehandActions('{"action":"bash","command":"sa-worker --role research "broken')
  assert.deepEqual(broken, [])

  // Parallel subshell & background dispatch with wait / redirects must be allowed
  assert.equal(
    validateDispatcherCommand('(sa-worker --agent auto --role research "a" & sa-worker --agent auto --role research "b" & wait)').ok,
    true
  )
  assert.equal(
    validateDispatcherCommand('sa-worker --role research "a" > "$SA_SCRATCH_DIR/a.log" 2>&1 & sa-worker --role research "b" > "$SA_SCRATCH_DIR/b.log" 2>&1 & wait').ok,
    true
  )
  assert.equal(
    validateDispatcherCommand('{ sa-worker --role research "a"; sa-mem search "freehand"; }').ok,
    true
  )
  // Parallel subshell still blocks disallowed repo read/write verbs inside
  const badSubshell = validateDispatcherCommand('(cat README.md & sa-worker --role research "a" & wait)')
  assert.equal(badSubshell.ok, false)
  assert.equal(badSubshell.blockedVerb, 'cat')

  const badBg = validateDispatcherCommand('git status & sa-worker --role research "a" & wait')
  assert.equal(badBg.ok, false)
  assert.equal(badBg.blockedVerb, 'git')

  // Parallel subshell sa-worker is still classified as worker
  assert.equal(classifyBashStep('(sa-worker --agent auto "a" & wait)').isWorker, true)
})

test('v6.0.0 extractStructuredTraceEvents parses DSH Worker Computer tool trace cleanly and deduplicates', () => {
  const sample = [
    '\x1b[32m[sa-worker] agent=codex model=gpt-5.4\x1b[0m',
    'Read: extensions/orca-plugin/worker/main.mjs',
    'Read: extensions/orca-plugin/worker/main.mjs',
    'Edit: extensions/orca-plugin/editor/app.js',
    '$ npm test',
    'ℹ pass 90',
    '[sa-worker] failover: claude -> codex',
    'VERDICT: APPROVE'
  ].join('\n')

  const events = extractStructuredTraceEvents(sample)
  assert.deepEqual(
    events.map((e) => e.kind),
    ['meta', 'read', 'edit', 'bash', 'test', 'warn', 'verdict']
  )
  assert.equal(events[0].label, '已派发')
  assert.equal(events[1].detail, 'extensions/orca-plugin/worker/main.mjs')
  assert.equal(events[2].detail, 'extensions/orca-plugin/editor/app.js')
  assert.equal(events[6].label, '跨厂审阅')

  // Respects maxEvents bound and handles empty input
  assert.deepEqual(extractStructuredTraceEvents(''), [])
  assert.equal(extractStructuredTraceEvents(sample, { maxEvents: 3 }).length, 3)
})

test('sanitizeFreehandShellCommand auto-repairs unclosed leading subshell paren without touching balanced commands', async () => {
  const broken = '(echo "check (GitHub/PyPI) 1) ok" & p1=$!; wait $p1; echo "DONE"'
  const fixed = sanitizeFreehandShellCommand(broken)
  assert.equal(fixed, `${broken})`)

  // Balanced command untouched
  const balanced = '(echo "hi" & wait)'
  assert.equal(sanitizeFreehandShellCommand(balanced), balanced)

  // Non-subshell command untouched
  const plain = 'echo "unclosed ("'
  assert.equal(sanitizeFreehandShellCommand(plain), plain)

  // Real execution through runFreehandBash succeeds with exitCode 0
  const dir = makeTmpDir()
  const res = await runFreehandBash({
    command: broken,
    cwd: dir,
    scratchDir: path.join(dir, 'scratch')
  })
  assert.equal(res.ok, true)
  assert.equal(res.exitCode, 0)
  assert.match(res.output, /DONE/)
})

test('runFreehandBash reads SA_WORKER_META_FILE side-channel even when stderr is redirected to a file (2>&1)', async () => {
  const dir = makeTmpDir()
  const scratchDir = path.join(dir, 'scratch')
  fs.mkdirSync(scratchDir, { recursive: true })
  const progressMetas = []

  const cmd = [
    'sh -c \'',
    'printf "[sa-worker] agent=grok (Grok, vendor=xai, mode=plan, effort=medium, model=grok-4.7-build-fast, idle=300s, max=1800s)\\n" >> "$SA_WORKER_META_FILE";',
    'printf "[sa-worker:progress] 正在检索 FreeHand 仓库结构\\n" >> "$SA_WORKER_META_FILE";',
    'echo "report body"',
    '\' > "$SA_SCRATCH_DIR/redirected.md" 2>&1'
  ].join(' ')

  const res = await runFreehandBash({
    command: cmd,
    cwd: dir,
    scratchDir,
    onProgress: ({ workerMeta }) => {
      if (workerMeta?.agentId) progressMetas.push(workerMeta.agentId)
    }
  })

  assert.equal(res.ok, true)
  assert.equal(res.exitCode, 0)
  assert.equal(res.workerMeta?.agentId, 'grok')
  assert.equal(res.workerMeta?.agentLabel, 'Grok')
  assert.equal(res.workerMeta?.modelUsed, 'grok-4.7-build-fast')
  assert.equal(fs.readFileSync(path.join(scratchDir, 'redirected.md'), 'utf8').trim(), 'report body')
})

test('thread worktree pinning prevents project drift across turns, recovers legacy drifted threads, and allows explicit switch', async () => {
  const tmp = makeTmpDir()
  const alphaDir = path.join(tmp, 'DemoAlpha')
  const otherDir = path.join(tmp, 'OtherRepo')
  fs.mkdirSync(alphaDir, { recursive: true })
  fs.mkdirSync(otherDir, { recursive: true })
  fs.writeFileSync(path.join(alphaDir, 'README.md'), '# DemoAlpha\n')
  fs.writeFileSync(path.join(otherDir, 'README.md'), '# OtherRepo\n')

  let focused = { workspaceId: 'wt-alpha', path: alphaDir, project: 'DemoAlpha', displayName: 'DemoAlpha · main' }
  const seenCwds = []
  const storePath = path.join(tmp, 'threads.json')
  const worktrees = [
    { id: 'wt-alpha', displayName: 'DemoAlpha · main', branch: 'main', path: alphaDir },
    { id: 'wt-other', displayName: 'OtherRepo · dev', branch: 'dev', path: otherDir }
  ]

  const makeMgr = () =>
    createSupervisorChatManager({
      storePath,
      threadsBaseDir: path.join(tmp, 'threads'),
      experiencePath: path.join(tmp, 'exp.jsonl'),
      playbookPath: path.join(tmp, 'playbook.json'),
      datasetPath: path.join(tmp, 'dataset.jsonl'),
      memfwRecaller: null,
      getFocusedWorkspace: () => focused,
      superAgent: {
        getSnapshot: () => ({
          roster: [],
          worktrees,
          projects: [],
          policy: {},
          circuitBreaker: { tripped: false }
        })
      },
      diffStatReader: async () => '',
      bashRunner: async ({ cwd }) => {
        seenCwds.push(cwd)
        return { ok: true, exitCode: 0, output: `ran in ${cwd}`, elapsedMs: 5 }
      },
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify({ action: 'reply', content: '已完成。' }) } }]
        })
      })
    })

  const waitDone = async (mgr, tid) => {
    while (mgr.getSnapshot(tid).runningThreadIds.includes(tid)) {
      await new Promise((r) => setTimeout(r, 15))
    }
  }

  // 1. Turn 1 on DemoAlpha locks thread.worktreeSelector to id:wt-alpha
  const mgr = makeMgr()
  const t1 = await mgr.sendMessage({ text: '盘点当前仓库', worktreeSelector: 'active' })
  await waitDone(mgr, t1.threadId)
  let snap = mgr.getSnapshot(t1.threadId)
  assert.equal(snap.activeThread.worktreeSelector, 'id:wt-alpha')
  assert.equal(snap.activeThread.worktreePath, alphaDir)
  assert.equal(snap.activeThread.messages.at(-1).worktreePath, alphaDir)

  // 2. Orca focus moves to OtherRepo AND caller still passes 'active' AND prompt mentions OtherRepo -> MUST stay pinned to DemoAlpha!
  focused = { workspaceId: 'wt-other', path: otherDir, project: 'OtherRepo', displayName: 'OtherRepo · dev' }
  await mgr.sendMessage({
    threadId: t1.threadId,
    text: '请继续，并顺便考虑与 OtherRepo 的集成',
    worktreeSelector: 'active'
  })
  await waitDone(mgr, t1.threadId)
  snap = mgr.getSnapshot(t1.threadId)
  assert.equal(snap.activeThread.worktreeSelector, 'id:wt-alpha')
  assert.equal(snap.activeThread.messages.at(-1).worktreePath, alphaDir)
  assert.match(snap.activeThread.messages.at(-1).worktreeName, /DemoAlpha/)

  // 3. retryLastTurn preserves pinned DemoAlpha even while focused on OtherRepo
  await mgr.retryLastTurn(t1.threadId)
  await waitDone(mgr, t1.threadId)
  snap = mgr.getSnapshot(t1.threadId)
  assert.equal(snap.activeThread.worktreeSelector, 'id:wt-alpha')
  assert.equal(snap.activeThread.messages.at(-1).worktreePath, alphaDir)

  // 4. Sidebar Quick Dispatch (newThread: true) starts a separate thread on OtherRepo without hijacking DemoAlpha thread
  const quick = await mgr.sendMessage({ text: '在当前项目跑一下检查', worktreeSelector: 'active', newThread: true })
  await waitDone(mgr, quick.threadId)
  assert.notEqual(quick.threadId, t1.threadId)
  assert.equal(mgr.getSnapshot(quick.threadId).activeThread.worktreePath, otherDir)
  assert.equal(mgr.getSnapshot(t1.threadId).activeThread.worktreePath, alphaDir)

  // 5. Explicit user dropdown switch DOES move the thread to OtherRepo
  await mgr.sendMessage({ threadId: t1.threadId, text: '手动切到 OtherRepo 继续', worktreeSelector: 'id:wt-other' })
  await waitDone(mgr, t1.threadId)
  snap = mgr.getSnapshot(t1.threadId)
  assert.equal(snap.activeThread.worktreeSelector, 'id:wt-other')
  assert.equal(snap.activeThread.messages.at(-1).worktreePath, otherDir)
  mgr.stop()

  // 6. Legacy unpinned thread that already drifted on its last turn snaps back to turn-1 anchor (DemoAlpha)
  const legacyStore = path.join(tmp, 'legacy-threads.json')
  fs.writeFileSync(
    legacyStore,
    JSON.stringify([
      {
        id: 'st_legacy_drift',
        title: 'DemoAlpha 老工单',
        worktreeSelector: 'active',
        brainId: 'deepseek-flash',
        engine: 'freehand',
        createdAt: 1,
        updatedAt: 2,
        messages: [
          { id: 'u1', role: 'user', content: '看下项目', createdAt: 1 },
          { id: 'a1', role: 'assistant', status: 'done', worktreePath: alphaDir, worktreeName: 'DemoAlpha · main', content: 'ok', createdAt: 2 },
          { id: 'u2', role: 'user', content: '请继续', createdAt: 3 },
          { id: 'a2', role: 'assistant', status: 'cancelled', worktreePath: otherDir, worktreeName: 'OtherRepo · dev', content: 'stopped', createdAt: 4 }
        ]
      }
    ])
  )
  const mgr2 = createSupervisorChatManager({
    storePath: legacyStore,
    threadsBaseDir: path.join(tmp, 'threads2'),
    experiencePath: path.join(tmp, 'exp2.jsonl'),
    playbookPath: path.join(tmp, 'playbook2.json'),
    datasetPath: path.join(tmp, 'dataset2.jsonl'),
    memfwRecaller: null,
    getFocusedWorkspace: () => focused, // still focused on OtherRepo!
    superAgent: {
      getSnapshot: () => ({ roster: [], worktrees, projects: [], policy: {}, circuitBreaker: { tripped: false } })
    },
    diffStatReader: async () => '',
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: JSON.stringify({ action: 'reply', content: '已回到 DemoAlpha 继续。' }) } }]
      })
    })
  })
  const snapLegacy = mgr2.getSnapshot('st_legacy_drift')
  assert.equal(snapLegacy.activeThread.worktreeSelector, 'id:wt-alpha')
  assert.equal(snapLegacy.activeThread.worktreePath, alphaDir)
  assert.equal(snapLegacy.threads[0].worktreePath, alphaDir)
  assert.match(snapLegacy.threads[0].worktreeName, /DemoAlpha/)

  await mgr2.sendMessage({ threadId: 'st_legacy_drift', text: '请继续', worktreeSelector: 'active' })
  await waitDone(mgr2, 'st_legacy_drift')
  assert.equal(mgr2.getSnapshot('st_legacy_drift').activeThread.messages.at(-1).worktreePath, alphaDir)
  mgr2.stop()
})
