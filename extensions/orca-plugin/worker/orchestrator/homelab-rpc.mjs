/**
 * worker/orchestrator/homelab-rpc.mjs — HomeLab OS & Async Memory Lifecycle Panel RPCs (v18.0.0)
 *
 * Extracted from `rpc-registry.mjs` to keep `rpc-registry.mjs <= 1400 LOC`.
 * Registers:
 *   - `supervisor.homelabOverview`       → dual-source HomeLab OS + NAS health summary
 *   - `supervisor.homelabCall`           → strict read-only allowlisted MCP tool call
 *   - `supervisor.memoryLifecycleStatus` → queue pending count + LanceDB health + decay preview
 *   - `supervisor.memoryLifecycleProcess`→ consolidation batch (defaults `dryRun: true`)
 *   - `supervisor.pluginStatus`          → DSH-style capability kernel config & mount status snapshot
 *
 * Note: `supervisor.probeFleet` is already registered in `rpc-registry.mjs` and upgraded
 * transparently by switching `supervisor-chat.mjs` default `fleetProber = probeFleetWithHomelabOs`.
 */

import {
  checkLanceDbHealth,
  consolidateMemoryBatch,
  createLanceDbClient,
  evaluateMemoryDecay,
  getMemoryQueuePath,
  loadMemoryQueue,
  redactSecretTokens
} from '../knowledge/index.mjs'
import {
  callHomelabMcpTool,
  fetchHomelabSummary,
  isHomelabToolAllowed,
  triggerKnowledgeVectorRun
} from '../runtime/index.mjs'
import { buildDefaultKernelStatus } from './plugin-bundles.mjs'
import { readMemoryHandoffStatus, runAutoMemoryHandoffCycle } from './auto-memory-handoff.mjs'
import { getWatchdogStatusSnapshot, pickWatchdogAgent } from './homelab-watchdog-service.mjs'
import { runWatchdogTick } from '../runtime/index.mjs'

function safeErrorText(err) {
  return redactSecretTokens(String(err?.message || err || 'Unknown error')).slice(0, 260)
}

function resolveMemoryDeps(ctx) {
  const deps = ctx?.homelabDeps && typeof ctx.homelabDeps === 'object' ? ctx.homelabDeps : {}
  return {
    baseDir: typeof ctx?.memoryBaseDir === 'string' && ctx.memoryBaseDir.trim() ? ctx.memoryBaseDir.trim() : undefined,
    fetchSummary: deps.fetchHomelabSummary ?? fetchHomelabSummary,
    callTool: deps.callHomelabMcpTool ?? callHomelabMcpTool,
    checkAllowed: deps.isHomelabToolAllowed ?? isHomelabToolAllowed,
    runVectorWorkflow: deps.triggerKnowledgeVectorRun ?? triggerKnowledgeVectorRun,
    checkLanceDb: deps.checkLanceDbHealth ?? checkLanceDbHealth,
    makeLanceDbClient: deps.createLanceDbClient ?? createLanceDbClient,
    loadQueue: deps.loadMemoryQueue ?? loadMemoryQueue,
    queuePathFor: deps.getMemoryQueuePath ?? getMemoryQueuePath,
    consolidate: deps.consolidateMemoryBatch ?? consolidateMemoryBatch,
    evaluateDecay: deps.evaluateMemoryDecay ?? evaluateMemoryDecay,
    loadMemoriesForDecay: typeof deps.loadMemoriesForDecay === 'function' ? deps.loadMemoriesForDecay : null
  }
}

