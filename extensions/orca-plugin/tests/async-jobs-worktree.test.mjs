import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { scoreWithLocalBandit } from '../worker/decision-model.mjs'
import { parseSaWorkerMetadata } from '../worker/freehand-runtime.mjs'
import { assembleFuguTeam } from '../worker/routing-learner.mjs'
import { createSupervisorChatManager, mergeChangedFileLists } from '../worker/supervisor-chat.mjs'
import {
  canIsolateParallelWorktree,
  computeSubagentBudget,
  createIsolatedWorktree,
  mergeAndCleanupIsolatedWorktree
} from '../worker/worktree-isolator.mjs'

function makeTmpDir(prefix = 'conductor-r2-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function initGitRepo(dir) {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
  fs.writeFileSync(path.join(dir, 'shared.txt'), 'line1\n')
  execFileSync('git', ['add', '-A'], { cwd: dir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir })
}

test('async background job plane keeps chat unlocked while workers run, supports per-job cancel, and wakes Super-Agent reactively on completion (Plan A)', async () => {
  const tmp = makeTmpDir()
  const repoDir = path.join(tmp, 'DemoApp')
  fs.mkdirSync(repoDir, { recursive: true })
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# DemoApp\n')

  let resolveJob1
  const job1Promise = new Promise((r) => {
    resolveJob1 = r
  })
  let resolveJob2
  const job2Promise = new Promise((r) => {
    resolveJob2 = r
  })

  const seenBrainBodies = []
  let callIdx = 0
  const mgr = createSupervisorChatManager({
    storePath: path.join(tmp, 'threads.json'),
    threadsBaseDir: path.join(tmp, 'threads'),
    experiencePath: path.join(tmp, 'exp.jsonl'),
    playbookPath: path.join(tmp, 'playbook.json'),
    datasetPath: path.join(tmp, 'dataset.jsonl'),
    memfwRecaller: null,
    asyncWorkers: true,
    getFocusedWorkspace: () => ({ workspaceId: 'wt-1', path: repoDir, project: 'DemoApp', displayName: 'DemoApp · main' }),
    superAgent: {
      getSnapshot: () => ({
        roster: [
          { id: 'glm-53', label: '智谱 GLM', vendor: 'zhipu', available: true, depleted: false, remainingPct: 100, roles: ['implement', 'research'] }
        ],
        worktrees: [{ id: 'wt-1', displayName: 'DemoApp · main', branch: 'main', path: repoDir }],
        projects: [],
        policy: {},
        circuitBreaker: { tripped: false }
      })
    },
    diffStatReader: async () => '',
    bashRunner: async ({ command, signal }) => {
      if (command.includes('job-one')) {
        return await job1Promise
      }
      return await new Promise((resolve) => {
        if (signal) {
          signal.addEventListener('abort', () => resolve({ ok: false, cancelled: true, exitCode: -1, output: '', error: 'aborted', elapsedMs: 10 }), { once: true })
        }
        job2Promise.then(resolve)
      })
    },
    fetchImpl: async (_url, init) => {
      callIdx += 1
      const body = JSON.parse(init.body)
      seenBrainBodies.push(body.messages)
      // Call 1: dispatch two async workers in parallel
      if (callIdx === 1) {
        return {
          ok: true,
          json: async () => ({
            choices: [
              {
                message: {
                  content: [
                    JSON.stringify({ action: 'bash', command: 'sa-worker --agent auto --role implement --effort low "job-one"', label: '任务一' }),
                    JSON.stringify({ action: 'bash', command: 'sa-worker --agent auto --role research --effort low "job-two"', label: '任务二' })
                  ].join('\n')
                }
              }
            ]
          })
        }
      }
      // Call 2: confirm async dispatch immediately
      if (callIdx === 2) {
        return {
          ok: true,
          json: async () => ({
            choices: [{ message: { content: JSON.stringify({ action: 'reply', content: '已把两个任务丢到后台异步执行，你随时可以继续跟我聊。' }) } }]
          })
        }
      }
      // Call 3: user chats WHILE both jobs are still running!
      if (callIdx === 3) {
        return {
          ok: true,
          json: async () => ({
            choices: [{ message: { content: JSON.stringify({ action: 'reply', content: '当前后台有 2 个任务在跑，一切正常。' }) } }]
          })
        }
      }
      // Call 4: Plan A reactive wakeup when job-one finishes!
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify({ action: 'reply', content: '后台「任务一」已完成，结果已汇总。' }) } }]
        })
      }
    }
  })

  const waitBrainIdle = async (tid) => {
    for (let i = 0; i < 80; i += 1) {
      if (!mgr.getSnapshot(tid).runningThreadIds.includes(tid)) break
      await new Promise((r) => setTimeout(r, 15))
    }
  }

  // 1. Send Turn 1 -> Brain dispatches 2 async jobs and unlocks chat immediately!
  const t1 = await mgr.sendMessage({ text: '并行推进任务一和任务二' })
  await waitBrainIdle(t1.threadId)
  let snap = mgr.getSnapshot(t1.threadId)
  assert.equal(snap.activeJobs.length, 2, 'both workers should be running asynchronously')
  assert.equal(snap.runningThreadIds.includes(t1.threadId), false, 'Brain turn must finish & unlock chat')

  // 2. Chat while both background jobs are STILL running (MUST NOT throw!)
  await mgr.sendMessage({ threadId: t1.threadId, text: '现在后台跑得怎么样？' })
  await waitBrainIdle(t1.threadId)
  const chatGrounding = seenBrainBodies[2].find((m) => String(m.content).includes('[Active Background Jobs (2)'))
  assert.ok(chatGrounding, 'chat turn while jobs run must receive live Active Background Jobs context')

  // 3. Cancel ONLY job-two; job-one stays alive!
  const job2 = snap.activeJobs.find((j) => j.title === '任务二')
  const cancelRes = mgr.cancelJob(job2.jobId)
  assert.equal(cancelRes.ok, true)
  assert.equal(mgr.getSnapshot(t1.threadId).activeJobs.length, 1)

  // 4. Finish job-one -> triggers Plan A Reactive Wakeup automatically!
  resolveJob1({ ok: true, exitCode: 0, output: '任务一全部通过 12 passed', elapsedMs: 1500 })
  for (let i = 0; i < 100; i += 1) {
    const s = mgr.getSnapshot(t1.threadId)
    if (s.activeThread.messages.some((m) => m.isAsyncWakeup && m.status === 'done')) break
    await new Promise((r) => setTimeout(r, 20))
  }
  const finalSnap = mgr.getSnapshot(t1.threadId)
  assert.equal(finalSnap.activeJobs.length, 0)
  const wakeupMsg = finalSnap.activeThread.messages.find((m) => m.isAsyncWakeup)
  assert.ok(wakeupMsg, 'completed background job must create Plan A reactive wakeup message')
  assert.equal(wakeupMsg.status, 'done')
  assert.match(wakeupMsg.content, /任务一/)
  mgr.stop()
})

