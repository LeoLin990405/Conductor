/**
 * tests/v190-plugin-kernel.test.mjs — Domain 1 TDD tests for v19.0.0 DSH-Style Capability Kernel
 *
 * Covers:
 *   - Ordered patch layers: shipped → profile → userPatch → overrides
 *   - Symlink refusal & corrupt/missing patch graceful handling (loadUserPluginPatch)
 *   - Topological sort ordering, missing dependency error, and cycle detection
 *   - Required bundle fail-loud vs optional bundle fault isolation
 *   - Strict reverse-order dispose() with error isolation
 *   - Secret redaction in dumpConfig()
 *   - createConductorBundles() & buildDefaultKernelStatus() integrity (no side effects)
 *   - homelab-rpc.mjs: supervisor.pluginStatus & supervisor.homelabOverview forwarding taskQueue/powerMode
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  BUILTIN_PROFILES,
  DEFAULT_PLUGIN_PATCH_PATH,
  createAgentKernel,
  loadUserPluginPatch,
  resolvePluginComposition
} from '../worker/orchestrator/plugin-kernel.mjs'
import {
  buildDefaultKernelStatus,
  createConductorBundles
} from '../worker/orchestrator/plugin-bundles.mjs'
import { registerHomelabHandlers } from '../worker/orchestrator/homelab-rpc.mjs'

function makeTempDir(t, prefix = 'conductor-v190-kernel-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeFakeOrca() {
  const handlers = new Map()
  return {
    handlers,
    orca: {
      panels: {
        handle(name, fn) {
          handlers.set(name, fn)
          return () => handlers.delete(name)
        }
      }
    },
    async call(name, input) {
      const fn = handlers.get(name)
      assert.equal(typeof fn, 'function', `Expected handler "${name}" to be registered`)
      return fn(input)
    }
  }
}

test('DEFAULT_PLUGIN_PATCH_PATH and BUILTIN_PROFILES match v19 contract', () => {
  assert.equal(
    DEFAULT_PLUGIN_PATCH_PATH,
    path.join(os.homedir(), '.conductor', 'plugins.patch.json')
  )
  assert.ok(BUILTIN_PROFILES.minimal)
  assert.ok(BUILTIN_PROFILES.default)
  assert.ok(BUILTIN_PROFILES.full)
  assert.equal(Object.isFrozen(BUILTIN_PROFILES), true)
})

test('resolvePluginComposition applies ordered layers: shipped -> profile -> userPatch -> overrides', () => {
  const bundles = [
    { id: 'super-core', version: '1.0.0', defaultEnabled: true, config: { level: 'shipped', a: 1 } },
    { id: 'homelab-os', version: '1.0.0', optional: true, defaultEnabled: true, requires: ['super-core'], config: { mode: 'shipped', timeout: 5 } },
    { id: 'model-radar', version: '1.0.0', optional: true, defaultEnabled: true, requires: ['super-core'], config: { top: 3 } }
  ]

  // minimal disables homelab-os & model-radar
  const minimal = resolvePluginComposition({ bundles, profile: 'minimal' })
  assert.equal(minimal.ok, true)
  assert.deepEqual(minimal.ordered.map((b) => b.id), ['super-core'])
  assert.deepEqual(minimal.disabled.map((b) => b.id).sort(), ['homelab-os', 'model-radar'])

  // userPatch re-enables homelab-os and overrides config; runtime overrides win last
  const layered = resolvePluginComposition({
    bundles,
    profile: 'minimal',
    userPatch: [
      { id: 'homelab-os', enable: true, config: { mode: 'user', region: 'lab' } },
      { id: 'super-core', config: { level: 'user', b: 2 } },
      { id: 'unknown-bundle', enable: true }
    ],
    overrides: [
      { id: 'homelab-os', config: { mode: 'runtime' } },
      { id: 'model-radar', enable: true },
      { id: 'model-radar', disable: true }
    ]
  })

  assert.equal(layered.ok, true)
  assert.deepEqual(layered.ordered.map((b) => b.id), ['super-core', 'homelab-os'])
  assert.deepEqual(layered.disabled.map((b) => b.id), ['model-radar'])
  assert.deepEqual(layered.configById['homelab-os'], { mode: 'runtime', timeout: 5, region: 'lab' })
  assert.deepEqual(layered.configById['super-core'], { level: 'user', a: 1, b: 2 })
  assert.equal(layered.layers.length, 4)
  assert.deepEqual(layered.layers.map((l) => l.layer), ['shipped', 'profile', 'userPatch', 'overrides'])
})

test('resolvePluginComposition detects unknown profile and invalid bundle ids', () => {
  const res = resolvePluginComposition({
    bundles: [{ id: '' }, { id: 'dup' }, { id: 'dup' }],
    profile: 'nonexistent'
  })
  assert.equal(res.ok, false)
  const codes = new Set(res.errors.map((e) => e.errorCode))
  assert.ok(codes.has('UNKNOWN_PROFILE'))
  assert.ok(codes.has('INVALID_BUNDLE'))
  assert.ok(codes.has('DUPLICATE_BUNDLE'))
})

test('loadUserPluginPatch handles missing, valid array/object, corrupt JSON, invalid schema, and symlinks safely', (t) => {
  const dir = makeTempDir(t)

  // Missing -> ok: true, empty entries
  const missing = loadUserPluginPatch(path.join(dir, 'does-not-exist.json'))
  assert.equal(missing.ok, true)
  assert.deepEqual(missing.entries, [])
  assert.equal(missing.error, null)

  // Valid array
  const arrPath = path.join(dir, 'arr.patch.json')
  fs.writeFileSync(arrPath, JSON.stringify([{ id: 'homelab-os', disable: true, config: { retries: 2 } }]), 'utf8')
  const arrRes = loadUserPluginPatch(arrPath)
  assert.equal(arrRes.ok, true)
  assert.deepEqual(arrRes.entries, [{ id: 'homelab-os', disable: true, config: { retries: 2 } }])

  // Valid wrapper object { plugins: [...] }
  const objPath = path.join(dir, 'obj.patch.json')
  fs.writeFileSync(objPath, JSON.stringify({ plugins: [{ id: 'okf', enable: true }] }), 'utf8')
  const objRes = loadUserPluginPatch(objPath)
  assert.equal(objRes.ok, true)
  assert.deepEqual(objRes.entries, [{ id: 'okf', enable: true }])

  // Corrupt JSON -> ok: false, never throws
  const corruptPath = path.join(dir, 'corrupt.patch.json')
  fs.writeFileSync(corruptPath, '{not valid json', 'utf8')
  const corruptRes = loadUserPluginPatch(corruptPath)
  assert.equal(corruptRes.ok, false)
  assert.deepEqual(corruptRes.entries, [])
  assert.ok(corruptRes.error)

  // Invalid schema -> ok: false
  const badSchemaPath = path.join(dir, 'bad-schema.patch.json')
  fs.writeFileSync(badSchemaPath, JSON.stringify({ unrelated: 'value' }), 'utf8')
  const badSchemaRes = loadUserPluginPatch(badSchemaPath)
  assert.equal(badSchemaRes.ok, false)
  assert.deepEqual(badSchemaRes.entries, [])

  // Symlink -> refused
  const linkPath = path.join(dir, 'symlink.patch.json')
  fs.symlinkSync(arrPath, linkPath)
  const linkRes = loadUserPluginPatch(linkPath)
  assert.equal(linkRes.ok, false)
  assert.deepEqual(linkRes.entries, [])
  assert.match(linkRes.error, /symlink/i)

  // Directory (non-regular file) -> refused
  const dirRes = loadUserPluginPatch(dir)
  assert.equal(dirRes.ok, false)
  assert.deepEqual(dirRes.entries, [])
})

test('resolvePluginComposition sorts topologically and reports MISSING_DEPENDENCY and DEPENDENCY_CYCLE', () => {
  const ordered = resolvePluginComposition({
    bundles: [
      { id: 'c', requires: ['b'] },
      { id: 'b', requires: ['a'] },
      { id: 'a', requires: [] }
    ]
  })
  assert.equal(ordered.ok, true)
  assert.deepEqual(ordered.ordered.map((b) => b.id), ['a', 'b', 'c'])

  const missingDep = resolvePluginComposition({
    bundles: [
      { id: 'a', requires: ['missing-one'] },
      { id: 'b', requires: ['disabled-one'] },
      { id: 'disabled-one', defaultEnabled: false }
    ]
  })
  assert.equal(missingDep.ok, false)
  assert.equal(
    missingDep.errors.filter((e) => e.errorCode === 'MISSING_DEPENDENCY').length,
    2
  )

  const cyclic = resolvePluginComposition({
    bundles: [
      { id: 'x', requires: ['y'] },
      { id: 'y', requires: ['z'] },
      { id: 'z', requires: ['x'] }
    ]
  })
  assert.equal(cyclic.ok, false)
  assert.ok(cyclic.errors.some((e) => e.errorCode === 'DEPENDENCY_CYCLE'))
})

test('createAgentKernel isolates optional failures, fails loud on required failures, and disposes in reverse order', async () => {
  const events = []

  const kernel = createAgentKernel({
    patchPath: null,
    bundles: [
      {
        id: 'core',
        version: '1.0.0',
        optional: false,
        mount(ctx) {
          events.push('mount:core')
          ctx.trackDisposable(() => events.push('dispose:core-tracked'))
          return () => events.push('dispose:core-returned')
        }
      },
      {
        id: 'opt-fail',
        version: '1.0.0',
        optional: true,
        requires: ['core'],
        mount(ctx) {
          events.push('mount:opt-fail')
          ctx.trackDisposable(() => events.push('rollback:opt-fail'))
          throw new Error('boom Bearer secret-tok-12345')
        }
      },
      {
        id: 'opt-ok',
        version: '1.0.0',
        optional: true,
        requires: ['core'],
        mount() {
          events.push('mount:opt-ok')
          return [
            () => {
              events.push('dispose:opt-ok-1')
              throw new Error('dispose error should not block remaining disposals')
            },
            () => events.push('dispose:opt-ok-2')
          ]
        }
      },
      {
        id: 'opt-off',
        version: '1.0.0',
        optional: true,
        defaultEnabled: false,
        mount() {
          events.push('mount:opt-off')
        }
      }
    ]
  })

  const status = await kernel.mount({})
  assert.equal(status.ok, true)
  assert.deepEqual(status.counts, { active: 2, disabled: 1, failed: 1, total: 4 })
  const failed = status.bundles.find((b) => b.id === 'opt-fail')
  assert.equal(failed.state, 'failed')
  assert.doesNotMatch(failed.error, /secret-tok-12345/)
  assert.deepEqual(events, [
    'mount:core',
    'mount:opt-fail',
    'rollback:opt-fail',
    'mount:opt-ok'
  ])

  const disposeRes = await kernel.dispose()
  assert.equal(disposeRes.ok, false)
  assert.equal(disposeRes.errors.length, 1)
  assert.deepEqual(events.slice(4), [
    'dispose:opt-ok-2',
    'dispose:opt-ok-1',
    'dispose:core-returned',
    'dispose:core-tracked'
  ])

  // Required bundle failure throws loudly
  const failKernel = createAgentKernel({
    patchPath: null,
    bundles: [
      {
        id: 'must-have',
        optional: false,
        mount() {
          throw new Error('critical boot failure')
        }
      }
    ]
  })
  await assert.rejects(() => failKernel.mount({}), /must-have/)
  const failStatus = failKernel.getStatus()
  assert.equal(failStatus.ok, false)
  assert.equal(failStatus.counts.failed, 1)
})

test('createAgentKernel.dumpConfig returns deterministic secret-free snapshot', () => {
  const kernel = createAgentKernel({
    patchPath: null,
    profile: 'default',
    bundles: [
      {
        id: 'homelab-os',
        version: '19.0.0',
        optional: true,
        requires: [],
        provides: ['supervisor.homelabOverview'],
        config: {
          endpoint: 'http://example.local:8080',
          apiKey: 'fake-api-key-value-999',
          token: 'fake-token-value-888',
          nested: { password: 'fake-password-value-777', safe: 'ok' },
          note: 'Authorization: Bearer fake-bearer-value-666'
        }
      }
    ]
  })

  const dumped = kernel.dumpConfig()
  const text = JSON.stringify(dumped)
  assert.equal(dumped.profile, 'default')
  assert.equal(dumped.bundles.length, 1)
  assert.deepEqual(dumped.bundles[0].configKeys, ['apiKey', 'endpoint', 'nested', 'note', 'token'])
  assert.equal(dumped.bundles[0].config.apiKey, '[REDACTED]')
  assert.equal(dumped.bundles[0].config.token, '[REDACTED]')
  assert.equal(dumped.bundles[0].config.nested.password, '[REDACTED]')
  assert.equal(dumped.bundles[0].config.nested.safe, 'ok')
  assert.doesNotMatch(text, /fake-api-key-value-999/)
  assert.doesNotMatch(text, /fake-token-value-888/)
  assert.doesNotMatch(text, /fake-password-value-777/)
  assert.doesNotMatch(text, /fake-bearer-value-666/)
})

test('createConductorBundles & buildDefaultKernelStatus stay read-only and cover all 10 bundles', async () => {
  const bundles = createConductorBundles()
  const expectedIds = [
    'super-core',
    'supervisor-chat',
    'homelab-os',
    'homelab-watchdog',
    'memory-lifecycle',
    'skill-hub',
    'harness-profiles',
    'okf',
    'auto-scheduler',
    'model-radar'
  ]
  assert.deepEqual(bundles.map((b) => b.id), expectedIds)

  const comp = resolvePluginComposition({ bundles, profile: 'default' })
  assert.equal(comp.ok, true)
  assert.equal(comp.ordered.length, 10)

  const minComp = resolvePluginComposition({ bundles, profile: 'minimal' })
  assert.equal(minComp.ok, true)
  assert.deepEqual(minComp.ordered.map((b) => b.id), ['super-core', 'supervisor-chat'])

  // Passing a delegating dep works without touching global rpc-registry
  let called = false
  const wired = createConductorBundles({
    registerSuperHandlers: () => { called = true }
  })
  wired[0].mount({}, {})
  assert.equal(called, true)

  const snapshot = await buildDefaultKernelStatus({ profile: 'minimal', patchPath: null })
  assert.equal(snapshot.ok, true)
  assert.equal(snapshot.profile, 'minimal')
  assert.equal(snapshot.counts.active, 2)
  assert.equal(snapshot.counts.total, 10)
  assert.equal(snapshot.counts.disabled, 8)
  assert.equal(snapshot.config.profile, 'minimal')
})

test('homelab-rpc forwards taskQueue & powerMode and registers supervisor.pluginStatus', async () => {
  const disposables = []
  const fake = makeFakeOrca()
  const sampleQueue = { idleHosts: 3, activeLeases: 1, nodes: [] }
  const samplePower = { mode: 'low-power', watts: 301.8, elasticRatio: '1/6' }

  registerHomelabHandlers({
    orca: fake.orca,
    trackDisposable: (fn) => disposables.push(fn),
    pluginPatchPath: null,
    homelabDeps: {
      fetchHomelabSummary: async () => ({
        ok: true,
        source: 'mcp',
        overview: { hostsOnline: 6 },
        alerts: [],
        knowledgeStack: { status: 'ok' },
        nasServices: [{ host: 'flash', service: 'LanceDB', ok: true }],
        taskQueue: sampleQueue,
        powerMode: samplePower,
        checkedAt: 123456
      })
    }
  })

  const overview = await fake.call('supervisor.homelabOverview')
  assert.equal(overview.ok, true)
  assert.deepEqual(overview.taskQueue, sampleQueue)
  assert.deepEqual(overview.powerMode, samplePower)

  const pluginStatus = await fake.call('supervisor.pluginStatus', { profile: 'minimal' })
  assert.equal(pluginStatus.ok, true)
  assert.equal(pluginStatus.profile, 'minimal')
  assert.equal(pluginStatus.counts.total, 10)
  assert.equal(pluginStatus.counts.disabled, 8)

  // Live attached agentKernel takes precedence
  const liveFake = makeFakeOrca()
  registerHomelabHandlers({
    orca: liveFake.orca,
    trackDisposable: () => {},
    agentKernel: {
      getStatus: () => ({
        ok: true,
        mountedAt: 999,
        profile: 'full',
        counts: { active: 9, disabled: 0, failed: 0, total: 9 },
        bundles: []
      }),
      dumpConfig: () => ({ profile: 'full', layers: [], bundles: [] })
    }
  })
  const liveStatus = await liveFake.call('supervisor.pluginStatus', {})
  assert.equal(liveStatus.ok, true)
  assert.equal(liveStatus.mountedAt, 999)
  assert.equal(liveStatus.profile, 'full')
  assert.equal(liveStatus.counts.active, 9)

  // Error fallback in homelabOverview includes null taskQueue & powerMode
  const errFake = makeFakeOrca()
  registerHomelabHandlers({
    orca: errFake.orca,
    trackDisposable: () => {},
    homelabDeps: {
      fetchHomelabSummary: async () => {
        throw new Error('network down')
      }
    }
  })
  const errOverview = await errFake.call('supervisor.homelabOverview')
  assert.equal(errOverview.ok, false)
  assert.equal(errOverview.taskQueue, null)
  assert.equal(errOverview.powerMode, null)
})
