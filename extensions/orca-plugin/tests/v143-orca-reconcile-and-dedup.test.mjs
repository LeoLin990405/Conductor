/**
 * tests/v143-orca-reconcile-and-dedup.test.mjs
 *
 * Verifies Conductor v14.3.0 Orca Native Session Reconciliation & Completed-Work Dedup Guard:
 *   1. Launch-time `[sa-worker:orca-session]` metadata parses into `orcaSessionId` and stamps
 *      `pill.orcaSessionId` immediately via `applyWorkerMetaToPill`.
 *   2. `reconcileThreadOrcaSessions` matches interrupted/failed pills to completed Orca Desktop
 *      sessions (both exact `orcaSessionId` and legacy heuristic match), upgrades `pill.status`
 *      to `done`, atomically harvests output to `outputFilePath` (symlink-safe), records
 *      `job.reconciled_from_orca`, and emits `[Orca 原生会话实况核对]` grounding block.
 *   3. `findDuplicateCompletedOrActiveDispatch` & `resolveDuplicateDispatchShortCircuit` block
 *      redundant re-dispatches against completed `outputFile`s, normalized titles (`(第三路)`/`(接力1)`),
 *      and still-`working` Orca sessions, while allowing explicit `force: true` / `retry: true`.
 *   4. Runtime helpers `listOrcaWorktreeSessions` & `readOrcaSessionFinalResult` parse Orca CLI JSON.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  applyWorkerMetaToPill,
  findDuplicateCompletedOrActiveDispatch,
  normalizeDedupTaskTitle,
  parseSaWorkerMetadata,
  reconcileThreadOrcaSessions,
  resolveDuplicateDispatchShortCircuit
} from '../worker/orchestrator/index.mjs'
import {
  listOrcaWorktreeSessions,
  readOrcaSessionFinalResult
} from '../worker/runtime/index.mjs'

test('v14.3: parseSaWorkerMetadata & applyWorkerMetaToPill capture launch-time orcaSessionId', () => {
  const raw = [
    '[sa-worker] agent=claude (Claude, vendor=anthropic, mode=build, effort=high, harness=orca-native(native-chat))',
    '[sa-worker:orca-session] {"orcaSessionId":"orca_session_id:7d2e2092-4aa7-4d57-b814-5ae58604d903","agentId":"claude"}'
  ].join('\n')
  const wm = parseSaWorkerMetadata(raw)
  assert.equal(wm.agentId, 'claude')
  assert.equal(wm.orcaSessionId, 'orca_session_id:7d2e2092-4aa7-4d57-b814-5ae58604d903')

  const pill = { key: 'p1', agentId: 'claude' }
  const changed = applyWorkerMetaToPill(pill, wm)
  assert.equal(changed, true)
  assert.equal(pill.orcaSessionId, 'orca_session_id:7d2e2092-4aa7-4d57-b814-5ae58604d903')
})

test('v14.3: reconcileThreadOrcaSessions harvests finished Orca sessions back into failed pills & scratch files', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-reconcile-'))
  const scratchDir = path.join(tmpDir, 'scratch')
  fs.mkdirSync(scratchDir, { recursive: true })
  const outReview = path.join(scratchDir, 'curl-review.md')
  const out4k = path.join(scratchDir, 'evo-4k-hardening.md')

  try {
    const t0 = Date.now() - 30 * 60 * 1000
    const events = []
    const thread = {
      id: 'st_reconcile_1',
      worktreePath: '/Users/example/repo',
      worktreeName: 'repo',
      messages: [
        {
          id: 'm1',
          role: 'assistant',
          delegations: [
            {
              key: 'p_curl',
              title: '复核curl线性计时门加固cbd4ffb5',
              agentId: 'claude',
              workerRole: 'review',
              status: 'failed',
              error: '无活动看门狗超时（连续 300s 无输出且无进程推进）',
              startedAt: t0,
              outputFilePath: outReview,
              command: 'sa-worker --agent claude --role review --output-file curl-review.md "复核 fix/timing-gate-curl-linear cbd4ffb5"'
            },
            {
              key: 'p_4k',
              title: '加固4k延迟门(隔离分支)',
              agentId: 'claude',
              workerRole: 'implement',
              status: 'failed',
              error: '无活动看门狗超时（连续 420s 无输出且无进程推进）',
              startedAt: t0,
              orcaSessionId: 'orca_session_id:7d2e2092-4aa7-4d57-b814-5ae58604d903',
              outputFilePath: out4k
            }
          ]
        }
      ]
    }

    const mockSessions = [
      {
        sessionId: 'orca_session_id:7c18c0bd-9e4f-4897-ad99-ed9efe845866',
        agent: 'claude',
        title: '复核 fix/timing-gate-curl-linear @ cbd4ffb5',
        state: 'done',
        updatedAt: t0 + 16 * 60 * 1000
      },
      {
        sessionId: 'orca_session_id:7d2e2092-4aa7-4d57-b814-5ae58604d903',
        agent: 'claude',
        title: '基于已完成的只读排查报告加固 4k CJK 时延门',
        state: 'done',
        updatedAt: t0 + 25 * 60 * 1000
      },
      {
        sessionId: 'orca_session_id:8b20ed66-8866-45e6-a333-87b0758b0269',
        agent: 'pi',
        title: '核对 main 是否已含 W1 修复 (commit 5811e203)',
        state: 'working',
        updatedAt: Date.now() - 10_000
      }
    ]

    const mockRead = async (sid) => {
      if (sid.includes('7c18c0bd')) {
        return {
          ok: true,
          state: 'done',
          lastAssistantText: '# 复核报告：fix/timing-gate-curl-linear @ cbd4ffb5\n\nVERDICT: APPROVE。P0 和 P1 均无，不阻塞合并。',
          isTransientDisconnect: false
        }
      }
      if (sid.includes('7d2e2092')) {
        return {
          ok: true,
          state: 'done',
          lastAssistantText: '# 4k CJK 时延门加固报告\n\n分支 fix/timing-gate-4k-latency / commit 1e4dbc95，本地验证通过。',
          isTransientDisconnect: false
        }
      }
      return { ok: false, state: '', lastAssistantText: '', isTransientDisconnect: false }
    }

    const recon = await reconcileThreadOrcaSessions({
      thread,
      worktreePath: '/Users/example/repo',
      scratchDir,
      listSessionsFn: async () => mockSessions,
      readSessionFn: mockRead,
      recordThreadEvent: (_tid, ev) => events.push(ev)
    })

    assert.equal(recon.reconciled.length, 2)
    assert.equal(recon.workingSessions.length, 1)
    assert.equal(thread.messages[0].delegations[0].status, 'done')
    assert.equal(thread.messages[0].delegations[0].reconciledFromOrca, true)
    assert.equal(thread.messages[0].delegations[1].status, 'done')
    assert.equal(thread.messages[0].delegations[1].reconciledFromOrca, true)
    assert.equal(fs.existsSync(outReview), true)
    assert.match(fs.readFileSync(outReview, 'utf8'), /VERDICT: APPROVE/)
    assert.equal(fs.existsSync(out4k), true)
    assert.match(fs.readFileSync(out4k, 'utf8'), /1e4dbc95/)
    assert.equal(events.filter((e) => e.type === 'job.reconciled_from_orca').length, 2)
    assert.match(recon.block, /Orca 原生会话实况核对/)
    assert.match(recon.block, /严禁重新派发/)
    assert.match(recon.block, /8b20ed66/)

    // Now simulate Brain trying to re-dispatch the already-completed tasks on "请继续"!
    thread._lastOrcaWorktreeSessions = recon.sessions
    assert.equal(
      normalizeDedupTaskTitle('复核curl线性计时门加固cbd4ffb5(第三路)'),
      normalizeDedupTaskTitle('复核curl线性计时门加固cbd4ffb5')
    )

    const dupPill = { key: 'p_dup_1', title: '复核curl线性计时门加固cbd4ffb5(第三路)' }
    const short1 = resolveDuplicateDispatchShortCircuit({
      thread,
      act: { label: '复核curl线性计时门加固cbd4ffb5(第三路)', role: 'review' },
      pill: dupPill,
      spec: { role: 'review', outputFile: 'curl-review.md' },
      scratchDir,
      recordThreadEvent: (_tid, ev) => events.push(ev)
    })
    assert.equal(short1.ok, true)
    assert.equal(short1.deduped, true)
    assert.equal(dupPill.reusedCompletedArtifact, true)
    assert.match(short1.output, /已复用完成产物，未重复派发/)
    assert.match(short1.output, /VERDICT: APPROVE/)

    // Re-dispatch matching a still-working Orca session (commit 5811e203) -> blocked!
    const activeHit = findDuplicateCompletedOrActiveDispatch({
      thread,
      act: { label: '再次核对 main 5811e203' },
      spec: { role: 'research', prompt: '核对 commit 5811e203 是否已含修复' },
      scratchDir,
      liveOrcaSessions: recon.sessions
    })
    assert.equal(activeHit.duplicate, true)
    assert.equal(activeHit.kind, 'active_orca_session')

    // Explicit force=true bypasses dedup guard cleanly
    const forced = findDuplicateCompletedOrActiveDispatch({
      thread,
      act: { label: '复核curl线性计时门加固cbd4ffb5(第三路)', force: true },
      spec: { role: 'review', outputFile: 'curl-review.md' },
      scratchDir,
      liveOrcaSessions: recon.sessions
    })
    assert.equal(forced.duplicate, false)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v14.3: listOrcaWorktreeSessions & readOrcaSessionFinalResult parse Orca CLI JSON payloads', async () => {
  const mockExec = async (_bin, args) => {
    const sub = `${args[0]} ${args[1]}`
    if (sub === 'worktree list') {
      return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ id: 'r1::/repo', path: '/repo' }] } }), stderr: '' }
    }
    if (sub === 'agent list') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { agents: [{ id: 'abc-123', agent: 'claude', title: 'Fix gate', state: 'done', updatedAt: 1700000000000 }] }
        }),
        stderr: ''
      }
    }
    if (sub === 'agent read') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { state: 'done', entries: [{ kind: 'message', role: 'assistant', text: 'All tests green.' }] }
        }),
        stderr: ''
      }
    }
    throw new Error(`unexpected args: ${args.join(' ')}`)
  }

  const list = await listOrcaWorktreeSessions('/repo', { execFileImpl: mockExec })
  assert.equal(list.length, 1)
  assert.equal(list[0].sessionId, 'orca_session_id:abc-123')
  assert.equal(list[0].state, 'done')

  const read = await readOrcaSessionFinalResult('abc-123', { execFileImpl: mockExec })
  assert.equal(read.ok, true)
  assert.equal(read.state, 'done')
  assert.equal(read.lastAssistantText, 'All tests green.')
  assert.equal(read.isTransientDisconnect, false)
})
