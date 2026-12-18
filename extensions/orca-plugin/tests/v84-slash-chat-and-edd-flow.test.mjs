import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { buildGroundingExecutionFacts, resolveChatSlashPreflight } from '../worker/orchestrator/chat-routing-helpers.mjs'
import { evaluateDispatchGuard } from '../worker/decision/index.mjs'
import { rewriteSaWorkerCommand } from '../worker/orchestrator/freehand-runtime.mjs'
import { loadRoutingPolicy, saveRoutingPolicy } from '../worker/orchestrator/super-agent.mjs'
import { createSupervisorChatManager } from '../worker/orchestrator/supervisor-chat.mjs'

const SAMPLE_ROSTER = [
  { id: 'claude', orcaAgent: 'claude', vendor: 'anthropic', label: 'Claude', available: true, remainingPct: 88 },
  { id: 'glm-53', orcaAgent: 'zcode', vendor: 'zhipu', label: 'GLM', available: true, remainingPct: 95 },
  { id: 'cursor', orcaAgent: 'cursor', vendor: 'cursor', label: 'Cursor', available: true, remainingPct: 100 }
]

test('v8.4 resolveChatSlashPreflight ignores normal text and filesystem paths', () => {
  assert.deepEqual(resolveChatSlashPreflight({ text: '帮我查一下登录逻辑', roster: SAMPLE_ROSTER }), { active: false })
  assert.deepEqual(resolveChatSlashPreflight({ text: '/tmp/foo/bar.log 是最新的报错', roster: SAMPLE_ROSTER }), {
    active: false
  })
  assert.deepEqual(resolveChatSlashPreflight({ text: '/unknown-cmd hello', roster: SAMPLE_ROSTER }), { active: false })
})

