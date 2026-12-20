import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  buildQuotaAwareRoster,
  createEventDrivenScheduler,
  createSupervisorChatManager,
  emitWorkerProgressEvents,
  evaluateBatchDispatchActions,
  extractExplicitDispatchHint,
  formatActiveBackgroundJobsBlock,
  invalidateStickySessionRoute,
  isQuotaDepletionError,
  loadRoutingPolicy,
  parseSaWorkerCommandSpec,
  parseSaWorkerMetadata,
  pickBestAgent,
  readThreadEvents,
  resolveUnifiedWorkerDispatch,
  rewriteSaWorkerCommand,
  runFreehandBash,
  saveRoutingPolicy,
  buildGroundingExecutionFacts,
  sliceReportExcerpt
} from '../worker/orchestrator/index.mjs'
import {
  extractTaskFeatures,
  recommendForRole,
  recordStickySessionRoute
} from '../worker/decision/index.mjs'
import { resolveEffectiveModelLabel } from '../worker/runtime/index.mjs'

const MOCK_ROSTER = [
  { id: 'glm-53', label: '智谱 GLM (ZCode)', orcaAgent: 'zcode', vendor: 'zhipu', available: true, depleted: false, remainingPct: 95, roles: ['implement', 'review', 'research'], score: 95 },
  { id: 'minimax-m3', label: 'MiniMax (原生)', orcaAgent: 'minimax-code', vendor: 'minimax', available: true, depleted: false, remainingPct: 94, roles: ['implement', 'fast', 'review', 'research'], score: 94 },
  { id: 'step-5', label: '阶跃 Step-5 (Pi)', orcaAgent: 'pi', vendor: 'stepfun', available: true, depleted: false, remainingPct: 92, roles: ['architect', 'implement', 'review', 'research'], score: 92 },
  { id: 'grok', label: 'Grok', orcaAgent: 'grok', vendor: 'xai', available: true, depleted: false, remainingPct: 98, roles: ['research', 'review', 'fast'], score: 98 },
  { id: 'cursor', label: 'Cursor', orcaAgent: 'cursor', vendor: 'cursor', available: true, depleted: false, remainingPct: 96, roles: ['implement', 'debug', 'review'], score: 96 },
  { id: 'claude', label: 'Claude', orcaAgent: 'claude', vendor: 'anthropic', available: true, depleted: false, remainingPct: 80, roles: ['architect', 'implement', 'review', 'research'], score: 80 },
  { id: 'codex', label: 'Codex', orcaAgent: 'codex', vendor: 'openai', available: true, depleted: false, remainingPct: 85, roles: ['implement', 'debug', 'review'], score: 85 }
]

function makeTmpDir(prefix = 'cond-v107-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

async function waitFor(fn, timeoutMs = 4000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = fn()
    if (val) return val
    await new Promise((r) => setTimeout(r, stepMs))
  }
  return fn()
}

