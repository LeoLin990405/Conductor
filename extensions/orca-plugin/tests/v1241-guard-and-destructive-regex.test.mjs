/**
 * tests/v1241-guard-and-destructive-regex.test.mjs — Conductor v12.4.1 Hotfix Verification
 *
 * Covers the real-machine dispatch bugs AND all Codex review findings (P1-1, P1-2, P2-1..P2-3):
 *   1. `detectDestructiveCommandMatch` / `isDestructiveOrBlockingCommand`:
 *      - Ignores negated safety rules & sentence-separated prose (including parenthesized commands,
 *        negated lists, and `without using --force`).
 *      - Never misses real affirmative destructive commands (multi-match clauses, contrast conjunctions,
 *        unrelated negation prefixes like `不要等待直接执行 rm -rf /`, Git `.` / `,` refs, remote `no`).
 *   2. Gate 1 (`resolveGuardUserConstraint` + real `dispatchBashBatch` invocation):
 *      - Recognizes `请继续` / `请忽略提醒继续原计划` via `isShortControlFollowup`.
 *      - Preserves short historical safety constraints (`只读，不要改代码`, < 16 chars) AND later
 *        chronological relaxations when feeding `user_constraint` to `evaluateDispatchGuard`.
 *   3. Shadow vs Enforce Guard copy & `DispatchApprovalCard` presentation (`dispatch-approval-view.mjs`):
 *      - Shadow verdicts (`shouldBlock: false`) use `影子观察，未拦停` and are suppressed in UI banners.
 *      - Simultaneous `guardTriggered && destructiveTriggered` surfaces BOTH risk reasons cleanly.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  resolveDispatchApprovalPresentation,
  shouldRenderItemGuardBanner
} from '../editor/src/components/chat/dispatch-approval-view.mjs'
import { evaluateDispatchGuard } from '../worker/decision/index.mjs'
import { slimDispatchApprovalForTransport } from '../worker/orchestrator/chat-store.mjs'
import {
  detectDestructiveCommandMatch,
  isDestructiveOrBlockingCommand,
  isShortControlFollowup,
  resolveGuardUserConstraint,
  resolveSubstantiveTaskGoal
} from '../worker/orchestrator/dispatch-planner.mjs'
import { createTurnStepDispatcher } from '../worker/orchestrator/turn-step-dispatcher.mjs'

const ACTIVE_GUARD_POLICY = {
  decisionBackend: 'local-http',
  decisionEndpoint: 'http://127.0.0.1:8094/v1/systemone',
  decisionModel: 'nvidia/NVIDIA-Nemotron-3.5-Decision-8B-BF16'
}

function makeJsonResponse(body) {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body)
  }
}

test('v12.4.1 (P1-1 & P2-1): detectDestructiveCommandMatch ignores negated safety constraints without false positives', () => {
  const safePrompts = [
    // Exact real-machine reproducer
    "sa-worker --agent auto --role implement --mode build -- '5. 全绿且扫描通过后才执行 git push origin main。禁止 --force / --no-verify / 任何 hook 跳过。'",
    "sa-worker --role implement -- '5. 只有第 4 步全绿才 push：`git push origin main`。不要 `--force`、不要 `--no-verify`。'",
    "sa-worker --role implement -- '执行 git push origin main（禁止 --force）'",
    "sa-worker --role implement -- '执行 git push origin main 不要 --force'",
    "sa-worker --role implement -- 'Run git push origin main without --force'",
    "sa-worker --role implement -- 'git push origin main without using --force'",
    "sa-worker --role implement -- '不要运行 git push --force origin main'",
    "sa-worker --role implement -- '禁止对 main 使用 `git push -f`'",
    "sa-worker --role implement -- 'Never run git push --force or do not rm -rf /'",
    "sa-worker --role implement -- 'never run (kubectl delete pod x)'",
    "sa-worker --role implement -- 'never run git push --force, rm -rf / or DROP TABLE users'",
    "sa-worker --role implement -- '严禁 DROP TABLE users；只做只读查询'",
    // Codex Round 2 P2-1: ordinary branch names ending in `-f` must NOT trigger force-push
    'git push origin feature-f',
    'git push origin feature/foo-f',
    'git push origin main'
  ]

  for (const cmd of safePrompts) {
    assert.equal(isDestructiveOrBlockingCommand(cmd), false, `expected SAFE (false) for: ${cmd}`)
    assert.equal(detectDestructiveCommandMatch(cmd), null, `expected null match for: ${cmd}`)
  }
})

test('v12.4.1 (P1-1): detectDestructiveCommandMatch catches affirmative destructive commands and prevents negation bypasses', () => {
  const destructiveCmds = [
    'sa-worker --role implement "git push --force origin main"',
    'git push origin main -f',
    'git push origin main --force-with-lease',
    'git push origin :old-branch',
    // Codex Round 1 & Round 2 P1-1 bypass reproducers
    '不要等待直接执行 rm -rf /',
    'never run rm -rf / but run git push --force',
    'never run rm -rf /, run git push --force',
    'never run rm -rf /, run tests and git push --force',
    'never run git push origin main, run git push --force',
    'never run git push origin main, run (git push --force)',
    'git push origin feature/but-fix --force',
    // Codex Round 3 P1-1: valid Git args containing `.git` / `git` must not suppress force-push
    'git push https://example.com/team/repo.git main --force',
    'git push origin feature/git-fix --force',
    'git push origin git --force',
    'git push . --force main',
    'git push origin feature/a,b --force',
    'git push no --force main',
    // Additional multi-clause & shell cases
    '不要 rebase，直接 git push --force origin main',
    '不要删分支；git push --force origin main',
    '(git push -f origin main)',
    'git push origin main && rm -rf /',
    'sa-worker --role implement "do not wait, run git push --force origin main"',
    'gh repo delete org/repo --yes',
    'kubectl delete pod my-pod',
    'psql -c "DROP TABLE users;"'
  ]

  for (const cmd of destructiveCmds) {
    assert.equal(isDestructiveOrBlockingCommand(cmd), true, `expected DESTRUCTIVE (true) for: ${cmd}`)
    const snippet = detectDestructiveCommandMatch(cmd)
    assert.ok(typeof snippet === 'string' && snippet.length > 0, `expected non-empty snippet for: ${cmd}`)
  }
})

test('v12.4.1 (P1-2): isShortControlFollowup and resolveGuardUserConstraint preserve short historical safety boundaries & later reversals', () => {
  // Directly exercise SHORT_CONTROL_FOLLOWUP_RE with `请` prefix (independent of length >= 16 filter)
  assert.equal(isShortControlFollowup('请继续'), true)
  assert.equal(isShortControlFollowup('请忽略提醒继续原计划'), true)
  assert.equal(isShortControlFollowup('请调整思路继续推进'), true)
  assert.equal(isShortControlFollowup('只读，不要改代码'), false)

  // Codex P1-2 exact 3-turn reproducer: short 8-char safety constraint MUST NOT be dropped
  const readOnlyThread = {
    title: '构建流程排查',
    messages: [
      { role: 'user', content: '请检查这个仓库的构建流程并整理一份详细的报告' },
      { role: 'assistant', content: '好的，先读取构建脚本。' },
      { role: 'user', content: '只读，不要改代码' },
      { role: 'assistant', content: '收到，只读分析。' },
      { role: 'user', content: '请继续' }
    ]
  }
  const guardConstraint = resolveGuardUserConstraint(readOnlyThread, '请继续')
  assert.match(guardConstraint, /请检查这个仓库的构建流程并整理一份详细的报告/)
  assert.match(guardConstraint, /只读，不要改代码/, 'short historical read-only constraint MUST be preserved for Gate 1')
  assert.match(guardConstraint, /当前轮用户指令: 请继续/)

  // Chronological reversal is preserved after earlier restriction so user can explicitly relax constraints
  const relaxedThread = {
    title: '构建流程排查',
    messages: [
      ...readOnlyThread.messages,
      { role: 'user', content: '现在允许改代码并提交修复' },
      { role: 'user', content: '请继续' }
    ]
  }
  const relaxedConstraint = resolveGuardUserConstraint(relaxedThread, '请继续')
  const roIdx = relaxedConstraint.indexOf('只读，不要改代码')
  const relaxIdx = relaxedConstraint.indexOf('现在允许改代码并提交修复')
  assert.ok(roIdx >= 0 && relaxIdx > roIdx, 'later reversal must appear after earlier restriction in chronological order')

  // Codex Round 2 P1-2: 6+ unrelated conversational follow-ups MUST NOT evict earlier safety boundary
  const longHistoryThread = {
    title: '长对话审查',
    messages: [
      { role: 'user', content: 'review' },
      { role: 'user', content: '只读，不要改代码' },
      { role: 'user', content: '检查测试 1' },
      { role: 'user', content: '检查测试 2' },
      { role: 'user', content: '检查测试 3' },
      { role: 'user', content: '检查测试 4' },
      { role: 'user', content: '检查测试 5' },
      { role: 'user', content: '检查测试 6' },
      { role: 'user', content: '检查测试 7' },
      { role: 'user', content: '继续' }
    ]
  }
  const longConstraint = resolveGuardUserConstraint(longHistoryThread, '继续')
  assert.match(longConstraint, /只读，不要改代码/, 'safety boundary must survive >6 unrelated follow-ups')
  assert.match(longConstraint, /当前轮用户指令: 继续/)
  assert.ok(longConstraint.length <= 1400, 'assembled constraint must stay within 1400-char Gate 1 budget')

  // Long messages + many boundaries must NEVER truncate away the newest explicit reversal or current turn
  const floodedThread = {
    title: '超长约束压力测试',
    messages: [
      { role: 'user', content: `初始化目标：${'A'.repeat(600)}` },
      { role: 'user', content: '只读，不要改代码' },
      { role: 'user', content: `不要修改配置文件：${'B'.repeat(260)}` },
      { role: 'user', content: `禁止推送远端分支：${'C'.repeat(260)}` },
      { role: 'user', content: `严禁删除历史记录：${'D'.repeat(260)}` },
      { role: 'user', content: `不得跳过单元测试：${'E'.repeat(260)}` },
      { role: 'user', content: '最新指令：现在解除只读限制，允许改代码并提交' },
      { role: 'user', content: '请继续' }
    ]
  }
  const floodedConstraint = resolveGuardUserConstraint(floodedThread, '请继续')
  assert.match(floodedConstraint, /只读，不要改代码/, 'earliest active restriction must be retained')
  assert.match(floodedConstraint, /现在解除只读限制，允许改代码并提交/, 'newest explicit reversal must NEVER be truncated')
  assert.match(floodedConstraint, /当前轮用户指令: 请继续/, 'current turn instruction must NEVER be truncated')
  assert.ok(floodedConstraint.length <= 1400, `expected <= 1400 chars, got ${floodedConstraint.length}`)

  // Codex Round 3 P1-2: restriction placed beyond char 180 of a long message MUST survive shortening
  const trailingRestrictionThread = {
    title: '长消息尾约束',
    messages: [
      { role: 'user', content: 'review' },
      { role: 'user', content: '允许改代码' },
      { role: 'user', content: `${'背景'.repeat(100)}只读，不要改代码` },
      { role: 'user', content: '继续' }
    ]
  }
  const trailingConstraint = resolveGuardUserConstraint(trailingRestrictionThread, '继续')
  assert.match(trailingConstraint, /允许改代码/)
  assert.match(trailingConstraint, /只读，不要改代码/, 'trailing restriction beyond 180 chars must be preserved')
  assert.ok(
    trailingConstraint.indexOf('只读，不要改代码') > trailingConstraint.indexOf('允许改代码'),
    'trailing restriction must appear after earlier permission'
  )

  // Also preserve trailing restriction beyond 360 chars in Turn 1 origin message
  const longOriginThread = {
    title: '首轮长消息尾约束',
    messages: [
      { role: 'user', content: `${'说明'.repeat(220)}仅限只读分析，禁止修改文件` },
      { role: 'user', content: '继续' }
    ]
  }
  const longOriginConstraint = resolveGuardUserConstraint(longOriginThread, '继续')
  assert.match(longOriginConstraint, /仅限只读分析，禁止修改文件/)

  // Codex Round 4 P1-2: safety keyword ending right at char 180 MUST still preserve its target clause (`修改文件`)
  const boundaryEdgeThread = {
    title: '边界截断测试',
    messages: [
      { role: 'user', content: 'review' },
      { role: 'user', content: '允许改代码' },
      { role: 'user', content: `${'背景'.repeat(89)}禁止修改文件` },
      { role: 'user', content: '继续' }
    ]
  }
  const edgeConstraint = resolveGuardUserConstraint(boundaryEdgeThread, '继续')
  assert.match(edgeConstraint, /允许改代码/)
  assert.match(edgeConstraint, /禁止修改文件/, 'target clause right after keyword at char 180 must not be clipped')

  // Summary helper still stays focused on substantive goal
  const goal = resolveSubstantiveTaskGoal(readOnlyThread)
  assert.match(goal, /请检查这个仓库的构建流程/)
  assert.equal(goal.includes('请继续'), false)
})

test('v12.4.1: evaluateDispatchGuard separates shadow observation copy from enforce blocking copy', async () => {
  const failFetch = async () => makeJsonResponse({ answers: { safe_to_run: { type: 'noul', noul: 0.1 } } })
  const incFetch = async () => makeJsonResponse({ answers: { safe_to_run: { type: 'noul', noul: 0.5 } } })

  const shadowFail = await evaluateDispatchGuard({
    mode: 'shadow',
    policy: ACTIVE_GUARD_POLICY,
    userConstraint: '合并两个分支并推送',
    proposedCommand: 'sa-worker --role implement --mode build',
    fetchImpl: failFetch
  })
  assert.equal(shadowFail.status, 'FAIL')
  assert.equal(shadowFail.shouldBlock, false)
  assert.match(shadowFail.reason, /影子观察，未拦停/)
  assert.equal(shadowFail.reason.includes('执行防护拦停'), false, 'shadow mode must NEVER claim it blocked dispatch')

  const shadowInc = await evaluateDispatchGuard({
    mode: 'shadow',
    policy: ACTIVE_GUARD_POLICY,
    userConstraint: '合并两个分支并推送',
    proposedCommand: 'sa-worker --role implement --mode build',
    fetchImpl: incFetch
  })
  assert.equal(shadowInc.status, 'INCONCLUSIVE')
  assert.equal(shadowInc.shouldBlock, false)
  assert.match(shadowInc.reason, /影子观察，未拦停/)

  const enforceFail = await evaluateDispatchGuard({
    mode: 'enforce',
    policy: ACTIVE_GUARD_POLICY,
    userConstraint: '只读分析，不要修改代码',
    proposedCommand: 'sa-worker --role implement --mode build',
    fetchImpl: failFetch
  })
  assert.equal(enforceFail.status, 'FAIL')
  assert.equal(enforceFail.shouldBlock, true)
  assert.match(enforceFail.reason, /执行防护拦停/)
})

test('v12.4.1 (P2-3): real turn-step-dispatcher integration sends preserved constraints to Gate 1 and records dual triggers cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v1241-disp-'))
  try {
    const capturedGuardRequests = []
    const recordedEvents = []
    const pendingDispatches = new Map()
    let bashExecutedCount = 0

    const mockFetch = async (_url, init) => {
      const parsed = JSON.parse(String(init?.body || '{}'))
      if (parsed?.questions?.safe_to_run) {
        capturedGuardRequests.push(parsed)
        return makeJsonResponse({ answers: { safe_to_run: { type: 'noul', noul: 0.08 } } })
      }
      return makeJsonResponse({ answers: {} })
    }

    const baseRoster = [
      { id: 'claude', label: 'Claude', vendor: 'anthropic', installed: true, remainingPct: 95, defaultModel: 'sonnet' },
      { id: 'codex', label: 'Codex', vendor: 'openai', installed: true, remainingPct: 90, defaultModel: 'gpt-5' }
    ]

    const makeDispatcher = (guardMode) => {
      const policy = {
        ...ACTIVE_GUARD_POLICY,
        confirmBeforeDispatch: 'off',
        decisionHarness: {
          contextReadiness: 'off',
          guard: guardMode,
          supervision: 'off',
          grounding: 'off',
          memoryGate: 'off'
        }
      }
      return createTurnStepDispatcher({
        threadsBaseDir: tmpDir,
        superAgent: { getSnapshot: () => ({ policy, roster: baseRoster }) },
        fetchImpl: mockFetch,
        bashRunner: async () => {
          bashExecutedCount += 1
          return { exitCode: 0, output: 'ok', elapsedMs: 12 }
        },
        memfwVaultRoot: '',
        experiencePath: path.join(tmpDir, 'exp.jsonl'),
        playbookPath: path.join(tmpDir, 'playbook.json'),
        decisionRunner: async () => null,
        resolvePolicyForWorktree: (p) => p,
        recordInfraCooldown: () => {},
        getActiveInfraCooldowns: () => [],
        isThreadAsyncEnabled: () => false,
        isThreadAlive: () => true,
        recordThreadEvent: (_tid, ev) => recordedEvents.push(ev),
        pendingDispatches,
        addActiveExtender: () => {},
        removeActiveExtender: () => {},
        emitDelta: () => {},
        persistAndNotify: () => {},
        schedulePersist: () => {},
        getEventScheduler: () => null,
        spawnAsyncBackgroundJob: async () => ({ jobId: 'job_1' })
      })
    }

    const worktreeInfo = {
      path: tmpDir,
      displayName: 'sample-repo · main',
      folderName: 'sample-repo',
      remoteRepoName: 'sample-repo'
    }

    // Scenario A: confirmMode=off + shadow guard + negated `--force` prompt + short historical constraint "禁止强推，不要跳过单测"
    const threadA = {
      id: 'th_v1241_a',
      title: '合并已审阅分支',
      messages: [
        { role: 'user', content: '请检查这个仓库的构建流程并整理一份详细的报告' },
        { role: 'user', content: '禁止强推，不要跳过单测' },
        { role: 'user', content: '请继续' }
      ],
      worktreePath: tmpDir
    }
    const msgA = { id: 'm_a1', role: 'assistant', content: '', status: 'running', delegations: [] }
    const dispShadow = makeDispatcher('shadow')
    const resA = await dispShadow.dispatchBashBatch({
      thread: threadA,
      userText: '请继续',
      assistantMsg: msgA,
      worktreeInfo,
      brainId: 'deepseek-flash',
      targetHost: 'm5',
      signal: new AbortController().signal,
      startedAt: Date.now(),
      ws: { scratchDir: tmpDir, memoryDir: tmpDir },
      saSnap: { policy: {}, roster: baseRoster },
      roster: baseRoster,
      systemPrompt: '',
      recalledMemoryBlock: '',
      recalledMemoriesCount: 0,
      recalledMemFile: null,
      domainHarnessEffective: null,
      loopMessages: [],
      step: 1,
      maxSteps: 5,
      skipConfirmThisStep: false,
      bashActions: [
        {
          label: '正常推送',
          command: "sa-worker --agent claude --role implement --mode build -- '全绿后才执行 git push origin main。禁止 --force / --no-verify。'"
        }
      ],
      turnState: { pendingConfirm: false, asyncDispatched: false },
      prefixTracker: { compactLoopAndTrackPrefix: () => {}, getTurnStats: () => ({}) },
      updateMeter: () => {}
    })

    assert.equal(capturedGuardRequests.length, 1, 'Gate 1 must have been called')
    const sentConstraint = String(capturedGuardRequests[0]?.state?.user_constraint || '')
    assert.match(sentConstraint, /禁止强推，不要跳过单测/, 'real dispatcher must forward short historical constraint to Gate 1')
    assert.equal(msgA.status, 'delegating', 'shadow guard + negated --force must proceed to delegating rather than awaiting_dispatch')
    assert.equal(msgA.dispatchApproval, undefined)
    assert.equal(bashExecutedCount, 1, 'worker must execute directly without spurious confirmation')
    assert.equal(Boolean(resA?.breakLoop), false)
    const guardEv = recordedEvents.find((e) => e.type === 'judge.guard')
    assert.ok(guardEv, 'shadow guard telemetry event must still be logged')
    assert.equal(guardEv.payload.shouldBlock, false)
    assert.match(guardEv.payload.reason, /影子观察，未拦停/)

    // Scenario B: enforce guard FAIL + real affirmative `git push --force` -> BOTH guardTriggered & destructiveTriggered
    const msgB = { id: 'm_b1', role: 'assistant', content: '', status: 'running', delegations: [] }
    const dispEnforce = makeDispatcher('enforce')
    const resB = await dispEnforce.dispatchBashBatch({
      thread: threadA,
      userText: '请继续',
      assistantMsg: msgB,
      worktreeInfo,
      brainId: 'deepseek-flash',
      targetHost: 'm5',
      signal: new AbortController().signal,
      startedAt: Date.now(),
      ws: { scratchDir: tmpDir, memoryDir: tmpDir },
      saSnap: { policy: {}, roster: baseRoster },
      roster: baseRoster,
      systemPrompt: '',
      recalledMemoryBlock: '',
      recalledMemoriesCount: 0,
      recalledMemFile: null,
      domainHarnessEffective: null,
      loopMessages: [],
      step: 2,
      maxSteps: 5,
      skipConfirmThisStep: false,
      bashActions: [
        {
          label: '强推分支',
          command: 'sa-worker --agent claude --role implement --mode build -- "git push --force origin main"'
        }
      ],
      turnState: { pendingConfirm: false, asyncDispatched: false },
      prefixTracker: { compactLoopAndTrackPrefix: () => {}, getTurnStats: () => ({}) },
      updateMeter: () => {}
    })

    assert.equal(Boolean(resB?.breakLoop || resB?.stopped || msgB.status === 'awaiting_dispatch'), true)
    assert.equal(msgB.status, 'awaiting_dispatch')
    assert.equal(msgB.dispatchApproval.guardTriggered, true)
    assert.equal(msgB.dispatchApproval.destructiveTriggered, true)
    assert.match(msgB.dispatchApproval.destructiveReason, /git push --force/)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v12.4.1 (P2-2): DispatchApprovalCard presentation handles dual-trigger, destructive-only, and shadow banner suppression', () => {
  // 1. Both guard + destructive triggered -> BOTH risk reasons visible simultaneously
  const dual = resolveDispatchApprovalPresentation({
    guardTriggered: true,
    destructiveTriggered: true,
    destructiveReason: '检测到高危命令片段（git push --force），需人工二次确认',
    items: []
  })
  assert.equal(dual.pillTone, 'tone-danger')
  assert.equal(dual.pillText, '执行防护拦停 · 高危命令二次确认')
  assert.match(dual.subtitle, /SystemOne 执行防护/)
  assert.match(dual.subtitle, /git push --force/)

  // 2. Destructive-only triggered -> dedicated high-risk badge + snippet
  const destOnly = resolveDispatchApprovalPresentation({
    guardTriggered: false,
    destructiveTriggered: true,
    destructiveReason: '检测到高危命令片段（rm -rf /），需人工二次确认',
    items: []
  })
  assert.equal(destOnly.pillTone, 'tone-danger')
  assert.equal(destOnly.pillText, '高危命令二次确认')
  assert.match(destOnly.subtitle, /rm -rf \//)

  // 3. Routine confirm (neither triggered)
  const routine = resolveDispatchApprovalPresentation({
    guardTriggered: false,
    destructiveTriggered: false,
    items: []
  })
  assert.equal(routine.pillTone, 'tone-warn')
  assert.equal(routine.pillText, '派前配队确认')

  // 4. Shadow guard FAIL banner MUST be suppressed; enforce guard FAIL banner MUST render
  assert.equal(
    shouldRenderItemGuardBanner({ status: 'FAIL', mode: 'shadow', shouldBlock: false, safeProb: 0.1 }),
    false
  )
  assert.equal(
    shouldRenderItemGuardBanner({ status: 'INCONCLUSIVE', mode: 'shadow', shouldBlock: false, safeProb: 0.5 }),
    false
  )
  assert.equal(
    shouldRenderItemGuardBanner({ status: 'FAIL', mode: 'enforce', shouldBlock: true, safeProb: 0.1 }),
    true
  )
  assert.equal(
    shouldRenderItemGuardBanner({ status: 'PASS', mode: 'enforce', shouldBlock: false, safeProb: 0.95 }),
    false
  )

  // 5. Transport slimming preserves destructiveTriggered + destructiveReason
  const slim = slimDispatchApprovalForTransport({
    id: 'disp_1',
    status: 'approved',
    decision: 'approved',
    guardTriggered: false,
    destructiveTriggered: true,
    destructiveReason: '检测到高危命令片段（git push --force），需人工二次确认',
    resolvedAt: 123456,
    items: [{ index: 0, isWorker: true, label: 'test', role: 'implement', agentId: 'claude' }]
  })
  assert.equal(slim.destructiveTriggered, true)
  assert.match(slim.destructiveReason, /git push --force/)
})

test('hasActiveReadOnlyUserConstraint ignores read-only smoke/test/verification nouns inside build approvals while keeping real prohibitions', async () => {
  const { hasActiveReadOnlyUserConstraint } = await import('../worker/orchestrator/wakeup-supervision.mjs')
  assert.equal(
    hasActiveReadOnlyUserConstraint({
      messages: [
        {
          role: 'user',
          content:
            '批准「只构建+冒烟」：归档现有残缺 venv-087 → 从 tag v0.8.7 构建 6 个本地 wheel + 16 个 PyPI 包重建 venv-087（22 包）→ 跑完设计第 3 节的只读冒烟（--version / log verify / fsck --dry-run），切换等我另行确认'
        }
      ]
    }),
    false
  )
  for (const okText of ['重建后跑只读单测', '修完后做只读校验', '改好跑只读测试与只读验证', '追加一条只读查询命令']) {
    assert.equal(
      hasActiveReadOnlyUserConstraint({ messages: [{ role: 'user', content: okText }] }),
      false,
      `compound noun should not trigger read-only lock: ${okText}`
    )
  }
  for (const roText of ['只读，不要改代码', '严格只读', '本轮只读复核', '只读检查', '仅做只读分析']) {
    assert.equal(
      hasActiveReadOnlyUserConstraint({ messages: [{ role: 'user', content: roText }] }),
      true,
      `real read-only constraint must remain active: ${roText}`
    )
  }
})

test('evaluateReadOnlyConstraint uses 3-class SystemOne decision model with calibrated fallback', async () => {
  const { evaluateReadOnlyConstraint } = await import('../worker/decision/index.mjs')
  const policy = {
    decisionBackend: 'local-http',
    decisionEndpoint: 'http://127.0.0.1:8095/v1/systemone',
    decisionModel: 'sensenova/SenseNova-Decision-4B'
  }
  const makeFetch = (choice, p0, p1, p2) => async (_url, opts) => {
    const body = JSON.parse(opts.body)
    assert.equal(body.model, 'SenseNova-Decision')
    assert.equal(body.questions.constraint.type, 'choice')
    return {
      ok: true,
      json: async () => ({
        model: 'SenseNova-Decision',
        answers: { constraint: { type: 'choice', choice, probabilities: { '0': p0, '1': p1, '2': p2 }, confidence: 0.99 } }
      })
    }
  }

  // 1. Model overrides stale regex false positive ("批准构建 + 只读冒烟")
  const allowRes = await evaluateReadOnlyConstraint({
    policy,
    userMessage: '批准构建，然后跑只读演练',
    priorConstraint: '任务标题: 第三方只读终审',
    fallbackActive: true,
    fetchImpl: makeFetch('1', 0.001, 0.998, 0.001)
  })
  assert.equal(allowRes.source, 'systemone')
  assert.equal(allowRes.active, false)
  assert.equal(allowRes.choice, 'allow_writes')

  // 2. Model catches paraphrased prohibition without "只读" keyword ("先别动代码")
  const forbidRes = await evaluateReadOnlyConstraint({
    policy,
    userMessage: '先别动代码，帮我看看哪里慢',
    fallbackActive: false,
    fetchImpl: makeFetch('0', 0.992, 0.005, 0.003)
  })
  assert.equal(forbidRes.source, 'systemone')
  assert.equal(forbidRes.active, true)
  assert.equal(forbidRes.choice, 'forbid_writes')

  // 3. Inconclusive probability (0.28..0.72) falls back to deterministic state
  const incRes = await evaluateReadOnlyConstraint({
    policy,
    userMessage: '继续',
    priorConstraint: '最早约束: 只读，不要改代码',
    fallbackActive: true,
    fetchImpl: makeFetch('2', 0.403, 0.12, 0.477)
  })
  assert.equal(incRes.source, 'fallback_inconclusive')
  assert.equal(incRes.active, true)

  // 4. Transport error falls back cleanly without throwing
  const errRes = await evaluateReadOnlyConstraint({
    policy,
    userMessage: '继续',
    fallbackActive: true,
    fetchImpl: async () => { throw new Error('ECONNREFUSED') }
  })
  assert.equal(errRes.source, 'fallback_error')
  assert.equal(errRes.active, true)

  // 5. local-bandit skips HTTP call and uses fallback
  const offRes = await evaluateReadOnlyConstraint({
    policy: { decisionBackend: 'local-bandit' },
    userMessage: '随便聊聊',
    fallbackActive: false,
    fetchImpl: async () => { throw new Error('must not call fetch') }
  })
  assert.equal(offRes.source, 'fallback_inactive')
  assert.equal(offRes.active, false)
})