test('parseSaWorkerMetadata resets stale modelUsed on failover and mergeChangedFileLists deduplicates committed + uncommitted changes', () => {
  const logWithFailover = [
    '[sa-worker] agent=claude (Claude, vendor=anthropic, mode=build, effort=high, model=opus, idle=420s, max=3600s)',
    '模型已就绪: claude-opus-5-5',
    '[sa-worker] failover: claude failed (timeout) -> glm-53 (智谱 GLM)',
    '[sa-worker] agent=glm-53 (智谱 GLM, vendor=zhipu, mode=build, effort=high, model=glm-5.3·默认, idle=420s, max=3600s)'
  ].join('\n')
  const meta = parseSaWorkerMetadata(logWithFailover)
  assert.equal(meta.agentId, 'glm-53')
  assert.equal(meta.modelUsed, 'glm-5.3·默认')

  const merged = mergeChangedFileLists(
    [{ status: 'M', path: 'src/a.py' }, { status: '??', path: '.orca/super-agent.superagent' }],
    [{ status: 'A', path: 'src/b.py' }, { status: 'M', path: 'src/a.py' }]
  )
  assert.deepEqual(merged, [
    { status: 'A', path: 'src/b.py' },
    { status: 'M', path: 'src/a.py' }
  ])
})

test('sliding-window flagship cooldown breaks interleaved Claude/Codex ping-pong and diverse reviewer rotation avoids locking Codex', () => {
  const roster = [
    { id: 'claude', label: 'Claude', vendor: 'anthropic', available: true, depleted: false, remainingPct: 62, roles: ['implement', 'architect', 'review'] },
    { id: 'codex', label: 'Codex', vendor: 'openai', available: true, depleted: false, remainingPct: 60, roles: ['implement', 'review', 'debug'] },
    { id: 'glm-53', label: '智谱 GLM', vendor: 'zhipu', available: true, depleted: false, remainingPct: 100, roles: ['implement', 'review', 'debug'] },
    { id: 'minimax-m3', label: 'MiniMax', vendor: 'minimax', available: true, depleted: false, remainingPct: 100, roles: ['implement', 'research'] },
    { id: 'grok', label: 'Grok', vendor: 'xai', available: true, depleted: false, remainingPct: 100, roles: ['research', 'review'] }
  ]

  // Interleaved ping-pong window: anthropic appeared 3 times in last 6 steps despite Codex in between!
  const pick = scoreWithLocalBandit({
    role: 'implement',
    repo: 'DemoApp',
    features: { taskKind: 'backend', scopeSize: 'medium', riskLevel: 'medium', effort: 'medium' },
    roster,
    entries: [
      { role: 'implement', repo: 'DemoApp', agentId: 'claude', verifierStatus: 'verified_pass', ok: true, ts: Date.now() },
      { role: 'implement', repo: 'DemoApp', agentId: 'claude', verifierStatus: 'verified_pass', ok: true, ts: Date.now() }
    ],
    recentVendors: ['anthropic', 'openai', 'anthropic', 'openai', 'anthropic', 'openai']
  })
  assert.notEqual(pick.chosen.agentId, 'claude', 'sliding-window cooldown + domestic exploration must offload Claude')

  // Diverse reviewer selection rotates away from Codex when OpenAI was already heavily used in recent window
  const team = assembleFuguTeam({
    role: 'implement',
    implementerAgent: roster[0],
    roster,
    repo: 'DemoApp',
    recentVendors: ['anthropic', 'openai', 'anthropic', 'openai', 'openai'],
    ledgerPath: path.join(makeTmpDir(), 'empty.jsonl'),
    playbookPath: path.join(makeTmpDir(), 'empty-pb.json')
  })
  assert.equal(team.crossVendorSatisfied, true)
  assert.notEqual(team.reviewer.id, 'codex', 'overused openai reviewer should rotate to high-quota grok/glm')
})

