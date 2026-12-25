import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { buildModelEffortArms } from '../worker/decision/index.mjs'
import { probeQwenLocalModels } from '../worker/orchestrator/index.mjs'
import {
  CLI_CAPABILITIES,
  buildHeadlessCommandSpec,
  readClaudeDefaultModel,
  readQwenDefaultModel,
  resolveClaudeModelArg,
  resolveEffectiveModelLabel
} from '../worker/runtime/index.mjs'

test('v13.4 Qwen local default model, probeQwenLocalModels, and stream-json headless command', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'conductor-qwen-'))
  try {
    const cfgPath = path.join(tmpDir, 'settings.json')
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        model: { name: 'qwen3.8-max', baseUrl: 'https://example.invalid/v1' },
        modelProviders: {
          openai: [
            { id: 'qwen4-max', envKey: 'SHOULD_NOT_BE_READ' },
            { id: 'qwen3.7-plus', envKey: 'SHOULD_NOT_BE_READ' },
            { id: 'glm-5', envKey: 'OTHER_VENDOR' }
          ]
        }
      }),
      'utf8'
    )

    assert.equal(readQwenDefaultModel({ configPath: cfgPath }), 'qwen3.8-max')

    const eff = resolveEffectiveModelLabel(
      { id: 'qwen-code', orcaAgent: 'qwen-code' },
      { model: null },
      { qwenConfigPath: cfgPath, catalogPath: '' }
    )
    assert.equal(eff.model, 'qwen3.8-max')
    assert.equal(eff.isDefault, true)

    const probed = probeQwenLocalModels({ configPath: cfgPath, fallbackModels: ['qwen3.5-plus'] })
    assert.equal(probed[0].id, 'qwen3.8-max')
    assert.equal(probed[0].isDefault, true)
    assert.ok(probed.some((m) => m.id === 'qwen4-max'))
    assert.ok(probed.some((m) => m.id === 'qwen3.7-plus'))
    assert.ok(!probed.some((m) => m.id === 'glm-5'), 'must only list Qwen models from modelProviders')

    // Symlink must be refused cleanly
    const linkPath = path.join(tmpDir, 'link-settings.json')
    fs.symlinkSync(cfgPath, linkPath)
    assert.equal(readQwenDefaultModel({ configPath: linkPath }), '')

    // Fallback list no longer points to stale qwen3-coder-plus
    assert.notEqual(CLI_CAPABILITIES['qwen-code'].fallbackModels[0], 'qwen3-coder-plus')

    // Headless command enables stream-json, suppresses yolo banner, and marks plan mode read-only
    const specPlan = buildHeadlessCommandSpec(
      { orcaAgent: 'qwen-code' },
      { prompt: 'analyze mypy drift', cwd: tmpDir, mode: 'plan' }
    )
    assert.equal(specPlan.cmd, 'qwen')
    assert.ok(specPlan.args.includes('-o') && specPlan.args.includes('stream-json'))
    assert.equal(specPlan.streamProtocol, 'claude-stream-json')
    assert.equal(specPlan.envPatch?.QWEN_CODE_SUPPRESS_YOLO_WARNING, '1')
    assert.match(specPlan.args[1], /只读规划模式/)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('v13.4 Claude honors local ~/.claude/settings.json default without forcing generic opus alias downgrade', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'conductor-claude-'))
  try {
    const cfgPath = path.join(tmpDir, 'settings.json')
    fs.writeFileSync(cfgPath, JSON.stringify({ model: 'claude-opus-5-6' }), 'utf8')

    assert.equal(readClaudeDefaultModel({ configPath: cfgPath }), 'claude-opus-5-6')
    assert.equal(resolveClaudeModelArg('opus', { configPath: cfgPath }), 'claude-opus-5-6')
    assert.equal(resolveClaudeModelArg('sonnet', { configPath: cfgPath }), 'sonnet')
    assert.equal(resolveClaudeModelArg('opus', { configPath: '' }), 'opus')

    const spec = buildHeadlessCommandSpec(
      { orcaAgent: 'claude' },
      { prompt: 'architect plan', cwd: tmpDir, mode: 'plan', effort: 'high', model: 'opus', claudeConfigPath: cfgPath }
    )
    const mIdx = spec.args.indexOf('--model')
    assert.ok(mIdx >= 0)
    assert.equal(spec.args[mIdx + 1], 'claude-opus-5-6')

    // Symlink refused
    const linkPath = path.join(tmpDir, 'link-claude.json')
    fs.symlinkSync(cfgPath, linkPath)
    assert.equal(readClaudeDefaultModel({ configPath: linkPath }), '')

    // Budget router leaves Claude model empty on balanced/quality when agent.defaultModel is unset
    const { arms } = buildModelEffortArms({
      roster: [{ id: 'claude', label: 'Claude', vendor: 'anthropic', available: true, depleted: false, remainingPct: 90 }],
      role: 'implement',
      budgetPreset: 'balanced'
    })
    assert.ok(arms.length > 0)
    assert.ok(arms.every((a) => a.model === ''), 'balanced preset must not hardcode opus alias when defaultModel is unset')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