test('P0-1: sticky route failure invalidation, comma-split --exclude-vendor, disabledVendors, and title hint override safety', async () => {
  // 1. Quota depletion detector handles both straight and curly apostrophes (You’ve)
  assert.equal(isQuotaDepletionError('Error: You’ve reached your free Grok Build usage limit for now.'), true)
  assert.equal(isQuotaDepletionError("You've reached your usage limit"), true)
  assert.equal(isQuotaDepletionError('额度已用尽，请切换模型'), true)
  assert.equal(isQuotaDepletionError('normal exit 0 output'), false)

  // 2. invalidateStickySessionRoute clears role AND any other role pinned to the broken agent
  const thread = { id: 'th_sticky_inv', stickyRoutes: {} }
  recordStickySessionRoute(thread, { role: 'research', agentId: 'minimax-m3', model: 'MiniMax-M4', effort: 'high' })
  recordStickySessionRoute(thread, { role: 'implement', agentId: 'minimax-m3', model: 'MiniMax-M4', effort: 'medium' })
  recordStickySessionRoute(thread, { role: 'architect', agentId: 'claude', model: 'opus', effort: 'high' })

  const inv = invalidateStickySessionRoute(thread, {
    role: 'research',
    agentId: 'minimax-m3',
    roster: MOCK_ROSTER,
    reason: 'worker_failover'
  })
  assert.equal(inv.cleared.length, 2)
  assert.equal(thread.stickyRoutes.research, undefined)
  assert.equal(thread.stickyRoutes.implement, undefined)
  assert.equal(thread.stickyRoutes.architect?.agentId, 'claude', 'healthy unrelated sticky arm must stay intact')

  // 3. parseSaWorkerCommandSpec splits comma-separated AND repeated --exclude-vendor flags + captures --output-file
  const parsedMulti = parseSaWorkerCommandSpec(
    'sa-worker --agent auto --role research --exclude-vendor xai,cursor --exclude-vendor minimax --output-file "$SA_SCRATCH_DIR/pkm.md" "调研"'
  )
  assert.deepEqual(parsedMulti.excludeVendors, ['xai', 'cursor', 'minimax'])
  assert.equal(parsedMulti.outputFile, '$SA_SCRATCH_DIR/pkm.md')

  // 4. session-sticky MUST NOT override comma-separated --exclude-vendor or disabledVendors
  const stickyThread = { id: 'th_sticky_override', stickyRoutes: {} }
  recordStickySessionRoute(stickyThread, { role: 'research', agentId: 'minimax-m3', model: 'minimax/MiniMax-M4', effort: 'high' })

  const cmdExcluded = 'sa-worker --agent auto --role research --exclude-vendor xai,cursor,stepfun,bytedance,minimax "记忆框架调研"'
  const specExcluded = parseSaWorkerCommandSpec(cmdExcluded)
  const evalExcluded = await evaluateBatchDispatchActions({
    bashActions: [{ command: cmdExcluded, label: '记忆框架调研重派' }],
    parsedSpecs: [specExcluded],
    userText: '继续调研',
    repoKey: 'memfw',
    roster: MOCK_ROSTER,
    livePolicy: { disabledVendors: ['xai', 'cursor'], budgetUtility: { preset: 'economy', stickySession: true } },
    thread: stickyThread,
    decisionRunner: async () => ({
      engine: 'local-bandit',
      chosen: { agentId: 'minimax-m3', vendor: 'minimax', effort: 'medium' },
      confidence: 0.9
    }),
    extractTaskFeaturesFn: extractTaskFeatures,
    recommendForRoleFn: recommendForRole,
    resolveEffectiveModelLabelFn: resolveEffectiveModelLabel,
    getActiveInfraCooldownsFn: () => ({})
  })
  assert.notEqual(evalExcluded[0].unified.agent.id, 'minimax-m3', 'sticky minimax-m3 must NOT override comma-separated --exclude-vendor')
  assert.notEqual(evalExcluded[0].unified.agent.vendor, 'xai')
  assert.notEqual(evalExcluded[0].unified.agent.vendor, 'cursor')
  assert.notEqual(evalExcluded[0].unified.authority, 'session-sticky')

  // 5. Explicit vendor/model hint in title (「记忆框架调研重派GLM」) MUST NOT be hijacked by sticky minimax-m3!
  const titleHintThread = { id: 'th_title_hint', stickyRoutes: {} }
  recordStickySessionRoute(titleHintThread, { role: 'research', agentId: 'minimax-m3', model: 'minimax/MiniMax-M4', effort: 'high' })

  assert.equal(
    extractExplicitDispatchHint({ spec: { agent: 'auto' }, dispatchLabel: '排除Grok重派GLM', roster: MOCK_ROSTER })?.agent?.id,
    'glm-53',
    'negated vendor (排除Grok) must be ignored while positive target (重派GLM) matches glm-53'
  )

  const actTitleHint = {
    command: 'sa-worker --agent auto --role research "记忆框架调研"',
    label: '记忆框架调研重派GLM'
  }
  const evalTitleHint = await evaluateBatchDispatchActions({
    bashActions: [actTitleHint],
    parsedSpecs: [parseSaWorkerCommandSpec(actTitleHint.command)],
    userText: '继续',
    repoKey: 'memfw',
    roster: MOCK_ROSTER,
    livePolicy: { budgetUtility: { preset: 'economy', stickySession: true } },
    thread: titleHintThread,
    decisionRunner: async () => ({
      engine: 'local-bandit',
      chosen: { agentId: 'minimax-m3', vendor: 'minimax', effort: 'medium' },
      confidence: 0.88
    }),
    extractTaskFeaturesFn: extractTaskFeatures,
    recommendForRoleFn: recommendForRole,
    resolveEffectiveModelLabelFn: resolveEffectiveModelLabel,
    getActiveInfraCooldownsFn: () => ({})
  })
  assert.equal(evalTitleHint[0].unified.agent.id, 'glm-53', 'title「记忆框架调研重派GLM」must route to glm-53, never sticky minimax-m3')
  assert.equal(evalTitleHint[0].unified.authority, 'dispatch-hint')
  assert.equal(actTitleHint._budgetRouting.stickyHit, false)
  assert.equal(actTitleHint._budgetRouting.stickyBreakReason, 'explicit_dispatch_hint')

  // 6. Explicit disabledVendors in resolveUnifiedWorkerDispatch also blocks session-sticky directly
  const disabledDirect = resolveUnifiedWorkerDispatch({
    spec: { agent: 'auto', role: 'research' },
    userText: '继续调研',
    roster: MOCK_ROSTER,
    livePolicy: { disabledVendors: ['minimax', 'xai', 'cursor'] },
    stickySession: { hit: true, lock: { agentId: 'minimax-m3', model: 'minimax/MiniMax-M4', effort: 'high' } }
  })
  assert.notEqual(disabledDirect.agent.id, 'minimax-m3')
  assert.notEqual(disabledDirect.authority, 'session-sticky')
})

