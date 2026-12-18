import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  classifyFailureKind,
  pruneInfraPollutedExperience,
  sanitizeExperienceModel,
  scoreWithLocalBandit
} from '../worker/decision/index.mjs'
import { appendThreadEvent, readThreadEvents, writeStepDigest } from '../worker/orchestrator/chat-store.mjs'
import {
  computeTicketStage,
  looksLikeMalformedProtocolOutput,
  parseFreehandActions,
  parseSaWorkerMetadata,
  resolveAdaptiveTimeoutPolicy,
  validateDispatcherCommand
} from '../worker/orchestrator/freehand-runtime.mjs'
import {
  CLI_CAPABILITIES,
  buildHeadlessCommandSpec,
  expandSlashCommandPrompt,
  extractBestCliError,
  extractReadableOutput,
  parseStructuredCliEvent
} from '../worker/runtime/index.mjs'
import { buildQuotaAwareRoster } from '../worker/orchestrator/super-agent.mjs'
import {
  MAX_TRANSPORT_SNAPSHOT_BYTES,
  createSupervisorChatManager,
  slimSnapshotForTransport
} from '../worker/orchestrator/supervisor-chat.mjs'

function makeTmpDir(prefix = 'conductor-r3-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('slimSnapshotForTransport compresses oversized 1.5 MiB thread below 180 KiB while preserving key state', () => {
  const bigMsgs = []
  for (let i = 0; i < 50; i += 1) {
    bigMsgs.push({
      id: `m_a_${i}`,
      role: 'assistant',
      status: 'done',
      content: `第 ${i} 轮汇报：\n${'A'.repeat(4500)}`,
      createdAt: 1700000000000 + i * 1000,
      savedToMemfw: i === 49 ? true : undefined,
      recalledMemories: [
        { id: `mem_${i}_1`, title: '历史架构决策', layer: 'current', excerpt: '摘要', body: 'B'.repeat(2200) },
        { id: `mem_${i}_2`, title: '历史规则', layer: 'current', excerpt: '摘要2', body: 'C'.repeat(2200) }
      ],
      delegations: [
        {
          key: `fh_${i}`,
          title: `步骤 ${i}`,
          role: 'worker',
          agentId: 'claude',
          agentLabel: 'Claude',
          vendor: 'anthropic',
          command: `sa-worker --agent claude "${'X'.repeat(3500)}"`,
          output: 'Y'.repeat(8000),
          progressTail: 'Z'.repeat(600),
          traceEvents: Array.from({ length: 20 }, (_, k) => ({ kind: 'read', label: '读文件', detail: `file-${k}.ts` })),
          changedFiles: [{ status: 'M', path: 'src/index.ts' }],
          status: 'done',
          logPath: `/tmp/step-${i}.log`
        }
      ]
    })
  }
  const rawSnap = {
    activeThread: {
      id: 'st_huge',
      title: 'Huge Thread',
      messages: bigMsgs,
      pendingAttention: { msgId: 'm_a_48', attention: { question: '需要拍板吗？' } }
    },
    activeJobs: [{ jobId: 'job_1', status: 'running', title: '任务1' }],
    threadJobs: [{ jobId: 'job_1', status: 'running', title: '任务1' }],
    overview: { activeWorkers: [{ pillKey: 'fh_49', progressTail: 'P'.repeat(800) }] }
  }
  const rawBytes = Buffer.byteLength(JSON.stringify(rawSnap), 'utf8')
  assert.ok(rawBytes > 1024 * 1024, `expected raw > 1 MiB, got ${rawBytes}`)

  const slim = slimSnapshotForTransport(rawSnap)
  const slimBytes = Buffer.byteLength(JSON.stringify(slim), 'utf8')
  assert.ok(slimBytes <= MAX_TRANSPORT_SNAPSHOT_BYTES, `expected slim <= 180 KiB, got ${slimBytes}`)
  // Strict Orca RPC JSON invariant: zero literal `undefined` property values anywhere
  const walkNoUndef = (v, p = 'root') => {
    assert.notEqual(v, undefined, `unexpected undefined at ${p}`)
    if (Array.isArray(v)) v.forEach((x, i) => walkNoUndef(x, `${p}[${i}]`))
    else if (v && typeof v === 'object') Object.entries(v).forEach(([k, val]) => walkNoUndef(val, `${p}.${k}`))
  }
  walkNoUndef(slim)
  assert.ok(slim.activeThread.omittedMessageCount > 0)
  assert.equal(slim.activeThread.messages.at(-1).savedToMemfw, true)
  assert.equal(slim.activeThread.pendingAttention.msgId, 'm_a_48')
  assert.equal(slim.activeJobs.length, 1)
  assert.equal(slim.activeThread.messages.at(-1).delegations[0].hasFullDetail, true)
})

