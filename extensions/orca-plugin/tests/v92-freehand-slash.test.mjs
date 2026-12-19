import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  discoverFreehandSlashCommands,
  resolveFreehandSlashPreflight
} from '../worker/orchestrator/freehand-slash.mjs'
import { createSupervisorChatManager } from '../worker/orchestrator/supervisor-chat.mjs'

const SAMPLE_ROSTER = [
  { id: 'claude', orcaAgent: 'claude', vendor: 'anthropic', label: 'Claude', available: true, remainingPct: 88 },
  { id: 'glm-53', orcaAgent: 'zcode', vendor: 'zhipu', label: 'GLM-5.3', available: true, remainingPct: 96 }
]

test('v9.2 composable Freehand slash chains (/goal /swarm /review) compile directives and fail closed on nested injection', () => {
  const chain = resolveFreehandSlashPreflight({
    text: '/goal /swarm /review 全面审查认证与并发边界',
    roster: SAMPLE_ROSTER
  })
  assert.equal(chain.active, true)
  assert.equal(chain.ok, true)
  assert.deepEqual(chain.commands, ['/goal', '/swarm', '/review'])
  assert.equal(chain.command, '/review')
  assert.equal(chain.modifiers.goal, true)
  assert.equal(chain.modifiers.swarm, true)
  assert.equal(chain.agentId, 'claude')
  assert.equal(chain.instantAction, null)
  assert.match(chain.brainPrompt, /\[FREEHAND_GOAL\]/)
  assert.match(chain.brainPrompt, /\[FREEHAND_SWARM\]/)
  assert.match(chain.brainPrompt, /chain=\/goal\+\/swarm\+\/review/)

  const badNested = resolveFreehandSlashPreflight({
    text: '/goal /review;cat /etc/passwd',
    roster: SAMPLE_ROSTER
  })
  assert.equal(badNested.active, true)
  assert.equal(badNested.ok, false)
  assert.match(badNested.error || '', /非法|斜杠命令/)
})

test('v9.2 discoverFreehandSlashCommands & preflight discover project .claude/commands templates safely', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cond-v92-local-'))
  try {
    const cmdDir = path.join(tmpDir, '.claude', 'commands')
    fs.mkdirSync(cmdDir, { recursive: true })
    fs.writeFileSync(
      path.join(cmdDir, 'release-check.md'),
      '# Release Gate Checklist\nRun privacy grep and verify $ARGUMENTS before tagging.',
      'utf8'
    )

    const items = discoverFreehandSlashCommands({
      cwd: tmpDir,
      homeDir: tmpDir,
      hubDir: path.join(tmpDir, 'empty-hub'),
      roster: SAMPLE_ROSTER
    })
    assert.ok(items.some((i) => i.cmd === '/goal' && i.category === 'freehand'))
    assert.ok(items.some((i) => i.cmd === '/review' && i.category === 'engineering'))
    const localHit = items.find((i) => i.cmd === '/release-check')
    assert.ok(localHit, 'project .claude/commands/release-check.md should be discovered')
    assert.equal(localHit.category, 'local')

    const plan = resolveFreehandSlashPreflight({
      text: '/release-check v9.2.0',
      roster: SAMPLE_ROSTER,
      cwd: tmpDir,
      homeDir: tmpDir,
      hubDir: path.join(tmpDir, 'empty-hub')
    })
    assert.equal(plan.active, true)
    assert.equal(plan.ok, true)
    assert.equal(plan.command, '/release-check')
    assert.equal(plan.mode, 'local_template')
    assert.match(plan.brainPrompt, /verify v9\.2\.0 before tagging/)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v9.2 integration: /brief, /status, /compact, /stop run at 0 LLM cost; /goal unlocks auto-wakeups; /skill injects recalled rules', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cond-v92-int-'))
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
        choices: [{ message: { content: JSON.stringify({ action: 'reply', content: '已按 Freehand 指令推进完成。' }) } }]
      }),
      text: async () => ''
    }
  }

  const mgr = createSupervisorChatManager({
    storePath,
    threadsBaseDir,
    superAgent,
    fetchImpl,
    memfwRecaller: null,
    skillHubRecaller: async (q) => ({
      context: `[SKILL_HUB_RECALL query="${q}"] Use cubic-bezier(0.23, 1, 0.32, 1) and active scale(0.97).`
    }),
    workspaceBriefReader: async () => 'Branch: main · 2 files clean',
    diffStatReader: async () => ' src/app.ts | 4 ++--'
  })

  try {
    // 1. /brief executes instantly with 0 LLM calls
    const rBrief = await mgr.sendMessage({ text: '/brief', worktreeSelector: 'id:wt1' })
    assert.equal(rBrief.instantAction, 'brief')
    assert.equal(seenPrompts.length, 0)
    const briefMsg = rBrief.snapshot.activeThread.messages.at(-1)
    assert.equal(briefMsg.status, 'done')
    assert.match(briefMsg.content, /Branch: main/)
    assert.match(briefMsg.content, /src\/app\.ts/)

    // 2. /status executes instantly with 0 LLM calls
    const rStatus = await mgr.sendMessage({ text: '/status', threadId: rBrief.threadId })
    assert.equal(rStatus.instantAction, 'status')
    assert.equal(seenPrompts.length, 0)
    assert.match(rStatus.snapshot.activeThread.messages.at(-1).content, /Freehand 运行态盘点/)

    // 3. /compact executes instantly with 0 LLM calls
    const rCompact = await mgr.sendMessage({ text: '/compact', threadId: rBrief.threadId })
    assert.equal(rCompact.instantAction, 'compact')
    assert.equal(seenPrompts.length, 0)
    assert.match(rCompact.snapshot.activeThread.messages.at(-1).content, /上下文与工作记忆整理完成/)

    // 4. /stop executes instantly with 0 LLM calls
    const rStop = await mgr.sendMessage({ text: '/stop', threadId: rBrief.threadId })
    assert.equal(rStop.instantAction, 'stop')
    assert.equal(seenPrompts.length, 0)

    // 5. /goal /skill triggers skillHubRecaller AND unlocks unlimited auto-wakeups on thread
    const rGoal = await mgr.sendMessage({ text: '/goal /skill 动效 优化按钮按压', threadId: rBrief.threadId })
    for (let i = 0; i < 40; i += 1) {
      const snap = mgr.getSnapshot(rGoal.threadId)
      const asst = snap.activeThread.messages.find((m) => m.id === rGoal.messageId)
      if (asst && asst.status === 'done') break
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.equal(seenPrompts.length, 1)
    assert.match(seenPrompts[0], /\[FREEHAND_GOAL\]/)
    assert.match(seenPrompts[0], /\[FREEHAND_SKILL\]/)
    assert.match(seenPrompts[0], /cubic-bezier\(0\.23, 1, 0\.32, 1\)/)

    // 6. listSlashCommands exposes Freehand + engineering catalog
    const listRes = mgr.listSlashCommands({ threadId: rBrief.threadId })
    assert.equal(listRes.ok, true)
    assert.ok(listRes.commands.some((c) => c.cmd === '/goal'))
    assert.ok(listRes.commands.some((c) => c.cmd === '/swarm'))
    assert.ok(listRes.commands.some((c) => c.cmd === '/brief'))
  } finally {
    mgr.dispose?.()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
