import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'

import {
  decideMemoryRecallPlan,
  dryRunHarnessResolution,
  loadHarnessProfile,
  loadRepoDeclarativeHarness,
  recordCompactionEvent,
  resolveDomainEffectivePolicy,
  rollbackHarnessProfile,
  saveHarnessProfile
} from '../worker/knowledge/index.mjs'
import {
  buildHiddenWorkerHandoff,
  evaluateBatchDispatchActions,
  formatHiddenHandoffBlock,
  recordHiddenWorkerHandoff
} from '../worker/orchestrator/chat-routing-helpers.mjs'
import { compactFreehandLoopMessages } from '../worker/orchestrator/freehand-runtime.mjs'

const MOCK_ROSTER = [
  { id: 'glm-53', label: 'GLM-5.3', vendor: 'zhipu', available: true, depleted: false, remainingPct: 95, defaultModel: 'glm-5.3' },
  { id: 'step-5', label: 'Step-5', vendor: 'stepfun', available: true, depleted: false, remainingPct: 90, defaultModel: 'step-5' },
  { id: 'codex', label: 'Codex', vendor: 'openai', available: true, depleted: false, remainingPct: 85, defaultModel: 'gpt-5.4' },
  { id: 'claude', label: 'Claude', vendor: 'anthropic', available: true, depleted: false, remainingPct: 80, defaultModel: 'opus' }
]

