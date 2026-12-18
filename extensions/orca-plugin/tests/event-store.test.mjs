import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  appendThreadEvent,
  backfillThreadEventsIfNeeded,
  buildEventCheckpointContext,
  deleteScratchArtifact,
  getThreadEventsPath,
  inspectScratchDirectory,
  listScratchArtifacts,
  readScratchArtifact,
  readThreadEvents,
  upsertMemoryLedgerEntry
} from '../worker/orchestrator/chat-store.mjs'
import { createSupervisorChatManager } from '../worker/orchestrator/supervisor-chat.mjs'

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'conductor-event-store-'))
}

test('event-store appends 0600 JSONL monotonically, filters scratch artifacts, and scopes checkpoint by repository', () => {
  const tmp = makeTmpDir()
  const baseDir = path.join(tmp, 'threads')
  const tid = 'st_evt_01'
  const alphaPath = path.join(tmp, 'DemoAlpha')
  const otherPath = path.join(tmp, 'OtherRepo')

  const e1 = appendThreadEvent(
    tid,
    {
      turnId: 'm_a_1',
      worktreePath: alphaPath,
      worktreeName: 'DemoAlpha · main',
      type: 'step.completed',
      payload: {
        pillKey: 'fh_1',
        title: '调研目标架构',
        agentId: 'grok',
        agentLabel: 'Grok',
        modelUsed: 'grok-4.7-build-fast',
        elapsedMs: 42000,
        logPath: '/tmp/step-1.log',
        summary: '已完成架构与接口核验。'
      }
    },
    baseDir
  )
  const e2 = appendThreadEvent(
    tid,
    {
      turnId: 'm_a_2',
      worktreePath: otherPath,
      worktreeName: 'OtherRepo · dev',
      type: 'step.completed',
      payload: {
        pillKey: 'fh_1',
        title: '漂移到错仓的步骤',
        agentId: 'claude',
        agentLabel: 'Claude',
        summary: '不应混入 DemoAlpha'
      }
    },
    baseDir
  )
  assert.equal(e1.seq, 1)
  assert.equal(e2.seq, 2)

  const evPath = getThreadEventsPath(tid, baseDir)
  assert.equal(fs.statSync(evPath).mode & 0o777, 0o600)

  const scratchDir = path.join(baseDir, tid, 'scratch')
  fs.mkdirSync(scratchDir, { recursive: true })
  fs.writeFileSync(path.join(scratchDir, 'brief-architect.md'), '# Architecture Brief\n')
  fs.writeFileSync(path.join(scratchDir, 'roster.json'), '{}')
  fs.writeFileSync(path.join(scratchDir, 'step-1.log'), 'raw log')
  fs.writeFileSync(path.join(scratchDir, '.sa-meta-1.log'), 'meta')

  const arts = listScratchArtifacts(scratchDir)
  assert.equal(arts.length, 1)
  assert.equal(arts[0].name, 'brief-architect.md')

  const cp = buildEventCheckpointContext({
    threadId: tid,
    worktreePath: alphaPath,
    scratchDir,
    baseDir,
    resumeTurnId: 'm_a_1'
  })
  assert.equal(cp.completedCount, 1)
  assert.equal(cp.artifactCount, 1)
  assert.equal(cp.ignoredOtherRepoSteps, 1)
  assert.match(cp.block, /调研目标架构/)
  assert.match(cp.block, /brief-architect\.md/)
  assert.doesNotMatch(cp.block, /漂移到错仓的步骤/)
})

