import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { createWorkerRuntime } from '../worker/main.mjs'
import { buildGroundingExecutionFacts } from '../worker/orchestrator/chat-routing-helpers.mjs'
import { extractCleanThreadTitle } from '../worker/orchestrator/chat-store.mjs'
import { computeTicketStage } from '../worker/orchestrator/freehand-runtime.mjs'
import { createSupervisorChatManager } from '../worker/orchestrator/supervisor-chat.mjs'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SA_CTL_BIN = path.resolve(__dirname, '..', 'bin', 'sa-ctl')

function makeTmpDir(prefix = 'sa-v812-') {
  return fs.mkdtempSync(path.join('/tmp', prefix))
}

test('computeTicketStage moves cancelled turns out of red person alerts and honors reviewedAt on errors', () => {
  const cancelledStage = computeTicketStage({
    messages: [{ role: 'assistant', status: 'cancelled', error: '用户手动停止此后台任务' }]
  })
  assert.equal(cancelledStage.code, 'idle')
  assert.equal(cancelledStage.group, 'idle')
  assert.equal(cancelledStage.label, '已停止')
  assert.equal(cancelledStage.tone, 'neutral')

  const unackedErr = computeTicketStage({
    messages: [{ role: 'assistant', status: 'error', error: 'timeout' }]
  })
  assert.equal(unackedErr.code, 'blocked')
  assert.equal(unackedErr.group, 'person')

  const ackedErr = computeTicketStage({
    messages: [{ role: 'assistant', status: 'error', error: 'timeout', reviewedAt: Date.now() }]
  })
  assert.equal(ackedErr.code, 'idle')
  assert.equal(ackedErr.group, 'idle')
  assert.equal(ackedErr.label, '已忽略异常')
})

test('extractCleanThreadTitle unwraps noisy Chinese/English bracket prefixes cleanly', () => {
  assert.equal(
    extractCleanThreadTitle('【严格只读调研任务——禁止改文件】帮我梳理 memfw 三个 P0 风险'),
    '帮我梳理 memfw 三个 P0 风险'
  )
  assert.equal(
    extractCleanThreadTitle('【memfw 四线加固计划】'),
    'memfw 四线加固计划'
  )
})

test('buildGroundingExecutionFacts attaches prior completed sibling jobs for multi-track async wakeup synthesis', () => {
  const thread = {
    messages: [
      {
        id: 'm_a_1',
        role: 'assistant',
        status: 'done',
        delegations: [
          {
            jobId: 'job_track_1',
            title: '产线1 P0-1',
            agentId: 'claude',
            agentLabel: 'Claude',
            modelUsed: 'claude-sonnet-5-5',
            elapsedMs: 42000,
            status: 'done',
            exitCode: 0,
            changedFiles: [{ status: 'M', path: 'src/memfw/runtime/attachments.py' }],
            output: 'P0-1 passed 12 tests'
          },
          {
            jobId: 'job_track_2',
            title: '产线2 P0-2',
            agentId: 'glm-53',
            agentLabel: '智谱 GLM',
            modelUsed: 'glm-5.3',
            elapsedMs: 51000,
            status: 'done',
            exitCode: 0,
            changedFiles: [],
            output: 'merged 186a70d3 cleanly'
          }
        ]
      }
    ]
  }
  const wakeupMsg = {
    id: 'm_a_wakeup',
    role: 'assistant',
    isAsyncWakeup: true,
    wakeupJobId: 'job_track_2',
    _wakeupFact: {
      title: '产线2 P0-2',
      worker: '智谱 GLM · glm-5.3',
      elapsedSec: 51,
      status: 'done',
      exitCode: 0,
      outputTail: 'merged 186a70d3 cleanly'
    },
    delegations: []
  }

  const facts = buildGroundingExecutionFacts(wakeupMsg, (s) => s, { thread })
  assert.equal(facts.length, 2, 'must include current _wakeupFact + prior sibling job_track_1 without duplicating job_track_2')
  assert.equal(facts[0].worker, '智谱 GLM · glm-5.3')
  assert.equal(facts[0].elapsedSec, 51)
  assert.equal(facts[1].title, '产线1 P0-1')
  assert.equal(facts[1].isPriorSibling, true)
})