test('parseSaWorkerMetadata preserves parenthesized agent labels and captures failoverFromAgentId + savedOutputPath', () => {
  const stderr = [
    '[sa-worker] agent=minimax-m3 (MiniMax (原生), vendor=minimax, mode=build, effort=high, idle=420s, max=3600s)',
    '[sa-worker] failover: minimax-m3 failed (Agent MiniMax (原生) 暂不支持静默后台执行) -> glm-53 (智谱 GLM (ZCode))',
    '[sa-worker] agent=glm-53 (智谱 GLM (ZCode), vendor=zhipu, mode=build, effort=high, model=glm-5.3·默认, context=large, idle=420s, max=3600s)',
    '[sa-worker] saved_output=/tmp/scratch/step4-plan.md'
  ].join('\n')
  const meta = parseSaWorkerMetadata(stderr)
  assert.ok(meta)
  assert.equal(meta.agentId, 'glm-53')
  assert.equal(meta.agentLabel, '智谱 GLM (ZCode)')
  assert.equal(meta.vendor, 'zhipu')
  assert.equal(meta.execMode, 'build')
  assert.equal(meta.effort, 'high')
  assert.equal(meta.modelUsed, 'glm-5.3·默认')
  assert.equal(meta.contextPreset, 'large')
  assert.equal(meta.failoverFromAgentId, 'minimax-m3')
  assert.equal(meta.savedOutputPath, '/tmp/scratch/step4-plan.md')
  assert.match(meta.failoverNote, /minimax-m3 failed.*智谱 GLM \(ZCode\)/)
})

test('validateDispatcherCommand handles multiline quoted sa-worker prompts, scratch cd/pipes, and rejects multi-worker packing', () => {
  // 1. Multi-line Chinese sa-worker prompt referencing /.conductor/threads/ with semicolons & newlines
  const multilineWorker =
    'sa-worker --agent auto --role research --mode plan --effort low "只读核验：\n第一步：读取 /home/dev/.conductor/threads/st_1/scratch/step-12.log；\n第二步：核验以下四个文件：\n1) /home/dev/.conductor/threads/st_1/scratch/step4-plan.md"'
  assert.equal(validateDispatcherCommand(multilineWorker).ok, true)

  // 2. Scratch-dir inspection via `cd` + `ls` + `wc -l` + pipe filter
  assert.equal(
    validateDispatcherCommand('cd /home/dev/.conductor/threads/st_1/scratch && ls -la step4-plan.md && wc -l step4-plan.md | head -5').ok,
    true
  )
  assert.equal(
    validateDispatcherCommand('ls -lat "$SA_SCRATCH_DIR" | head -30').ok,
    true
  )

  // 3. Repo direct access & outside `cd` remain strictly blocked
  assert.equal(validateDispatcherCommand('cd /etc && cat passwd').ok, false)
  assert.equal(validateDispatcherCommand('cat src/app.js | head -20').ok, false)

  // 4. Packing 2 sequential sa-worker calls into a single bash string is blocked with guidance
  const packed = 'sa-worker --role architect "task 1"\n\nsa-worker --role research "task 2"'
  const packedRes = validateDispatcherCommand(packed)
  assert.equal(packedRes.ok, false)
  assert.equal(packedRes.blockedVerb, 'sa-worker-multi')

  // 5. Unbalanced quote on sa-worker is caught cleanly before /bin/sh syntax error
  const badQuote = 'sa-worker --role architect "missing closing quote'
  const badRes = validateDispatcherCommand(badQuote)
  assert.equal(badRes.ok, false)
  assert.equal(badRes.blockedVerb, 'syntax')
})

