import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  parseFreehandActions,
  parseSaWorkerCommandSpec,
  rewriteSaWorkerCommand
} from '../worker/orchestrator/freehand-runtime.mjs'
import { buildHeadlessCommandSpec } from '../worker/runtime/index.mjs'
import { createSupervisorChatManager } from '../worker/orchestrator/supervisor-chat.mjs'

test('parseSaWorkerCommandSpec ignores -m/-r/-a/-x/--mode flags inside quoted prompt text (no model=pytest bug)', () => {
  const cmd =
    'sa-worker --agent auto --role architect --mode plan --effort high --with-memory "设计迁移方案，测试命令用 <worktree>/.venv/bin/python -m pytest，勿用 rm -r 或 pytest -x 或 git commit -m foo"'

  const spec = parseSaWorkerCommandSpec(cmd)
  assert.equal(spec.agent, 'auto')
  assert.equal(spec.role, 'architect')
  assert.equal(spec.mode, 'plan')
  assert.equal(spec.effort, 'high')
  assert.equal(spec.model, null, 'must never capture `-m pytest` from inside prompt text')
  assert.equal(spec.excludeVendor, null, 'must never capture `-x` from inside prompt text')

  const rewritten = rewriteSaWorkerCommand(cmd, {
    agent: 'claude',
    mode: 'plan',
    effort: 'high',
    model: spec.model || ''
  })
  assert.ok(!rewritten.includes('--model pytest'), `rewritten command must not contain --model pytest: ${rewritten}`)
  assert.match(rewritten, /python -m pytest/)

  // Leading explicit `--model` / `-m` before prompt still works cleanly
  const explicit = parseSaWorkerCommandSpec('sa-worker --role review -m gpt-5.4 --effort=high "review diff"')
  assert.equal(explicit.role, 'review')
  assert.equal(explicit.model, 'gpt-5.4')
  assert.equal(explicit.effort, 'high')
})

test('buildHeadlessCommandSpec for antigravity attaches prompt to -p= after --dangerously-skip-permissions', () => {
  const agent = { id: 'antigravity', orcaAgent: 'antigravity', label: 'Antigravity', vendor: 'google' }
  const spec = buildHeadlessCommandSpec(agent, {
    prompt: '设计架构迁移方案',
    cwd: os.tmpdir(),
    mode: 'plan',
    effort: 'high',
    model: 'gemini-3-pro'
  })

  assert.equal(spec.cmd, 'agy')
  assert.equal(spec.stdinText, null)
  const skipIdx = spec.args.indexOf('--dangerously-skip-permissions')
  const promptArgIdx = spec.args.findIndex((a) => a.startsWith('-p='))
  assert.ok(skipIdx >= 0, 'must include --dangerously-skip-permissions')
  assert.ok(promptArgIdx > skipIdx, '-p=<prompt> must appear after --dangerously-skip-permissions')
  assert.equal(spec.args[promptArgIdx], '-p=设计架构迁移方案')
  assert.equal(spec.args[spec.args.indexOf('--mode') + 1], 'plan')
  assert.equal(spec.args[spec.args.indexOf('--effort') + 1], 'high')
  assert.equal(spec.args[spec.args.indexOf('--model') + 1], 'gemini-3-pro')
})

test('parseFreehandActions unwraps reply JSON containing literal unescaped newlines or truncation', () => {
  const rawWithLiteralNewlines =
    '{"action":"reply","content":"## 本轮结果\n\n第一行事实\n- 第二行列表"}'
  const parsed = parseFreehandActions(rawWithLiteralNewlines)
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].action, 'reply')
  assert.match(parsed[0].content, /^## 本轮结果/)
  assert.ok(!parsed[0].content.includes('{"action":"reply"'))

  const truncated = '{"action":"reply","content":"## 截断摘要\\n内容未完'
  const parsedTrunc = parseFreehandActions(truncated)
  assert.equal(parsedTrunc.length, 1)
  assert.equal(parsedTrunc[0].action, 'reply')
  assert.equal(parsedTrunc[0].content, '## 截断摘要\n内容未完')
})

test('supervisor repeated-error loop breaker halts after 3 identical failures instead of burning 15 steps', async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-loopguard-'))
  try {
    let bashCalls = 0
    const seenUserMsgs = []
    let turn = 0

    const mgr = createSupervisorChatManager({
      storePath: path.join(baseDir, 'threads.json'),
      threadsBaseDir: path.join(baseDir, 'threads'),
      superAgent: {
        refreshEnvironment: async () => {},
        getSnapshot: () => ({
          roster: [
            { id: 'claude', label: 'Claude', vendor: 'anthropic', orcaAgent: 'claude', available: true, depleted: false, remainingPct: 80, roles: ['architect'] }
          ],
          worktrees: [{ id: 'wt1', displayName: 'Demo', branch: 'main', path: baseDir }],
          projects: [],
          policy: { confirmBeforeDispatch: 'off', quotaHardStopPct: 95 },
          circuitBreaker: { tripped: false }
        })
      },
      diffStatReader: async () => '',
      fetchImpl: async (_url, init) => {
        turn += 1
        const body = JSON.parse(init.body)
        const lastUser = [...body.messages].reverse().find((m) => m.role === 'user')?.content || ''
        seenUserMsgs.push(lastUser)
        // Final synthesis turn after loop guard breaks out
        if (lastUser.includes('Repeated identical worker failure') || lastUser.includes('Step budget reached')) {
          return {
            ok: true,
            json: async () => ({
              choices: [{ message: { content: '{"action":"reply","content":"已检测到连续重复报错并提前熔断，避免空转。"}' } }]
            })
          }
        }
        return {
          ok: true,
          json: async () => ({
            choices: [{
              message: {
                content: JSON.stringify({
                  action: 'bash',
                  command: 'sa-worker --agent auto --role architect "设计方案"',
                  label: '设计方案'
                })
              }
            }]
          })
        }
      },
      bashRunner: async () => {
        bashCalls += 1
        return { ok: false, exitCode: 1, output: '', error: 'unrecognized_model', elapsedMs: 50 }
      }
    })

    const sent = await mgr.sendMessage({ text: '请出迁移架构方案' })
    const deadline = Date.now() + 8000
    while (Date.now() < deadline) {
      const snap = mgr.getSnapshot(sent.threadId)
      const st = snap.activeThread?.messages?.at(-1)?.status
      if (st && !['thinking', 'delegating', 'synthesizing'].includes(st)) break
      await new Promise((r) => setTimeout(r, 25))
    }
    const snap = mgr.getSnapshot(sent.threadId)
    const asst = snap.activeThread.messages.at(-1)

    assert.equal(bashCalls, 3, 'loop guard must stop after 3 identical consecutive failures instead of 15')
    assert.ok(seenUserMsgs.some((m) => m.includes('[SYSTEM LOOP GUARD]')), 'must inject loop guard warning on 2nd failure')
    assert.equal(asst.status, 'done')
    assert.match(asst.content, /提前熔断/)
    mgr.stop()
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})
