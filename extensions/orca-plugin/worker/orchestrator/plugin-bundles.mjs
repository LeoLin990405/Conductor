/**
 * worker/orchestrator/plugin-bundles.mjs — Canonical Conductor Capability Bundle Descriptors (v19.0.0)
 *
 * Keeps bundle `mount()` callbacks thin (delegating to `deps` passed in by the caller)
 * so this module NEVER imports `rpc-registry.mjs` and preserves a strict acyclic DAG:
 *   rpc-registry.mjs → homelab-rpc.mjs → plugin-bundles.mjs → plugin-kernel.mjs
 */

import { DEFAULT_PLUGIN_PATCH_PATH, createAgentKernel } from './plugin-kernel.mjs'

const BUNDLE_VERSION = '19.0.0'

const BUNDLE_SPECS = Object.freeze([
  Object.freeze({
    id: 'super-core',
    optional: false,
    defaultEnabled: true,
    requires: Object.freeze([]),
    provides: Object.freeze(['super.core', 'panel.super']),
    handlerKey: 'registerSuperHandlers'
  }),
  Object.freeze({
    id: 'supervisor-chat',
    optional: false,
    defaultEnabled: true,
    requires: Object.freeze(['super-core']),
    provides: Object.freeze(['supervisor.chat', 'supervisor.probeFleet']),
    handlerKey: 'registerSupervisorCoreHandlers'
  }),
  Object.freeze({
    id: 'homelab-os',
    optional: true,
    defaultEnabled: true,
    requires: Object.freeze(['super-core']),
    provides: Object.freeze([
      'supervisor.homelabOverview',
      'supervisor.homelabCall',
      'supervisor.knowledgeVectorRun',
      'supervisor.pluginStatus'
    ]),
    handlerKey: 'registerHomelabHandlers'
  }),
  Object.freeze({
    id: 'homelab-watchdog',
    optional: true,
    defaultEnabled: true,
    requires: Object.freeze(['super-core', 'homelab-os']),
    provides: Object.freeze([
      'supervisor.watchdogStatus',
      'supervisor.watchdogTick'
    ]),
    handlerKey: 'registerWatchdogHandlers'
  }),
  Object.freeze({
    id: 'memory-lifecycle',
    optional: true,
    defaultEnabled: true,
    requires: Object.freeze(['super-core']),
    provides: Object.freeze([
      'supervisor.memoryLifecycleStatus',
      'supervisor.memoryLifecycleProcess'
    ]),
    handlerKey: 'registerMemoryLifecycleHandlers'
  }),
  Object.freeze({
    id: 'skill-hub',
    optional: true,
    defaultEnabled: true,
    requires: Object.freeze(['super-core']),
    provides: Object.freeze(['skillHub.catalog', 'skillHub.manage']),
    handlerKey: 'registerSkillHubHandlers'
  }),
  Object.freeze({
    id: 'harness-profiles',
    optional: true,
    defaultEnabled: true,
    requires: Object.freeze(['super-core']),
    provides: Object.freeze(['harness.profiles', 'harness.manage']),
    handlerKey: 'registerHarnessHandlers'
  }),
  Object.freeze({
    id: 'okf',
    optional: true,
    defaultEnabled: true,
    requires: Object.freeze(['super-core']),
    provides: Object.freeze(['okf.status', 'okf.compile']),
    handlerKey: 'registerOkfHandlers'
  }),
  Object.freeze({
    id: 'auto-scheduler',
    optional: true,
    defaultEnabled: true,
    requires: Object.freeze(['super-core', 'supervisor-chat']),
    provides: Object.freeze(['scheduler.status', 'scheduler.manage']),
    handlerKey: 'registerSchedulerHandlers'
  }),
  Object.freeze({
    id: 'model-radar',
    optional: true,
    defaultEnabled: true,
    requires: Object.freeze(['super-core']),
    provides: Object.freeze(['modelRadar.status', 'modelRadar.arena']),
    handlerKey: 'registerModelRadarHandlers'
  })
])

export function createConductorBundles(deps = {}) {
  const safeDeps = deps && typeof deps === 'object' ? deps : {}
  return BUNDLE_SPECS.map((spec) => ({
    id: spec.id,
    version: BUNDLE_VERSION,
    optional: spec.optional,
    defaultEnabled: spec.defaultEnabled,
    requires: [...spec.requires],
    provides: [...spec.provides],
    mount(ctx, config) {
      const fn = safeDeps[spec.handlerKey]
      if (typeof fn === 'function') {
        return fn(ctx, config)
      }
      return undefined
    }
  }))
}

export async function buildDefaultKernelStatus(ctx = {}) {
  const profile = typeof ctx?.profile === 'string' && ctx.profile.trim() ? ctx.profile.trim() : 'default'
  const patchPath = ctx?.patchPath !== undefined ? ctx.patchPath : DEFAULT_PLUGIN_PATCH_PATH
  const kernel = createAgentKernel({
    bundles: createConductorBundles(),
    profile,
    patchPath,
    ...(ctx?.userPatch !== undefined ? { userPatch: ctx.userPatch } : {}),
    ...(Array.isArray(ctx?.overrides) ? { overrides: ctx.overrides } : {})
  })
  await kernel.mount({})
  return {
    ...kernel.getStatus(),
    readOnlySnapshot: true,
    config: kernel.dumpConfig()
  }
}