test('headless-runner supports minimax-code (mcode exec), Grok JSONL extraction, Codex cyber_policy, and /slash expansion', () => {
  // 1. minimax-code adapter & capability matrix
  assert.ok(CLI_CAPABILITIES['minimax-code'])
  assert.equal(Object.keys(CLI_CAPABILITIES).length, 13)
  const mcodeBuild = buildHeadlessCommandSpec(
    { id: 'minimax-m3', orcaAgent: 'minimax-code' },
    { prompt: 'fix tests', cwd: os.tmpdir(), mode: 'build', effort: 'high', model: 'minimax/MiniMax-M4', outputFile: '/tmp/out.txt' }
  )
  assert.equal(mcodeBuild.cmd, 'mcode')
  assert.equal(mcodeBuild.args[0], 'exec')
  assert.ok(mcodeBuild.args.includes('--permission') && mcodeBuild.args[mcodeBuild.args.indexOf('--permission') + 1] === 'full')
  assert.ok(mcodeBuild.args.includes('-o') && mcodeBuild.args[mcodeBuild.args.indexOf('-o') + 1] === '/tmp/out.txt')
  assert.equal(mcodeBuild.streamProtocol, 'mcode-stream-json')

  const mcodePlan = buildHeadlessCommandSpec(
    { id: 'minimax-m3', orcaAgent: 'minimax-code' },
    { prompt: 'audit', cwd: os.tmpdir(), mode: 'plan' }
  )
  assert.equal(mcodePlan.args[mcodePlan.args.indexOf('--permission') + 1], 'off')

  // 2. Grok JSONL extraction without `type: "result"` frame (never leaks init/user echo!)
  const grokJsonl = [
    JSON.stringify({ type: 'system', subtype: 'init', model: 'grok-4.7-build-fast' }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '超长提示词回显'.repeat(200) }] } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '### 正式中文结论\n1. 已验证围栏逻辑。' }] } })
  ].join('\n')
  const extracted = extractReadableOutput(grokJsonl, 'claude-stream-json')
  assert.match(extracted, /正式中文结论/)
  assert.ok(!extracted.includes('"subtype":"init"'))

  // 3. Codex turn.failed / cyber_policy parsing + infra_error classification
  const codexErr = parseStructuredCliEvent(
    JSON.stringify({
      type: 'turn.failed',
      codex_error_info: 'cyber_policy',
      error: { message: 'Request blocked by cybersecurity policy' }
    }),
    'codex-jsonl'
  )
  assert.ok(codexErr?.errorMessage)
  assert.match(codexErr.errorMessage, /cyber_policy/)
  assert.equal(classifyFailureKind(codexErr.errorMessage), 'infra_error')
  assert.equal(classifyFailureKind('Agent MiniMax (原生) 暂不支持静默后台执行'), 'infra_error')

  // 4. Real mcode exec stream-json protocol parsing (item.completed, turn.completed, exec.completed)
  const mcodeTurn = parseStructuredCliEvent(
    JSON.stringify({ type: 'turn.completed', model: { providerId: 'minimax', modelId: 'MiniMax-M4' } }),
    'mcode-stream-json'
  )
  assert.equal(mcodeTurn?.initModel, 'MiniMax-M4')
  const mcodeMsg = parseStructuredCliEvent(
    JSON.stringify({ type: 'item.completed', item: { id: '1:message', type: 'agent_message', content: 'MiniMax正文结论' } }),
    'mcode-stream-json'
  )
  assert.equal(mcodeMsg?.assistantText, 'MiniMax正文结论')
  const mcodeDone = parseStructuredCliEvent(
    JSON.stringify({ type: 'exec.completed', result: { status: 'succeeded', output: 'MiniMax最终答案', model: { modelId: 'MiniMax-M4' } } }),
    'mcode-stream-json'
  )
  assert.equal(mcodeDone?.finalResult, 'MiniMax最终答案')

  // 5. Universal /slash command expansion
  const tmpRepo = makeTmpDir('slash-repo-')
  const cmdDir = path.join(tmpRepo, '.claude', 'commands')
  fs.mkdirSync(cmdDir, { recursive: true })
  fs.writeFileSync(path.join(cmdDir, 'audit-api.md'), 'Audit API endpoints for $ARGUMENTS and list P0 gaps.', 'utf8')
  const expanded = expandSlashCommandPrompt('/audit-api auth-v2', { cwd: tmpRepo, homeDir: tmpRepo })
  assert.equal(expanded.expanded, true)
  assert.equal(expanded.commandName, 'audit-api')
  assert.match(expanded.prompt, /Audit API endpoints for auth-v2/)
})