export function registerHomelabHandlers(ctx) {
  const { orca, trackDisposable } = ctx
  const d = resolveMemoryDeps(ctx)

  trackDisposable(
    orca.panels.handle('supervisor.homelabOverview', async () => {
      try {
        const res = await d.fetchSummary()
        return {
          ok: Boolean(res?.ok),
          source: res?.source || 'unavailable',
          overview: res?.overview ?? null,
          alerts: Array.isArray(res?.alerts) ? res.alerts : [],
          knowledgeStack: res?.knowledgeStack ?? null,
          nasServices: Array.isArray(res?.nasServices) ? res.nasServices : [],
          taskQueue: res?.taskQueue ?? null,
          powerMode: res?.powerMode ?? null,
          checkedAt: typeof res?.checkedAt === 'number' ? res.checkedAt : Date.now(),
          error: res?.error ? safeErrorText(res.error) : null
        }
      } catch (err) {
        return {
          ok: false,
          source: 'unavailable',
          overview: null,
          alerts: [],
          knowledgeStack: null,
          nasServices: [],
          taskQueue: null,
          powerMode: null,
          checkedAt: Date.now(),
          error: safeErrorText(err)
        }
      }
    })
  )

  trackDisposable(
    orca.panels.handle('supervisor.pluginStatus', async (input) => {
      try {
        const status =
          ctx?.agentKernel && typeof ctx.agentKernel.getStatus === 'function'
            ? {
                ...ctx.agentKernel.getStatus(),
                ...(typeof ctx.agentKernel.dumpConfig === 'function'
                  ? { config: ctx.agentKernel.dumpConfig() }
                  : {})
              }
            : await buildDefaultKernelStatus({
                profile: input?.profile,
                patchPath: ctx?.pluginPatchPath
              })
        return {
          ok: true,
          ...status
        }
      } catch (err) {
        return {
          ok: false,
          profile: typeof input?.profile === 'string' ? input.profile : 'default',
          counts: { active: 0, disabled: 0, failed: 0, total: 0 },
          bundles: [],
          error: safeErrorText(err)
        }
      }
    })
  )

  trackDisposable(
    orca.panels.handle('supervisor.homelabCall', async (input) => {
      const tool = typeof input?.tool === 'string' ? input.tool.trim() : ''
      if (!d.checkAllowed(tool)) {
        return {
          ok: false,
          tool,
          data: null,
          latencyMs: 0,
          errorCode: 'TOOL_NOT_ALLOWLISTED',
          error: `Tool "${tool}" is not in HOMELAB_READONLY_TOOLS`
        }
      }
      const args = input?.args && typeof input.args === 'object' && !Array.isArray(input.args) ? input.args : {}
      try {
        const res = await d.callTool(tool, args)
        return {
          ...res,
          error: res?.error ? safeErrorText(res.error) : null
        }
      } catch (err) {
        return {
          ok: false,
          tool,
          data: null,
          latencyMs: 0,
          errorCode: 'HOMELAB_CALL_ERROR',
          error: safeErrorText(err)
        }
      }
    })
  )

  trackDisposable(
    orca.panels.handle('supervisor.knowledgeVectorRun', async (input) => {
      try {
        const res = await d.runVectorWorkflow({
          pipeline: input?.pipeline,
          scope: input?.scope
        })
        return {
          ...res,
          error: res?.error ? safeErrorText(res.error) : null
        }
      } catch (err) {
        return {
          ok: false,
          pipeline: typeof input?.pipeline === 'string' ? input.pipeline.trim() : '',
          scope: typeof input?.scope === 'string' ? input.scope.trim() : null,
          skipped: false,
          reason: null,
          data: null,
          latencyMs: 0,
          errorCode: 'VECTOR_RUN_ERROR',
          error: safeErrorText(err)
        }
      }
    })
  )

  trackDisposable(
    orca.panels.handle('supervisor.memoryLifecycleStatus', async (input) => {
      const baseDir =
        typeof input?.baseDir === 'string' && input.baseDir.trim() ? input.baseDir.trim() : d.baseDir
      let queuePath = ''
      let pending = 0
      let queueError = null
      let queueItems = []
      try {
        queuePath = d.queuePathFor(baseDir)
        queueItems = d.loadQueue(baseDir)
        pending = Array.isArray(queueItems) ? queueItems.length : 0
      } catch (err) {
        queueError = safeErrorText(err)
      }

      let lancedb = { ok: false, errorCode: 'LANCEDB_UNAVAILABLE', error: 'health check failed' }
      try {
        lancedb = await d.checkLanceDb()
      } catch (err) {
        lancedb = { ok: false, errorCode: 'LANCEDB_CHECK_ERROR', error: safeErrorText(err) }
      }

      let decay = null
      try {
        const candidates = Array.isArray(input?.memories)
          ? input.memories
          : d.loadMemoriesForDecay
            ? await d.loadMemoriesForDecay()
            : queueItems
        decay = d.evaluateDecay(Array.isArray(candidates) ? candidates : [], {
          nowMs: Date.now()
        })
      } catch (err) {
        decay = { keep: [], demote: [], archive: [], exempt: [], counts: { keep: 0, demote: 0, archive: 0, exempt: 0 }, error: safeErrorText(err) }
      }

      return {
        ok: true,
        queue: {
          pending,
          path: queuePath,
          ...(queueError ? { error: queueError } : {})
        },
        lancedb,
        decay,
        checkedAt: Date.now()
      }
    })
  )

  trackDisposable(
    orca.panels.handle('supervisor.memoryLifecycleProcess', async (input) => {
      const baseDir =
        typeof input?.baseDir === 'string' && input.baseDir.trim() ? input.baseDir.trim() : d.baseDir
      const dryRun = input?.dryRun !== false
      const maxBatch = Number.isFinite(Number(input?.maxBatch)) && Number(input.maxBatch) > 0
        ? Math.min(100, Math.floor(Number(input.maxBatch)))
        : 20
      const existingMemories = Array.isArray(input?.existingMemories) ? input.existingMemories : []

      let lanceDbClient = null
      try {
        const health = await d.checkLanceDb()
        if (health?.ok) {
          lanceDbClient = d.makeLanceDbClient()
        }
      } catch {
        lanceDbClient = null
      }

      try {
        return await d.consolidate({
          baseDir,
          existingMemories,
          lanceDbClient,
          dryRun,
          maxBatch
        })
      } catch (err) {
        return {
          ok: false,
          dryRun,
          processed: 0,
          remaining: 0,
          errorCode: 'CONSOLIDATE_ERROR',
          error: safeErrorText(err),
          counts: { skip: 0, merge: 0, supersede: 0, add: 0, withheld: 0, failed: 0 },
          decisions: [],
          links: [],
          semanticUsed: false
        }
      }
    })
  )

  trackDisposable(orca.panels.handle('supervisor.memoryHandoffStatus', async () => (
    readMemoryHandoffStatus({ memoryBaseDir: d.baseDir })
  )))

  trackDisposable(orca.panels.handle('supervisor.memoryHandoffRun', async (input) => (
    runAutoMemoryHandoffCycle({
      memoryBaseDir: d.baseDir,
      dryRun: input?.dryRun === true,
      dreamCheck: Boolean(input?.dreamCheck),
      vaultRoot: typeof ctx?.memfwVaultRoot === 'string' ? ctx.memfwVaultRoot : undefined,
      threadsBaseDir: typeof ctx?.threadsBaseDir === 'string' ? ctx.threadsBaseDir : undefined
    })
  )))

  trackDisposable(orca.panels.handle('supervisor.watchdogStatus', async () => (
    getWatchdogStatusSnapshot({
      callTool: d.callTool,
      policy: ctx?.getPolicy?.() || {},
      roster: ctx?.getRoster?.() || [],
      lastTick: ctx?.getWatchdogLastTick?.() || null
    })
  )))

  trackDisposable(orca.panels.handle('supervisor.watchdogTick', async (input) => (
    runWatchdogTick({
      dryRun: input?.dryRun !== false,
      mode: 'plan',
      agent: pickWatchdogAgent(ctx?.getRoster?.() || [], input?.agent),
      callTool: d.callTool
    })
  )))

  trackDisposable(orca.panels.handle('supervisor.confirmSwarmPlan', async (input) => (
    typeof ctx?.supervisorChat?.confirmSwarmPlan === 'function'
      ? ctx.supervisorChat.confirmSwarmPlan(input || {})
      : { ok: false, error: 'confirmSwarmPlan handler unavailable' }
  )))
}
