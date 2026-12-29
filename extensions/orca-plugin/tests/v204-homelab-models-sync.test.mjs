import assert from 'node:assert/strict'
import test from 'node:test'

import { assessLocalModelPressure } from '../worker/decision/index.mjs'
import { HOMELAB_READONLY_TOOLS, isHomelabToolAllowed } from '../worker/runtime/index.mjs'

test('v20.4: read-only HomelabOS allowlist exposes models, aps, and switches while blocking action tools', () => {
  assert.equal(HOMELAB_READONLY_TOOLS.length, 44)
  for (const t of ['homelab_models_status', 'homelab_aps_status', 'homelab_switches_status']) {
    assert.equal(isHomelabToolAllowed(t), true)
  }
  for (const w of ['homelab_ap_action', 'homelab_switch_action']) {
    assert.equal(isHomelabToolAllowed(w), false)
  }
})

test('v20.4: assessLocalModelPressure catches 44GB dual-load, critical memory/thermal, stale telemetry, and warm ready state', () => {
  // 1. Healthy single warm model
  const warm = assessLocalModelPressure({
    nodes: [{
      nodeId: 'm5',
      hostName: 'MacBook-Pro-M5',
      stale: false,
      memoryFreePct: 48,
      memoryPressure: 'normal',
      thermalState: 'nominal',
      loadedModels: [{ name: 'gemma4:26b', vramGb: 18 }],
      anomalies: []
    }]
  }, { targetNodeId: 'm5', targetModel: 'gemma4:26b' })
  assert.equal(warm.verdict, 'ok')
  assert.equal(warm.recommendedAction, 'run_local')
  assert.equal(warm.targetWarm, true)
  assert.equal(warm.totalVramGb, 18)

  // 2. Co-resident 44GB overload (gemma4:26b + qwen4:35b-a3b)
  const crowded = assessLocalModelPressure({
    nodes: [{
      nodeId: 'm5',
      hostName: 'MacBook-Pro-M5',
      stale: false,
      memoryFreePct: 30,
      memoryPressure: 'normal',
      thermalState: 'fair',
      loadedModels: [
        { name: 'gemma4:26b', vramGb: 18 },
        { name: 'qwen4:35b-a3b', vramGb: 26 }
      ],
      anomalies: []
    }]
  }, { targetNodeId: 'm5', targetModel: 'gemma4:26b' })
  assert.equal(crowded.verdict, 'crowded')
  assert.equal(crowded.reason, 'co_resident_vram_high')
  assert.equal(crowded.recommendedAction, 'unload_idle_first')
  assert.equal(crowded.totalVramGb, 44)

  // 3. Critical memory pressure -> avoid_local / prefer_cloud
  const crit = assessLocalModelPressure({
    nodes: [{
      nodeId: 'm5',
      stale: false,
      memoryFreePct: 6,
      memoryPressure: 'critical',
      thermalState: 'nominal',
      loadedModels: [{ name: 'gemma4:26b', vramGb: 18 }],
      anomalies: []
    }]
  })
  assert.equal(crit.verdict, 'avoid_local')
  assert.equal(crit.recommendedAction, 'prefer_cloud')

  // 4. Stale telemetry -> unknown / proceed_cautiously
  const stale = assessLocalModelPressure({
    nodes: [{ nodeId: 'm5', stale: true, loadedModels: [] }]
  })
  assert.equal(stale.verdict, 'unknown')
  assert.equal(stale.reason, 'stale_telemetry')
  assert.equal(stale.recommendedAction, 'proceed_cautiously')
})