test('scoreWithLocalBandit applies short-term infra cooldown so failing economy agents cannot loop 10x', () => {
  const roster = [
    { id: 'minimax-m3', label: 'MiniMax (原生)', vendor: 'minimax', available: true, depleted: false, remainingPct: 100, roles: ['research', 'implement'] },
    { id: 'glm-53', label: '智谱 GLM (ZCode)', vendor: 'zhipu', available: true, depleted: false, remainingPct: 100, roles: ['research', 'implement'] },
    { id: 'claude', label: 'Claude', vendor: 'anthropic', available: true, depleted: false, remainingPct: 80, roles: ['research', 'implement'] }
  ]
  const dec = scoreWithLocalBandit({
    role: 'research',
    repo: 'demo',
    features: { taskKind: 'research', scopeSize: 'small', riskLevel: 'low', effort: 'low' },
    roster,
    entries: [],
    recentInfraFailures: { 'minimax-m3': 1 }
  })
  assert.ok(dec.chosen)
  assert.notEqual(dec.chosen.agentId, 'minimax-m3')
  assert.equal(dec.chosen.agentId, 'glm-53')
})

test('resolveAdaptiveTimeoutPolicy protects heavy implement workers from premature 1200s kills & writeStepDigest isolates turns', () => {
  const pImpl = resolveAdaptiveTimeoutPolicy('sa-worker --role implement "heavy rework"', 1200)
  assert.equal(pImpl.maxSec, 1800)
  const pQuick = resolveAdaptiveTimeoutPolicy('sa-worker --role implement "quick test"', 60)
  assert.equal(pQuick.maxSec, 60)

  const scratchDir = makeTmpDir('digest-r3-')
  const d1 = writeStepDigest({ scratchDir, turnId: 'm_a_turn111', pillKey: 'fh_1', title: 'T1', output: 'A'.repeat(1800) })
  const d2 = writeStepDigest({ scratchDir, turnId: 'm_a_turn222', pillKey: 'fh_1', title: 'T2', output: 'B'.repeat(1800) })
  assert.notEqual(d1, d2)
  assert.ok(fs.existsSync(d1) && fs.existsSync(d2))
})

