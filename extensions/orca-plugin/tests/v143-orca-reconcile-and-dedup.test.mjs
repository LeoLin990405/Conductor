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
  resolveDuplicateDispatchShortCircuit,
  resolveNonCollidingOutputFile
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
    assert.equal(dupPill.livenessLabel, '已复用已有产物')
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

test('v14.3.1 Bug 1: mutating merge/build dispatches never false-short-circuit on shared outputFile, gate-blocked pills, or new commit/branch anchors', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-dedup-bug1-'))
  const scratchDir = path.join(tmpDir, 'scratch')
  fs.mkdirSync(scratchDir, { recursive: true })
  const mergeReport = path.join(scratchDir, 'evo-timing-merge.md')
  fs.writeFileSync(
    mergeReport,
    '# Evo Timing Merge Report\n\n已合并 fix/timing-gate-curl-linear (cbd4ffb5) 到 main 并推送 origin，全部测试通过。',
    'utf8'
  )

  try {
    const thread = {
      id: 'st_bug1_merge',
      worktreePath: '/Users/example/repo',
      messages: [
        {
          id: 'm1',
          role: 'assistant',
          delegations: [
            {
              key: 'p_merge_1',
              title: '合入 fix/timing-gate-curl-linear cbd4ffb5',
              workerRole: 'implement',
              execMode: 'build',
              status: 'done',
              outputFilePath: mergeReport,
              command: 'sa-worker --role implement --mode build --output-file evo-timing-merge.md "合并 fix/timing-gate-curl-linear cbd4ffb5"',
              output: '已成功合并 fix/timing-gate-curl-linear (cbd4ffb5) 到 main 并推送 origin。'
            },
            {
              key: 'p_merge_blocked',
              title: '合入 W2 补丁到 main',
              workerRole: 'implement',
              execMode: 'build',
              status: 'done',
              outputFilePath: path.join(scratchDir, 'w2-merge.md'),
              output: '触发红线：工作区存在未提交改动，已停止执行，未合并、未推送。'
            },
            {
              key: 'p_audit_ro',
              title: '只读排查 4k 时延',
              workerRole: 'research',
              execMode: 'plan',
              status: 'done',
              outputFilePath: path.join(scratchDir, 'evo-4k-audit.md'),
              command: 'sa-worker --role research --mode plan --output-file evo-4k-audit.md "排查 fix/timing-gate-4k-latency 1e4dbc95"',
              output: '# 4k 时延只读报告\n\n已检查无红线问题，针对 fix/timing-gate-4k-latency (1e4dbc95) 给出根因与修复建议，不阻塞合并。'
            }
          ]
        }
      ]
    }

    // 1. Live incident: mutating merge dispatch reusing evo-timing-merge.md for a different branch/commit MUST NOT short-circuit
    const mutatingNewMergePill = { key: 'p_merge_2', title: '合并 fix/timing-gate-4k-latency 1e4dbc95 到 main' }
    const shortMut = resolveDuplicateDispatchShortCircuit({
      thread,
      act: { label: '合并 fix/timing-gate-4k-latency 1e4dbc95 到 main', role: 'implement', mode: 'build' },
      pill: mutatingNewMergePill,
      spec: {
        role: 'implement',
        mode: 'build',
        outputFile: 'evo-timing-merge.md',
        prompt: '合并 fix/timing-gate-4k-latency (1e4dbc95) 到 main 并推送'
      },
      scratchDir
    })
    assert.equal(shortMut, null)
    assert.equal(mutatingNewMergePill.reusedCompletedArtifact, undefined)

    // 2. debug role / mode=build / mutating keywords in title or prompt also never short-circuit solely on outputFile
    const debugHit = findDuplicateCompletedOrActiveDispatch({
      thread,
      act: { label: '调试时序问题', role: 'debug' },
      spec: { role: 'debug', outputFile: 'evo-timing-merge.md', prompt: '定位超时' },
      scratchDir
    })
    assert.equal(debugHit.duplicate, false)

    const buildModeHit = findDuplicateCompletedOrActiveDispatch({
      thread,
      act: { label: '构建设定更新', role: 'architect', mode: 'build' },
      spec: { role: 'architect', mode: 'build', outputFile: 'evo-timing-merge.md', prompt: '更新配置' },
      scratchDir
    })
    assert.equal(buildModeHit.duplicate, false)

    const pushKeywordHit = findDuplicateCompletedOrActiveDispatch({
      thread,
      act: { label: '推送最终报告', role: 'review' },
      spec: { role: 'review', outputFile: 'evo-timing-merge.md', prompt: 'merge and push latest branch' },
      scratchDir
    })
    assert.equal(pushKeywordHit.duplicate, false)

    // 3. Same normalized title, BUT previous pill stopped at a gate ('红线'/'未合并'/'未推送') -> MUST NOT short-circuit
    const gateRetryHit = findDuplicateCompletedOrActiveDispatch({
      thread,
      act: { label: '合入 W2 补丁到 main(重试1)', role: 'implement', mode: 'build' },
      spec: { role: 'implement', mode: 'build', outputFile: 'w2-merge.md', prompt: '合入 W2 补丁到 main 并推送' },
      scratchDir
    })
    assert.equal(gateRetryHit.duplicate, false)

    // 4. Same normalized title on truly-successful pill, BUT new commit hash / branch differs -> MUST NOT short-circuit
    const newCommitHit = findDuplicateCompletedOrActiveDispatch({
      thread,
      act: { label: '合入 fix/timing-gate-curl-linear cbd4ffb5', role: 'implement', mode: 'build' },
      spec: {
        role: 'implement',
        mode: 'build',
        outputFile: 'evo-timing-merge.md',
        prompt: '合入新增提交 99aabbcc 到 main'
      },
      scratchDir
    })
    assert.equal(newCommitHit.duplicate, false)

    // 5. Genuine duplicate of truly-successful mutating pill (same normalized title + same commit/branch) -> short-circuits with livenessLabel
    const genuineDupPill = { key: 'p_merge_dup', title: '合入 fix/timing-gate-curl-linear cbd4ffb5(接力1)' }
    const shortDup = resolveDuplicateDispatchShortCircuit({
      thread,
      act: { label: '合入 fix/timing-gate-curl-linear cbd4ffb5(接力1)', role: 'implement', mode: 'build' },
      pill: genuineDupPill,
      spec: {
        role: 'implement',
        mode: 'build',
        outputFile: 'evo-timing-merge.md',
        prompt: '合入 fix/timing-gate-curl-linear cbd4ffb5'
      },
      scratchDir
    })
    assert.equal(shortDup.ok, true)
    assert.equal(shortDup.deduped, true)
    assert.equal(shortDup.dedupKind, 'completed_pill')
    assert.equal(genuineDupPill.livenessLabel, '已复用已有产物')

    // 6. Read-only/plan task targeting exact same outputFile + anchors (with negated '无红线'/'不阻塞合并') -> short-circuits with livenessLabel
    const roDupPill = { key: 'p_ro_dup', title: '复查 4k 时延根因' }
    const shortRo = resolveDuplicateDispatchShortCircuit({
      thread,
      act: { label: '复查 4k 时延根因', role: 'research', mode: 'plan' },
      pill: roDupPill,
      spec: {
        role: 'research',
        mode: 'plan',
        outputFile: 'evo-4k-audit.md',
        prompt: '只读核对 fix/timing-gate-4k-latency 1e4dbc95'
      },
      scratchDir
    })
    assert.equal(shortRo.ok, true)
    assert.equal(shortRo.deduped, true)
    assert.equal(shortRo.dedupKind, 'completed_output_file')
    assert.equal(roDupPill.livenessLabel, '已复用已有产物')

    // 7. Read-only task reusing same outputFile for a DIFFERENT commit -> MUST NOT short-circuit
    const roNewCommit = findDuplicateCompletedOrActiveDispatch({
      thread,
      act: { label: '复查新提交时延', role: 'research', mode: 'plan' },
      spec: {
        role: 'research',
        mode: 'plan',
        outputFile: 'evo-4k-audit.md',
        prompt: '只读核对 fix/new-branch dead1234'
      },
      scratchDir
    })
    assert.equal(roNewCommit.duplicate, false)

    // 8. Active working Orca session short-circuit ALSO sets pill.livenessLabel = '已复用已有产物'
    thread._lastOrcaWorktreeSessions = [
      {
        sessionId: 'orca_session_id:live-1111',
        agent: 'claude',
        title: '验证 commit aa11bb22 回归',
        state: 'working',
        updatedAt: Date.now()
      }
    ]
    const liveDupPill = { key: 'p_live_dup', title: '再次验证 aa11bb22' }
    const shortLive = resolveDuplicateDispatchShortCircuit({
      thread,
      act: { label: '再次验证 aa11bb22', role: 'review' },
      pill: liveDupPill,
      spec: { role: 'review', prompt: '核对 aa11bb22' },
      scratchDir
    })
    assert.equal(shortLive.ok, true)
    assert.equal(shortLive.dedupKind, 'active_orca_session')
    assert.equal(liveDupPill.livenessLabel, '已复用已有产物')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v14.3.1 Bug 1: resolveNonCollidingOutputFile appends -r2/-r3 without overwriting completed reports', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-noncollide-'))
  const scratchDir = path.join(tmpDir, 'scratch')
  fs.mkdirSync(scratchDir, { recursive: true })
  const r1Path = path.join(scratchDir, 'evo-timing-merge.md')
  fs.writeFileSync(r1Path, 'round 1 report', 'utf8')

  try {
    const thread = {
      id: 'st_noncollide',
      messages: [
        {
          id: 'm1',
          role: 'assistant',
          delegations: [
            { key: 'p_done_1', status: 'done', outputFilePath: r1Path },
            { key: 'p_failed_1', status: 'failed', outputFilePath: path.join(scratchDir, 'retry-me.md') }
          ]
        }
      ]
    }

    // Failed pill does NOT claim filename -> unchanged
    const noCollide = resolveNonCollidingOutputFile({ thread, outputFile: 'retry-me.md', scratchDir })
    assert.equal(noCollide.collided, false)
    assert.equal(noCollide.revision, 1)
    assert.equal(noCollide.outputFile, 'retry-me.md')

    // Completed pill owns evo-timing-merge.md -> bumps to -r2
    const r2 = resolveNonCollidingOutputFile({ thread, outputFile: 'evo-timing-merge.md', scratchDir })
    assert.equal(r2.collided, true)
    assert.equal(r2.revision, 2)
    assert.equal(r2.outputFile, 'evo-timing-merge-r2.md')
    assert.equal(r2.outputFilePath, path.join(scratchDir, 'evo-timing-merge-r2.md'))

    // If -r2 already exists on disk (or in a done pill), bumps to -r3 (and strips -r2 instead of -r2-r2)
    fs.writeFileSync(r2.outputFilePath, 'round 2 report', 'utf8')
    const r3 = resolveNonCollidingOutputFile({ thread, outputFile: 'evo-timing-merge.md', scratchDir })
    assert.equal(r3.collided, true)
    assert.equal(r3.revision, 3)
    assert.equal(r3.outputFile, 'evo-timing-merge-r3.md')

    thread.messages[0].delegations.push({ key: 'p_done_2', status: 'done', outputFilePath: r2.outputFilePath })
    const r3FromR2 = resolveNonCollidingOutputFile({ thread, outputFile: 'evo-timing-merge-r2.md', scratchDir })
    assert.equal(r3FromR2.collided, true)
    assert.equal(r3FromR2.revision, 3)
    assert.equal(r3FromR2.outputFile, 'evo-timing-merge-r3.md')

    // Original round-1 report remains untouched on disk
    assert.equal(fs.readFileSync(r1Path, 'utf8'), 'round 1 report')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v14.3.1 Bug 2: reconcileThreadOrcaSessions enforces 1-to-1 claimedSessionIds, drops tokHits>=2 heuristic, and applies strict time-window guard', async () => {
  const now = Date.now()
  const tOld = now - 3 * 3600_000 // 3 hours ago
  const tRecent = now - 20 * 60_000 // 20 minutes ago

  const thread = {
    id: 'st_bug2_reconcile',
    worktreePath: '/Users/example/repo',
    worktreeName: 'repo',
    messages: [
      {
        id: 'm1',
        role: 'assistant',
        delegations: [
          // 1. Historical DONE pill owning S_DONE
          {
            key: 'p_hist_done',
            title: '复核 fix/a aa11bb22',
            agentId: 'claude',
            status: 'done',
            startedAt: tRecent,
            orcaSessionId: 'orca_session_id:sess-done-claimed'
          },
          // 2. Historical RECONCILED pill owning S_RECON
          {
            key: 'p_hist_recon',
            title: '回捞 fix/b bb22cc33',
            agentId: 'claude',
            status: 'done',
            reconciledFromOrca: true,
            startedAt: tRecent,
            orcaSessionId: 'orca_session_id:sess-reconciled-claimed'
          },
          // 3. Candidate failed pill attempting to hijack S_DONE (even with exact matching anchors + window!)
          {
            key: 'p_hijack_done',
            title: '复核 fix/a aa11bb22',
            agentId: 'claude',
            status: 'failed',
            startedAt: tRecent,
            command: 'sa-worker --agent claude "复核 fix/a aa11bb22"'
          },
          // 3b. Candidate failed pill attempting to hijack S_RECON owned by reconciledFromOrca pill
          {
            key: 'p_hijack_recon',
            title: '回捞 fix/b bb22cc33',
            agentId: 'claude',
            status: 'failed',
            startedAt: tRecent,
            command: 'sa-worker --agent claude "回捞 fix/b bb22cc33"'
          },
          // 4. Candidate failed pill attempting to hijack S_ACTIVE owned by activeJobs
          {
            key: 'p_hijack_active',
            title: '执行 fix/active cc33dd44',
            agentId: 'claude',
            status: 'failed',
            startedAt: tRecent,
            command: 'sa-worker --agent claude "执行 fix/active cc33dd44"'
          },
          // 5. Legacy failed pill with ONLY loose shared tokens (NO commit, NO branch, NO scratch file match)
          {
            key: 'p_loose_tokens',
            title: '排查延迟计时监控模块异常并输出总结',
            agentId: 'claude',
            status: 'failed',
            startedAt: tRecent,
            command: 'sa-worker --agent claude "排查延迟计时监控模块异常"'
          },
          // 6. Old failed pill from 3 hours ago with exact matching commit/branch, while session finished 3h later (> +45m window)
          {
            key: 'p_stale_window',
            title: '复核 fix/stale-branch dd44ee55',
            agentId: 'claude',
            status: 'failed',
            startedAt: tOld,
            finishedAt: tOld + 5 * 60_000,
            command: 'sa-worker --agent claude --output-file stale-audit.md "复核 fix/stale-branch dd44ee55"',
            outputFilePath: '/tmp/scratch/stale-audit.md'
          },
          // 6b. Legacy failed pill whose candidate session finished 2m BEFORE pill.startedAt (< -60s guard)
          {
            key: 'p_too_early',
            title: '复核 fix/early-branch ee55ff66',
            agentId: 'claude',
            status: 'failed',
            startedAt: tRecent,
            command: 'sa-worker --agent claude "复核 fix/early-branch ee55ff66"'
          },
          // 7. Legitimate legacy failed pill within [startedAt - 60s, finishedAt + 45m] matching exact scratch filename
          {
            key: 'p_legit_legacy',
            title: '核对 W3 性能基线',
            agentId: 'claude',
            status: 'failed',
            startedAt: tRecent,
            finishedAt: tRecent + 5 * 60_000,
            outputFilePath: '/tmp/scratch/w3-perf-baseline.md'
          }
        ]
      }
    ]
  }

  const activeJobs = new Map([
    [
      'job_live_1',
      {
        status: 'running',
        pillKey: 'p_other_live',
        orcaSessionId: 'orca_session_id:sess-active-claimed'
      }
    ]
  ])

  const mockSessions = [
    {
      sessionId: 'orca_session_id:sess-done-claimed',
      agent: 'claude',
      title: '复核 fix/a aa11bb22',
      state: 'done',
      updatedAt: tRecent + 10 * 60_000
    },
    {
      sessionId: 'orca_session_id:sess-reconciled-claimed',
      agent: 'claude',
      title: '回捞 fix/b bb22cc33',
      state: 'done',
      updatedAt: tRecent + 10 * 60_000
    },
    {
      sessionId: 'orca_session_id:sess-active-claimed',
      agent: 'claude',
      title: '执行 fix/active cc33dd44',
      state: 'done',
      updatedAt: tRecent + 10 * 60_000
    },
    {
      sessionId: 'orca_session_id:sess-loose-only',
      agent: 'claude',
      title: '排查延迟计时监控模块异常后的新方案',
      state: 'done',
      updatedAt: tRecent + 10 * 60_000
    },
    {
      sessionId: 'orca_session_id:sess-too-late',
      agent: 'claude',
      title: '复核 fix/stale-branch dd44ee55 写入 stale-audit.md',
      state: 'done',
      updatedAt: tRecent + 12 * 60_000 // ~2h45m after p_stale_window.finishedAt (> 45m guard!)
    },
    {
      sessionId: 'orca_session_id:sess-too-early',
      agent: 'claude',
      title: '复核 fix/early-branch ee55ff66',
      state: 'done',
      updatedAt: tRecent - 120_000 // 2m before p_too_early.startedAt (< -60s guard!)
    },
    {
      sessionId: 'orca_session_id:sess-legit-legacy',
      agent: 'claude',
      title: '完成 scratch/w3-perf-baseline.md 基线测试',
      state: 'done',
      updatedAt: tRecent + 15 * 60_000 // within [tRecent - 60s, tRecent + 5m + 45m]
    }
  ]

  const mockRead = async (sid) => ({
    ok: true,
    state: 'done',
    lastAssistantText: `# 会话 ${sid} 输出报告\n\nVERDICT: APPROVE。所有断言和基准测试均已通过。`,
    isTransientDisconnect: false
  })

  const recon = await reconcileThreadOrcaSessions({
    thread,
    worktreePath: '/Users/example/repo',
    activeJobs,
    listSessionsFn: async () => mockSessions,
    readSessionFn: mockRead,
    nowMs: now
  })

  // ONLY p_legit_legacy should reconcile! None of the claimed/loose/stale pills may mis-bind.
  assert.equal(recon.reconciled.length, 1)
  assert.equal(recon.reconciled[0].pillKey, 'p_legit_legacy')
  assert.equal(recon.reconciled[0].sessionId, 'orca_session_id:sess-legit-legacy')

  const byKey = new Map(thread.messages[0].delegations.map((p) => [p.key, p]))
  assert.equal(byKey.get('p_hijack_done').status, 'failed')
  assert.equal(byKey.get('p_hijack_done').orcaSessionId, undefined)
  assert.equal(byKey.get('p_hijack_recon').status, 'failed')
  assert.equal(byKey.get('p_hijack_recon').orcaSessionId, undefined)
  assert.equal(byKey.get('p_hijack_active').status, 'failed')
  assert.equal(byKey.get('p_hijack_active').orcaSessionId, undefined)
  assert.equal(byKey.get('p_loose_tokens').status, 'failed')
  assert.equal(byKey.get('p_loose_tokens').orcaSessionId, undefined)
  assert.equal(byKey.get('p_stale_window').status, 'failed')
  assert.equal(byKey.get('p_stale_window').orcaSessionId, undefined)
  assert.equal(byKey.get('p_too_early').status, 'failed')
  assert.equal(byKey.get('p_too_early').orcaSessionId, undefined)
  assert.equal(byKey.get('p_legit_legacy').status, 'done')
  assert.equal(byKey.get('p_legit_legacy').orcaSessionId, 'orca_session_id:sess-legit-legacy')
})
