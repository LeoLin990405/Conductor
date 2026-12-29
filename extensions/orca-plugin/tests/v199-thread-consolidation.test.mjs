/**
 * tests/v199-thread-consolidation.test.mjs
 *
 * Verifies project-aware thread consolidation & experience handoff:
 *   1. Hard safety invariants: never proposes touching `running`, `needs_person`, or the project's anchor thread.
 *   2. Empty 0-turn >24h threads proposed as `discard_empty`; non-empty threads refuse direct delete.
 *   3. `supersede_into_latest` distills a secret-free handoff digest onto `target.inheritedHandoffs[]`,
 *      enqueues experience into the memory queue (with correct `(baseDir, item)` signature),
 *      and stays 100% reversible via `restore`.
 *   4. `formatInheritedHandoffsBlock` renders compact carry-over context for Brain turns.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  applyThreadConsolidation,
  extractThreadHandoffDigest,
  formatInheritedHandoffsBlock,
  getThreadLifecycleStatus,
  planThreadConsolidation
} from '../worker/orchestrator/index.mjs'

const DAY = 86_400_000

test('v19.9: planThreadConsolidation protects running/needs-person/anchor and groups older project threads', async () => {
  const now = Date.now()
  const threads = [
    {
      id: 't_main',
      title: 'memfw v0.8.5 PR #138 终审',
      worktreeName: 'memfw · feat/evo',
      worktreePath: '/repo/memfw',
      updatedAt: now - 1 * DAY,
      messages: [
        { role: 'user', content: 'review' },
        { role: 'assistant', status: 'done', content: '终审完成，可合入' }
      ]
    },
    {
      id: 't_old',
      title: 'memfw v0.8.4 P0 修复',
      worktreeName: 'memfw · feat/evo',
      worktreePath: '/repo/memfw',
      updatedAt: now - 9 * DAY,
      messages: [
        { role: 'user', content: 'fix' },
        { role: 'assistant', status: 'done', content: '修复了 SQLITE_BUSY 锁冲突' }
      ]
    },
    {
      id: 't_empty',
      title: '新协作对话',
      worktreeName: 'memfw · feat/evo',
      worktreePath: '/repo/memfw',
      updatedAt: now - 9 * DAY,
      messages: []
    },
    {
      id: 't_person',
      title: '待人工拍板的任务',
      worktreeName: 'memfw · feat/evo',
      worktreePath: '/repo/memfw',
      updatedAt: now - 8 * DAY,
      messages: [
        { role: 'user', content: 'prod deploy' },
        { role: 'assistant', status: 'done', attention: { question: '确认上线？' }, content: '等待拍板' }
      ]
    },
    {
      id: 't_alpha',
      title: 'AlphaCN 检查',
      worktreeName: 'AlphaCN · main',
      worktreePath: '/repo/AlphaCN',
      updatedAt: now - 11 * DAY,
      messages: [
        { role: 'user', content: 'check' },
        { role: 'assistant', status: 'cancelled', content: '已停止' }
      ]
    }
  ]

  const plan = await planThreadConsolidation({
    threads,
    nowMs: now,
    classifierFn: async () => ({ action: 'supersede_into_latest', source: 'systemone', confidence: 0.96 })
  })

  assert.equal(plan.ok, true)
  const memfwGroup = plan.groups.find((g) => g.project === 'memfw')
  assert.ok(memfwGroup)
  assert.equal(memfwGroup.anchorThreadId, 't_main')
  const ids = memfwGroup.suggestions.map((s) => s.threadId)
  assert.ok(ids.includes('t_old'))
  assert.ok(ids.includes('t_empty'))
  assert.ok(!ids.includes('t_main'), 'anchor thread must never be suggested')
  assert.ok(!ids.includes('t_person'), 'needs-person thread must never be suggested')

  const alphaGroup = plan.groups.find((g) => g.project === 'AlphaCN')
  assert.ok(alphaGroup)
  assert.equal(alphaGroup.suggestions[0].action, 'archive_done')
})

test('v19.9: applyThreadConsolidation hands off digest, enqueues memory, guards non-empty delete, and supports restore', () => {
  const now = Date.now()
  const queued = []
  const threads = [
    {
      id: 't_main',
      title: 'PR #138',
      worktreeName: 'memfw · main',
      messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'ok' }]
    },
    {
      id: 't_old',
      title: 'v0.8.4 修复',
      worktreeName: 'memfw · main',
      updatedAt: now - 9 * DAY,
      messages: [
        { role: 'user', content: 'fix' },
        { role: 'assistant', status: 'error', error: 'SQLITE_BUSY lock conflict', content: '写入失败' },
        {
          role: 'assistant',
          content: `修了锁冲突，TOKEN=${['sk', '12345678901234567890'].join('-')}`,
          delegations: [{ changedFiles: [{ path: 'src/db.py' }] }]
        }
      ]
    },
    { id: 't_empty', title: '新协作对话', worktreeName: 'memfw · main', messages: [] }
  ]

  const digest = extractThreadHandoffDigest(threads[1], now)
  assert.ok(!digest.summary.includes(['sk', '12345678901234567890'].join('-')), 'secrets must be redacted from digest')
  assert.deepEqual(digest.keyFiles, ['src/db.py'])

  // Attempt to delete non-empty thread -> refused
  const blockedDel = applyThreadConsolidation({
    threads,
    actions: [{ threadId: 't_old', action: 'discard_empty' }],
    enqueueMemoryFn: (baseDir, item) => { queued.push({ baseDir, item }); return { ok: true } },
    now
  })
  assert.equal(blockedDel.applied.discarded, 0)
  assert.equal(blockedDel.errors.length, 1)

  // Supersede + discard empty shell
  const applied = applyThreadConsolidation({
    threads,
    actions: [
      { threadId: 't_old', action: 'supersede_into_latest', targetThreadId: 't_main' },
      { threadId: 't_empty', action: 'discard_empty' }
    ],
    memoryBaseDir: '/tmp/mem-test',
    enqueueMemoryFn: (baseDir, item) => { queued.push({ baseDir, item }); return { ok: true } },
    now
  })
  assert.equal(applied.applied.superseded, 1)
  assert.equal(applied.applied.discarded, 1)
  assert.equal(applied.applied.handoffsAdded, 1)
  assert.equal(applied.applied.memoriesQueued, 1)
  assert.equal(queued[0].baseDir, '/tmp/mem-test')
  assert.equal(applied.updatedThreads.length, 2)

  const mainAfter = applied.updatedThreads.find((t) => t.id === 't_main')
  const oldAfter = applied.updatedThreads.find((t) => t.id === 't_old')
  assert.equal(getThreadLifecycleStatus(oldAfter), 'superseded')
  assert.equal(oldAfter.supersededBy, 't_main')
  assert.equal(mainAfter.inheritedHandoffs.length, 1)
  assert.match(formatInheritedHandoffsBlock(mainAfter), /v0\.8\.4 修复/)

  // Reversible restore
  const restored = applyThreadConsolidation({
    threads: applied.updatedThreads,
    actions: [{ threadId: 't_old', action: 'restore' }],
    now
  })
  assert.equal(getThreadLifecycleStatus(restored.updatedThreads.find((t) => t.id === 't_old')), 'active')
})

test('v19.9.1: planThreadConsolidation trips circuit breaker after first classifier failure', async () => {
  const now = Date.now()
  let calls = 0
  const threads = [
    { id: 'a_main', title: 'Anchor', worktreeName: 'proj · main', updatedAt: now - DAY, messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }] },
    { id: 'a_1', title: 'Old 1', worktreeName: 'proj · main', updatedAt: now - 9 * DAY, messages: [{ role: 'user', content: '1' }, { role: 'assistant', content: 'ok' }] },
    { id: 'a_2', title: 'Old 2', worktreeName: 'proj · main', updatedAt: now - 10 * DAY, messages: [{ role: 'user', content: '2' }, { role: 'assistant', content: 'ok' }] },
    { id: 'a_3', title: 'Old 3', worktreeName: 'proj · main', updatedAt: now - 11 * DAY, messages: [{ role: 'user', content: '3' }, { role: 'assistant', content: 'ok' }] }
  ]
  const plan = await planThreadConsolidation({
    threads,
    nowMs: now,
    classifierFn: async () => {
      calls += 1
      return { action: null, source: 'fallback_error', confidence: null }
    }
  })
  assert.equal(calls, 1, 'circuit breaker must stop calling failing classifier after first error')
  assert.equal(plan.totalSuggestions, 3)
  assert.equal(plan.groups[0].suggestions[0].source, 'fallback_error')
  assert.equal(plan.groups[0].suggestions[1].source, 'fallback_circuit_open')
})
