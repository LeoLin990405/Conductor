import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  createLocalSkill,
  learnLocalSkill,
  listSkillHubSkills,
  readSkillContent,
  recallSkillHub,
  removeSkillHubEntry,
  updateSkillHubEntry
} from '../worker/knowledge/skill-hub.mjs'
import {
  discoverFreehandSlashCommands,
  resolveFreehandSlashPreflight
} from '../worker/orchestrator/freehand-slash.mjs'
import { createSupervisorChatManager } from '../worker/orchestrator/supervisor-chat.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SKILL_HUB_CLI = path.resolve(__dirname, '..', 'bin', 'sa-skill-hub')

const SAMPLE_ROSTER = [
  { id: 'claude', orcaAgent: 'claude', vendor: 'anthropic', label: 'Claude', available: true, remainingPct: 88 },
  { id: 'glm-53', orcaAgent: 'zcode', vendor: 'zhipu', label: 'GLM-5.3', available: true, remainingPct: 96 }
]

test('v9.3 composable Freehand slash chains (/goal /swarm /review) compile pure-dispatcher directives and block nested injection', () => {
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
  assert.equal(chain.controlAction, null)
  assert.match(chain.brainPrompt, /\[PURE_DISPATCHER\]/)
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

test('v9.3 Skill Hub lifecycle (create · learn · update · toggle · recall · remove) + sa-skill-hub CLI work end-to-end', async () => {
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cond-v93-hub-'))
  const noopExec = async () => ({ stdout: '{}' })

  try {
    // 1. Create a new local skill
    const created = await createLocalSkill({
      name: 'sqlite-busy-guard',
      description: 'SQLite 锁冲突与指数退避重试规范',
      tags: ['sqlite', 'reliability'],
      content: '# SQLite Busy Guard\n\nAlways set busy_timeout=5000 and retry SQLITE_BUSY with jitter.',
      hubDir,
      memfwBin: null,
      execFileFn: noopExec
    })
    assert.equal(created.ok, true)
    assert.equal(created.action, 'created')
    assert.equal(created.skillId, 'local/sqlite-busy-guard')

    // Reject duplicate create without overwrite
    const dup = await createLocalSkill({
      name: 'sqlite-busy-guard',
      description: 'dup',
      content: 'dup',
      hubDir,
      memfwBin: null,
      execFileFn: noopExec
    })
    assert.equal(dup.ok, false)

    // 2. Learn (idempotent append) into the same skill
    const learned = await learnLocalSkill({
      name: 'sqlite-busy-guard',
      lessons: ['Use WAL mode on concurrent writers', 'Never hold write tx across network calls'],
      source: 'thread:t_123',
      hubDir,
      memfwBin: null,
      execFileFn: noopExec
    })
    assert.equal(learned.ok, true)
    assert.equal(learned.action, 'appended')
    const body = readSkillContent({ skillId: 'local/sqlite-busy-guard', hubDir })
    assert.equal(body.ok, true)
    assert.match(body.content, /Learned Update/)
    assert.match(body.content, /WAL mode/)

    // 3. Recall finds enabled local skill & discovery exposes it as /sqlite-busy-guard
    const hit1 = await recallSkillHub({ query: 'sqlite busy retry WAL', hubDir, memfwBin: null })
    assert.equal(hit1.skills.length, 1)
    assert.equal(hit1.skills[0].skillId, 'local/sqlite-busy-guard')

    const cmds1 = discoverFreehandSlashCommands({ cwd: hubDir, homeDir: hubDir, hubDir, roster: SAMPLE_ROSTER })
    assert.ok(cmds1.some((c) => c.cmd === '/sqlite-busy-guard' && c.category === 'skill-hub'))

    // 4. Disable skill -> excluded from recall AND slash discovery, still visible in list
    const disabled = await updateSkillHubEntry({
      skillId: 'sqlite-busy-guard',
      enabled: false,
      hubDir,
      memfwBin: null,
      execFileFn: noopExec
    })
    assert.equal(disabled.ok, true)
    assert.equal(disabled.action, 'disabled')

    const hit2 = await recallSkillHub({ query: 'sqlite busy retry WAL', hubDir, memfwBin: null })
    assert.equal(hit2.skills.length, 0)
    const cmds2 = discoverFreehandSlashCommands({ cwd: hubDir, homeDir: hubDir, hubDir, roster: SAMPLE_ROSTER })
    assert.ok(!cmds2.some((c) => c.cmd === '/sqlite-busy-guard'))

    const listed = listSkillHubSkills({ hubDir, includeDisabled: true })
    assert.equal(listed.total, 1)
    assert.equal(listed.disabledCount, 1)

    // 5. CLI smoke test (create + toggle + list + remove via bin/sa-skill-hub)
    const cliCreate = JSON.parse(
      execFileSync(
        process.execPath,
        [
          SKILL_HUB_CLI,
          'create',
          'api-error-contract',
          '--desc',
          'REST API 错误码契约',
          '--tags',
          'api,contract',
          '--content',
          'Return structured {code, message} on 4xx/5xx.',
          '--hub-dir',
          hubDir
        ],
        { encoding: 'utf8' }
      )
    )
    assert.equal(cliCreate.ok, true)
    assert.equal(cliCreate.skillId, 'local/api-error-contract')

    const removed = await removeSkillHubEntry({
      target: 'local/sqlite-busy-guard',
      hubDir,
      memfwBin: null,
      execFileFn: noopExec
    })
    assert.equal(removed.ok, true)
    assert.equal(removed.removedSkillId, 'local/sqlite-busy-guard')
    assert.equal(listSkillHubSkills({ hubDir }).total, 1)
  } finally {
    fs.rmSync(hubDir, { recursive: true, force: true })
  }
})

test('v9.3 pure-dispatcher integration: /status /skill-create /learn /skill-manage all route to Brain (zero local execution); only /stop aborts', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cond-v93-int-'))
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
        choices: [{ message: { content: JSON.stringify({ action: 'reply', content: '已按纯调度指令派发 Worker。' }) } }]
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
    skillHubRecaller: async ({ query }) => ({
      promptBlock: `[Skill Hub Recall query="${query}"] Use cubic-bezier(0.23, 1, 0.32, 1) and active scale(0.97).`
    })
  })

  const waitDone = async (threadId, messageId) => {
    for (let i = 0; i < 40; i += 1) {
      const snap = mgr.getSnapshot(threadId)
      const asst = snap.activeThread.messages.find((m) => m.id === messageId)
      if (asst && asst.status === 'done') return asst
      await new Promise((r) => setTimeout(r, 25))
    }
    throw new Error(`Timed out waiting for ${messageId}`)
  }

  try {
    // 1. /stop is a pure abort control signal (never calls Brain)
    const rStop = await mgr.sendMessage({ text: '/stop', worktreeSelector: 'id:wt1' })
    assert.equal(rStop.controlAction, 'stop')
    assert.equal(seenPrompts.length, 0)

    // 2. /status routes through Freehand Brain (pure dispatcher, no direct local repo execution)
    const rStatus = await mgr.sendMessage({ text: '/status', threadId: rStop.threadId })
    await waitDone(rStatus.threadId, rStatus.messageId)
    assert.equal(seenPrompts.length, 1)
    assert.match(seenPrompts[0], /command=\/status/)
    assert.match(seenPrompts[0], /\[PURE_DISPATCHER\]/)

    // 3. /skill-create instructs Brain to dispatch Worker using sa-skill-hub create
    const rCreate = await mgr.sendMessage({ text: '/skill-create 沉淀前端按钮按压规范', threadId: rStop.threadId })
    await waitDone(rCreate.threadId, rCreate.messageId)
    assert.match(seenPrompts[1], /\[FREEHAND_SKILL_CREATE\]/)
    assert.match(seenPrompts[1], /sa-skill-hub create/)

    // 4. /learn instructs Brain to dispatch Worker using sa-skill-hub learn
    const rLearn = await mgr.sendMessage({ text: '/learn 复盘刚才的构建路径坑', threadId: rStop.threadId })
    await waitDone(rLearn.threadId, rLearn.messageId)
    assert.match(seenPrompts[2], /\[FREEHAND_SKILL_LEARN\]/)
    assert.match(seenPrompts[2], /sa-skill-hub learn/)

    // 5. /skill-manage instructs Brain to dispatch Worker using sa-skill-hub
    const rManage = await mgr.sendMessage({ text: '/skill-manage 列出并停用冗余技能', threadId: rStop.threadId })
    await waitDone(rManage.threadId, rManage.messageId)
    assert.match(seenPrompts[3], /\[FREEHAND_SKILL_MANAGE\]/)
    assert.match(seenPrompts[3], /sa-skill-hub/)

    // 6. /goal /skill unlocks unlimited auto-wakeups AND injects Skill Hub recall promptBlock
    const rGoalSkill = await mgr.sendMessage({ text: '/goal /skill 动效 优化按钮按压', threadId: rStop.threadId })
    await waitDone(rGoalSkill.threadId, rGoalSkill.messageId)
    assert.match(seenPrompts[4], /\[FREEHAND_GOAL\]/)
    assert.match(seenPrompts[4], /\[FREEHAND_SKILL\]/)
    assert.match(seenPrompts[4], /cubic-bezier\(0\.23, 1, 0\.32, 1\)/)
  } finally {
    mgr.dispose?.()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