test('supervisor-chat readStepDetail loads full disk log, shell steps ignore sa-worker log metadata, and thread prefs work', async () => {
  const tmpDir = makeTmpDir('sup-r3-')
  const storePath = path.join(tmpDir, 'super-threads.json')
  const threadsBaseDir = path.join(tmpDir, 'threads')
  const logFile = path.join(tmpDir, 'step-full.log')
  const fullLogText = `${'FULL_LOG_LINE\n'.repeat(400)}FINAL_MARKER_OK`
  fs.writeFileSync(logFile, fullLogText, 'utf8')

  let brainStep = 0
  const mgr = createSupervisorChatManager({
    storePath,
    threadsBaseDir,
    asyncWorkers: true,
    superAgent: {
      getSnapshot: () => ({
        roster: [{ id: 'glm-53', label: '智谱 GLM (ZCode)', vendor: 'zhipu', available: true, depleted: false, remainingPct: 100, roles: ['research'] }],
        worktrees: [{ id: 'wt1', name: 'demo', branch: 'main', path: tmpDir, isMain: true }],
        policy: { confirmBeforeDispatch: 'off' }
      })
    },
    fetchImpl: async () => {
      brainStep += 1
      const content =
        brainStep === 1
          ? JSON.stringify({ action: 'bash', command: 'cat "$SA_SCRATCH_DIR/old.log"', label: '查看旧日志' })
          : JSON.stringify({ action: 'reply', content: '已完成查看' })
      return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) }
    },
    bashRunner: async () => ({
      ok: true,
      exitCode: 0,
      output: '[sa-worker] agent=codex (Codex, vendor=openai, mode=plan)\nhello from old log',
      logPath: logFile,
      elapsedMs: 12
    })
  })

  const sent = await mgr.sendMessage({ text: '看一下旧日志', worktreeSelector: 'id:wt1' })
  await new Promise((r) => setTimeout(r, 120))

  const snap = mgr.getSnapshot(sent.threadId)
  const asst = snap.activeThread.messages.find((m) => m.role === 'assistant')
  assert.equal(asst.delegations.length, 1)
  // Shell step reading a log containing `[sa-worker] agent=codex` MUST stay Shell (never hijacked to Codex!)
  assert.equal(asst.delegations[0].role, 'shell')
  assert.equal(asst.delegations[0].agentId, 'shell')

  // On-demand readStepDetail fetches full disk log
  const detail = mgr.readStepDetail({ threadId: sent.threadId, msgId: asst.id, pillKey: asst.delegations[0].key })
  assert.equal(detail.ok, true)
  assert.ok(detail.output.includes('FINAL_MARKER_OK'))

  // Thread prefs toggle asyncWorkers & autoContinueOnWakeup
  const prefs = mgr.setThreadPrefs({ threadId: sent.threadId, asyncWorkers: false, autoContinueOnWakeup: false })
  assert.equal(prefs.asyncWorkers, false)
  assert.equal(prefs.autoContinueOnWakeup, false)
  assert.equal(prefs.snapshot.asyncWorkers, false)
  assert.equal(prefs.snapshot.autoContinueOnWakeup, false)

  // cancelAllJobs succeeds cleanly even when 0 jobs running
  const cancelRes = mgr.cancelAllJobs(sent.threadId)
  assert.equal(cancelRes.ok, true)
  assert.equal(cancelRes.cancelledCount, 0)

  // Worker-side searchStepLogs locates markers in on-disk logPath even though snapshot output is slimmed
  const searchHit = mgr.searchStepLogs({ query: 'FINAL_MARKER_OK', threadId: sent.threadId, scope: 'thread' })
  assert.equal(searchHit.ok, true)
  assert.equal(searchHit.matches.length, 1)
  assert.equal(searchHit.matches[0].source, 'log')
  assert.match(searchHit.matches[0].snippet, /FINAL_MARKER_OK/)

  const searchAll = mgr.searchStepLogs({ query: 'FINAL_MARKER_OK', scope: 'all' })
  assert.equal(searchAll.ok, true)
  assert.equal(searchAll.matches.length, 1)
  mgr.stop()
})

test('parseFreehandActions handles spaced-pipe DSML and never leaks truncated/malformed DSML into reply', () => {
  const spacedDsml = [
    '< | | DSML | | calls>',
    '< | | DSML | | invoke name="action" string="true">bash</ | | DSML | | parameter>',
    '< | | DSML | | parameter name="command" string="true">ls -la "$SA_SCRATCH_DIR"</ | | DSML | | parameter>',
    '< | | DSML | | parameter name="label" string="true">列 scratch</ | | DSML | | parameter>',
    '</ | | DSML | | invoke>',
    '</ | | DSML | | calls>'
  ].join('\n')
  const parsed = parseFreehandActions(spacedDsml)
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].action, 'bash')
  assert.match(parsed[0].command, /ls -la/)

  const brokenDsml = '< | | DSML | | calls>\n< | | DSML | | invoke name="action">bash</ | | DSML | | parameter>'
  assert.equal(looksLikeMalformedProtocolOutput(brokenDsml), true)
  // MUST return [] so supervisor loop triggers format-correction retry instead of dumping raw XML to chat!
  assert.deepEqual(parseFreehandActions(brokenDsml), [])
})

test('computeTicketStage reflects background runningJobCount while keeping awaiting_answer priority', () => {
  const doneWithBg = computeTicketStage(
    { messages: [{ role: 'assistant', status: 'done', content: '已派发后台任务' }] },
    { isRunning: false, runningJobCount: 2 }
  )
  assert.equal(doneWithBg.code, 'working')
  assert.equal(doneWithBg.group, 'working')
  assert.match(doneWithBg.label, /后台 2 任务/)

  const waitingWithBg = computeTicketStage(
    {
      messages: [
        {
          role: 'assistant',
          status: 'awaiting_answer',
          attention: { question: '是否继续第3步？', answeredAt: null }
        }
      ]
    },
    { isRunning: false, runningJobCount: 1 }
  )
  assert.equal(waitingWithBg.code, 'needs_answer')
  assert.equal(waitingWithBg.group, 'person')

  // Earlier unanswered attention MUST survive a subsequent async-wakeup `done` message!
  const earlierUnanswered = computeTicketStage(
    {
      messages: [
        {
          role: 'assistant',
          status: 'awaiting_answer',
          attention: { question: '先核对基线还是直接合入？', answeredAt: null }
        },
        {
          role: 'assistant',
          status: 'done',
          isAsyncWakeup: true,
          content: '后台只读核验已完成。'
        }
      ]
    },
    { isRunning: false, runningJobCount: 0 }
  )
  assert.equal(earlierUnanswered.code, 'needs_answer')
  assert.equal(earlierUnanswered.group, 'person')
  assert.match(earlierUnanswered.actionHint, /先核对基线/)
})

