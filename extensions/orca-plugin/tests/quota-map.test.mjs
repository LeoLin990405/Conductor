import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  buildQuotaAwareRoster,
  formatCodexBarWindows,
  readQuotaMap
} from '../worker/orchestrator/super-agent.mjs'

test('readQuotaMap & buildQuotaAwareRoster read extra-only Doubao, CNY balance DeepSeek, Qwen alias, and Antigravity', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-quota-map-'))
  const snapPath = path.join(dir, 'codexbar-snapshot.json')
  try {
    fs.writeFileSync(
      snapPath,
      JSON.stringify({
        updatedAt: '2026-12-17T05:46:07Z',
        providers: [
          {
            provider: 'doubao',
            kind: 'quota',
            status: 'ok',
            windows: [
              { used_percent: 0, role: 'extra' },
              { used_percent: 0.02, role: 'extra' },
              { used_percent: 66.6, role: 'extra' }
            ]
          },
          {
            provider: 'deepseek',
            kind: 'balance',
            status: 'ok',
            balance: { amount: 40.24, currency: 'CNY' }
          },
          {
            provider: 'alibabatokenplan',
            kind: 'quota',
            status: 'ok',
            windows: [{ used_percent: 83.64, role: 'primary' }]
          },
          {
            provider: 'antigravity',
            kind: 'quota',
            status: 'ok',
            windows: [
              { used_percent: 40.5, role: 'primary' },
              { used_percent: 2.3, role: 'secondary' }
            ]
          },
          {
            provider: 'claude',
            kind: 'quota',
            status: 'ok',
            windows: [
              { used_percent: 14, role: 'secondary' },
              { used_percent: 99, role: 'extra' }
            ]
          }
        ]
      }),
      'utf8'
    )

    const { map } = readQuotaMap(snapPath)
    // Doubao extra-only falls back to max extra window (67% used -> 33% remaining)
    assert.equal(map.get('doubao').usedPct, 67)
    assert.equal(map.get('doubao').remainingPct, 33)
    assert.equal(map.get('doubao').balance, null)
    // Claude still prioritizes primary/secondary over extra (14% used, NOT 99% extra!)
    assert.equal(map.get('claude').usedPct, 14)
    assert.equal(map.get('claude').remainingPct, 86)
    // DeepSeek balance preserved cleanly
    assert.deepEqual(map.get('deepseek').balance, { amount: 40.24, currency: 'CNY' })
    // Qwen alias alibabatokenplan normalizes to alibaba-token-plan
    assert.equal(map.get('alibaba-token-plan').usedPct, 84)
    assert.equal(map.get('alibaba-token-plan').remainingPct, 16)
    // Antigravity primary/secondary
    assert.equal(map.get('antigravity').usedPct, 41)
    assert.equal(map.get('antigravity').remainingPct, 59)

    // Per-window CodexBar formatting (5h / weekly / monthly / Antigravity 4-bucket dedup)
    const agyWins = formatCodexBarWindows('antigravity', [
      { role: 'primary', label: 'Gemini Models', window_minutes: 10080, used_percent: 41.1 },
      { role: 'secondary', label: 'Claude and GPT', window_minutes: 10080, used_percent: 2.3 },
      { role: 'extra', label: 'Gemini 5-hour', window_minutes: 300, used_percent: 10.4 },
      { role: 'extra', label: 'Gemini weekly', window_minutes: 10080, used_percent: 41.1 },
      { role: 'extra', label: 'Claude/GPT 5-hour', window_minutes: 300, used_percent: 0 },
      { role: 'extra', label: 'Claude/GPT weekly', window_minutes: 10080, used_percent: 2.3 }
    ])
    assert.deepEqual(agyWins.map((w) => [w.label, w.remainingPct]), [
      ['Gemini 5h', 90],
      ['Gemini 全周', 59],
      ['Claude/GPT 5h', 100],
      ['Claude/GPT 全周', 98]
    ])

    const doubaoWins = formatCodexBarWindows('doubao', [
      { role: 'extra', label: 'Monthly', window_minutes: 43200, used_percent: 66.6 },
      { role: 'extra', label: '5-hour', window_minutes: 300, used_percent: 0 },
      { role: 'extra', label: 'Weekly', window_minutes: 10080, used_percent: 0.02 }
    ])
    assert.deepEqual(doubaoWins.map((w) => [w.label, w.remainingPct]), [
      ['5h', 100],
      ['全周', 100],
      ['月度', 33]
    ])

    const { items } = buildQuotaAwareRoster({
      snapshotPath: snapPath,
      policy: { failClosedOnUnknownQuota: true, quotaHardStopPct: 95 }
    })
    const byId = new Map(items.map((x) => [x.id, x]))

    const doubao = byId.get('doubao-21')
    assert.match(doubao.label, /2\.2/)
    assert.equal(doubao.model, 'doubao/doubao-seed-evolving')
    assert.equal(doubao.remainingPct, 33)
    assert.equal(doubao.depleted, false)

    const dsh = byId.get('dsh')
    assert.deepEqual(dsh.balance, { amount: 40.24, currency: 'CNY' })
    assert.equal(dsh.unknownBlocked, false)
    assert.equal(dsh.depleted, false)

    const qwen = byId.get('qwen-code')
    assert.equal(qwen.remainingPct, 16)
    assert.equal(qwen.depleted, false)

    const agy = byId.get('antigravity')
    assert.equal(agy.remainingPct, 59)
    assert.equal(agy.depleted, false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