describe('Conductor v10.5 — Sigma Delayed Memory Gate, MoL Hidden Handoff & HCP Repo Harness', () => {
  it('delayed memory gate skips fresh uncompacted turns, wakes fast on cue, and escalates deep after compaction', () => {
    const thread = { id: 'th_mem_1', messages: [{ role: 'user', content: '给按钮加个圆角' }] }

    // Turn 1 fresh short task under delayed mode -> zero memfw recall overhead
    const pFresh = decideMemoryRecallPlan({
      thread,
      userText: '给按钮加个圆角',
      memoryGate: { mode: 'delayed', compactTriggerChars: 12000 }
    })
    assert.equal(pFresh.shouldRecall, false)
    assert.equal(pFresh.level, 'skip')
    assert.equal(pFresh.reason, 'fresh_uncompacted_native_kv')

    // Explicit history cue -> light fast recall
    const pCue = decideMemoryRecallPlan({
      thread,
      userText: '按上次我们定的规范改这个按钮',
      memoryGate: { mode: 'delayed' }
    })
    assert.equal(pCue.shouldRecall, true)
    assert.equal(pCue.level, 'fast')
    assert.equal(pCue.tier, 'fast')
    assert.equal(pCue.reason, 'explicit_history_cue')

    // Real loop compaction triggers recordCompactionEvent -> escalates to deep balanced + SAG
    const loopMsgs = Array.from({ length: 6 }, (_, i) => ({
      role: 'user',
      content: `[BASH exit=0]\n${'output-line '.repeat(30)} #${i}`
    }))
    const cRes = compactFreehandLoopMessages(loopMsgs, { keepRecentResults: 4 })
    assert.equal(cRes.compacted, true)
    assert.equal(cRes.compactedCount, 2)
    recordCompactionEvent(thread, { droppedMessages: cRes.compactedCount, compactedChars: cRes.compactedChars })

    const pPostCompact = decideMemoryRecallPlan({
      thread,
      userText: '继续下一步',
      memoryGate: { mode: 'delayed' }
    })
    assert.equal(pPostCompact.shouldRecall, true)
    assert.equal(pPostCompact.level, 'deep')
    assert.equal(pPostCompact.tier, 'balanced')
    assert.equal(pPostCompact.enableSag, true)
    assert.equal(pPostCompact.reason, 'post_compaction_deep')

    // Second compaction escalates tier to accurate
    recordCompactionEvent(thread, { droppedMessages: 3 })
    const pSecondCompact = decideMemoryRecallPlan({
      thread,
      userText: '继续下一步',
      memoryGate: { mode: 'delayed' }
    })
    assert.equal(pSecondCompact.tier, 'accurate')

    // Cross-session resume wakes deep immediately even with 0 compactions
    const pResume = decideMemoryRecallPlan({
      thread: { id: 'th_mem_2', messages: [] },
      userText: '接着昨天做',
      isResumedSession: true,
      memoryGate: { mode: 'delayed' }
    })
    assert.equal(pResume.shouldRecall, true)
    assert.equal(pResume.level, 'deep')
    assert.equal(pResume.enableSag, true)
  })

  it('hidden cross-worker handoff redacts secrets, preserves same-worker prefix cache, and injects on phase/model switch', async () => {
    const thread = { id: 'th_handoff_1' }
    const h1 = buildHiddenWorkerHandoff({
      role: 'implement',
      agentId: 'codex',
      model: 'gpt-5.4',
      effort: 'high',
      goal: 'Fix BM25S mmap integrity using token sk-proj-1234567890abcdef12345678',
      changedFiles: [{ status: 'M', path: 'packages/adapters/memfw-adapter-bm25s/src/memfw_adapter_bm25s/store.py' }],
      verificationReceipt: { verdict: 'PASS', receiptSha256: '8ecc0cbcab3108c99eaf30f17cca5a07' },
      openRisks: ['Verify Bearer eyJhbGciOiJIUzI1NiJ9.abcdef1234567890 does not leak'],
      summary: 'Added sha256 manifest verification before mmap.'
    })
    assert.ok(!h1.goal.includes('sk-proj-1234567890abcdef12345678'), 'must redact API key')
    assert.ok(h1.goal.includes('[REDACTED]'))
    assert.ok(!h1.openRisks[0].includes('eyJhbGciOiJIUzI1NiJ9'), 'must redact bearer token')
    assert.equal(h1.verifiedStatus, 'sa-verify:PASS')
    assert.equal(h1.receiptSha, '8ecc0cbcab3108c9')

    recordHiddenWorkerHandoff(thread, h1)

    // Same worker + same phase -> skip injection to preserve KV/Prompt Cache
    const sameWorker = formatHiddenHandoffBlock(thread, { nextRole: 'implement', nextAgentId: 'codex' })
    assert.equal(sameWorker.injected, false)
    assert.equal(sameWorker.reason, 'same_worker_preserve_prefix_cache')

    // Phase + model switch (`implement/codex` -> `review/claude`) -> injects compact hidden handoff
    const crossReview = formatHiddenHandoffBlock(thread, { nextRole: 'review', nextAgentId: 'claude' })
    assert.equal(crossReview.injected, true)
    assert.equal(crossReview.reason, 'phase_and_model_transition')
    assert.ok(crossReview.block.includes('sa-verify:PASS #8ecc0cbcab3108c9'))
    assert.ok(crossReview.block.includes('store.py'))

    // Model failover within same phase (`codex` -> `step-5`) -> injects handoff
    const failover = formatHiddenHandoffBlock(thread, { nextRole: 'implement', nextAgentId: 'step-5' })
    assert.equal(failover.injected, true)
    assert.equal(failover.reason, 'model_failover_switch')

    // End-to-end wiring inside evaluateBatchDispatchActions attaches `act._hiddenHandoff`
    const act = { command: 'sa-worker --agent auto --role review --mode plan --prompt "复核改动"', label: '复核' }
    const res = await evaluateBatchDispatchActions({
      bashActions: [act],
      parsedSpecs: [{ agent: 'auto', role: 'review', mode: 'plan', effort: '', model: '', context: '', briefPreview: '复核' }],
      userText: '跨厂商复核',
      repoKey: 'memfw',
      roster: MOCK_ROSTER,
      livePolicy: {},
      thread,
      assistantMsg: { _lastImplementVendor: 'openai' },
      decisionRunner: async () => ({
        engine: 'local-bandit',
        chosen: { agentId: 'claude', vendor: 'anthropic', effort: 'high' },
        confidence: 0.9,
        lowConfidence: false
      }),
      extractTaskFeaturesFn: () => ({ taskKind: 'backend', scopeSize: 'medium', riskLevel: 'medium' }),
      recommendForRoleFn: () => null,
      resolveEffectiveModelLabelFn: (a, p) => ({ model: p?.model || a?.defaultModel || '' }),
      getActiveInfraCooldownsFn: () => ({})
    })
    assert.equal(res[0].hiddenHandoff.injected, true)
    assert.equal(act._hiddenHandoff.reason, 'phase_and_model_transition')
  })

  it('loads repo-declarative .conductor/harness.json with strict secret rejection, 3-tier precedence & dry-run provenance', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v105-hcp-repo-'))
    const profilesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v105-hcp-local-'))
    try {
      const repoDir = path.join(root, 'demo-proj')
      fs.mkdirSync(path.join(repoDir, '.conductor'), { recursive: true })
      fs.writeFileSync(
        path.join(repoDir, '.conductor', 'harness.json'),
        JSON.stringify(
          {
            version: 1,
            budgetUtility: { preset: 'economy', stickySession: true },
            memoryGate: { mode: 'delayed', compactTriggerChars: 9000 },
            verification: { mode: 'enforce', protectedPaths: ['vault.yaml'] },
            systemPromptAddendum: 'Always run sa-verify before PR.',
            // Forbidden secret/env keys must be stripped & reported
            env: { OPENAI_API_KEY: 'sk-should-be-rejected' },
            apiKey: 'secret-value'
          },
          null,
          2
        )
      )

      const loaded = loadRepoDeclarativeHarness(repoDir)
      assert.equal(loaded.found, true)
      assert.deepEqual(loaded.rejectedKeys.sort(), ['apiKey', 'env'])
      assert.equal(loaded.profile.budgetUtility.preset, 'economy')
      assert.equal(loaded.profile.memoryGate.mode, 'delayed')
      assert.equal(loaded.profile.memoryGate.compactTriggerChars, 9000)

      // Dry-run with repo-only config (no local override yet)
      const dry1 = dryRunHarnessResolution({
        worktreePath: repoDir,
        globalPolicy: { budgetUtility: { preset: 'balanced' } },
        profilesDir
      })
      assert.equal(dry1.ok, true)
      assert.equal(dry1.repoHarness.found, true)
      assert.deepEqual(dry1.repoHarness.rejectedKeys.sort(), ['apiKey', 'env'])
      assert.equal(dry1.provenance.budgetUtility, 'repo')
      assert.equal(dry1.provenance.memoryGate, 'repo')
      assert.equal(dry1.effective.budgetUtility.preset, 'economy')
      assert.equal(dry1.effective.memoryGate.mode, 'delayed')

      // Local operator override wins over repo `.conductor/harness.json`
      saveHarnessProfile({
        domain: 'demo-proj',
        budgetUtility: { preset: 'quality' },
        memoryGate: { mode: 'always' },
        profilesDir
      })
      const dry2 = dryRunHarnessResolution({
        worktreePath: repoDir,
        globalPolicy: { budgetUtility: { preset: 'balanced' } },
        profilesDir
      })
      assert.equal(dry2.provenance.budgetUtility, 'local')
      assert.equal(dry2.provenance.memoryGate, 'local')
      assert.equal(dry2.effective.budgetUtility.preset, 'quality')
      assert.equal(dry2.effective.memoryGate.mode, 'always')

      // resolveDomainEffectivePolicy surfaces merged budgetUtility + memoryGate + verification
      const effPol = resolveDomainEffectivePolicy({
        worktreePath: repoDir,
        globalPolicy: {},
        profilesDir
      })
      assert.equal(effPol.matched, true)
      assert.equal(effPol.effectivePolicy.budgetUtility.preset, 'quality')
      assert.equal(effPol.effectivePolicy.memoryGate.mode, 'always')
      assert.equal(effPol.effectivePolicy.verification.mode, 'enforce')

      // Local profile rollback restores previous memoryGate cleanly
      saveHarnessProfile({ domain: 'demo-proj', memoryGate: { mode: 'off' }, profilesDir })
      assert.equal(loadHarnessProfile({ domain: 'demo-proj', profilesDir }).memoryGate.mode, 'off')
      const rb = rollbackHarnessProfile({ domain: 'demo-proj', profilesDir })
      assert.equal(rb.ok, true)
      assert.equal(loadHarnessProfile({ domain: 'demo-proj', profilesDir }).memoryGate.mode, 'always')

      // Symlink `.conductor/harness.json` must be rejected
      const symRepo = path.join(root, 'sym-proj')
      fs.mkdirSync(path.join(symRepo, '.conductor'), { recursive: true })
      fs.symlinkSync(path.join(repoDir, '.conductor', 'harness.json'), path.join(symRepo, '.conductor', 'harness.json'))
      const symRes = loadRepoDeclarativeHarness(symRepo)
      assert.equal(symRes.found, false)
      assert.equal(symRes.error, 'symlink_or_non_regular_file')
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
      fs.rmSync(profilesDir, { recursive: true, force: true })
    }
  })
})