test('v8.4 resolveChatSlashPreflight resolves known slash command to optimal vendor & structured prompt', () => {
  const plan = resolveChatSlashPreflight({ text: '/review 检查 auth.ts 权限边界', roster: SAMPLE_ROSTER })
  assert.equal(plan.active, true)
  assert.equal(plan.ok, true)
  assert.equal(plan.command, '/review')
  assert.equal(plan.recommendedRole, 'review')
  assert.equal(plan.recommendedExecMode, 'plan')
  assert.equal(plan.agentId, 'claude')
  assert.equal(plan.mode, 'native_slash')
  assert.match(plan.brainPrompt, /\[SLASH_DISPATCH /)
  assert.match(plan.brainPrompt, /command=\/review/)
  assert.match(plan.brainPrompt, /检查 auth\.ts 权限边界/)
})

test('v8.4 resolveChatSlashPreflight fails closed on shell-injected slash command', () => {
  const bad = resolveChatSlashPreflight({ text: '/review;rm -rf /', roster: SAMPLE_ROSTER })
  assert.equal(bad.active, true)
  assert.equal(bad.ok, false)
  assert.match(bad.error || '', /斜杠命令|非法|invalid/i)
})

test('v8.4 integration: sendMessage routes /security via cli-slash-adapter, logs slash.resolved, and blocks injection', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cond-v84-slash-'))
  const storePath = path.join(tmpDir, 'threads.json')
  const threadsBaseDir = path.join(tmpDir, 'threads')
  const seenPrompts = []

  const superAgent = {
    getSnapshot: () => ({
      roster: SAMPLE_ROSTER,
      worktrees: [{ id: 'wt1', path: tmpDir, displayName: 'Demo · main', folderName: 'Demo', branch: 'main' }],
      policy: {
        confirmBeforeDispatch: 'off',
        decisionBackend: 'local-bandit',
        decisionHarness: { guard: 'off', supervision: 'off', grounding: 'off', memoryGate: 'off' }
      }
    })
  }

  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(String(init?.body || '{}'))
    const userMsg = (body.messages || []).filter((m) => m.role === 'user').at(-1)
    seenPrompts.push(String(userMsg?.content || ''))
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: JSON.stringify({ action: 'reply', content: '已完成安全审计方案整理。' }) } }]
      }),
      text: async () => ''
    }
  }

  const mgr = createSupervisorChatManager({
    storePath,
    threadsBaseDir,
    superAgent,
    fetchImpl,
    memfwRecaller: null
  })

  try {
    // 1. Shell-injected slash must fail closed BEFORE calling Brain
    await assert.rejects(
      () => mgr.sendMessage({ text: '/review;cat /etc/passwd', worktreeSelector: 'id:wt1' }),
      /斜杠命令|非法|invalid/i
    )
    assert.equal(seenPrompts.length, 0)

    // 2. Valid /security slash resolves cleanly and logs slash.resolved
    const sent = await mgr.sendMessage({ text: '/security 审计 RPC 入参校验', worktreeSelector: 'id:wt1' })
    const thId = sent.threadId
    for (let i = 0; i < 40; i += 1) {
      const snap = mgr.getSnapshot(thId)
      const asst = (snap.activeThread?.messages || []).find((m) => m.role === 'assistant')
      if (asst && asst.status === 'done') break
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.equal(seenPrompts.length, 1)
    assert.match(seenPrompts[0], /\[SLASH_DISPATCH /)
    assert.match(seenPrompts[0], /command=\/security/)
    assert.match(seenPrompts[0], /recommendedRole=review/)
    assert.match(seenPrompts[0], /recommendedExecMode=plan/)

    // User-facing message stays clean verbatim text
    const snap = mgr.getSnapshot(thId)
    const userBubble = (snap.activeThread?.messages || []).find((m) => m.role === 'user')
    assert.equal(userBubble?.content, '/security 审计 RPC 入参校验')

    const evs = mgr.readEvents(thId).events
    const slashEv = evs.find((e) => e.type === 'slash.resolved')
    assert.ok(slashEv, 'expected slash.resolved event in events.jsonl')
    assert.equal(slashEv.payload.command, '/security')
    assert.equal(slashEv.payload.agentId, 'claude')
  } finally {
    mgr.dispose?.()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v8.4 calibrated thresholds persist through routing-policy and govern evaluateDispatchGuard', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cond-v84-thresh-'))
  const polPath = path.join(tmpDir, 'routing-policy.json')
  try {
    saveRoutingPolicy(
      {
        decisionBackend: 'local-http',
        decisionEndpoint: 'http://127.0.0.1:8094/v1/systemone',
        decisionHarness: {
          guard: 'enforce',
          thresholds: { guard: { pass: 0.85, fail: 0.25 } }
        }
      },
      polPath
    )
    const loaded = loadRoutingPolicy(polPath)
    assert.deepEqual(loaded.decisionHarness.thresholds?.guard, { pass: 0.85, fail: 0.25 })

    // Probability 0.78 would PASS under default (0.70), but becomes INCONCLUSIVE & blocked under calibrated 0.85!
    const verdict = await evaluateDispatchGuard({
      mode: 'enforce',
      policy: loaded,
      userConstraint: '只改 tests',
      proposedCommand: 'sa-worker --role implement --mode build',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ answers: { safe_to_run: { type: 'noul', noul: 0.78 } } })
      })
    })
    assert.equal(verdict.status, 'INCONCLUSIVE')
    assert.equal(verdict.shouldBlock, true)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v8.4.2 buildGroundingExecutionFacts preserves async _wakeupFact and head+tail excerpts up to 2600 chars', () => {
  const longBody = `${'HEAD_FACT '.repeat(220)}${'MIDDLE '.repeat(220)}${'TAIL_EXIT_0 '.repeat(110)}`
  const facts = buildGroundingExecutionFacts({
    _wakeupFact: { title: 'async worker', status: 'done', exitCode: 0, outputTail: 'wakeup summary' },
    delegations: [{ title: 'sed digest', status: 'done', exitCode: 0, output: longBody }]
  })
  assert.equal(facts.length, 2)
  assert.equal(facts[0].title, 'async worker')
  assert.match(facts[1].outputTail, /^HEAD_FACT /)
  assert.match(facts[1].outputTail, /TAIL_EXIT_0 $/)
  assert.ok(facts[1].outputTail.length <= 2610)
})

test('v8.5 rewriteSaWorkerCommand preserves "$SA_SCRATCH_DIR/..." expansion while safely quoting composite models and blocking cmd-subst', () => {
  const withScratch = rewriteSaWorkerCommand(
    'sa-worker --role research --output-file "$SA_SCRATCH_DIR/perf-audit.md" "audit"',
    { agentId: 'glm-53', mode: 'plan' }
  )
  assert.match(withScratch, /--output-file "\$SA_SCRATCH_DIR\/perf-audit\.md"/)
  assert.doesNotMatch(withScratch, /'"\$SA_SCRATCH_DIR/)

  const unquotedEnv = rewriteSaWorkerCommand(
    'sa-worker --role research --output-file $SA_SCRATCH_DIR/api-doc.md "doc"',
    { agentId: 'glm-53' }
  )
  assert.match(unquotedEnv, /--output-file "\$SA_SCRATCH_DIR\/api-doc\.md"/)

  const compositeModel = rewriteSaWorkerCommand('sa-worker --role research "check"', {
    model: '["deepseek-account","deepseek-flash"]'
  })
  assert.match(compositeModel, /--model '\["deepseek-account","deepseek-flash"\]'/)

  const cmdSubst = rewriteSaWorkerCommand('sa-worker --output-file "$(rm -rf /)" "bad"', { agentId: 'glm-53' })
  assert.match(cmdSubst, /--output-file '"\$\(rm -rf \/\)"'/)
})