test('renameThread works via supervisorChat, control socket, and bin/sa-ctl, and markReviewed clears error stage', async () => {
  const tmpDir = makeTmpDir()
  const sockPath = path.join(tmpDir, 'v812.sock')
  const threadsPath = path.join(tmpDir, 'super-threads.json')
  const noopDisp = () => ({ dispose: () => {} })
  const orca = {
    host: { has: () => false, call: async () => null },
    panels: { handle: noopDisp, post: () => {} },
    commands: { register: noopDisp },
    events: { on: noopDisp },
    hooks: { on: noopDisp },
    statusBar: { setItem: async () => {} },
    settings: { get: async () => undefined, onDidChange: noopDisp }
  }

  // 1. Verify markReviewed clears an error thread directly
  const mgr = createSupervisorChatManager({
    storePath: path.join(tmpDir, 'direct.json'),
    threadsBaseDir: path.join(tmpDir, 'direct-threads'),
    superAgent: { getSnapshot: () => ({ roster: [], worktrees: [], policy: {} }), stop: () => {} },
    memfwRecaller: null,
    externalSyncIntervalMs: 0
  })
  try {
    const th = mgr.makeNewThread({ worktreeSelector: `path:${tmpDir}` })
    th.messages.push({ id: 'm_a_err', role: 'assistant', status: 'error', error: 'boom' })
    const beforeSummary = mgr.getSnapshot(th.id).threads.find((t) => t.id === th.id)
    assert.equal(beforeSummary.stage.code, 'blocked')
    const ack = mgr.markReviewed(th.id)
    assert.equal(ack.ok, true)
    const afterSummary = ack.snapshot.threads.find((t) => t.id === th.id)
    assert.equal(afterSummary.stage.code, 'idle')
    assert.equal(afterSummary.stage.label, '已忽略异常')

    const ren = mgr.renameThread(th.id, 'memfw 四线加固')
    assert.equal(ren.ok, true)
    assert.equal(ren.title, 'memfw 四线加固')
    assert.equal(mgr.getSnapshot(th.id).activeThread.title, 'memfw 四线加固')
  } finally {
    mgr.stop()
  }

  // 2. Verify sa-ctl rename over live Unix control socket
  const runtime = createWorkerRuntime(orca, {
    disablePoller: true,
    controlSocketPath: sockPath,
    supervisorThreadsPath: threadsPath,
    superAgentStorePath: path.join(tmpDir, 'sa.json'),
    projectStorePath: path.join(tmpDir, 'proj.json'),
    briefsDir: path.join(tmpDir, 'briefs'),
    supervisorChatOptions: {
      threadsBaseDir: path.join(tmpDir, 'threads'),
      externalSyncIntervalMs: 0,
      memfwRecaller: null
    }
  })
  try {
    await runtime.start()
    const { stdout: createdOut } = await execFileAsync(process.execPath, [
      SA_CTL_BIN,
      'new',
      '--worktree',
      tmpDir,
      '--socket',
      sockPath
    ])
    const created = JSON.parse(createdOut)

    const { stdout: renOut } = await execFileAsync(process.execPath, [
      SA_CTL_BIN,
      'rename',
      created.threadId,
      '--title',
      'memfw 决策模型灰度',
      '--socket',
      sockPath
    ])
    const renamed = JSON.parse(renOut)
    assert.equal(renamed.ok, true)
    assert.equal(renamed.title, 'memfw 决策模型灰度')

    const { stdout: listOut } = await execFileAsync(process.execPath, [
      SA_CTL_BIN,
      'threads',
      '--json',
      '--socket',
      sockPath
    ])
    const listed = JSON.parse(listOut)
    const found = listed.threads.find((t) => t.id === created.threadId)
    assert.equal(found?.title, 'memfw 决策模型灰度')
  } finally {
    await runtime.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
