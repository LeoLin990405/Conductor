import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  probeDecisionEndpoint,
  runDecisionModel,
  scoreWithLocalBandit
} from '../worker/decision-model.mjs'
import {
  resolveMemfwBin,
  supersedeMemfwMemory
} from '../worker/memfw-bridge.mjs'
import {
  computeShadowTelemetry,
  exportDecisionTrainingDataset,
  extractTaskFeatures,
  loadRoutingExperience,
  loadRoutingPlaybook,
  recordRoutingExperience,
  saveRoutingPlaybook
} from '../worker/routing-learner.mjs'
import {
  createSupervisorChatManager,
  matchUserExplicitAgent,
  resolveUnifiedWorkerDispatch
} from '../worker/supervisor-chat.mjs'

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sa-v540-test-'))
}

test('v5.4.0 extractTaskFeatures extracts zero-secret structured features cleanly', () => {
  const f1 = extractTaskFeatures({
    prompt: '全面重构 DemoApp 后端 API 路由与数据库迁移脚本 .py',
    role: 'implement',
    repo: 'DemoApp'
  })
  assert.equal(f1.taskKind, 'refactor')
  assert.equal(f1.scopeSize, 'large')
  assert.equal(f1.riskLevel, 'high')
  assert.equal(f1.needsCrossFile, true)
  assert.ok(f1.languages.includes('py'))
  assert.equal(Object.prototype.hasOwnProperty.call(f1, 'prompt'), false)

  const f2 = extractTaskFeatures({
    prompt: '微调按钮 css 样式',
    role: 'implement',
    repo: 'Conductor-dev'
  })
  assert.equal(f2.taskKind, 'ui')
  assert.equal(f2.scopeSize, 'small')
  assert.ok(f2.languages.includes('css'))
})

test('v5.4.0 local-bandit & Nemotron Decision adapter fuse probabilities, enforce quota/allowlist & fail open', async () => {
  const roster = [
    { id: 'claude', label: 'Claude', vendor: 'anthropic', available: true, depleted: false, remainingPct: 88, roles: ['implement', 'architect', 'review'] },
    { id: 'codex', label: 'Codex', vendor: 'openai', available: true, depleted: false, remainingPct: 72, roles: ['implement', 'debug'] },
    { id: 'grok', label: 'Grok', vendor: 'xai', available: true, depleted: true, remainingPct: 0, roles: ['research'] }
  ]

  // 1. Local Bandit respects depleted quota + memfw hint boost + outputs calibrated confidence
  const bandit = scoreWithLocalBandit({
    role: 'implement',
    repo: 'DemoApp',
    features: { taskKind: 'refactor', scopeSize: 'large', riskLevel: 'high', languages: ['py'] },
    roster,
    entries: [
      { role: 'implement', repo: 'DemoApp', agentId: 'claude', verifierStatus: 'verified_pass', ok: true, ts: Date.now(), features: { taskKind: 'refactor' } }
    ],
    memfwHints: [{ id: 'm1', title: '[FuguNano 编排规则] DemoApp/implement: claude' }],
    confidenceThreshold: 0.72
  })
  assert.equal(bandit.engine, 'local-bandit')
  assert.equal(bandit.chosen.agentId, 'claude')
  assert.equal(bandit.chosen.memfwBacked, true)
  assert.equal(bandit.probabilities.some((p) => p.agentId === 'grok'), false, 'depleted agent must never be scored')
  assert.ok(bandit.confidence > 0.4 && bandit.confidence <= 0.99)
  assert.equal(bandit.shouldAskConfirm, true, 'high risk task triggers shouldAskConfirm')

  // 2. Local HTTP Nemotron 3.5 Decision fuses external probabilities + filters hallucinated IDs
  const localHttp = await runDecisionModel({
    backend: 'local-http',
    endpoint: 'http://127.0.0.1:8094/v1/decide',
    model: 'nvidia/nemotron-3.5-decision-8b',
    role: 'implement',
    repo: 'DemoApp',
    features: { taskKind: 'debug', scopeSize: 'small', riskLevel: 'low' },
    roster,
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        probabilities: { codex: 0.86, claude: 0.14, hallucinated: 0.99 },
        effort: 'high',
        context: 'standard',
        reason: 'codex debug strong'
      })
    })
  })
  assert.match(localHttp.engine, /^nemotron-local:/)
  assert.equal(localHttp.chosen.agentId, 'codex')
  assert.equal(localHttp.probabilities.some((p) => p.agentId === 'hallucinated'), false)
  assert.equal(localHttp.fallbackReason, null)

  // 3. Nemotron API without env API key fails open cleanly to local-bandit
  const missingKey = await runDecisionModel({
    backend: 'nemotron-api',
    role: 'implement',
    repo: 'DemoApp',
    features: { taskKind: 'backend', scopeSize: 'medium', riskLevel: 'medium' },
    roster,
    env: {},
    fetchImpl: async () => {
      throw new Error('should not be called when API key missing')
    }
  })
  assert.equal(missingKey.engine, 'local-bandit')
  assert.equal(missingKey.fallbackReason, 'missing_api_key_env')

  // 4. Local HTTP timeout/network failure fails open cleanly to local-bandit
  const netFail = await runDecisionModel({
    backend: 'local-http',
    role: 'implement',
    roster,
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED')
    }
  })
  assert.equal(netFail.engine, 'local-bandit')
  assert.equal(netFail.fallbackReason, 'network_error')
})