test('upsertMemoryLedgerEntry auto-records completed steps while preserving human-written notes verbatim', () => {
  const tmp = makeTmpDir()
  const memFile = path.join(tmp, 'memory.md')
  fs.writeFileSync(memFile, '# 人工约束\n- 严禁修改公共接口签名\n', 'utf8')

  const ok = upsertMemoryLedgerEntry({
    memoryFile: memFile,
    entry: {
      title: '盘点运行时入口',
      agentLabel: 'Grok',
      modelUsed: 'grok-4.7-build-fast',
      elapsedMs: 15000,
      worktreeName: 'DemoAlpha · main',
      changedFiles: [{ path: 'src/runtime.py' }],
      output: '确认入口位于 src/runtime.py'
    }
  })
  assert.equal(ok, true)
  const content = fs.readFileSync(memFile, 'utf8')
  assert.match(content, /# 人工约束/)
  assert.match(content, /严禁修改公共接口签名/)
  assert.match(content, /自动沉淀 · 已完成步骤账本/)
  assert.match(content, /盘点运行时入口/)
  assert.match(content, /src\/runtime\.py/)
})

test('breakpoint resume preserves completed steps in-place, injects event checkpoint + scratch artifacts, and restart retains audit history', async () => {
  const tmp = makeTmpDir()
  const alphaDir = path.join(tmp, 'DemoAlpha')
  const otherDir = path.join(tmp, 'OtherRepo')
  fs.mkdirSync(alphaDir, { recursive: true })
  fs.mkdirSync(otherDir, { recursive: true })
  fs.writeFileSync(path.join(alphaDir, 'README.md'), '# DemoAlpha\n')

  const storePath = path.join(tmp, 'threads.json')
  const threadsBaseDir = path.join(tmp, 'threads')
  const worktrees = [
    { id: 'wt-alpha', displayName: 'DemoAlpha · main', branch: 'main', path: alphaDir },
    { id: 'wt-other', displayName: 'OtherRepo · dev', branch: 'dev', path: otherDir }
  ]

  let phase = 'turn1'
  let brainCall = 0
  const seenPrompts = []

  const mgr = createSupervisorChatManager({
    storePath,
    threadsBaseDir,
    experiencePath: path.join(tmp, 'exp.jsonl'),
    playbookPath: path.join(tmp, 'playbook.json'),
    datasetPath: path.join(tmp, 'dataset.jsonl'),
    memfwRecaller: null,
    getFocusedWorkspace: () => ({ workspaceId: 'wt-alpha', path: alphaDir, project: 'DemoAlpha', displayName: 'DemoAlpha · main' }),
    superAgent: {
      getSnapshot: () => ({ roster: [], worktrees, projects: [], policy: {}, circuitBreaker: { tripped: false } })
    },
    diffStatReader: async () => '',
    bashRunner: async ({ command, scratchDir }) => {
      if (command.includes('step-research')) {
        fs.mkdirSync(scratchDir, { recursive: true })
        fs.writeFileSync(path.join(scratchDir, 'design-brief.md'), '# Findings\nAll APIs mapped.\n')
        return { ok: true, exitCode: 0, output: '已完成核心模块调研并写入 design-brief.md', elapsedMs: 1200 }
      }
      if (command.includes('step-architect') && phase === 'turn1') {
        throw new Error('simulated mid-turn interruption')
      }
      return { ok: true, exitCode: 0, output: '架构方案已基于 design-brief.md 完成', elapsedMs: 900 }
    },
    fetchImpl: async (_url, init) => {
      brainCall += 1
      const body = JSON.parse(init.body)
      seenPrompts.push(body.messages)
      if (phase === 'turn1' && brainCall === 1) {
        return {
          ok: true,
          json: async () => ({
            choices: [{ message: { content: JSON.stringify({ action: 'bash', command: 'sa-worker --role research "step-research"', label: '调研核心模块' }) } }]
          })
        }
      }
      if (phase === 'turn1' && brainCall === 2) {
        return {
          ok: true,
          json: async () => ({
            choices: [{ message: { content: JSON.stringify({ action: 'bash', command: 'sa-worker --role architect "step-architect"', label: '输出迁移架构' }) } }]
          })
        }
      }
      if (phase === 'resume' && brainCall === 3) {
        return {
          ok: true,
          json: async () => ({
            choices: [{ message: { content: JSON.stringify({ action: 'bash', command: 'sa-worker --role architect "step-architect-resumed"', label: '续跑迁移架构' }) } }]
          })
        }
      }
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify({ action: 'reply', content: `完成 (${phase})` }) } }]
        })
      }
    }
  })

  const waitDone = async (tid) => {
    while (mgr.getSnapshot(tid).runningThreadIds.includes(tid)) {
      await new Promise((r) => setTimeout(r, 15))
    }
  }

  // Turn 1: Step 1 completes & writes design-brief.md; Step 2 crashes mid-turn
  const t1 = await mgr.sendMessage({ text: '调研并设计迁移方案', worktreeSelector: 'id:wt-alpha' })
  await waitDone(t1.threadId)
  const snapInterrupted = mgr.getSnapshot(t1.threadId)
  const msg1 = snapInterrupted.activeThread.messages[1]
  assert.equal(msg1.status, 'error')
  assert.equal(msg1.delegations.filter((d) => d.status === 'done').length, 1)

  // Verify auto-ledger wrote into memory.md immediately on Step 1 completion
  const memText = mgr.readMemory(t1.threadId).content
  assert.match(memText, /调研核心模块/)

  // Resume from breakpoint (default mode: 'resume')
  phase = 'resume'
  const resumed = await mgr.retryLastTurn(t1.threadId)
  assert.equal(resumed.resumed, true)
  assert.equal(resumed.preservedDoneCount, 1)
  await waitDone(t1.threadId)

  // Verify completed Step 1 was preserved in-place AND Brain received Resume Checkpoint + design-brief.md
  const snapResumed = mgr.getSnapshot(t1.threadId)
  assert.equal(snapResumed.activeThread.messages.length, 2)
  const msgResumed = snapResumed.activeThread.messages[1]
  assert.equal(msgResumed.status, 'done')
  assert.equal(msgResumed.delegations.filter((d) => d.status === 'done').length, 2)
  assert.ok(msgResumed.delegations.some((d) => d.title === '调研核心模块' && d.status === 'done'))
  assert.ok(msgResumed.delegations.some((d) => d.title === '续跑迁移架构' && d.status === 'done'))

  const resumePromptGrounding = seenPrompts[2].find((m) => String(m.content).includes('Resume Checkpoint from Durable Event Store'))
  assert.ok(resumePromptGrounding, 'resume turn must inject durable event checkpoint')
  assert.match(resumePromptGrounding.content, /调研核心模块/)
  assert.match(resumePromptGrounding.content, /design-brief\.md/)

  // Explicit restart logs turn.restarted in append-only event store without losing historical events
  phase = 'restart'
  await mgr.retryLastTurn(t1.threadId, { mode: 'restart' })
  await waitDone(t1.threadId)
  const evRes = mgr.readEvents(t1.threadId)
  assert.equal(evRes.ok, true)
  assert.ok(evRes.events.some((e) => e.type === 'turn.restarted'))
  assert.ok(evRes.events.some((e) => e.type === 'step.completed' && e.payload?.title === '调研核心模块'))
  assert.equal(evRes.artifacts.length, 1)
  assert.equal(evRes.artifacts[0].name, 'design-brief.md')

  // Legacy thread without events.jsonl auto-backfills cleanly
  const legacyThread = {
    id: 'st_backfill_1',
    messages: [
      { id: 'u1', role: 'user', content: '检查仓库', createdAt: 10 },
      {
        id: 'a1',
        role: 'assistant',
        status: 'done',
        worktreePath: alphaDir,
        worktreeName: 'DemoAlpha · main',
        content: '完成',
        createdAt: 11,
        delegations: [{ key: 'fh_1', title: '老工单已完成步骤', status: 'done', agentLabel: 'Grok', output: 'ok' }]
      }
    ]
  }
  assert.equal(backfillThreadEventsIfNeeded(legacyThread, threadsBaseDir), true)
  assert.equal(backfillThreadEventsIfNeeded(legacyThread, threadsBaseDir), false)
  const backfilled = readThreadEvents('st_backfill_1', { baseDir: threadsBaseDir })
  assert.ok(backfilled.events.some((e) => e.type === 'step.completed' && e.payload?.title === '老工单已完成步骤'))

  mgr.stop()
})