test('appendThreadEvent O(1) sequence cache maintains strictly monotonic sequence numbers', () => {
  const baseDir = makeTmpDir('ev-seq-')
  const r1 = appendThreadEvent('t_seq_1', { type: 'turn.started', payload: { n: 1 } }, baseDir)
  const r2 = appendThreadEvent('t_seq_1', { type: 'step.completed', payload: { n: 2 } }, baseDir)
  const r3 = appendThreadEvent('t_seq_1', { type: 'turn.completed', payload: { n: 3 } }, baseDir)
  assert.equal(r1.seq, 1)
  assert.equal(r2.seq, 2)
  assert.equal(r3.seq, 3)
  const read = readThreadEvents('t_seq_1', { baseDir, limit: 10 })
  assert.equal(read.events.length, 3)
  assert.deepEqual(
    read.events.map((e) => e.seq),
    [1, 2, 3]
  )
})

test('sanitizeExperienceModel & pruneInfraPollutedExperience strip ·默认 suffixes from experience rows', () => {
  assert.equal(sanitizeExperienceModel('grok-4.7·默认'), 'grok-4.7')
  assert.equal(sanitizeExperienceModel('gpt-6.3-astra • 默认'), 'gpt-6.3-astra')
  assert.equal(sanitizeExperienceModel('opus'), 'opus')

  const tmpDir = makeTmpDir('exp-norm-')
  const ledgerPath = path.join(tmpDir, 'routing-experience.jsonl')
  fs.writeFileSync(
    ledgerPath,
    [
      JSON.stringify({ id: 'ep1', role: 'research', agentId: 'grok', model: 'grok-4.7·默认', ok: true }),
      JSON.stringify({ id: 'ep2', role: 'review', agentId: 'codex', model: 'gpt-6.3-astra·默认', ok: true }),
      JSON.stringify({ id: 'ep3', role: 'implement', agentId: 'claude', model: 'opus', ok: true })
    ].join('\n') + '\n',
    'utf8'
  )
  const res = pruneInfraPollutedExperience({ ledgerPath })
  assert.equal(res.ok, true)
  assert.equal(res.removed, 0)
  assert.equal(res.normalized, 2)
  const rows = fs.readFileSync(ledgerPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.deepEqual(
    rows.map((r) => r.model),
    ['grok-4.7', 'gpt-6.3-astra', 'opus']
  )
})

test('dismissAttention clears pending needs_answer without starting a new turn & deleteThread cleans workspace dir', async () => {
  const tmpDir = makeTmpDir('sup-r4-')
  const storePath = path.join(tmpDir, 'super-threads.json')
  const threadsBaseDir = path.join(tmpDir, 'threads')
  let fetchCalls = 0
  const mgr = createSupervisorChatManager({
    storePath,
    threadsBaseDir,
    asyncWorkers: true,
    superAgent: {
      getSnapshot: () => ({
        roster: [],
        worktrees: [{ id: 'wt1', name: 'demo', branch: 'main', path: tmpDir, isMain: true }],
        policy: { confirmBeforeDispatch: 'off' }
      })
    },
    fetchImpl: async () => {
      fetchCalls += 1
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify({ action: 'ask', question: '是否先核对基线？', options: ['是', '否'] }) } }]
        })
      }
    }
  })

  const sent = await mgr.sendMessage({ text: '帮我确认一下', worktreeSelector: 'id:wt1' })
  let snapBefore = mgr.getSnapshot(sent.threadId)
  for (let i = 0; i < 60 && snapBefore.activeThread?.stage?.code !== 'needs_answer'; i += 1) {
    await new Promise((r) => setTimeout(r, 25))
    snapBefore = mgr.getSnapshot(sent.threadId)
  }
  assert.equal(snapBefore.activeThread.stage.code, 'needs_answer')
  const callsBeforeDismiss = fetchCalls

  const dismissed = mgr.dismissAttention({ threadId: sent.threadId })
  assert.equal(dismissed.ok, true)
  assert.equal(dismissed.snapshot.activeThread.stage.code, 'idle')
  assert.equal(dismissed.snapshot.activeThread.pendingAttention, null)
  assert.equal(fetchCalls, callsBeforeDismiss)

  // Verify thread workspace folder exists, then deleteThread cleans it up safely
  const wsDir = path.join(threadsBaseDir, sent.threadId)
  assert.equal(fs.existsSync(wsDir), true)
  mgr.deleteThread(sent.threadId)
  assert.equal(fs.existsSync(wsDir), false)
  mgr.stop()
})

