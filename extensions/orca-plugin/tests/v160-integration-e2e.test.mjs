/**
 * tests/v160-integration-e2e.test.mjs — Conductor v16.0.0 End-to-End Integration Tests
 *
 * Covers:
 *   - Canonical SPEC-v160 & barrel re-exports (`engineering-playbooks.mjs`)
 *   - Freehand system prompt budget (<= 260 words) & vertical slicing / TDD / Ponytail / ECC rules
 *   - Full TDD/Ponytail role playbook injection in `turn-step-dispatcher.mjs` (incl. docs auto-skip)
 *   - `chunkBudgetMode: 'enforce'` cleanly blocking monolithic edit + full-test + merge dispatch
 *   - ECC runtime guardrails blocking `--no-verify` & quality config tampering (+ L1 diff secret/config audit)
 *   - `/grill` + `/ponytail` slash handling & `turn-context-builder.mjs` discipline/grill grounding
 *   - Vertical tracer-bullet slicing detection (`horizontal_layer_slice`)
 *   - RPC snapshot exposing live `metaBacklog`, `craqContext`, and v16 policy knobs (`ponytailLevel`, `tddStrictForCode`, `chunkBudgetMode`, `fastLaneReserve`)
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import * as backend from '../worker/index.mjs'
import * as orchestrator from '../worker/orchestrator/index.mjs'
import { createEmptyCraqStore, proposeDirtyFact, saveCraqContextStore } from '../worker/orchestrator/craq-context-store.mjs'
import { evaluateChunkBudget } from '../worker/orchestrator/chunk-budget-gate.mjs'
import { buildFreehandSystemPrompt } from '../worker/orchestrator/freehand-protocol.mjs'
import { resolveFreehandSlashPreflight } from '../worker/orchestrator/freehand-slash.mjs'
import { autoSeedGoalBacklog } from '../worker/orchestrator/meta-backlog-store.mjs'
import { loadRoutingPolicy } from '../worker/orchestrator/roster-quota.mjs'
import { registerPanelHandlers } from '../worker/orchestrator/rpc-registry.mjs'
import { detectEccGuardrailViolation, validateDispatcherCommand } from '../worker/orchestrator/shell-command-guard.mjs'
import { assembleTurnContext } from '../worker/orchestrator/turn-context-builder.mjs'
import { createTurnStepDispatcher } from '../worker/orchestrator/turn-step-dispatcher.mjs'
import { auditDiffTamperAndScope } from '../worker/verification/contract.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(__dirname, '..')
const SPEC_V160_PATH = path.join(PLUGIN_ROOT, 'docs', 'specs', 'SPEC-v160-disciplined-fusion-and-ui-redesign.md')

function makeTempDir(prefix = 'conductor-v160-e2e-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const scratchDir = path.join(root, 'scratch')
  fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 })
  return { root, scratchDir }
}

function makeDispatcherFixture(root, scratchDir, policy, bashRunnerImpl) {
  const events = []
  const thread = {
    id: 'st_v160_test',
    title: 'v160 integration',
    worktreePath: root,
    messages: [],
    autopilotConfirmedAt: Date.now()
  }
  const assistantMsg = {
    id: 'msg_v160_1',
    role: 'assistant',
    status: 'thinking',
    content: '',
    delegations: [],
    recalledMemories: []
  }
  const ws = {
    dir: root,
    scratchDir,
    memoryFile: path.join(root, 'memory.md'),
    rosterFile: path.join(root, 'roster.json')
  }
  const worktreeInfo = { path: root, displayName: 'Conductor', folderName: 'Conductor', remoteRepoName: 'Conductor' }
  const dispatcher = createTurnStepDispatcher({
    threadsBaseDir: root,
    superAgent: { getSnapshot: () => ({ policy, roster: [] }) },
    fetchImpl: null,
    bashRunner: bashRunnerImpl,
    memfwVaultRoot: path.join(root, 'memfw'),
    experiencePath: path.join(root, 'exp.jsonl'),
    playbookPath: path.join(root, 'playbook.json'),
    decisionRunner: null,
    resolvePolicyForWorktree: (p) => p || {},
    recordInfraCooldown: () => {},
    getActiveInfraCooldowns: () => ({}),
    isThreadAsyncEnabled: () => false,
    isThreadAlive: () => true,
    recordThreadEvent: (_tid, ev) => events.push(ev),
    pendingDispatches: new Map(),
    addActiveExtender: () => {},
    removeActiveExtender: () => {},
    emitDelta: () => {},
    persistAndNotify: () => {},
    schedulePersist: () => {},
    getEventScheduler: () => ({}),
    spawnAsyncBackgroundJob: null
  })
  const runBatch = (bashActions) =>
    dispatcher.dispatchBashBatch({
      thread,
      userText: 'Implement v160 slice',
      assistantMsg,
      worktreeInfo,
      brainId: 'deepseek-flash',
      targetHost: 'local',
      signal: null,
      startedAt: Date.now(),
      ws,
      saSnap: { policy, roster: [] },
      roster: [],
      systemPrompt: 'sys',
      recalledMemoryBlock: '',
      recalledMemoriesCount: 0,
      recalledMemFile: '',
      domainHarnessEffective: null,
      loopMessages: [],
      step: 1,
      maxSteps: 6,
      skipConfirmThisStep: true,
      bashActions,
      turnState: { bashCalls: 0, workerCalls: 0, fleetCalls: 0, formatRetries: 0, lastRepeatFailSig: '', repeatFailCount: 0 },
      prefixTracker: { compactLoopAndTrackPrefix: () => {}, getTurnStats: () => ({}) },
      updateMeter: () => '[METER]'
    })
  return { events, assistantMsg, runBatch }
}

test('v16.0.0 barrel exports, SPEC-v160 contract & concise dispatcher prompt (<= 260 words)', () => {
  assert.equal(fs.existsSync(SPEC_V160_PATH), true, 'SPEC-v160 must exist')
  const spec = fs.readFileSync(SPEC_V160_PATH, 'utf8')
  assert.match(spec, /Matt Pocock/i)
  assert.match(spec, /Ponytail/i)
  assert.match(spec, /ECC/i)
  assert.match(spec, /Superpowers/i)

  const requiredFns = [
    'sanitizePonytailLevel',
    'isCodeLogicSlice',
    'buildRolePlaybookBlock',
    'shouldAutoGrillGoal',
    'buildGrillInterviewPrompt',
    'sanitizePolicyPonytailLevel',
    'sanitizeChunkBudgetMode',
    'applyPonytailSlashCommand'
  ]
  for (const name of requiredFns) {
    assert.equal(typeof orchestrator[name], 'function', `orchestrator barrel missing ${name}`)
    assert.equal(typeof backend.orchestrator[name], 'function', `worker barrel missing ${name}`)
  }

  const prompt = buildFreehandSystemPrompt({
    worktreeName: 'Conductor',
    worktreePath: '/repo',
    memoryFile: '/m.md',
    scratchDir: '/s'
  })
  const words = prompt.split(/\s+/).filter(Boolean).length
  assert.ok(words <= 260, `Expected <= 260 words, got ${words}`)
  assert.match(prompt, /tracer-bullet/i)
  assert.match(prompt, /TDD/i)
  assert.match(prompt, /Ponytail/i)
  assert.match(prompt, /--no-verify/)
})

test('v16.0.0 turn-step-dispatcher injects TDD/Ponytail role playbooks & respects chunkBudgetMode=enforce', async () => {
  const { root, scratchDir } = makeTempDir()
  try {
    const captured = []
    const policy = {
      ponytailLevel: 'ultra',
      tddStrictForCode: true,
      chunkBudgetMode: 'enforce',
      confirmBeforeDispatch: 'off',
      decisionHarness: { guard: 'off', contextReadiness: 'off' }
    }
    const { events, assistantMsg, runBatch } = makeDispatcherFixture(root, scratchDir, policy, async (opts) => {
      captured.push(opts)
      return { ok: true, exitCode: 0, output: 'done', elapsedMs: 12 }
    })

    // 1) Code-logic implement slice -> TDD Red->Green->Refactor + Ponytail(ultra)
    await runBatch([
      {
        label: '修复解析器边界 bug',
        command: 'sa-worker --role implement --mode build --prompt "Fix parser boundary in src/parser.mjs"',
        timeoutSec: 300
      }
    ])
    assert.equal(captured.length, 1)
    assert.match(captured[0].playbookBlock || '', /TDD\(Superpowers\): Red->Green->Refactor/)
    assert.match(captured[0].playbookBlock || '', /Ponytail\(ultra\)/)
    assert.equal(assistantMsg.delegations[0].playbookApplied, true)
    assert.equal(assistantMsg.delegations[0].ponytailLevel, 'ultra')

    // 2) Pure docs slice -> auto-skips TDD cleanly
    await runBatch([
      {
        label: '更新 README 文档',
        command: 'sa-worker --role implement --mode build --prompt "Update README.md wording and docs"',
        timeoutSec: 180
      }
    ])
    assert.equal(captured.length, 2)
    assert.match(captured[1].playbookBlock || '', /TDD: auto-skipped/)

    // 3) Monolithic edit + full test suite + merge/push under chunkBudgetMode='enforce' -> blocked cleanly!
    const beforeCount = captured.length
    const monoRes = await runBatch([
      {
        label: '一口气改完跑全量测试并合并推送',
        command:
          'sa-worker --role implement --mode build --prompt "Refactor src/a.mjs src/b.mjs, run full test suite npm test, then git merge main and git push origin main"',
        timeoutSec: 600
      }
    ])
    assert.equal(captured.length, beforeCount, 'enforce mode must not launch blocked monolithic worker')
    assert.equal(monoRes.outcome, 'continue')
    const blockedPill = assistantMsg.delegations.at(-1)
    assert.equal(blockedPill.chunkBudgetBlocked, true)
    assert.equal(blockedPill.status, 'failed')
    assert.ok(events.some((e) => e.type === 'chunk.budget_blocked'), 'expected chunk.budget_blocked event')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('v16.0.0 ECC guardrails & vertical tracer-bullet slicing check', async () => {
  const noVerifyCheck = validateDispatcherCommand('git commit --no-verify -m "skip hooks"')
  assert.equal(noVerifyCheck.ok, false)
  assert.ok(detectEccGuardrailViolation('sed -i "" "s/error/off/" eslint.config.mjs'))

  const diffAudit = await auditDiffTamperAndScope({
    gitDiffText: [
      'diff --git a/.eslintrc.json b/.eslintrc.json',
      '--- a/.eslintrc.json',
      '+++ b/.eslintrc.json',
      '@@ -1 +1 @@',
      '-  "no-eval": "error"',
      '+  "no-eval": "off"',
      'diff --git a/src/a.mjs b/src/a.mjs',
      '+++ b/src/a.mjs',
      '+const k = "' + 'sk-' + '1234567890abcdefghijklmnop"'
    ].join('\n'),
    changedFiles: ['.eslintrc.json', 'src/a.mjs'],
    allowedPaths: ['.eslintrc.json', 'src/a.mjs']
  })
  assert.equal(diffAudit.verdict, 'TAMPER_DETECTED')
  assert.ok(diffAudit.findings.some((f) => f.code === 'config_rule_weakened'))
  assert.ok(diffAudit.findings.some((f) => f.code === 'secret_added_in_diff'))

  const horiz = evaluateChunkBudget({
    role: 'implement',
    mode: 'build',
    label: '一次性建好全部数据库表 schema',
    brief: 'Create all database schema migrations and models for every feature table'
  })
  assert.ok(horiz.violations.some((v) => v.code === 'horizontal_layer_slice'))
  assert.ok(horiz.suggestedChunks.length >= 1)
})

test('v16.0.0 /grill + /ponytail slash commands & turn-context-builder discipline grounding', async () => {
  const { root, scratchDir } = makeTempDir()
  try {
    const policyPath = path.join(root, 'routing-policy.json')
    const ponyRes = resolveFreehandSlashPreflight({ text: '/ponytail ultra', policyPath })
    assert.equal(ponyRes.ok, true)
    assert.equal(ponyRes.controlAction, 'ponytail')
    assert.equal(ponyRes.ponytailLevel, 'ultra')
    assert.equal(ponyRes.persisted, true)
    assert.equal(loadRoutingPolicy(policyPath).ponytailLevel, 'ultra')

    const grillSlash = resolveFreehandSlashPreflight({ text: '/grill 设计多租户计费工作台', policyPath })
    assert.equal(grillSlash.ok, true)
    assert.equal(grillSlash.modifiers.grill, true)
    assert.equal(grillSlash.recommendedRole, 'architect')
    assert.match(grillSlash.brainPrompt, /\[FREEHAND_GRILL\]/)

    const events = []
    const thread = { id: 'st_v160_ctx', title: 'grill test', worktreePath: root, messages: [] }
    const ws = { dir: root, scratchDir, memoryFile: path.join(root, 'memory.md') }
    fs.writeFileSync(ws.memoryFile, '', 'utf8')
    const ctxRes = await assembleTurnContext({
      thread,
      userText: '/grill 设计多租户计费与权限后台',
      assistantMsg: { id: 'm1', role: 'assistant', delegations: [] },
      worktreeInfo: { path: root, displayName: 'Conductor', folderName: 'Conductor' },
      ws,
      saSnap: { policy: { ponytailLevel: 'ultra', tddStrictForCode: true, chunkBudgetMode: 'enforce' } },
      initialEffectivePolicy: { ponytailLevel: 'ultra', tddStrictForCode: true, chunkBudgetMode: 'enforce' },
      threadsBaseDir: root,
      resolvedHarnessProfilesDir: path.join(root, 'hp'),
      workspaceBriefReader: () => 'Repo brief summary',
      effectiveMemfwRecaller: null,
      effectiveSkillHubRecaller: null,
      memfwVaultRoot: path.join(root, 'memfw'),
      buildLiveJobsContextBlock: () => '',
      recordThreadEvent: (_tid, ev) => events.push(ev),
      signal: null
    })
    const grounding = ctxRes.loopMessages.find((m) => m._isGrounding)?.content || ''
    assert.match(grounding, /\[Discipline v16: ponytail=ultra \| tddStrictForCode=true \| chunkBudget=enforce\]/)
    assert.match(grounding, /\[Matt Pocock \/grill \+ Superpowers Brainstorm\]/)
    assert.ok(events.some((e) => e.type === 'meta.grill_interview' && e.payload?.mode === 'explicit'))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('v16.0.0 rpc-registry exposes live metaBacklog, craqContext & v16 policy knobs', async () => {
  const { root } = makeTempDir()
  try {
    const threadId = 'st_rpc_v160'
    const threadDir = path.join(root, threadId)
    const scratchDir = path.join(threadDir, 'scratch')
    fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 })

    // Empty scratch -> metaBacklog & craqContext return null cleanly
    const policyState = { ponytailLevel: 'full', tddStrictForCode: true, chunkBudgetMode: 'advisory', fastLaneReserve: 1 }
    const handlers = new Map()
    registerPanelHandlers({
      orca: {
        panels: {
          handle: (name, fn) => {
            handlers.set(name, fn)
            return { dispose: () => {} }
          }
        }
      },
      options: {},
      state: {},
      threadsBaseDir: root,
      trackDisposable: () => {},
      openSuperWorkbench: async () => ({}),
      refreshOrcaContext: async () => {},
      superAgent: {
        getSnapshot: () => ({ policy: { ...policyState }, roster: [] }),
        refreshEnvironment: async () => {},
        updateRoutingPolicy: async (patch) => Object.assign(policyState, patch)
      },
      supervisorChat: {
        getSnapshot: () => ({
          activeThread: { id: threadId },
          activeMemory: { path: path.join(threadDir, 'memory.md'), bytes: 0 },
          policy: { ...policyState }
        })
      },
      autoScheduler: { getSnapshot: () => ({}) },
      modelRadar: null,
      syncSuperStatus: () => {},
      updateStatusBar: async () => {},
      resolveFocusedProjectId: () => null,
      safePanelPost: () => {},
      skillHubDir: root,
      skillHubAddPackFn: async () => ({}),
      skillHubOpt: () => ({}),
      harnessProfileOpt: () => ({})
    })

    const snapEmpty = await handlers.get('supervisor.snapshot')({ threadId })
    assert.equal(snapEmpty.metaBacklog, null)
    assert.equal(snapEmpty.craqContext, null)
    assert.equal(snapEmpty.policy.ponytailLevel, 'full')
    assert.equal(snapEmpty.policy.tddStrictForCode, true)
    assert.equal(snapEmpty.policy.chunkBudgetMode, 'advisory')

    // Populate real 3FS files on disk
    autoSeedGoalBacklog({
      userText: '持续迭代实现 v16:\n1. 实现 playbook\n2. 补齐单测并验证',
      scratchDir,
      mainHead: 'abc1234'
    })
    const craq = createEmptyCraqStore({ mainHead: 'abc1234' })
    proposeDirtyFact(craq, { chunkId: 'chunk-1', kind: 'commit', module: 'orchestrator', files: ['a.mjs'], summary: 'Wired v16 playbooks', proposedBy: 'codex' })
    saveCraqContextStore(craq, scratchDir)

    const saved = await handlers.get('supervisor.saveRoleBindings')({
      threadId,
      ponytailLevel: 'ultra',
      tddStrictForCode: false,
      chunkBudgetMode: 'enforce',
      fastLaneReserve: 2
    })
    assert.equal(saved.ok, true)
    assert.equal(policyState.ponytailLevel, 'ultra')
    assert.equal(policyState.tddStrictForCode, false)
    assert.equal(policyState.chunkBudgetMode, 'enforce')
    assert.equal(policyState.fastLaneReserve, 2)
    assert.equal(saved.snapshot.metaBacklog.chunks.length, 2)
    assert.equal(saved.snapshot.craqContext.facts.length, 1)
    assert.equal(saved.snapshot.craqContext.facts[0].state, 'dirty')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