test('v5.4.0 shadow telemetry stays honest and exportDecisionTrainingDataset excludes pending & unverified_ok', () => {
  const tmp = makeTmpDir()
  const ledgerPath = path.join(tmp, 'exp.jsonl')
  const datasetPath = path.join(tmp, 'dataset.jsonl')

  recordRoutingExperience(
    {
      repo: 'DemoApp',
      role: 'implement',
      agentId: 'claude',
      ok: true,
      testsPassed: true,
      features: { taskKind: 'refactor', scopeSize: 'large', riskLevel: 'high', languages: ['js'] },
      shadowPick: { agentId: 'claude', source: 'local-bandit', confidence: 0.85 }
    },
    { ledgerPath }
  )
  recordRoutingExperience(
    {
      repo: 'DemoApp',
      role: 'implement',
      agentId: 'grok',
      ok: false,
      features: { taskKind: 'backend', scopeSize: 'medium', riskLevel: 'medium' },
      shadowPick: { agentId: 'codex', source: 'local-bandit', confidence: 0.78 }
    },
    { ledgerPath }
  )
  recordRoutingExperience(
    { repo: 'DemoApp', role: 'implement', agentId: 'codex', ok: true, pending: true },
    { ledgerPath }
  )
  recordRoutingExperience(
    { repo: 'DemoApp', role: 'research', agentId: 'grok', ok: true },
    { ledgerPath }
  )

  const entries = loadRoutingExperience({ ledgerPath })
  const shadow = computeShadowTelemetry(entries)
  assert.equal(shadow.totalWithShadow, 2)
  assert.equal(shadow.verifiedWithShadow, 2)
  assert.equal(shadow.agreeCount, 1)
  assert.equal(shadow.disagreeCount, 1)
  assert.equal(shadow.agreePassPct, 100)
  assert.equal(shadow.disagreeExecutedFailPct, 100)

  const exp = exportDecisionTrainingDataset({ ledgerPath, outPath: datasetPath })
  assert.equal(exp.ok, true)
  assert.equal(exp.totalPackets, 4)
  assert.equal(exp.exportedVerified, 2, 'only verified_pass + fail exported')
  assert.equal(exp.skippedPending, 1)
  assert.equal(exp.skippedUnverified, 1)
  const st = fs.statSync(datasetPath)
  assert.equal(st.mode & 0o777, 0o600)
  const lines = fs.readFileSync(datasetPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(lines.length, 2)
  assert.equal(lines[0].reward, 1.0)
  assert.equal(lines[1].reward, 0.0)

  fs.rmSync(tmp, { recursive: true, force: true })
})

test('v5.4.0 supervisor smart confidence gate + promoteRule syncs Trusted rule idempotently to memfw', async () => {
  const tmp = makeTmpDir()
  const experiencePath = path.join(tmp, 'exp.jsonl')
  const playbookPath = path.join(tmp, 'pb.json')
  const datasetPath = path.join(tmp, 'dataset.jsonl')
  const memfwWrites = []

  saveRoutingPlaybook(
    {
      engine: 'ollama:qwen3.5:9b',
      sampleCount: 3,
      insights: ['claude 重构通过率高'],
      rules: [
        {
          id: 'rule_cand_1',
          scope: 'project',
          repo: 'DemoApp',
          role: 'implement',
          agentId: 'claude',
          model: 'claude-opus-5-5',
          effort: 'xhigh',
          context: 'large',
          status: 'candidate',
          supersededBy: null,
          source: 'qwen-distill',
          reason: '2/2 跨厂过审',
          verifiedHits: 2
        }
      ]
    },
    { playbookPath }
  )

  let step = 0
  const mockSuperAgent = {
    refreshEnvironment: async () => {},
    getSnapshot: () => ({
      roster: [
        { id: 'claude', label: 'Claude', orcaAgent: 'claude', vendor: 'anthropic', available: true, depleted: false, remainingPct: 90, roles: ['implement', 'review'] },
        { id: 'codex', label: 'Codex', orcaAgent: 'codex', vendor: 'openai', available: true, depleted: false, remainingPct: 80, roles: ['implement', 'debug'] }
      ],
      worktrees: [{ id: 'wt-1', path: tmp, displayName: 'DemoApp · main', folderName: 'DemoApp', remoteRepoName: 'DemoApp', isMain: true }],
      projects: [],
      agentModels: {},
      policy: {
        confirmBeforeDispatch: 'smart',
        learningMode: 'prefill',
        decisionBackend: 'local-bandit',
        decisionConfidenceThreshold: 0.72,
        roleBindings: {},
        roleProfiles: {}
      },
      circuitBreaker: { tripped: false }
    })
  }

  const mgr = createSupervisorChatManager({
    storePath: path.join(tmp, 'threads.json'),
    threadsBaseDir: path.join(tmp, 'threads'),
    experiencePath,
    playbookPath,
    datasetPath,
    superAgent: mockSuperAgent,
    diffStatReader: async () => '',
    memfwBridge: {
      add: async (payload) => {
        memfwWrites.push(payload)
        return { ok: true, id: `mem_${memfwWrites.length}`, title: payload.title }
      }
    },
    decisionRunner: async () => ({
      engine: 'nemotron-local:nvidia/nemotron-3.5-decision-8b',
      chosen: { agentId: 'claude', vendor: 'anthropic', model: 'claude-opus-5-5', effort: 'high', context: 'large', memfwBacked: true },
      probabilities: [{ agentId: 'claude', probability: 0.58 }],
      confidence: 0.58,
      lowConfidence: true,
      shouldAskConfirm: true,
      latencyMs: 18,
      fallbackReason: null
    }),
    fetchImpl: async () => {
      step += 1
      if (step === 1) {
        return {
          ok: true,
          json: async () => ({
            choices: [{
              message: {
                content: JSON.stringify({
                  action: 'bash',
                  command: 'sa-worker --agent auto --role research --mode plan "调研数据库迁移方案"',
                  label: '调研数据库迁移方案'
                })
              }
            }]
          })
        }
      }
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify({ action: 'reply', content: 'done' }) } }]
        })
      }
    },
    bashRunner: async () => ({
      ok: true,
      exitCode: 0,
      output: '[sa-worker] agent=claude (Claude, vendor=anthropic)\nℹ pass 3\nℹ fail 0',
      elapsedMs: 90
    })
  })

  // 1. Smart mode pauses even a read-only research call when decision confidence is low (0.58 < 0.72)
  const sent = await mgr.sendMessage({ text: '调研数据库迁移方案' })
  for (let i = 0; i < 80; i += 1) {
    if (mgr.getSnapshot(sent.threadId).activeThread.messages[1]?.status === 'awaiting_dispatch') break
    await new Promise((r) => setTimeout(r, 15))
  }
  const approval = mgr.getSnapshot(sent.threadId).activeThread.messages[1].dispatchApproval
  assert.equal(approval.confirmMode, 'smart')
  assert.equal(approval.items[0].decision.lowConfidence, true)
  assert.equal(approval.items[0].decision.confidence, 0.58)
  assert.equal(approval.items[0].decision.memfwBacked, true)
  assert.ok(approval.items[0].features)

  await mgr.confirmDispatch({ threadId: sent.threadId, items: [] })
  for (let i = 0; i < 80; i += 1) {
    const s = mgr.getSnapshot(sent.threadId)
    if (!s.runningThreadIds.includes(sent.threadId) && s.activeThread.messages[1]?.status === 'done') break
    await new Promise((r) => setTimeout(r, 15))
  }

  // 2. promoteRule writes to memfw once and marks memfwId idempotently
  const prom1 = await mgr.promoteRule('rule_cand_1', { syncToMemfw: true })
  assert.equal(prom1.ok, true)
  assert.equal(prom1.memfwSync.ok, true)
  assert.equal(memfwWrites.length, 1)
  assert.match(memfwWrites[0].title, /\[FuguNano 编排规则\] DemoApp\/implement: claude/)
  const pbAfter = loadRoutingPlaybook({ playbookPath })
  assert.equal(pbAfter.rules[0].memfwId, 'mem_1')

  // Repeat promote must not duplicate memfw entry
  const prom2 = await mgr.promoteRule('rule_cand_1', { syncToMemfw: true })
  assert.equal(prom2.ok, true)
  assert.equal(memfwWrites.length, 1, 'idempotent: must not write duplicate memfw memory')

  // 3. exportDataset writes verified packet from completed turn
  const exp = mgr.exportDataset()
  assert.equal(exp.ok, true)
  assert.equal(exp.exportedVerified, 1)

  mgr.stop()
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('v5.5.0 resolveMemfwBin auto-selects highest venv (0.8.3 > 0.8.2) & supersedeMemfwMemory builds CLI args cleanly', async () => {
  const fakeHome = makeTmpDir()
  const v082 = path.join(fakeHome, '.local', 'share', 'memfw', 'venv-082', 'bin', 'memfw')
  const v083 = path.join(fakeHome, '.local', 'share', 'memfw', 'venv-083', 'bin', 'memfw')
  fs.mkdirSync(path.dirname(v082), { recursive: true })
  fs.mkdirSync(path.dirname(v083), { recursive: true })
  fs.writeFileSync(v082, '#!/bin/sh\n', 'utf8')
  fs.writeFileSync(v083, '#!/bin/sh\n', 'utf8')

  const picked = resolveMemfwBin({ homeDir: fakeHome, envBin: '' })
  assert.equal(picked, v083, 'must automatically prefer venv-083 over venv-082')

  let capturedArgs = null
  const supRes = await supersedeMemfwMemory({
    memoryId: 'f000000000001',
    title: '[FuguNano 编排规则] DemoApp/implement: codex',
    body: '新规则替代旧规则',
    vaultRoot: fakeHome,
    dryRun: false,
    execRunner: async (_bin, args) => {
      capturedArgs = args
      return { stdout: 'Superseded f000000000001 -> created f000000000002\n' }
    }
  })
  assert.equal(supRes.ok, true)
  assert.equal(supRes.id, 'f000000000002')
  assert.equal(supRes.supersededMemoryId, 'f000000000001')
  assert.equal(capturedArgs[0], 'supersede')
  assert.equal(capturedArgs[1], 'f000000000001')
  assert.ok(capturedArgs.includes('--apply'))

  fs.rmSync(fakeHome, { recursive: true, force: true })
})