test('getMemfwHealthInfo caches healthy responses for 60s and honors force:true bypass', async () => {
  const tmpDir = makeTmpDir('memfw-cache-')
  let healthCalls = 0
  const mgr = createSupervisorChatManager({
    storePath: path.join(tmpDir, 'threads.json'),
    threadsBaseDir: path.join(tmpDir, 'threads'),
    memfwBridge: {
      health: async () => {
        healthCalls += 1
        return { ok: true, version: '0.8.3', memoryDocuments: 386, changeEvents: 1473 }
      }
    }
  })

  const h1 = await mgr.getMemfwHealthInfo()
  assert.equal(h1.ok, true)
  assert.equal(h1.cached, false)
  assert.equal(healthCalls, 1)

  const h2 = await mgr.getMemfwHealthInfo()
  assert.equal(h2.ok, true)
  assert.equal(h2.cached, true)
  assert.equal(healthCalls, 1)

  const h3 = await mgr.getMemfwHealthInfo({ force: true })
  assert.equal(h3.ok, true)
  assert.equal(h3.cached, false)
  assert.equal(healthCalls, 2)

  // Writing via saveToMemfw invalidates cached health immediately
  const mgr2 = createSupervisorChatManager({
    storePath: path.join(tmpDir, 'threads2.json'),
    threadsBaseDir: path.join(tmpDir, 'threads2'),
    memfwBridge: {
      health: async () => {
        healthCalls += 1
        return { ok: true, version: '0.8.3', memoryDocuments: 386 + healthCalls }
      },
      add: async ({ title }) => ({ ok: true, id: 'abc123def456', title, type: 'decision' })
    }
  })
  await mgr2.getMemfwHealthInfo()
  assert.equal((await mgr2.getMemfwHealthInfo()).cached, true)
  const saved = await mgr2.saveToMemfw({ title: '缓存失效验证', body: '写入后应立即刷新 memfw 计数' })
  assert.equal(saved.ok, true)
  assert.equal((await mgr2.getMemfwHealthInfo()).cached, false)
  mgr2.stop()
  mgr.stop()
})

test('extractBestCliError skips MCP startup chatter, classifies infra errors, and roster hides offline local-qwen', () => {
  const noisyDshStderr = [
    '[CodeGraph] v1.6.7 is available (this server is running v1.6.2).',
    'memfw MCP server ready',
    'Processing request of type ListToolsRequest',
    'dsh: MISSING_CREDENTIAL: llm-deepseek: no API key for provider route "deepseek-official"',
    'Processing request of type ListToolsRequest'
  ].join('\n')
  const best = extractBestCliError(noisyDshStderr, '', 'exit 1')
  assert.match(best, /MISSING_CREDENTIAL/)
  assert.ok(!best.includes('ListToolsRequest'))
  assert.equal(classifyFailureKind(best), 'infra_error')
  assert.equal(classifyFailureKind('ECONNREFUSED: 本地推理服务未启动'), 'infra_error')
  assert.equal(classifyFailureKind('error: failed to run prompt: Prompt turn ended with reason: failed'), 'infra_error')

  const { items: offlineRoster } = buildQuotaAwareRoster({ localQwenReachable: false })
  const lq = offlineRoster.find((a) => a.id === 'local-qwen')
  assert.equal(lq.available, false)
})
