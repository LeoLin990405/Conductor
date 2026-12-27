/**
 * tests/auto-model-adaptation.test.mjs — Automatic Version-Agnostic Model Adaptation Tests
 *
 * Verifies zero-manual-edit adaptation when vendors release new model versions or new CLIs:
 *   1. Version-agnostic Tier 3 benchmark priors (`claude-opus-5-6`, `claude-fable-5-2`,
 *      `claude-haiku-5-6`, `gpt-7.2-astra`, `gpt-7-mini`, `gemini-4-pro`, `gemini-4-flash`,
 *      `deepseek-v5`, `grok-5`, `glm-6`, `kimi-k4`, `mimo-v3`, `qwen4-coder`).
 *   2. Future-proof `inferModelCapabilityPrior` tier/thinking classification.
 *   3. Live catalog-backed `readCatalogDefaultModel` & `resolveEffectiveModelLabel`
 *      (prefers `isDefault`, then newest active version, ignores `deprecated`/`dismissed`, refuses symlinks).
 *   4. Dynamic `probeInstalledAgentModels` discovering arbitrary installed Orca agents beyond core 4.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  inferModelCapabilityPrior,
  lookupExternalBenchmarkPrior,
  normalizeDiscoveredModelEntry
} from '../worker/decision/index.mjs'
import {
  VENDOR_TIER_MODELS,
  compareModelVersionDescending,
  readCatalogDefaultModel,
  resolveEffectiveModelLabel,
  resolveWorkerExecutionProfile
} from '../worker/runtime/index.mjs'
import {
  ROLE_WATCHDOG_CEILING_SEC,
  buildFreehandSystemPrompt,
  evaluateJobLiveness,
  probeInstalledAgentModels,
  probeZcodeLocalModels,
  resolveAdaptiveTimeoutPolicy
} from '../worker/orchestrator/index.mjs'

function makeTmpDir(prefix = 'conductor-auto-model-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('version-agnostic benchmark priors match Claude 5.6/6.x, GPT-7, Gemini 4, and multi-vendor releases', () => {
  const opus56 = lookupExternalBenchmarkPrior({ agentId: 'claude', modelId: 'claude-opus-5-6', role: 'architect' })
  assert.equal(opus56.matched, true)
  assert.equal(opus56.family, 'claude-opus')
  assert.ok(opus56.roleScore >= 0.92)

  const opus60 = lookupExternalBenchmarkPrior({ agentId: 'claude', modelId: 'claude-opus-6-0', role: 'review' })
  assert.equal(opus60.family, 'claude-opus')

  const fable52 = lookupExternalBenchmarkPrior({ agentId: 'claude', modelId: 'claude-fable-5-2', role: 'architect' })
  assert.equal(fable52.family, 'claude-fable')
  assert.ok(fable52.roleScore >= 0.93)

  const sonnet56 = lookupExternalBenchmarkPrior({ agentId: 'claude', modelId: 'claude-sonnet-5-6', role: 'implement' })
  assert.equal(sonnet56.family, 'claude-sonnet')

  const haiku56 = lookupExternalBenchmarkPrior({ agentId: 'claude', modelId: 'claude-haiku-5-6', role: 'implement' })
  assert.equal(haiku56.family, 'claude-haiku')
  assert.ok(haiku56.roleScore < sonnet56.roleScore)

  const gpt7 = lookupExternalBenchmarkPrior({ agentId: 'codex', modelId: 'gpt-7.2-astra', role: 'implement' })
  assert.equal(gpt7.family, 'openai-codex-flagship')

  const gpt7Mini = lookupExternalBenchmarkPrior({ agentId: 'codex', modelId: 'gpt-7-mini', role: 'implement' })
  assert.equal(gpt7Mini.family, 'openai-economy')

  // Guard: MiniMax must NOT collide with `-mini`
  const minimax5 = lookupExternalBenchmarkPrior({ agentId: 'minimax-code', modelId: 'minimax/MiniMax-M5', role: 'implement' })
  assert.equal(minimax5.family, 'minimax-m')

  const gemPro = lookupExternalBenchmarkPrior({ agentId: 'gemini', modelId: 'gemini-4-pro', role: 'architect' })
  assert.equal(gemPro.family, 'google-gemini-pro')
  assert.equal(lookupExternalBenchmarkPrior({ agentId: 'antigravity', modelId: 'gemini-4-neon', role: 'architect' }).family, 'google-gemini-pro')
  assert.equal(lookupExternalBenchmarkPrior({ agentId: 'antigravity', modelId: 'gemini-4-carbon', role: 'implement' }).family, 'google-gemini-pro')
  assert.equal(lookupExternalBenchmarkPrior({ agentId: 'antigravity', modelId: 'gemini-helium', role: 'review' }).family, 'google-gemini-pro')

  const gemFlash = lookupExternalBenchmarkPrior({ agentId: 'gemini', modelId: 'gemini-4-flash', role: 'research' })
  assert.equal(gemFlash.family, 'google-gemini-flash')
  assert.equal(lookupExternalBenchmarkPrior({ agentId: 'antigravity', modelId: 'gemini-4-hydrogen', role: 'research' }).family, 'google-gemini-flash')

  // Guard: StepFun flash must NOT collide with Gemini flash
  const stepFlash = lookupExternalBenchmarkPrior({ agentId: 'pi', modelId: 'stepfun/step-3.7-flash', role: 'implement' })
  assert.equal(stepFlash.family, 'stepfun')

  assert.equal(lookupExternalBenchmarkPrior({ agentId: 'dsh', modelId: 'deepseek-v5', role: 'implement' }).family, 'deepseek')
  assert.equal(lookupExternalBenchmarkPrior({ agentId: 'grok', modelId: 'grok-5', role: 'research' }).family, 'xai-grok')
  assert.equal(lookupExternalBenchmarkPrior({ agentId: 'zcode', modelId: 'zai/glm-6.0', role: 'implement' }).family, 'zhipu-glm')
  assert.equal(lookupExternalBenchmarkPrior({ agentId: 'kimi', modelId: 'kimi-k4', role: 'research' }).family, 'moonshot-kimi')
  assert.equal(lookupExternalBenchmarkPrior({ agentId: 'mimo-code', modelId: 'xiaomi/mimo-v3-pro', role: 'implement' }).family, 'xiaomi-mimo')
  assert.equal(lookupExternalBenchmarkPrior({ agentId: 'qwen-code', modelId: 'qwen4-coder-plus', role: 'implement' }).family, 'alibaba-qwen')
})

test('inferModelCapabilityPrior classifies future major versions and fast/deep tiers accurately', () => {
  assert.equal(inferModelCapabilityPrior({ agentId: 'claude', modelId: 'claude-opus-5-6' }).tier, 'deep')
  assert.equal(inferModelCapabilityPrior({ agentId: 'claude', modelId: 'claude-fable-5-2' }).tier, 'deep')
  assert.equal(inferModelCapabilityPrior({ agentId: 'claude', modelId: 'claude-sonnet-5-6' }).tier, 'deep')
  assert.equal(inferModelCapabilityPrior({ agentId: 'claude', modelId: 'claude-haiku-5-6' }).tier, 'fast')
  assert.equal(inferModelCapabilityPrior({ agentId: 'codex', modelId: 'gpt-10-astra' }).tier, 'deep')
  assert.equal(inferModelCapabilityPrior({ agentId: 'codex', modelId: 'gpt-10-mini' }).tier, 'fast')
  assert.equal(inferModelCapabilityPrior({ agentId: 'dsh', modelId: 'deepseek-v5' }).tier, 'deep')
  assert.equal(inferModelCapabilityPrior({ agentId: 'grok', modelId: 'grok-5' }).tier, 'deep')
  assert.equal(inferModelCapabilityPrior({ agentId: 'zcode', modelId: 'zai/glm-6.1' }).tier, 'deep')
  assert.equal(inferModelCapabilityPrior({ agentId: 'antigravity', modelId: 'gemini-4-neon' }).tier, 'deep')
  assert.equal(inferModelCapabilityPrior({ agentId: 'antigravity', modelId: 'gemini-4-hydrogen' }).tier, 'fast')

  // DSH tuple-encoded model IDs from `orca agent models --agent dsh` must unwrap cleanly
  const dshEntry = normalizeDiscoveredModelEntry({
    agentId: 'dsh',
    modelId: '["deepseek-account","deepseek-v4-pro"]',
    isDefault: false,
    source: 'orca-acp'
  })
  assert.ok(dshEntry)
  assert.equal(dshEntry.modelId, 'deepseek-account/deepseek-v4-pro')
  assert.equal(dshEntry.vendor, 'deepseek')
  assert.equal(dshEntry.key, 'dsh:deepseek-account/deepseek-v4-pro')
})

test('readCatalogDefaultModel and resolveEffectiveModelLabel adapt to live catalog & refuse symlinks', () => {
  const tmp = makeTmpDir()
  const catalogPath = path.join(tmp, 'model-catalog.json')
  try {
    fs.writeFileSync(
      catalogPath,
      JSON.stringify({
        schemaVersion: 1,
        models: {
          'claude:claude-opus-5-5': { agentId: 'claude', modelId: 'claude-opus-5-5', status: 'trusted', isDefault: false },
          'claude:claude-opus-5-6': { agentId: 'claude', modelId: 'claude-opus-5-6', status: 'new_untested', isDefault: true },
          'claude:claude-opus-9-9': { agentId: 'claude', modelId: 'claude-opus-9-9', status: 'deprecated', isDefault: true },
          'newvendor:future-2.1': { agentId: 'newvendor', modelId: 'future-2.1', status: 'new_untested', isDefault: false },
          'newvendor:future-10.0': { agentId: 'newvendor', modelId: 'future-10.0', status: 'new_untested', isDefault: false }
        }
      })
    )

    assert.equal(readCatalogDefaultModel('claude', { catalogPath }), 'claude-opus-5-6')
    // When no active isDefault exists, highest semantic version wins (10.0 > 2.1)
    assert.equal(readCatalogDefaultModel('newvendor', { catalogPath }), 'future-10.0')
    assert.ok(compareModelVersionDescending('future-10.0', 'future-2.1') < 0)

    const resolved = resolveEffectiveModelLabel({ id: 'newvendor' }, null, { catalogPath })
    assert.equal(resolved.model, 'future-10.0')
    assert.equal(resolved.isDefault, true)

    // Symlink refusal
    const linkPath = path.join(tmp, 'link-catalog.json')
    fs.symlinkSync(catalogPath, linkPath)
    assert.equal(readCatalogDefaultModel('claude', { catalogPath: linkPath }), '')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('probeInstalledAgentModels dynamically probes newly installed Orca agents beyond hardcoded core 4', async () => {
  const seen = []
  const fakeRunner = async (argv) => {
    const idx = argv.indexOf('--agent')
    const aid = idx >= 0 ? argv[idx + 1] : ''
    seen.push(aid)
    if (aid === 'future-cli') {
      return {
        models: [
          { id: 'future-pro-1.0', label: 'Future Pro 1.0', isDefault: true, efforts: [{ value: 'high' }] }
        ]
      }
    }
    if (aid === 'claude') {
      return {
        models: [
          { id: 'claude-opus-5-6', label: 'Opus 5.6', isDefault: true, efforts: [{ value: 'high' }] }
        ]
      }
    }
    throw new Error('not supported')
  }

  const out = await probeInstalledAgentModels({
    orcaRunner: fakeRunner,
    prevModels: {},
    installedAgents: ['claude', 'opencode', 'pi', 'zcode', 'future-cli']
  })

  assert.equal(seen.includes('future-cli'), true)
  assert.equal(seen.includes('zcode'), true)
  assert.equal(seen.includes('pi'), true)
  assert.equal(seen.includes('opencode'), false)
  assert.equal(out['future-cli']?.[0]?.id, 'future-pro-1.0')
  assert.equal(out.claude?.[0]?.id, 'claude-opus-5-6')
})

test('Claude deep tier defaults to dynamic opus alias (not locked to fable) while allowing explicit overrides', () => {
  assert.equal(VENDOR_TIER_MODELS.claude.deep, 'opus')
  const arch = resolveWorkerExecutionProfile({ agent: { id: 'claude', orcaAgent: 'claude' }, role: 'architect' })
  assert.equal(arch.model, 'opus')
  const explicit56 = resolveWorkerExecutionProfile({
    agent: { id: 'claude', orcaAgent: 'claude' },
    role: 'architect',
    model: 'claude-opus-5-6'
  })
  assert.equal(explicit56.model, 'claude-opus-5-6')
  const explicitFable = resolveWorkerExecutionProfile({
    agent: { id: 'claude', orcaAgent: 'claude' },
    role: 'architect',
    model: 'claude-fable-5-2'
  })
  assert.equal(explicitFable.model, 'claude-fable-5-2')
})

test('probeZcodeLocalModels reads local GLM modelId safely, ignores secrets, and refuses symlinks', () => {
  const tmp = makeTmpDir('conductor-zcode-')
  const cfgPath = path.join(tmp, 'provider_config.json')
  try {
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        apiKey: 'sk-should-never-appear',
        active: { modelId: 'GLM-5.4' }
      })
    )
    const models = probeZcodeLocalModels({ configPath: cfgPath })
    assert.equal(models[0]?.id, 'zai/glm-5.4')
    assert.equal(models[0]?.isDefault, true)
    assert.ok(models.some((m) => m.id === 'zai/glm-5.3'))
    assert.equal(JSON.stringify(models).includes('sk-should-never-appear'), false)

    const linkPath = path.join(tmp, 'link-provider.json')
    fs.symlinkSync(cfgPath, linkPath)
    const linkModels = probeZcodeLocalModels({ configPath: linkPath, fallbackModels: ['zai/glm-5.3'] })
    assert.equal(linkModels[0]?.id, 'zai/glm-5.3')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('per-role adaptive watchdog imposes no hard wall-clock ceiling while honoring explicit finite caps', () => {
  const pArch = resolveAdaptiveTimeoutPolicy('sa-worker --role architect --mode plan "design fix"', 'auto')
  assert.equal(pArch.maxSec, 1800)
  assert.equal(pArch.autoExtendCapSec, ROLE_WATCHDOG_CEILING_SEC.architect)
  assert.equal(pArch.autoExtendCapSec, 0)

  const pRes = resolveAdaptiveTimeoutPolicy('sa-worker --role research --mode plan "survey"', 'auto')
  assert.equal(pRes.maxSec, 1800)
  assert.equal(pRes.autoExtendCapSec, 0)

  const pRev = resolveAdaptiveTimeoutPolicy('sa-worker --role review --mode plan "verify"', 'auto')
  assert.equal(pRev.maxSec, 1800)
  assert.equal(pRev.autoExtendCapSec, 0)

  let extendCalls = 0
  const jobAtCap = {
    startedAt: 0,
    pill: { maxSec: 2400, autoExtendCapSec: 2400, extendedSec: 600, cpuSec: 12, procCount: 2, idlePollingDetected: false },
    extender: {
      extend(sec) {
        extendCalls += 1
        return { ok: true, maxSec: 2400 + sec, addedSec: sec }
      }
    }
  }
  const resCapped = evaluateJobLiveness({
    job: jobAtCap,
    tracker: { lastCpuSec: 5, lastOutSig: '', lastScratchBytes: 0, lastScratchMtimeMs: 0, lastAliveAt: 0, lastAutoExtendAt: 0, stallEmitted: false },
    nowMs: 2200 * 1000,
    autoExtendRatio: 0.7
  })
  assert.equal(resCapped.autoExtended, false)
  assert.equal(extendCalls, 0)
  assert.match(jobAtCap.pill.livenessLabel, /已达角色上限/)
})

test('buildFreehandSystemPrompt enforces fine-grained parallel splitting, progressive wakeup, and read-only discipline', () => {
  const prompt = buildFreehandSystemPrompt({ worktreeName: 'demo', worktreePath: '/tmp/demo' })
  assert.match(prompt, /Parallel slicing/i)
  assert.match(prompt, /wakeupPolicy:"each"/i)
  assert.match(prompt, /forbid full test suites/i)
})