test('scratch inspect/read/delete enforces strict directory confinement, rejects traversal/symlinks/binaries, and removes target safely', async () => {
  const tmp = makeTmpDir()
  const outsideFile = path.join(tmp, 'secret.txt')
  fs.writeFileSync(outsideFile, 'TOP_SECRET', 'utf8')

  const scratchDir = path.join(tmp, 'threads', 'st_sc_01', 'scratch')
  fs.mkdirSync(path.join(scratchDir, 'temp-clone'), { recursive: true })
  fs.writeFileSync(path.join(scratchDir, 'plan.md'), '# Migration Plan\n- Step 1\n', 'utf8')
  fs.writeFileSync(path.join(scratchDir, 'step-1.log'), 'line 1\nline 2\n', 'utf8')
  fs.writeFileSync(path.join(scratchDir, 'blob.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))
  fs.writeFileSync(path.join(scratchDir, 'temp-clone', 'big.txt'), 'X'.repeat(8192), 'utf8')
  fs.writeFileSync(path.join(scratchDir, 'roster.json'), '{}', 'utf8')
  fs.symlinkSync(outsideFile, path.join(scratchDir, 'escape.txt'))

  // 1. Inspect lists docs, logs, dirs, ignores roster.json & escaping symlinks
  const listed = await inspectScratchDirectory(scratchDir)
  assert.equal(listed.ok, true)
  const names = listed.items.map((x) => x.name)
  assert.ok(names.includes('plan.md'))
  assert.ok(names.includes('step-1.log'))
  assert.ok(names.includes('temp-clone'))
  assert.ok(!names.includes('roster.json'))
  assert.ok(!names.includes('escape.txt'))
  const dirEntry = listed.items.find((x) => x.name === 'temp-clone')
  assert.equal(dirEntry.isDir, true)
  assert.ok(dirEntry.bytes >= 4096)

  // 2. Safe Markdown read succeeds; traversal, symlink escape, dir, and binary are all rejected
  const readOk = readScratchArtifact(scratchDir, 'plan.md')
  assert.equal(readOk.ok, true)
  assert.equal(readOk.isMarkdown, true)
  assert.match(readOk.content, /Migration Plan/)

  assert.equal(readScratchArtifact(scratchDir, '../secret.txt').ok, false)
  assert.equal(readScratchArtifact(scratchDir, 'escape.txt').ok, false)
  assert.equal(readScratchArtifact(scratchDir, 'temp-clone').ok, false)
  assert.equal(readScratchArtifact(scratchDir, 'blob.bin').ok, false)

  // 3. Delete rejects traversal & symlink escape, cleanly removes temp-clone directory
  assert.equal((await deleteScratchArtifact(scratchDir, '../secret.txt')).ok, false)
  assert.equal((await deleteScratchArtifact(scratchDir, 'escape.txt')).ok, false)
  assert.equal(fs.existsSync(outsideFile), true)

  const delRes = await deleteScratchArtifact(scratchDir, 'temp-clone')
  assert.equal(delRes.ok, true)
  assert.equal(delRes.deleted, 'temp-clone')
  assert.equal(fs.existsSync(path.join(scratchDir, 'temp-clone')), false)
  assert.ok(!delRes.items.some((x) => x.name === 'temp-clone'))
})