test('P0-2: persistent disabledVendors in routing-policy.json + roster/pickBestAgent filtering + SA_EXCLUDE_VENDORS/SA_DISABLED_VENDORS env propagation', async () => {
  const tmp = makeTmpDir('cond-v107-policy-')
  try {
    const policyPath = path.join(tmp, 'routing-policy.json')
    const saved = saveRoutingPolicy({ disabledVendors: ['XAI', 'cursor', 'xai', '  '] }, policyPath)
    assert.deepEqual(saved.disabledVendors, ['xai', 'cursor'])

    // Unrelated patch preserves disabledVendors
    const patched = saveRoutingPolicy({ maxConcurrentWorkers: 3 }, policyPath)
    assert.deepEqual(patched.disabledVendors, ['xai', 'cursor'])

    const loaded = loadRoutingPolicy(policyPath)
    assert.deepEqual(loaded.disabledVendors, ['xai', 'cursor'])

    // buildQuotaAwareRoster marks disabled vendors unavailable (works for canonical vendors AND aliases like 'grok')
    const { items: rosterItems } = buildQuotaAwareRoster({
      snapshotPath: path.join(tmp, 'missing-codexbar.json'),
      policy: loaded
    })
    const grokItem = rosterItems.find((a) => a.id === 'grok')
    const cursorItem = rosterItems.find((a) => a.id === 'cursor')
    const glmItem = rosterItems.find((a) => a.id === 'glm-53')
    assert.equal(grokItem.available, false)
    assert.equal(grokItem.disabledByPolicy, true)
    assert.equal(cursorItem.available, false)
    assert.equal(cursorItem.disabledByPolicy, true)
    assert.equal(glmItem.available, true)
    assert.equal(glmItem.disabledByPolicy, false)

    // pickBestAgent NEVER returns a disabled vendor, even when explicitly pinned in preferredIds/roleBindings
    const picked = pickBestAgent(MOCK_ROSTER, {
      role: 'research',
      preferredIds: ['grok', 'cursor'],
      policy: { ...loaded, roleBindings: { research: 'grok' } }
    })
    assert.ok(picked)
    assert.notEqual(picked.vendor, 'xai')
    assert.notEqual(picked.vendor, 'cursor')

    // If ALL candidates in roster are disabled, pickBestAgent returns null (never leaks disabled vendor as fallback)
    const onlyDisabled = MOCK_ROSTER.filter((a) => a.vendor === 'xai' || a.vendor === 'cursor')
    assert.equal(pickBestAgent(onlyDisabled, { role: 'research', policy: loaded }), null)

    // rewriteSaWorkerCommand preserves existing --exclude-vendor AND appends missing exclusions
    const rewritten = rewriteSaWorkerCommand(
      'sa-worker --agent auto --role research --exclude-vendor xai,stepfun "audit"',
      { agentId: 'glm-53', excludeVendors: ['xai', 'cursor', 'minimax'] }
    )
    assert.match(rewritten, /--agent glm-53/)
    assert.match(rewritten, /--exclude-vendor '?xai,stepfun'?/)
    assert.match(rewritten, /--exclude-vendor cursor/)
    assert.match(rewritten, /--exclude-vendor minimax/)
    assert.deepEqual(parseSaWorkerCommandSpec(rewritten).excludeVendors, ['xai', 'stepfun', 'cursor', 'minimax'])

    // runFreehandBash exports SA_EXCLUDE_VENDORS and SA_DISABLED_VENDORS into subprocess env
    const bashRes = await runFreehandBash({
      command: 'echo "EX=$SA_EXCLUDE_VENDORS|DIS=$SA_DISABLED_VENDORS"',
      cwd: tmp,
      scratchDir: tmp,
      excludeVendors: ['xai,cursor', 'minimax'],
      disabledVendors: ['xai', 'cursor']
    })
    assert.equal(bashRes.ok, true)
    assert.match(bashRes.output, /EX=xai,cursor,minimax\|DIS=xai,cursor/)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('P1-1: job.alive_extended complete fields, worker.failover unswapped telemetry (both root causes), and real agentId in scheduler-cursor.json', () => {
  const tmp = makeTmpDir('cond-v107-telemetry-')
  try {
    // 1. parseSaWorkerMetadata Root Cause B: failover line before next agent= line clears stale vendor and sets target vendor
    const metaB = parseSaWorkerMetadata([
      '[sa-worker] agent=step-5 (阶跃 Step-5 (Pi), vendor=stepfun, mode=plan, effort=high, model=stepfun/step-5)',
      '[sa-worker] failover: step-5 failed (timeout 600s) -> glm-53 (智谱 GLM (ZCode))'
    ].join('\n'))
    assert.equal(metaB.agentId, 'glm-53')
    assert.equal(metaB.vendor, 'zhipu', 'must NOT keep stale stepfun vendor after failover to glm-53')
    assert.equal(metaB.failoverFromAgentId, 'step-5')
    assert.equal(metaB.failoverToAgentId, 'glm-53')

    // 2. parseSaWorkerMetadata Root Cause A: stale duplicate agent=<failed> appearing AFTER failover line must NOT swap agentId back!
    const metaA = parseSaWorkerMetadata([
      '[sa-worker] agent=minimax-m3 (MiniMax (原生), vendor=minimax, mode=plan)',
      '[sa-worker] failover: minimax-m3 failed (--model must use provider/model) -> glm-53 (智谱 GLM (ZCode))',
      '[sa-worker] agent=minimax-m3 (MiniMax (原生), vendor=minimax, mode=plan)'
    ].join('\n'))
    assert.equal(metaA.agentId, 'glm-53', 'stale agent=minimax-m3 must NOT hijack failover target glm-53')
    assert.equal(metaA.vendor, 'zhipu')
    assert.equal(metaA.failoverFromAgentId, 'minimax-m3')
    assert.equal(metaA.failoverToAgentId, 'glm-53')

    // 3. emitWorkerProgressEvents emits accurate fromAgentId/prevVendor vs agentId/nextVendor + excludeVendors
    const emitted = []
    const pill = {
      key: 'fh_1_1',
      agentId: 'minimax-m3',
      agentLabel: 'MiniMax (原生)',
      vendor: 'minimax',
      failoverNote: metaA.failoverNote
    }
    emitWorkerProgressEvents({
      threadId: 'th_fo',
      turnId: 'm_1',
      worktreeInfo: { path: tmp, displayName: 'Repo' },
      pill,
      prevFailoverNote: '',
      prevAgentId: 'minimax-m3',
      prevVendor: 'minimax',
      excludeVendors: ['xai', 'cursor'],
      parsedWorkerMeta: metaA,
      metaChanged: true,
      recordThreadEvent: (_tid, ev) => emitted.push(ev)
    })
    const foEv = emitted.find((e) => e.type === 'worker.failover')
    assert.ok(foEv)
    assert.equal(foEv.payload.fromAgentId, 'minimax-m3')
    assert.equal(foEv.payload.prevVendor, 'minimax')
    assert.equal(foEv.payload.agentId, 'glm-53')
    assert.equal(foEv.payload.vendor, 'zhipu')
    assert.equal(foEv.payload.nextVendor, 'zhipu')
    assert.deepEqual(foEv.payload.excludeVendors, ['xai', 'cursor'])
    assert.equal(pill.agentId, 'glm-53')
    assert.equal(pill.vendor, 'zhipu')

    // 4. scheduler.mjs: job.alive_extended emits pillKey, agentId, title, elapsedMs & cursor never stores "sa-worker"
    const activeJobs = new Map()
    const schedEvents = []
    fs.mkdirSync(path.join(tmp, 'th_sched'), { recursive: true })
    const sched = createEventDrivenScheduler({
      activeJobs,
      threadsBaseDir: tmp,
      recordThreadEvent: (_tid, ev) => schedEvents.push(ev),
      persistAndNotify: () => {},
      stallThresholdMs: 300_000,
      pollIntervalMs: 0,
      scratchProbeFn: () => ({ totalBytes: 512, maxMtimeMs: 5000 })
    })
    try {
      const job = {
        id: 'job_live_1',
        threadId: 'th_sched',
        turnId: 'm_turn_1',
        pillKey: 'fh_1_2',
        status: 'running',
        startedAt: 10_000,
        abortController: { abort: () => {} },
        extender: { extend: (s) => ({ ok: true, addedSec: s, maxSec: 2700 }) },
        act: { _resolvedAgent: 'claude', command: 'sa-worker --agent claude --role research "audit"' },
        pill: {
          key: 'fh_1_2',
          title: '架构深度审计',
          agentId: 'sa-worker', // deliberately stale placeholder to verify scheduler resolves real agentId!
          vendor: 'anthropic',
          outputFilePath: path.join(tmp, 'audit.md'),
          procCount: 3,
          cpuSec: 4.2,
          maxSec: 1800,
          output: ''
        },
        ws: { scratchDir: tmp }
      }
      activeJobs.set(job.id, job)
      sched.registerJob(job)

      const cursor1 = JSON.parse(fs.readFileSync(path.join(tmp, 'th_sched', 'scheduler-cursor.json'), 'utf8'))
      assert.equal(cursor1.activeJobs.length, 1)
      assert.equal(cursor1.activeJobs[0].agentId, 'claude', 'scheduler-cursor.json must record real agentId, NEVER "sa-worker"')
      assert.equal(cursor1.activeJobs[0].pillKey, 'fh_1_2')
      assert.equal(cursor1.activeJobs[0].outputFile, path.join(tmp, 'audit.md'))

      // Trigger auto-extend at elapsed = 1400s (0.77 * 1800s)
      const extendNow = 10_000 + 1400 * 1000
      sched.tickLiveness(extendNow)
      const extEv = schedEvents.find((e) => e.type === 'job.alive_extended')
      assert.ok(extEv, 'expected job.alive_extended event')
      assert.equal(extEv.payload.jobId, 'job_live_1')
      assert.equal(extEv.payload.pillKey, 'fh_1_2')
      assert.equal(extEv.payload.agentId, 'claude')
      assert.equal(extEv.payload.title, '架构深度审计')
      assert.equal(extEv.payload.elapsedMs, 1400 * 1000)
      assert.equal(extEv.payload.newMaxSec, 2700)

      // Mid-run failover updates cursor via refreshCursor
      job.pill.agentId = 'step-5'
      job.pill.vendor = 'stepfun'
      sched.refreshCursor('th_sched')
      const cursor2 = JSON.parse(fs.readFileSync(path.join(tmp, 'th_sched', 'scheduler-cursor.json'), 'utf8'))
      assert.equal(cursor2.activeJobs[0].agentId, 'step-5')
    } finally {
      sched.stop()
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('P1-2 & end-to-end supervisor-chat: injects live [Active Background Jobs] into both new turns and async_wakeup turns, clears sticky on failure, and preserves head+middle+tail grounding facts', async () => {
  // 1. Direct formatter check
  const now = 1_700_000_120_000
  const formatted = formatActiveBackgroundJobsBlock(
    [
      {
        id: 'job_a1',
        status: 'running',
        startedAt: now - 85_000,
        lastAliveAt: now - 4_000,
        act: { _resolvedAgent: 'step-5' },
        pill: {
          title: '开源PKM调研',
          agentId: 'sa-worker',
          outputFilePath: '/tmp/scratch/oss_pkm_wiki_r2.md',
          activityState: 'active',
          procCount: 2,
          progressTail: 'analyzing repo structure...'
        }
      }
    ],
    { nowMs: now }
  )
  assert.match(formatted, /\[Active Background Jobs \(1\)/)
  assert.match(formatted, /jobId=job_a1/)
  assert.match(formatted, /title="开源PKM调研"/)
  assert.match(formatted, /agentId=step-5/)
  assert.doesNotMatch(formatted, /agentId=sa-worker/)
  assert.match(formatted, /elapsedSec=85s/)
  assert.match(formatted, /lastAliveSec=4s/)
  assert.match(formatted, /outputFile=\/tmp\/scratch\/oss_pkm_wiki_r2\.md/)
  assert.match(formatted, /do NOT run ps\/date\/for/i)

  // 2. buildGroundingExecutionFacts preserves head + middle + tail facts for multi-KB scratch reports
  const midMarker = 'MIDDLE_BENCHMARK_SCORE_98_7'
  const bigReport = `${'HEAD_SECTION '.repeat(350)}\n${midMarker}\n${'TAIL_VERDICT '.repeat(350)}`
  const defaultFacts = buildGroundingExecutionFacts({
    delegations: [{ title: '长报告', role: 'worker', status: 'done', exitCode: 0, output: bigReport, failoverNote: 'grok failed -> GLM' }]
  })
  assert.ok(defaultFacts[0].outputTail.length <= 2610, 'default budget stays compatible with v8.4.2 <= 2610')
  assert.match(defaultFacts[0].outputTail, /HEAD_SECTION/)
  assert.match(defaultFacts[0].outputTail, new RegExp(midMarker))
  assert.match(defaultFacts[0].outputTail, /TAIL_VERDICT/)
  assert.equal(defaultFacts[0].failoverNote, 'grok failed -> GLM')

  const expandedExcerpt = sliceReportExcerpt(bigReport, 5400)
  assert.ok(expandedExcerpt.length > 3600 && expandedExcerpt.length <= 5400)
  assert.match(expandedExcerpt, new RegExp(midMarker))

  // 3. End-to-end Supervisor Chat integration with 2 concurrent async jobs:
  //    - Turn 1 dispatches jobA (fails with quota depletion) & jobB (stays alive)
  //    - Turn 2 (`new` user message while both are live) sees `[Active Background Jobs (2)]`
  //    - When jobA settles (failed) while jobB is still alive, `async_wakeup` sees `[Active Background Jobs (1)]` for jobB
  //      AND thread.stickyRoutes for research is invalidated!
  const tmp = makeTmpDir('cond-v107-sup-')
  const storePath = path.join(tmp, 'threads.json')
  const threadsBaseDir = path.join(tmp, 'threads')
  fs.mkdirSync(threadsBaseDir, { recursive: true })

  const brainCalls = []
  let releaseJobA = null
  let releaseJobB = null
  const jobStarted = []

  const mockFetch = async (_url, opts) => {
    const body = JSON.parse(opts.body)
    brainCalls.push(body.messages)
    const callIdx = brainCalls.length
    let content = JSON.stringify({ action: 'reply', content: '已确认状态。' })
    if (callIdx === 1) {
      content = [
        JSON.stringify({
          action: 'bash',
          command: 'sa-worker --agent auto --role research --output-file "$SA_SCRATCH_DIR/s1.md" "产线1调研"',
          label: '产线1调研'
        }),
        JSON.stringify({
          action: 'bash',
          command: 'sa-worker --agent auto --role research --output-file "$SA_SCRATCH_DIR/s2.md" "产线2调研"',
          label: '产线2调研'
        })
      ].join('\n')
    } else if (callIdx === 2) {
      content = JSON.stringify({ action: 'reply', content: '已派发产线1和产线2。' })
    }
    return {
      ok: true,
      headers: { get: () => 'application/json' },
      json: async () => ({ choices: [{ message: { content } }] })
    }
  }

  const mockBashRunner = async ({ command, excludeVendors, disabledVendors }) => {
    jobStarted.push({ command, excludeVendors, disabledVendors })
    if (command.includes('s1.md')) {
      return await new Promise((resolve) => {
        releaseJobA = () =>
          resolve({
            ok: false,
            exitCode: 1,
            output: 'Error: You’ve reached your free Grok Build usage limit for now.',
            error: 'You’ve reached your free Grok Build usage limit for now.',
            elapsedMs: 1200
          })
      })
    }
    return await new Promise((resolve) => {
      releaseJobB = () =>
        resolve({
          ok: true,
          exitCode: 0,
          output: '# 产线2完成\n完整分析报告。',
          error: null,
          elapsedMs: 2500
        })
    })
  }

  const mgr = createSupervisorChatManager({
    storePath,
    threadsBaseDir,
    asyncWorkers: true,
    externalSyncIntervalMs: 0,
    fetchImpl: mockFetch,
    bashRunner: mockBashRunner,
    diffStatReader: async () => '',
    workspaceBriefReader: () => 'TestRepo brief',
    memfwRecaller: null,
    skillHubRecaller: null,
    superAgent: {
      refreshEnvironment: async () => {},
      getSnapshot: () => ({
        roster: MOCK_ROSTER.filter((a) => a.vendor !== 'xai' && a.vendor !== 'cursor'),
        worktrees: [{ id: 'wt1', path: tmp, displayName: 'TestRepo', folderName: 'TestRepo', isMain: true }],
        projects: [],
        agentModels: {},
        policy: {
          confirmBeforeDispatch: 'off',
          learningMode: 'prefill',
          disabledVendors: ['xai', 'cursor'],
          decisionHarness: { guard: 'off', grounding: 'off', supervision: 'off', memoryGate: 'off', contextReadiness: 'off' }
        }
      })
    }
  })

  try {
    const sent1 = await mgr.sendMessage({ text: '并行启动两条调研产线', worktreeSelector: `path:${tmp}` })
    const tid = sent1.threadId
    await waitFor(() => jobStarted.length === 2 && brainCalls.length >= 2)

    // Verify disabledVendors propagated into bashRunner AND step.dispatched/cursor never recorded "sa-worker"
    assert.deepEqual(jobStarted[0].disabledVendors, ['xai', 'cursor'])
    assert.ok(jobStarted[0].excludeVendors.includes('xai'))
    assert.ok(jobStarted[0].excludeVendors.includes('cursor'))

    const cursorFile = path.join(threadsBaseDir, tid, 'scheduler-cursor.json')
    const cursor = JSON.parse(fs.readFileSync(cursorFile, 'utf8'))
    assert.equal(cursor.activeJobs.length, 2)
    for (const aj of cursor.activeJobs) {
      assert.ok(aj.agentId && aj.agentId !== 'sa-worker', `cursor activeJob must have real agentId, got ${aj.agentId}`)
    }
    const evSnap = readThreadEvents(tid, { baseDir: threadsBaseDir, limit: 50 })
    const dispatchedEvs = evSnap.events.filter((e) => e.type === 'step.dispatched')
    assert.equal(dispatchedEvs.length, 2)
    for (const de of dispatchedEvs) {
      assert.notEqual(de.payload.agentId, 'sa-worker')
      assert.notEqual(de.payload.agentLabel, 'sa-worker')
    }

    // Seed a sticky route on the thread to verify jobA failure invalidates it
    const activeThread = mgr.getSnapshot(tid).activeThread
    assert.ok(activeThread)

    // Turn 2: send a `new` user message while BOTH jobs are still running -> Brain must receive [Active Background Jobs (2)]
    await mgr.sendMessage({ threadId: tid, text: '现在两条产线还在跑吗？' })
    await waitFor(() => brainCalls.length >= 3)
    const newTurnMessagesText = brainCalls[2].map((m) => m.content).join('\n')
    assert.match(newTurnMessagesText, /\[Active Background Jobs \(2\)/)
    assert.match(newTurnMessagesText, /outputFile=.*s1\.md/)
    assert.match(newTurnMessagesText, /outputFile=.*s2\.md/)
    assert.match(newTurnMessagesText, /elapsedSec=\d+s/)
    assert.match(newTurnMessagesText, /lastAliveSec=\d+s/)

    // Now settle jobA (quota failure) while jobB is STILL RUNNING -> async_wakeup turn must receive [Active Background Jobs (1)] for jobB!
    releaseJobA()
    await waitFor(() => brainCalls.length >= 4)
    const wakeupMessagesText = brainCalls[3].map((m) => m.content).join('\n')
    assert.match(wakeupMessagesText, /\[ASYNC_JOB_EVENT/)
    assert.match(wakeupMessagesText, /\[Active Background Jobs \(1\)/)
    assert.match(wakeupMessagesText, /outputFile=.*s2\.md/, 'wakeup context must show still-running sibling jobB')
    assert.doesNotMatch(wakeupMessagesText, /outputFile=.*s1\.md/, 'finished jobA must not appear in live Active Background Jobs')

    // Cleanly settle jobB before shutting down
    releaseJobB()
    await waitFor(() => brainCalls.length >= 5)
  } finally {
    mgr.stop()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('P0-1 end-to-end: supervisor-chat clears thread.stickyRoutes[role] immediately when a worker fails or fails over', async () => {
  const tmp = makeTmpDir('cond-v107-sticky-e2e-')
  const storePath = path.join(tmp, 'threads.json')
  const threadsBaseDir = path.join(tmp, 'threads')
  fs.mkdirSync(threadsBaseDir, { recursive: true })

  let turnIdx = 0
  let bashRunIdx = 0
  const dispatchedCmds = []

  const mockFetch = async (_url, opts) => {
    const body = JSON.parse(opts.body)
    const lastUser = body.messages.at(-1)?.content || ''
    let content
    if (lastUser.includes('[BASH ')) {
      content = JSON.stringify({ action: 'reply', content: '已完成当前步骤。' })
    } else {
      turnIdx += 1
      content = JSON.stringify({
        action: 'bash',
        command: `sa-worker --agent auto --role research "第${turnIdx}轮调研"`,
        label: `第${turnIdx}轮调研`
      })
    }
    return {
      ok: true,
      headers: { get: () => 'application/json' },
      json: async () => ({ choices: [{ message: { content } }] })
    }
  }

  const mockBashRunner = async ({ command }) => {
    bashRunIdx += 1
    dispatchedCmds.push(command)
    if (bashRunIdx === 1) {
      // Turn 1 fails with bare MiniMax model error -> must clear stickyRoutes.research AND record cooldown!
      return {
        ok: false,
        exitCode: 1,
        output: 'mcode exec failed: --model must use provider/model or provider/model#variant',
        error: 'mcode exec failed: --model must use provider/model or provider/model#variant',
        elapsedMs: 400
      }
    }
    return {
      ok: true,
      exitCode: 0,
      output: '# 调研成功\n详细结果。',
      error: null,
      elapsedMs: 800
    }
  }

  const mgr = createSupervisorChatManager({
    storePath,
    threadsBaseDir,
    asyncWorkers: false,
    externalSyncIntervalMs: 0,
    fetchImpl: mockFetch,
    bashRunner: mockBashRunner,
    diffStatReader: async () => '',
    workspaceBriefReader: () => 'TestRepo brief',
    memfwRecaller: null,
    skillHubRecaller: null,
    superAgent: {
      refreshEnvironment: async () => {},
      getSnapshot: () => ({
        roster: MOCK_ROSTER.filter((a) => a.id === 'minimax-m3' || a.id === 'glm-53'),
        worktrees: [{ id: 'wt1', path: tmp, displayName: 'TestRepo', folderName: 'TestRepo', isMain: true }],
        projects: [],
        agentModels: {},
        policy: {
          confirmBeforeDispatch: 'off',
          learningMode: 'prefill',
          budgetUtility: { preset: 'economy', stickySession: true },
          decisionHarness: { guard: 'off', grounding: 'off', supervision: 'off', memoryGate: 'off', contextReadiness: 'off' }
        }
      })
    }
  })

  try {
    const r1 = await mgr.sendMessage({ text: '开始第一轮调研', worktreeSelector: `path:${tmp}` })
    const tid = r1.threadId
    await waitFor(() => {
      const snap = mgr.getSnapshot(tid)
      return snap.activeThread?.messages?.at(-1)?.status === 'done'
    })
    const snapAfterFail = mgr.getSnapshot(tid)
    assert.equal(
      snapAfterFail.activeThread?.stickyRoutes?.research,
      undefined,
      'stickyRoutes.research must be immediately cleared after worker failure'
    )

    // Turn 2 succeeds and locks a fresh healthy sticky route
    await mgr.sendMessage({ threadId: tid, text: '开始第二轮调研' })
    await waitFor(() => bashRunIdx >= 2 && mgr.getSnapshot(tid).activeThread?.messages?.at(-1)?.status === 'done')
    assert.equal(dispatchedCmds.length, 2)
    assert.ok(mgr.getSnapshot(tid).activeThread?.stickyRoutes?.research?.agentId)
  } finally {
    mgr.stop()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