test('Strategy B worktree-isolator merges disjoint parallel build branches cleanly and safely aborts conflicting merges without corrupting main', async () => {
  const tmp = makeTmpDir('conductor-wt-iso-')
  const repoDir = path.join(tmp, 'repo')
  const wtBase = path.join(tmp, 'worktrees')
  fs.mkdirSync(repoDir, { recursive: true })
  initGitRepo(repoDir)

  const check = await canIsolateParallelWorktree(repoDir)
  assert.equal(check.ok, true)

  // 1. Two disjoint parallel build worktrees merge cleanly & auto-clean branches
  const isoA = await createIsolatedWorktree({ repoPath: repoDir, threadId: 't1', pillKey: 'fh_1_1', baseDir: wtBase })
  const isoB = await createIsolatedWorktree({ repoPath: repoDir, threadId: 't1', pillKey: 'fh_1_2', baseDir: wtBase })
  fs.writeFileSync(path.join(isoA.worktreePath, 'a.txt'), 'from worker A\n')
  fs.writeFileSync(path.join(isoB.worktreePath, 'b.txt'), 'from worker B\n')

  const mA = await mergeAndCleanupIsolatedWorktree({ ...isoA, commitMessage: 'feat: worker A' })
  const mB = await mergeAndCleanupIsolatedWorktree({ ...isoB, commitMessage: 'feat: worker B' })
  assert.equal(mA.ok, true)
  assert.equal(mA.merged, true)
  assert.equal(mB.ok, true)
  assert.equal(mB.merged, true)
  assert.equal(fs.readFileSync(path.join(repoDir, 'a.txt'), 'utf8'), 'from worker A\n')
  assert.equal(fs.readFileSync(path.join(repoDir, 'b.txt'), 'utf8'), 'from worker B\n')
  assert.equal(fs.existsSync(isoA.worktreePath), false)
  assert.equal(fs.existsSync(isoB.worktreePath), false)

  // 2. Conflicting edits to shared.txt abort merge cleanly and keep conflicting branch intact
  const isoC1 = await createIsolatedWorktree({ repoPath: repoDir, threadId: 't2', pillKey: 'fh_2_1', baseDir: wtBase })
  const isoC2 = await createIsolatedWorktree({ repoPath: repoDir, threadId: 't2', pillKey: 'fh_2_2', baseDir: wtBase })
  fs.writeFileSync(path.join(isoC1.worktreePath, 'shared.txt'), 'conflict from C1\n')
  fs.writeFileSync(path.join(isoC2.worktreePath, 'shared.txt'), 'conflict from C2\n')

  const mC1 = await mergeAndCleanupIsolatedWorktree({ ...isoC1, commitMessage: 'feat: C1' })
  assert.equal(mC1.ok, true)
  const mC2 = await mergeAndCleanupIsolatedWorktree({ ...isoC2, commitMessage: 'feat: C2' })
  assert.equal(mC2.ok, false)
  assert.equal(mC2.conflict, true)
  assert.equal(fs.readFileSync(path.join(repoDir, 'shared.txt'), 'utf8'), 'conflict from C1\n', 'main must not be corrupted with conflict markers')

  // 3. Subagent budget enforces M × N <= 6
  assert.equal(computeSubagentBudget({ parallelL1Count: 1, effort: 'high' }).maxSubagents, 3)
  assert.equal(computeSubagentBudget({ parallelL1Count: 2, effort: 'medium' }).maxSubagents, 2)
  assert.equal(computeSubagentBudget({ parallelL1Count: 1, effort: 'low' }).maxSubagents, 0)
})