test('v5.5.0 structured memfw rule matching avoids false positives, probeDecisionEndpoint works & promoteRule supersedes in memfw', async () => {
  const tmp = makeTmpDir()
  const roster = [
    { id: 'claude', label: 'Claude', vendor: 'anthropic', available: true, depleted: false, remainingPct: 80, roles: ['implement'] },
    { id: 'codex', label: 'Codex', vendor: 'openai', available: true, depleted: false, remainingPct: 80, roles: ['implement'] }
  ]

  // 1. Random doc casually mentioning "claude" must NOT trigger memfwBacked
  const noFalsePos = scoreWithLocalBandit({
    role: 'implement',
    repo: 'DemoApp',
    features: { taskKind: 'backend', scopeSize: 'medium', riskLevel: 'medium' },
    roster,
    memfwHints: [{ id: 'm_doc', title: 'Architecture discussion comparing claude and codex pricing' }]
  })
  assert.equal(noFalsePos.chosen.memfwBacked, false, 'non-routing doc must not falsely set memfwBacked')

  // Explicit `[FuguNano 编排规则]` for matching repo/role MUST boost & mark memfwBacked
  const structuredHit = scoreWithLocalBandit({
    role: 'implement',
    repo: 'DemoApp',
    features: { taskKind: 'backend', scopeSize: 'medium', riskLevel: 'medium' },
    roster,
    memfwHints: [{ id: 'm_rule', title: '[FuguNano 编排规则] DemoApp/implement: codex/gpt-6.3-astra' }]
  })
  assert.equal(structuredHit.chosen.agentId, 'codex')
  assert.equal(structuredHit.chosen.memfwBacked, true)

  // 2. probeDecisionEndpoint tests both healthy local-http and missing-key fallback
  const probeOk = await probeDecisionEndpoint({
    backend: 'local-http',
    endpoint: 'http://127.0.0.1:8094/v1/decide',
    roster,
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ probabilities: { claude: 0.77, codex: 0.23 } })
    })
  })
  assert.equal(probeOk.ok, true)
  assert.match(probeOk.activeEngine, /^nemotron-local:/)

  const probeFallback = await probeDecisionEndpoint({
    backend: 'nemotron-api',
    roster,
    env: {},
    fetchImpl: async () => {
      throw new Error('should not call')
    }
  })
  assert.equal(probeFallback.ok, false)
  assert.equal(probeFallback.activeEngine, 'local-bandit')
  assert.equal(probeFallback.fallbackReason, 'missing_api_key_env')

  // 3. promoteRule uses `bridge.supersede` when replacing an already memfw-synced Trusted rule,
  //    AND custom storePath auto-isolates playbook/experience paths cleanly
  const storePath = path.join(tmp, 'threads.json')
  const autoPlaybookPath = path.join(tmp, 'routing-playbook.json')
  saveRoutingPlaybook(
    {
      engine: 'human',
      sampleCount: 4,
      insights: [],
      rules: [
        {
          id: 'rule_old_synced',
          scope: 'project',
          repo: 'DemoApp',
          role: 'implement',
          agentId: 'codex',
          model: 'gpt-6.3-astra',
          effort: 'high',
          context: 'standard',
          status: 'trusted',
          memfwId: 'f000000000010',
          supersededBy: null,
          source: 'human',
          reason: '旧规则',
          verifiedHits: 3
        },
        {
          id: 'rule_new_cand',
          scope: 'project',
          repo: 'DemoApp',
          role: 'implement',
          agentId: 'claude',
          model: 'claude-opus-5-5',
          effort: 'xhigh',
          context: 'large',
          status: 'candidate',
          supersededBy: null,
          source: 'qwen-distill',
          reason: '新规则更稳',
          verifiedHits: 3
        }
      ]
    },
    { playbookPath: autoPlaybookPath }
  )

  const supersedeCalls = []
  const addCalls = []
  const mgr = createSupervisorChatManager({
    storePath,
    threadsBaseDir: path.join(tmp, 'threads'),
    superAgent: { getSnapshot: () => ({ roster, policy: {} }) },
    memfwBridge: {
      supersede: async (payload) => {
        supersedeCalls.push(payload)
        return { ok: true, id: 'f000000000099', supersededMemoryId: payload.memoryId, title: payload.title }
      },
      add: async (payload) => {
        addCalls.push(payload)
        return { ok: true, id: 'f000000000088', title: payload.title }
      }
    }
  })

  const prom = await mgr.promoteRule('rule_new_cand', { syncToMemfw: true })
  assert.equal(prom.ok, true)
  assert.equal(prom.memfwSync.ok, true)
  assert.equal(prom.memfwSync.mode, 'supersede')
  assert.equal(prom.memfwSync.supersededMemoryId, 'f000000000010')
  assert.equal(supersedeCalls.length, 1)
  assert.equal(addCalls.length, 0, 'must supersede old memfw memory instead of creating duplicate')
  const pbAfter = loadRoutingPlaybook({ playbookPath: autoPlaybookPath })
  assert.equal(pbAfter.rules.find((r) => r.id === 'rule_new_cand').memfwId, 'f000000000099')

  mgr.stop()
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('v5.6.0 unified routing prevents Brain unprompted hijack, eliminates smart-mode split-brain, and locks paired cross-vendor reviewer', async () => {
  const roster = [
    { id: 'codex', label: 'Codex', orcaAgent: 'codex', vendor: 'openai', available: true, depleted: false, remainingPct: 95, roles: ['implement', 'debug', 'review'] },
    { id: 'claude', label: 'Claude', orcaAgent: 'claude', vendor: 'anthropic', available: true, depleted: false, remainingPct: 80, roles: ['implement', 'architect', 'review'] },
    { id: 'grok', label: 'Grok', orcaAgent: 'grok', vendor: 'xai', available: true, depleted: false, remainingPct: 99, roles: ['research', 'review'] }
  ]

  // 1. Brain unprompted `--agent grok` is ignored when user didn't mention Grok; Trusted rule wins
  assert.equal(matchUserExplicitAgent('帮我重构路由模块', 'grok', roster), null)
  assert.equal(matchUserExplicitAgent('请用 Grok 帮我调研', 'grok', roster)?.id, 'grok')

  const trustedWins = resolveUnifiedWorkerDispatch({
    spec: { agent: 'grok', role: 'implement', mode: 'build' },
    userText: '帮我重构路由模块',
    roster,
    livePolicy: {},
    learnedRec: { status: 'trusted', agentId: 'claude', model: 'claude-opus-5-5', effort: 'xhigh', context: 'large' },
    learningMode: 'prefill'
  })
  assert.equal(trustedWins.agent.id, 'claude')
  assert.equal(trustedWins.authority, 'fugu-trusted')

  // When user explicitly names Grok, user-explicit priority #1 wins
  const userWins = resolveUnifiedWorkerDispatch({
    spec: { agent: 'grok', role: 'research', mode: 'plan' },
    userText: '请用 Grok 调研这个仓库',
    roster,
    livePolicy: {},
    learnedRec: { status: 'trusted', agentId: 'claude' },
    learningMode: 'prefill'
  })
  assert.equal(userWins.agent.id, 'grok')
  assert.equal(userWins.authority, 'user-explicit')

  // 2. End-to-end supervisor turn:
  //    - confirmMode='smart' + high confidence (0.91) auto-passes AND rewrites `--agent auto` -> `--agent codex`
  //    - locks cross-vendor reviewer `claude` (anthropic != openai)
  //    - step 2 review (`--agent auto --role review`, even without `--exclude-vendor`) auto-rewrites to `--agent claude`!
  const tmp = makeTmpDir()
  const executed = []
  let brainStep = 0
  const mgr = createSupervisorChatManager({
    storePath: path.join(tmp, 'threads.json'),
    threadsBaseDir: path.join(tmp, 'threads'),
    superAgent: {
      refreshEnvironment: async () => {},
      getSnapshot: () => ({
        roster,
        worktrees: [{ id: 'wt-1', path: tmp, displayName: 'DemoApp · main', folderName: 'DemoApp', remoteRepoName: 'DemoApp', isMain: true }],
        projects: [],
        agentModels: {},
        policy: {
          confirmBeforeDispatch: 'smart',
          learningMode: 'prefill',
          decisionBackend: 'local-bandit',
          decisionConfidenceThreshold: 0.72,
          roleBindings: {},
          roleProfiles: {},
          rolePreferences: { implement: ['codex', 'claude'], review: ['claude', 'codex'] }
        },
        circuitBreaker: { tripped: false }
      })
    },
    diffStatReader: async () => '',
    decisionRunner: async ({ role, excludeVendors }) => {
      if (role === 'implement') {
        return {
          engine: 'nemotron-local:nvidia/nemotron-3.5-decision-8b',
          chosen: { agentId: 'codex', vendor: 'openai', model: 'gpt-6.3-astra', effort: 'high', context: 'standard' },
          probabilities: [{ agentId: 'codex', probability: 0.91 }],
          confidence: 0.91,
          lowConfidence: false,
          shouldAskConfirm: false,
          latencyMs: 16,
          fallbackReason: null
        }
      }
      // Verify implementer's vendor (`openai`) was auto-injected into review excludeVendors
      assert.ok(excludeVendors.includes('openai'), 'review step must automatically exclude implementer vendor')
      return {
        engine: 'nemotron-local:nvidia/nemotron-3.5-decision-8b',
        chosen: { agentId: 'grok', vendor: 'xai', model: '', effort: 'medium', context: 'auto' },
        probabilities: [{ agentId: 'grok', probability: 0.88 }],
        confidence: 0.88,
        lowConfidence: false,
        shouldAskConfirm: false,
        latencyMs: 15,
        fallbackReason: null
      }
    },
    fetchImpl: async () => {
      brainStep += 1
      if (brainStep === 1) {
        return {
          ok: true,
          json: async () => ({
            choices: [{
              message: {
                content: JSON.stringify({
                  action: 'bash',
                  command: 'sa-worker --agent grok --role implement --mode build "小修单测"',
                  label: '小修单测'
                })
              }
            }]
          })
        }
      }
      if (brainStep === 2) {
        return {
          ok: true,
          json: async () => ({
            choices: [{
              message: {
                content: JSON.stringify({
                  action: 'bash',
                  command: 'sa-worker --agent auto --role review --mode plan "跨厂审阅"',
                  label: '跨厂审阅'
                })
              }
            }]
          })
        }
      }
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify({ action: 'reply', content: '统一路由完成并过审' }) } }]
        })
      }
    },
    bashRunner: async ({ command }) => {
      executed.push(command)
      if (command.includes('--role review')) {
        return { ok: true, exitCode: 0, output: '[sa-worker] agent=claude (Claude, vendor=anthropic)\nVERDICT: APPROVE', elapsedMs: 50 }
      }
      return { ok: true, exitCode: 0, output: '[sa-worker] agent=codex (Codex, vendor=openai)\nℹ pass 4\nℹ fail 0', elapsedMs: 60 }
    }
  })

  const sent = await mgr.sendMessage({ text: '小修一个单测并审阅' })
  for (let i = 0; i < 100; i += 1) {
    const s = mgr.getSnapshot(sent.threadId)
    if (!s.runningThreadIds.includes(sent.threadId) && s.activeThread.messages[1]?.status === 'done') break
    await new Promise((r) => setTimeout(r, 15))
  }
  assert.equal(executed.length, 2, 'high-confidence smart mode should auto-pass both steps without pausing')
  assert.match(executed[0], /--agent codex/, 'Decision Model codex must override unprompted Brain --agent grok and materialize into command')
  assert.match(executed[0], /--model gpt-6\.3-astra/)
  assert.match(executed[1], /--agent claude/, 'Review step must honor locked cross-vendor paired reviewer (claude != openai)')

  mgr.stop()
  fs.rmSync(tmp, { recursive: true, force: true })
})
