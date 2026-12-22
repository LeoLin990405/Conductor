/**
 * worker/orchestrator/model-arena-runner.mjs — Model Radar Service & Idle Arena State Machine (v12.6.0)
 *
 * Orchestrates read-only benchmark execution, FuguNano candidate/same-vendor promotion,
 * cross-process leased idle ticks, and runtime RPC wiring; delegates sandboxed oracle,
 * atomic 0600 storage, and multi-source discovery to `./model-arena-sandbox.mjs`.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  ARENA_BENCHMARK_TASKS,
  BENCHMARK_SUITE_VERSION,
  DEFAULT_EXPERIENCE_PATH,
  DEFAULT_MODEL_RADAR_CONFIG,
  DEFAULT_PLAYBOOK_PATH,
  buildModelCapabilityCard,
  checkModelRetryBackoff,
  computeArenaSuiteSha,
  diffModelCatalogSnapshot,
  evaluateArenaProtocolOutput,
  evaluateArenaReviewOutput,
  evaluateIdleArenaGate,
  extractPatchedModuleCode,
  inferVendorFromModelOrAgent,
  isModelEligibleForBenchmark,
  isValidBenchmarkCache,
  loadRoutingPlaybook,
  localDayStamp,
  promoteRoutingRule,
  recordModelBenchmarkFailureState,
  recordRoutingExperience,
  redactArenaDiagnostic,
  resolveBaselineModelForEntry,
  sanitizeCatalogForDisplay,
  sanitizeModelRadarConfig,
  saveRoutingPlaybook,
  scoreArenaTaskResult,
  validateArenaModelKey,
  verifyWorkerProvenance
} from '../decision/index.mjs'
import {
  MODEL_CATALOG_STORE_PATH,
  acquireCatalogLease,
  clearStaleReaperLock,
  collectLocalModelSources,
  defaultArenaWorkerRunner,
  isCatalogLeaseAlive,
  linkAbortSignals,
  loadModelCatalog,
  loadModelCatalogWithStatus,
  materializeArenaFixtures,
  probeLocalBridgeModels,
  probeNodePermissionSandbox,
  refreshCatalogLease,
  releaseCatalogLease,
  runIsolatedImplementOracle,
  saveModelCatalog,
  verifyCatalogLeaseOwner,
  withCatalogTransaction
} from './model-arena-sandbox.mjs'
import { CODEXBAR_SNAPSHOT_PATH, readQuotaMap } from './roster-quota.mjs'

export {
  MODEL_CATALOG_STORE_PATH,
  acquireCatalogLease,
  clearStaleReaperLock,
  collectLocalModelSources,
  defaultArenaWorkerRunner,
  loadModelCatalog,
  loadModelCatalogWithStatus,
  materializeArenaFixtures,
  probeLocalBridgeModels,
  probeNodePermissionSandbox,
  releaseCatalogLease,
  runIsolatedImplementOracle,
  saveModelCatalog,
  withCatalogTransaction
}

async function runSuiteForSingleModel(entry, { config, workerRunner, signal }) {
  const results = []
  for (const spec of ARENA_BENCHMARK_TASKS) {
    if (signal?.aborted) {
      return { aborted: true, results }
    }
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'conductor-arena-'))
    try {
      const meta = materializeArenaFixtures(fixtureDir)

      let runRes
      try {
        runRes = await workerRunner({
          agentId: entry.agentId,
          modelId: entry.modelId,
          vendor: entry.vendor,
          role: spec.role,
          mode: spec.mode,
          cwd: fixtureDir,
          prompt: spec.prompt,
          timeoutSec: config.perTaskTimeoutSec,
          signal
        })
      } catch (workerErr) {
        if (signal?.aborted || workerErr?.name === 'AbortError') {
          return { aborted: true, results }
        }
        runRes = {
          ok: false,
          exitCode: 1,
          errorCategory: 'worker_exception',
          error: redactArenaDiagnostic(workerErr?.message || workerErr, 140)
        }
      }

      if (signal?.aborted || runRes?.errorCategory === 'aborted') {
        return { aborted: true, results }
      }

      if (!runRes?.ok || Number(runRes?.exitCode) !== 0) {
        results.push(
          scoreArenaTaskResult(spec.id, {
            ok: false,
            exitCode: runRes?.exitCode ?? 1,
            elapsedMs: runRes?.elapsedMs,
            executionValid: false,
            errorCategory: runRes?.errorCategory || 'worker_failed',
            error: runRes?.error || 'worker_failed'
          })
        )
        continue
      }

      const provCheck = verifyWorkerProvenance(entry, runRes)
      if (!provCheck.ok) {
        results.push(
          scoreArenaTaskResult(spec.id, {
            ok: false,
            exitCode: 0,
            elapsedMs: runRes?.elapsedMs,
            executionValid: false,
            errorCategory: provCheck.reason || 'provenance_mismatch',
            error: `provenance mismatch: ${provCheck.reason}`
          })
        )
        continue
      }

      if (spec.id === 'arena_implement_fix') {
        const extracted = extractPatchedModuleCode(runRes?.output || '')
        if (!extracted.ok) {
          results.push(
            scoreArenaTaskResult(spec.id, {
              ok: true,
              exitCode: 0,
              elapsedMs: runRes?.elapsedMs,
              oraclePass: false,
              oracleScore: 0,
              executionValid: true,
              details: { extractFailed: true, reason: extracted.reason }
            })
          )
          continue
        }
        const oracle = await runIsolatedImplementOracle(fixtureDir, {
          candidateCode: extracted.code,
          expectedTestSha: meta.testSha256,
          signal
        })
        if (signal?.aborted || oracle.errorCategory === 'aborted') {
          return { aborted: true, results }
        }
        results.push(
          scoreArenaTaskResult(spec.id, {
            ok: true,
            exitCode: 0,
            elapsedMs: runRes?.elapsedMs,
            oraclePass: oracle.oraclePass,
            oracleScore: oracle.score,
            executionValid: oracle.executionValid,
            errorCategory: oracle.errorCategory,
            details: oracle.details
          })
        )
      } else if (spec.id === 'arena_review_bug_hunt') {
        const rev = evaluateArenaReviewOutput(runRes?.output || '')
        results.push(
          scoreArenaTaskResult(spec.id, {
            ok: true,
            exitCode: 0,
            elapsedMs: runRes?.elapsedMs,
            oraclePass: rev.oraclePass,
            oracleScore: rev.score,
            executionValid: true,
            details: rev.details
          })
        )
      } else {
        const proto = evaluateArenaProtocolOutput(runRes?.output || '')
        results.push(
          scoreArenaTaskResult(spec.id, {
            ok: true,
            exitCode: 0,
            elapsedMs: runRes?.elapsedMs,
            oraclePass: proto.oraclePass,
            oracleScore: proto.score,
            protocolValid: proto.protocolValid,
            executionValid: true,
            details: proto.details
          })
        )
      }
    } finally {
      fs.rmSync(fixtureDir, { recursive: true, force: true })
    }
  }
  return { aborted: false, results }
}

function resolveAuthoritativeRuleVendor(rule) {
  if (!rule || typeof rule !== 'object') return 'unknown'
  const explicitVendor = String(rule.vendor || '').trim().toLowerCase()
  if (explicitVendor && explicitVendor !== 'unknown' && explicitVendor !== 'multi') {
    return explicitVendor
  }
  // Correct argument order: (agentId, modelId)!
  const inferred = inferVendorFromModelOrAgent(rule.agentId || '', rule.model || '')
  return inferred || 'unknown'
}

/**
 * Stage `candidate` routing rules into FuguNano `routing-playbook.json` without ever overwriting
 * existing `trusted` rules (unless explicit `promotionMode === 'auto_same_vendor'`, `card.benchmarkValid`,
 * `card.verdict === 'strong_upgrade'`, `card.beatsBaseline === true`, AND every matching global trusted rule
 * for that role is unambiguously owned by the exact same vendor and agent!).
 */
export function applyArenaProposalsToPlaybook(
  card,
  { playbookPath, promotionMode = 'candidate', baselineEntry = null, now = Date.now() } = {}
) {
  if (
    !playbookPath ||
    !card ||
    card.benchmarkValid !== true ||
    !Array.isArray(card.candidateProposals) ||
    card.candidateProposals.length === 0
  ) {
    return { stagedRuleIds: [], promotedRuleIds: [] }
  }
  const existingPb = loadRoutingPlaybook({ playbookPath }) || {
    updatedAt: now,
    engine: 'model-arena',
    sampleCount: 0,
    insights: [],
    rules: [],
    recommendations: {}
  }
  const rules = Array.isArray(existingPb.rules) ? [...existingPb.rules] : []
  const stagedRuleIds = []
  const promotedRuleIds = []

  for (const prop of card.candidateProposals) {
    if (!prop?.agentId || !prop?.role) continue
    const dup = rules.find(
      (r) =>
        r &&
        r.role === prop.role &&
        r.scope === 'global' &&
        r.agentId === prop.agentId &&
        String(r.model || '') === String(prop.model || '') &&
        (r.status === 'candidate' || r.status === 'trusted')
    )
    let ruleObj = dup
    if (!ruleObj) {
      ruleObj = {
        id: `rule_arena_${crypto.randomBytes(4).toString('hex')}`,
        scope: 'global',
        repo: '*',
        role: prop.role,
        agentId: prop.agentId,
        vendor: prop.vendor || card.vendor || 'unknown',
        model: prop.model || '',
        effort: prop.effort || 'auto',
        context: prop.context || 'auto',
        status: 'candidate',
        supersededBy: null,
        source: 'model-arena',
        reason: prop.reason || '',
        verifiedHits: card.passedCount || 0,
        totalHits: card.totalTasks || 3,
        createdAt: now,
        updatedAt: now,
        promotedAt: null,
        promotedBy: null
      }
      rules.push(ruleObj)
      stagedRuleIds.push(ruleObj.id)
    } else {
      ruleObj.reason = prop.reason || ruleObj.reason
      ruleObj.updatedAt = now
      stagedRuleIds.push(ruleObj.id)
    }
  }

  saveRoutingPlaybook(
    {
      ...existingPb,
      updatedAt: now,
      rules
    },
    { playbookPath }
  )

  const targetVendor = String(card.vendor || '').trim().toLowerCase()
  const canAutoPromoteSameVendor =
    promotionMode === 'auto_same_vendor' &&
    card.benchmarkValid === true &&
    card.verdict === 'strong_upgrade' &&
    card.beatsBaseline === true &&
    Boolean(targetVendor && targetVendor !== 'unknown' && targetVendor !== 'multi') &&
    Boolean(baselineEntry && String(baselineEntry.vendor || '').toLowerCase() === targetVendor)

  if (canAutoPromoteSameVendor) {
    const freshPb = loadRoutingPlaybook({ playbookPath })
    for (const ruleId of stagedRuleIds) {
      const rule = freshPb?.rules?.find((r) => r.id === ruleId)
      if (!rule || rule.status === 'trusted') continue
      // Enumerate ALL trusted rules that `promoteRoutingRule` would supersede
      const matchingTrusted = (freshPb?.rules || []).filter(
        (r) =>
          r &&
          r.id !== rule.id &&
          r.status === 'trusted' &&
          r.scope === rule.scope &&
          r.role === rule.role &&
          String(r.repo || '*').toLowerCase() === String(rule.repo || '*').toLowerCase()
      )
      // Reject if conflicting multiple trusted rules exist
      if (matchingTrusted.length > 1) continue
      // Reject if ANY affected trusted rule has unknown vendor, different vendor, or different agent
      const hasIncompatibleTrusted = matchingTrusted.some((tr) => {
        const trVendor = resolveAuthoritativeRuleVendor(tr)
        if (!trVendor || trVendor === 'unknown' || trVendor === 'multi') return true
        if (trVendor !== targetVendor) return true
        if (tr.agentId !== baselineEntry.agentId && tr.agentId !== card.agentId) return true
        return false
      })
      if (hasIncompatibleTrusted) continue
      const res = promoteRoutingRule(ruleId, { playbookPath, promotedBy: 'model-arena-auto' })
      if (res?.ok) promotedRuleIds.push(ruleId)
    }
  }

  return { stagedRuleIds, promotedRuleIds }
}

/**
 * Execute an isolated A/B micro-benchmark for `targetEntry` (reusing validated cached baseline scores
 * when complete and matching `BENCHMARK_SUITE_VERSION + suiteSha`).
 */
export async function runIdleModelBenchmark({
  targetEntry,
  baselineEntry = null,
  config = DEFAULT_MODEL_RADAR_CONFIG,
  workerRunner = defaultArenaWorkerRunner,
  signal = null,
  experiencePath = null,
  playbookPath = null,
  verifyLeaseFn = null,
  nowFn = () => Date.now(),
  now = null
} = {}) {
  const cfg = sanitizeModelRadarConfig(config)
  const suiteSha = computeArenaSuiteSha()
  const readClock = () => (typeof nowFn === 'function' ? Number(nowFn()) : Number(now) || Date.now())

  const targetRun = await runSuiteForSingleModel(targetEntry, { config: cfg, workerRunner, signal })
  if (targetRun.aborted || signal?.aborted) {
    return { ok: false, aborted: true, reason: 'aborted_by_user_activity' }
  }
  const targetExecutionValid =
    Array.isArray(targetRun.results) &&
    targetRun.results.length === ARENA_BENCHMARK_TASKS.length &&
    targetRun.results.every((r) => r && r.executionValid === true && r.outcome !== 'invalid')

  let baselineResults = []
  let baselineUpdated = null
  let baselineRanFresh = false
  let baselineExecutionValid = true
  if (baselineEntry) {
    if (isValidBenchmarkCache(baselineEntry.benchmark, BENCHMARK_SUITE_VERSION, suiteSha)) {
      baselineResults = baselineEntry.benchmark.results
    } else {
      baselineRanFresh = true
      const baseRun = await runSuiteForSingleModel(baselineEntry, { config: cfg, workerRunner, signal })
      if (baseRun.aborted || signal?.aborted) {
        return { ok: false, aborted: true, reason: 'aborted_by_user_activity' }
      }
      baselineResults = baseRun.results
      const baseCompletedAt = readClock()
      const baseCard = buildModelCapabilityCard({
        modelEntry: baselineEntry,
        baselineEntry: null,
        modelResults: baselineResults,
        now: baseCompletedAt,
        suiteVersion: BENCHMARK_SUITE_VERSION
      })
      baselineExecutionValid = Boolean(baseCard.benchmarkValid)
      // Only persist baseline cache if ALL 3 tasks executed validly!
      if (baseCard.benchmarkValid) {
        baselineUpdated = {
          suiteVersion: BENCHMARK_SUITE_VERSION,
          suiteSha,
          benchmarkValid: true,
          completedAt: baseCompletedAt,
          results: baselineResults,
          card: baseCard
        }
      }
    }
  }

  const completedAt = readClock()
  const card = buildModelCapabilityCard({
    modelEntry: targetEntry,
    baselineEntry,
    modelResults: targetRun.results,
    baselineResults,
    now: completedAt,
    suiteVersion: BENCHMARK_SUITE_VERSION
  })

  if (signal?.aborted) {
    return { ok: false, aborted: true, reason: 'aborted_by_user_activity' }
  }
  if (typeof verifyLeaseFn === 'function' && !verifyLeaseFn()) {
    return { ok: false, aborted: true, reason: 'lease_ownership_lost' }
  }

  // Only feed FuguNano ledger & playbook when the run is fully valid AND lease ownership still holds!
  let playbookOutcome = { stagedRuleIds: [], promotedRuleIds: [] }
  if (card.benchmarkValid) {
    if (experiencePath) {
      for (const r of targetRun.results) {
        if (!r.executionValid) continue
        const spec = ARENA_BENCHMARK_TASKS.find((t) => t.id === r.taskId)
        if (!spec) continue
        try {
          recordRoutingExperience(
            {
              evidenceTier: 'warmstart_benchmark',
              suiteId: `${BENCHMARK_SUITE_VERSION}:${spec.id}`,
              role: spec.role,
              repo: 'model-arena',
              agentId: targetEntry.agentId,
              vendor: targetEntry.vendor,
              model: targetEntry.modelId,
              ok: r.pass,
              testsPassed: spec.id === 'arena_implement_fix' ? r.pass : undefined,
              elapsedMs: Math.round((r.latencySec || 0) * 1000),
              note: `model_arena_benchmark (${BENCHMARK_SUITE_VERSION}, score=${r.score})`
            },
            { ledgerPath: experiencePath }
          )
        } catch {
          // fail-open on experience ledger append
        }
      }
    }

    playbookOutcome = applyArenaProposalsToPlaybook(card, {
      playbookPath,
      promotionMode: cfg.promotionMode,
      baselineEntry,
      now: completedAt
    })
  }

  return {
    ok: card.benchmarkValid,
    aborted: false,
    benchmarkValid: card.benchmarkValid,
    targetExecutionValid,
    baselineExecutionValid,
    baselineRanFresh,
    completedAt,
    suiteVersion: BENCHMARK_SUITE_VERSION,
    suiteSha,
    results: targetRun.results,
    baselineUpdated,
    card,
    playbookOutcome
  }
}

/**
 * Stateful Model Radar & Idle Arena controller for `worker/main.mjs`, `scheduler.mjs`, and `rpc-registry.mjs`.
 *
 * Daily cap semantics: counts verified benchmark completions on the completion's local calendar day
 * (`localDayStamp(completedAt)`). Aborted, crashed, or invalid runs do NOT consume daily budget.
 */
export function createModelRadarService({
  superAgent = null,
  getSupervisorBusyState = null,
  catalogPath = MODEL_CATALOG_STORE_PATH,
  quotaSnapshotPath = CODEXBAR_SNAPSHOT_PATH,
  experiencePath = DEFAULT_EXPERIENCE_PATH,
  playbookPath = DEFAULT_PLAYBOOK_PATH,
  fetchImpl = globalThis.fetch,
  workerRunner = defaultArenaWorkerRunner,
  extraProbes = [],
  nowFn = () => Date.now(),
  onNotify = null,
  onChange = null
} = {}) {
  const readClock = () => Number(nowFn()) || Date.now()
  const initialLoad = loadModelCatalogWithStatus(catalogPath)
  let catalog = initialLoad.catalog
  let catalogHealthy = initialLoad.ok
  let lastCatalogError = initialLoad.error
  let lastUserActivityAt = readClock()
  let benchmarkInFlight = null
  let activeAbort = null
  let activeBenchmarkKey = null
  let activeOperationId = null
  const recentOperations = []
  let stopped = false
  const serviceAbort = new AbortController()

  function upsertOperationRecord(record) {
    const idx = recentOperations.findIndex((o) => o.operationId === record.operationId)
    if (idx >= 0) recentOperations[idx] = { ...recentOperations[idx], ...record }
    else recentOperations.unshift({ ...record })
    if (recentOperations.length > 20) recentOperations.length = 20
  }

  function recoverAbandonedBenchmarksOnLoad(targetCatalog) {
    if (!targetCatalog?.models || isCatalogLeaseAlive(catalogPath)) return false
    let mutated = false
    for (const [key, entry] of Object.entries(targetCatalog.models)) {
      if (entry && entry.status === 'benchmarking') {
        targetCatalog.models[key] = {
          ...entry,
          status: entry.preBenchmarkStatus || 'new_untested',
          preBenchmarkStatus: undefined
        }
        mutated = true
      }
    }
    return mutated
  }

  // Startup recovery runs exclusively inside the catalog transaction lock (R3-P1-02)
  // so it reloads the authoritative disk state and never overwrites concurrent writers!
  if (catalogHealthy && !initialLoad.missing) {
    const hasAbandoned = Object.values(catalog.models || {}).some((m) => m && m.status === 'benchmarking')
    if (hasAbandoned) {
      withCatalogTransaction(catalogPath, ({ verifyTxOwner }) => {
        const fresh = loadModelCatalogWithStatus(catalogPath)
        if (!fresh.ok) {
          catalogHealthy = false
          lastCatalogError = fresh.error
          return { ok: false, error: fresh.error }
        }
        if (fresh.missing) return { ok: true }
        const mutated = recoverAbandonedBenchmarksOnLoad(fresh.catalog)
        if (!mutated) {
          catalog = fresh.catalog
          return { ok: true }
        }
        if (!verifyTxOwner()) return { ok: false, error: 'tx_ownership_lost' }
        try {
          catalog = saveModelCatalog(fresh.catalog, catalogPath)
          catalogHealthy = true
          lastCatalogError = null
          return { ok: true }
        } catch (err) {
          catalogHealthy = false
          lastCatalogError = redactArenaDiagnostic(err?.message || 'persist_error', 120)
          return { ok: false, error: lastCatalogError }
        }
      })
    }
  }

  function getSnapshot() {
    const view = sanitizeCatalogForDisplay(catalog)
    const models = Object.values(view.models || {})
    const untestedCount = models.filter((m) => m.status === 'new_untested' && !m.dismissedAt).length
    const benchmarkedCount = models.filter((m) => m.status === 'benchmarked').length
    const deprecatedCount = models.filter((m) => m.status === 'deprecated').length
    return {
      schemaVersion: catalog.schemaVersion,
      catalogPath,
      catalogHealthy,
      lastCatalogError,
      updatedAt: catalog.updatedAt,
      lastScanAt: catalog.lastScanAt,
      scanCount: catalog.scanCount || 0,
      config: { ...catalog.config },
      dailyStats: { ...(catalog.dailyStats || { day: localDayStamp(), count: 0 }) },
      benchmarking: Boolean(benchmarkInFlight),
      activeBenchmarkKey,
      activeOperationId,
      recentOperations: recentOperations.map((o) => ({ ...o })),
      lastUserActivityAt,
      counts: {
        total: models.length,
        untested: untestedCount,
        benchmarked: benchmarkedCount,
        deprecated: deprecatedCount
      },
      models,
      recentEvents: [...(view.recentEvents || [])].slice(0, 30)
    }
  }

  function emitChange() {
    if (typeof onChange === 'function') {
      try {
        onChange(getSnapshot())
      } catch {
        // ignore listener failure
      }
    }
  }

  function persistAndEmit() {
    try {
      catalog = saveModelCatalog(catalog, catalogPath)
      catalogHealthy = true
      lastCatalogError = null
      emitChange()
      return { ok: true, error: null }
    } catch (err) {
      const cleanErr = redactArenaDiagnostic(err?.message || 'catalog_persist_failed', 120)
      catalogHealthy = false
      lastCatalogError = cleanErr
      emitChange()
      return { ok: false, error: cleanErr }
    }
  }

  function reloadFromDiskIfHealthy() {
    const loaded = loadModelCatalogWithStatus(catalogPath)
    if (!loaded.ok) {
      catalogHealthy = false
      lastCatalogError = loaded.error
      return { ok: false, error: loaded.error }
    }
    if (!loaded.missing) {
      recoverAbandonedBenchmarksOnLoad(loaded.catalog)
      catalog = loaded.catalog
    }
    catalogHealthy = true
    lastCatalogError = null
    return { ok: true, error: null }
  }

  function notifyUserActivity(now = Date.now()) {
    lastUserActivityAt = Number(now) || Date.now()
    if (activeAbort) {
      try {
        activeAbort.abort(new Error('user_activity'))
      } catch {
        // ignore
      }
    }
  }

  function mutateCatalogTx(mutatorFn) {
    const txRes = withCatalogTransaction(catalogPath, ({ verifyTxOwner }) => {
      const loaded = loadModelCatalogWithStatus(catalogPath)
      if (!loaded.ok) {
        catalogHealthy = false
        lastCatalogError = loaded.error
        return { ok: false, error: loaded.error }
      }
      const working = loaded.missing ? catalog : loaded.catalog
      if (!loaded.missing) recoverAbandonedBenchmarksOnLoad(working)
      const outcome = mutatorFn(working)
      if (!outcome || outcome.abort) {
        return { ok: false, error: outcome?.error || 'mutation_aborted', meta: outcome?.meta || null }
      }
      if (!verifyTxOwner()) {
        return { ok: false, error: 'tx_ownership_lost', meta: outcome.meta || null }
      }
      const nextCat = outcome.nextCatalog || working
      try {
        catalog = saveModelCatalog(nextCat, catalogPath)
        catalogHealthy = true
        lastCatalogError = null
        return { ok: true, error: null, meta: outcome.meta || null }
      } catch (err) {
        const cleanErr = redactArenaDiagnostic(err?.message || 'catalog_persist_failed', 120)
        catalogHealthy = false
        lastCatalogError = cleanErr
        return { ok: false, error: cleanErr, meta: outcome.meta || null }
      }
    })
    emitChange()
    return txRes
  }

  async function scanModels({ force = false, now = null } = {}) {
    const scanStartAt = now !== null && now !== undefined ? Number(now) : readClock()
    if (stopped) return { ok: false, skipped: true, reason: 'service_stopped', snapshot: getSnapshot() }
    if (!force && catalog.lastScanAt && scanStartAt - catalog.lastScanAt < 60_000) {
      return { ok: true, skipped: true, reason: 'recently_scanned', snapshot: getSnapshot() }
    }
    const reload = reloadFromDiskIfHealthy()
    if (!reload.ok) {
      return { ok: false, error: reload.error, snapshot: getSnapshot() }
    }
    if (force && typeof superAgent?.refreshEnvironment === 'function') {
      await superAgent.refreshEnvironment(true).catch(() => {})
    }
    if (stopped || serviceAbort.signal.aborted) {
      return { ok: false, skipped: true, reason: 'service_stopped', snapshot: getSnapshot() }
    }
    const { discovered, completedSources } = await collectLocalModelSources({
      superAgent,
      config: catalog.config,
      fetchImpl,
      extraProbes,
      signal: serviceAbort.signal
    })
    if (stopped || serviceAbort.signal.aborted) {
      return { ok: false, skipped: true, reason: 'service_stopped', snapshot: getSnapshot() }
    }

    // Reload authoritative catalog inside `.txlock` immediately before applying discovery diff (R2-P1-04)!
    const commitAt = now !== null && now !== undefined ? Number(now) : readClock()
    const tx = mutateCatalogTx((latestCatalog) => {
      const diff = diffModelCatalogSnapshot(latestCatalog, discovered, {
        now: commitAt,
        completedSources,
        isFullScan: completedSources.size > 0
      })
      return { nextCatalog: diff.nextCatalog, meta: diff }
    })
    if (!tx.ok) {
      return {
        ok: false,
        error: tx.error,
        events: tx.meta?.events || null,
        pendingBenchmarkKeys: tx.meta?.pendingBenchmarkKeys || [],
        discoveredCount: discovered.length,
        snapshot: getSnapshot()
      }
    }

    const { events, pendingBenchmarkKeys } = tx.meta
    const newlyFound = [...events.upgraded, ...events.discovered]
    if (newlyFound.length > 0 && typeof onNotify === 'function') {
      const preview = newlyFound
        .slice(0, 3)
        .map((e) => `${e.agentId}:${e.modelId}`)
        .join('、')
      onNotify(
        `Model Radar 发现 ${newlyFound.length} 个新模型`,
        `${preview}${newlyFound.length > 3 ? ' 等' : ''}（将在闲时自动进行隔离微基准评测）`
      )
    }

    return {
      ok: true,
      events,
      completedSources: [...completedSources],
      pendingBenchmarkKeys,
      discoveredCount: discovered.length,
      snapshot: getSnapshot()
    }
  }

  function startBenchmarkExecution(
    targetKey,
    baselineKey,
    { now = null, force = false, enforceDailyCap = false, respectGateBaseline = false } = {}
  ) {
    const startAt = now !== null && now !== undefined ? Number(now) : readClock()
    if (stopped) {
      return { ok: false, accepted: false, skipped: true, reason: 'service_stopped', snapshot: getSnapshot() }
    }
    if (benchmarkInFlight) {
      return {
        ok: false,
        accepted: false,
        skipped: true,
        reason: 'benchmark_already_running',
        activeBenchmarkKey,
        activeOperationId,
        snapshot: getSnapshot()
      }
    }

    const ownerId = `op_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`
    const lease = acquireCatalogLease(catalogPath, { ownerId, modelKey: targetKey, now: startAt })
    if (!lease.ok) {
      return {
        ok: false,
        accepted: false,
        skipped: true,
        reason: lease.reason || 'cross_process_lock_held',
        error: lease.error || null,
        snapshot: getSnapshot()
      }
    }

    // Atomically validate + persist `status: 'benchmarking'` BEFORE dispatching any worker (R2-P2-04)!
    const suiteSha = computeArenaSuiteSha()
    let targetEntry = null
    let baselineEntry = null
    let prevStatus = 'new_untested'
    let skipResult = null

    const startTx = mutateCatalogTx((latestCatalog) => {
      if (!Object.hasOwn(latestCatalog.models, targetKey)) {
        return { abort: true, error: `找不到模型 ${targetKey}` }
      }
      if (enforceDailyCap) {
        const todayKey = localDayStamp(startAt)
        const dailyUsed = latestCatalog.dailyStats?.day === todayKey ? Number(latestCatalog.dailyStats.count || 0) : 0
        if (dailyUsed >= latestCatalog.config.maxDailyBenchmarks) {
          skipResult = { ok: true, skipped: true, reason: 'daily_benchmark_cap_reached' }
          return { abort: true, error: 'daily_benchmark_cap_reached' }
        }
      }
      const curTarget = latestCatalog.models[targetKey]
      if (!force && isValidBenchmarkCache(curTarget.benchmark, BENCHMARK_SUITE_VERSION, suiteSha)) {
        skipResult = { ok: true, skipped: true, reason: 'already_benchmarked', card: curTarget.benchmark.card }
        return { abort: true, error: 'already_benchmarked' }
      }
      targetEntry = { ...curTarget }
      if (baselineKey && Object.hasOwn(latestCatalog.models, baselineKey)) {
        const candBase = latestCatalog.models[baselineKey]
        const baseCached = isValidBenchmarkCache(candBase.benchmark, BENCHMARK_SUITE_VERSION, suiteSha)
        const baseBlocked =
          respectGateBaseline &&
          !baseCached &&
          checkModelRetryBackoff(candBase, {
            now: startAt,
            suiteSha,
            maxAutoRetryAttempts: latestCatalog.config?.maxAutoRetryAttempts
          }).blocked
        baselineEntry = baseBlocked ? null : { ...candBase }
      } else if (respectGateBaseline) {
        // Gate explicitly selected target-only execution (e.g., baseline blocked by quota/retry) -> NEVER re-resolve!
        baselineEntry = null
      } else {
        baselineEntry = resolveBaselineModelForEntry(curTarget, latestCatalog.models, {
          suiteVersion: BENCHMARK_SUITE_VERSION,
          suiteSha,
          now: startAt,
          maxAutoRetryAttempts: latestCatalog.config?.maxAutoRetryAttempts,
          respectRetryBackoff: true
        })
      }
      prevStatus = curTarget.status === 'benchmarking' ? curTarget.preBenchmarkStatus || 'new_untested' : curTarget.status
      latestCatalog.models[targetKey] = {
        ...curTarget,
        status: 'benchmarking',
        preBenchmarkStatus: prevStatus
      }
      // Set in-flight markers right before save so `emitChange()` sees `benchmarking: true`!
      activeBenchmarkKey = targetKey
      activeOperationId = ownerId
      benchmarkInFlight = true
      return { nextCatalog: latestCatalog }
    })

    if (!startTx.ok) {
      activeBenchmarkKey = null
      activeOperationId = null
      benchmarkInFlight = null
      releaseCatalogLease(lease.lockPath, ownerId)
      if (skipResult) {
        return { ...skipResult, accepted: false, snapshot: getSnapshot() }
      }
      return { ok: false, accepted: false, error: startTx.error, snapshot: getSnapshot() }
    }

    const ac = new AbortController()
    const linked = linkAbortSignals([serviceAbort.signal, ac.signal])
    activeAbort = ac
    upsertOperationRecord({
      operationId: ownerId,
      modelKey: targetEntry.key,
      status: 'running',
      startedAt: startAt,
      completedAt: null,
      ok: null,
      error: null
    })

    // Periodic lease heartbeat so legitimate long runs (>30m) refresh heartbeatAt cleanly
    const heartbeatTimer = setInterval(() => {
      refreshCatalogLease(lease.lockPath, ownerId, readClock())
    }, 60_000)
    heartbeatTimer.unref?.()

    function clearInFlight() {
      if (activeAbort === ac) activeAbort = null
      if (activeBenchmarkKey === targetEntry.key) activeBenchmarkKey = null
      if (activeOperationId === ownerId) activeOperationId = null
      if (benchmarkInFlight === runPromise || benchmarkInFlight === true) benchmarkInFlight = null
    }

    const mutateCatalogIfLeaseOwned = (mutator) =>
      mutateCatalogTx((latestCatalog) => {
        if (!verifyCatalogLeaseOwner(lease.lockPath, ownerId)) {
          return { abort: true, error: 'lease_ownership_lost' }
        }
        return mutator(latestCatalog)
      })

    const runPromise = (async () => {
      try {
        const res = await runIdleModelBenchmark({
          targetEntry,
          baselineEntry,
          config: catalog.config,
          workerRunner,
          signal: linked.controller.signal,
          experiencePath,
          playbookPath,
          verifyLeaseFn: () => verifyCatalogLeaseOwner(lease.lockPath, ownerId),
          nowFn: readClock
        })

        // Verify we still hold the cross-process lease before committing any state (R2-P1-05)
        if (!verifyCatalogLeaseOwner(lease.lockPath, ownerId)) {
          clearInFlight()
          upsertOperationRecord({
            operationId: ownerId,
            status: 'aborted',
            completedAt: readClock(),
            ok: false,
            error: 'lease_ownership_lost'
          })
          emitChange()
          return { ok: false, aborted: true, operationId: ownerId, reason: 'lease_ownership_lost', snapshot: getSnapshot() }
        }

        const wasAborted = Boolean(res.aborted || linked.controller.signal.aborted || stopped)
        if (wasAborted) {
          clearInFlight()
          const saved = mutateCatalogIfLeaseOwned((latestCatalog) => {
            if (Object.hasOwn(latestCatalog.models, targetEntry.key)) {
              latestCatalog.models[targetEntry.key] = {
                ...latestCatalog.models[targetEntry.key],
                status: prevStatus || 'new_untested',
                preBenchmarkStatus: undefined
              }
            }
            return { nextCatalog: latestCatalog }
          })
          const reason =
            saved.error === 'lease_ownership_lost'
              ? 'lease_ownership_lost'
              : stopped
                ? 'service_stopped'
                : res.reason || 'aborted_by_user_activity'
          upsertOperationRecord({
            operationId: ownerId,
            status: 'aborted',
            completedAt: readClock(),
            ok: false,
            error: reason
          })
          return {
            ok: false,
            aborted: true,
            operationId: ownerId,
            reason,
            ...(saved.ok || saved.error === 'lease_ownership_lost' ? {} : { persistError: saved.error }),
            snapshot: getSnapshot()
          }
        }

        if (!res.benchmarkValid) {
          const failedAt = readClock()
          const targetFailed = res.targetExecutionValid === false
          const baselineFailed = Boolean(baselineEntry && res.baselineRanFresh && res.baselineExecutionValid === false)
          const activeSuiteSha = res.suiteSha || computeArenaSuiteSha()
          clearInFlight()
          const saved = mutateCatalogIfLeaseOwned((latestCatalog) => {
            if (Object.hasOwn(latestCatalog.models, targetEntry.key)) {
              const cur = latestCatalog.models[targetEntry.key]
              if (targetFailed) {
                const failState = recordModelBenchmarkFailureState(cur, {
                  now: failedAt,
                  suiteSha: activeSuiteSha,
                  retryCooldownMinutes: latestCatalog.config?.retryCooldownMinutes
                })
                latestCatalog.models[targetEntry.key] = {
                  ...cur,
                  status: prevStatus || 'new_untested',
                  preBenchmarkStatus: undefined,
                  lastBenchmarkError: redactArenaDiagnostic(res.card?.verdictLabel || 'invalid_run', 140),
                  ...failState
                }
              } else {
                // R21-P2-01: healthy target MUST NOT inherit retry failure budget when only the uncached baseline failed!
                latestCatalog.models[targetEntry.key] = {
                  ...cur,
                  status: prevStatus || 'new_untested',
                  preBenchmarkStatus: undefined
                }
              }
            }
            if (baselineEntry && Object.hasOwn(latestCatalog.models, baselineEntry.key)) {
              const curBase = latestCatalog.models[baselineEntry.key]
              if (baselineFailed) {
                const baseFailState = recordModelBenchmarkFailureState(curBase, {
                  now: failedAt,
                  suiteSha: activeSuiteSha,
                  retryCooldownMinutes: latestCatalog.config?.retryCooldownMinutes
                })
                latestCatalog.models[baselineEntry.key] = {
                  ...curBase,
                  lastBenchmarkError: 'invalid_baseline_run',
                  ...baseFailState
                }
              } else if (res.baselineUpdated) {
                latestCatalog.models[baselineEntry.key] = {
                  ...curBase,
                  status: 'benchmarked',
                  preBenchmarkStatus: undefined,
                  lastBenchmarkError: null,
                  failedAttempts: 0,
                  lastFailedAt: null,
                  nextRetryAfter: null,
                  failedSuiteSha: null,
                  benchmark: res.baselineUpdated
                }
              }
            }
            return { nextCatalog: latestCatalog }
          })
          upsertOperationRecord({
            operationId: ownerId,
            status: 'failed',
            completedAt: readClock(),
            ok: false,
            error: saved.ok ? 'invalid_benchmark_run' : saved.error
          })
          return {
            ok: false,
            operationId: ownerId,
            benchmarkValid: false,
            targetExecutionValid: res.targetExecutionValid,
            baselineExecutionValid: res.baselineExecutionValid,
            card: res.card,
            error: saved.ok ? 'invalid_benchmark_run' : saved.error,
            snapshot: getSnapshot()
          }
        }

        // Daily cap is accounted on ACTUAL completion clock (`readClock()` -> `localDayStamp(completedAt)`) (R2-P2-03)!
        const completedAt = Number(res.completedAt) || readClock()
        const today = localDayStamp(completedAt)

        clearInFlight()
        const saved = mutateCatalogIfLeaseOwned((latestCatalog) => {
          const prevDaily = latestCatalog.dailyStats?.day === today ? Number(latestCatalog.dailyStats.count || 0) : 0
          latestCatalog.dailyStats = { day: today, count: prevDaily + 1 }

          if (baselineEntry && res.baselineUpdated && Object.hasOwn(latestCatalog.models, baselineEntry.key)) {
            latestCatalog.models[baselineEntry.key] = {
              ...latestCatalog.models[baselineEntry.key],
              status: 'benchmarked',
              preBenchmarkStatus: undefined,
              failedAttempts: 0,
              lastFailedAt: null,
              nextRetryAfter: null,
              failedSuiteSha: null,
              benchmark: res.baselineUpdated
            }
          }

          if (Object.hasOwn(latestCatalog.models, targetEntry.key)) {
            latestCatalog.models[targetEntry.key] = {
              ...latestCatalog.models[targetEntry.key],
              status: 'benchmarked',
              preBenchmarkStatus: undefined,
              lastBenchmarkError: null,
              failedAttempts: 0,
              lastFailedAt: null,
              nextRetryAfter: null,
              failedSuiteSha: null,
              benchmark: {
                suiteVersion: res.suiteVersion,
                suiteSha: res.suiteSha,
                benchmarkValid: true,
                completedAt,
                baselineKey: baselineEntry?.key || null,
                results: res.results,
                card: res.card,
                playbookOutcome: res.playbookOutcome
              }
            }
          }
          latestCatalog.recentEvents = [
            {
              type: 'model.benchmarked',
              at: completedAt,
              key: targetEntry.key,
              agentId: targetEntry.agentId,
              vendor: targetEntry.vendor,
              modelId: targetEntry.modelId,
              suiteVersion: res.suiteVersion,
              suiteSha: res.suiteSha,
              overallScore: res.card.overallScore,
              verdict: res.card.verdict,
              recommendedRoles: res.card.recommendedRoles
            },
            ...(latestCatalog.recentEvents || [])
          ].slice(0, 60)
          return { nextCatalog: latestCatalog }
        })

        upsertOperationRecord({
          operationId: ownerId,
          status: saved.ok ? 'completed' : 'failed',
          completedAt,
          ok: saved.ok,
          error: saved.ok ? null : saved.error,
          verdict: res.card?.verdict || null,
          overallScore: res.card?.overallScore ?? null
        })

        if (!saved.ok) {
          return {
            ok: false,
            operationId: ownerId,
            error: saved.error,
            card: res.card,
            playbookOutcome: res.playbookOutcome,
            snapshot: getSnapshot()
          }
        }

        if (typeof onNotify === 'function') {
          onNotify(
            `新模型闲时评测完成：${targetEntry.agentId}:${targetEntry.modelId}`,
            `${res.card.verdictLabel} · 总分 ${res.card.overallScore}/100 · 推荐角色：${res.card.recommendedRoles.join(' / ') || '暂不推荐'}`
          )
        }
        return {
          ok: true,
          operationId: ownerId,
          card: res.card,
          playbookOutcome: res.playbookOutcome,
          snapshot: getSnapshot()
        }
      } catch (err) {
        // R22-P2-01 & R23-P2-01: individual worker rejections are caught inside `runSuiteForSingleModel`;
        // any error escaping here is an unrelated infrastructure failure and MUST verify benchmark lease
        // ownership before AND inside the catalog transaction so a former owner NEVER clobbers a successor!
        const cleanErr = redactArenaDiagnostic(err?.message || err, 140)
        clearInFlight()
        if (!verifyCatalogLeaseOwner(lease.lockPath, ownerId)) {
          upsertOperationRecord({
            operationId: ownerId,
            status: 'aborted',
            completedAt: readClock(),
            ok: false,
            error: 'lease_ownership_lost'
          })
          emitChange()
          return { ok: false, aborted: true, operationId: ownerId, reason: 'lease_ownership_lost', snapshot: getSnapshot() }
        }
        const saved = mutateCatalogIfLeaseOwned((latestCatalog) => {
          if (Object.hasOwn(latestCatalog.models, targetEntry.key)) {
            const cur = latestCatalog.models[targetEntry.key]
            latestCatalog.models[targetEntry.key] = {
              ...cur,
              status: prevStatus || 'new_untested',
              preBenchmarkStatus: undefined,
              lastBenchmarkError: cleanErr
            }
          }
          return { nextCatalog: latestCatalog }
        })
        if (!saved.ok && saved.error === 'lease_ownership_lost') {
          upsertOperationRecord({
            operationId: ownerId,
            status: 'aborted',
            completedAt: readClock(),
            ok: false,
            error: 'lease_ownership_lost'
          })
          emitChange()
          return { ok: false, aborted: true, operationId: ownerId, reason: 'lease_ownership_lost', snapshot: getSnapshot() }
        }
        upsertOperationRecord({
          operationId: ownerId,
          status: 'failed',
          completedAt: readClock(),
          ok: false,
          error: cleanErr
        })
        return { ok: false, operationId: ownerId, error: cleanErr, snapshot: getSnapshot() }
      } finally {
        clearInterval(heartbeatTimer)
        linked.cleanup()
        clearInFlight()
        releaseCatalogLease(lease.lockPath, ownerId)
      }
    })()

    benchmarkInFlight = runPromise
    return {
      ok: true,
      accepted: true,
      operationId: ownerId,
      modelKey: targetEntry.key,
      promise: runPromise,
      snapshot: getSnapshot()
    }
  }

  async function runBenchmarkNow({ modelKey = '', force = false, background = false, now = null } = {}) {
    if (stopped) return { ok: false, error: 'service_stopped', snapshot: getSnapshot() }
    const reload = reloadFromDiskIfHealthy()
    if (!reload.ok) return { ok: false, error: reload.error, snapshot: getSnapshot() }

    const rawKey = String(modelKey || '').trim()
    let targetKey = ''
    if (rawKey) {
      const kCheck = validateArenaModelKey(rawKey)
      if (!kCheck.ok) {
        return { ok: false, error: `非法模型标识 ${redactArenaDiagnostic(rawKey, 64)}`, snapshot: getSnapshot() }
      }
      if (!Object.hasOwn(catalog.models, kCheck.value)) {
        return { ok: false, error: `找不到模型 ${kCheck.value}`, snapshot: getSnapshot() }
      }
      targetKey = kCheck.value
    } else {
      const checkNow = now || readClock()
      const suiteSha = computeArenaSuiteSha()
      const maxRetries = catalog.config?.maxAutoRetryAttempts
      const allModels = Object.values(catalog.models || {})
      const next =
        allModels.find(
          (m) =>
            isModelEligibleForBenchmark(m, { suiteSha }) &&
            !checkModelRetryBackoff(m, { now: checkNow, suiteSha, maxAutoRetryAttempts: maxRetries }).blocked
        ) || allModels.find((m) => isModelEligibleForBenchmark(m, { suiteSha }))
      if (!next) {
        return { ok: false, error: '当前没有待测新模型', snapshot: getSnapshot() }
      }
      targetKey = next.key
    }

    const started = startBenchmarkExecution(targetKey, null, { now, force })
    if (!started.accepted || !started.promise) {
      return started
    }
    if (background) {
      void started.promise.catch(() => {})
      return {
        ok: true,
        accepted: true,
        operationId: started.operationId,
        modelKey: started.modelKey,
        snapshot: started.snapshot
      }
    }
    return await started.promise
  }

  async function tickIdleArena({ now = null } = {}) {
    const tickAt = now !== null && now !== undefined ? Number(now) : readClock()
    if (stopped || serviceAbort.signal.aborted) return { ok: true, skipped: true, reason: 'service_stopped' }
    const reload = reloadFromDiskIfHealthy()
    if (!reload.ok) return { ok: false, skipped: true, reason: 'catalog_unreadable', error: reload.error }
    if (!catalog.config.enabled) return { ok: true, skipped: true, reason: 'radar_disabled' }
    if (benchmarkInFlight || isCatalogLeaseAlive(catalogPath)) {
      return { ok: true, skipped: true, reason: 'benchmark_already_running' }
    }

    // Periodic model scan every >= 15 minutes
    if (!catalog.lastScanAt || tickAt - catalog.lastScanAt >= 15 * 60_000) {
      await scanModels({ force: true, now: tickAt }).catch(() => {})
    }
    if (stopped || serviceAbort.signal.aborted || benchmarkInFlight || isCatalogLeaseAlive(catalogPath)) {
      return { ok: true, skipped: true, reason: stopped ? 'service_stopped' : 'benchmark_already_running' }
    }

    const busyInfo =
      typeof getSupervisorBusyState === 'function'
        ? getSupervisorBusyState() || {}
        : { busy: false, activeTurns: 0, activeJobs: 0 }
    const quotaData = readQuotaMap(quotaSnapshotPath, tickAt)
    const gate = evaluateIdleArenaGate({
      catalog,
      config: catalog.config,
      busy: Boolean(busyInfo.busy),
      activeTurns: Number(busyInfo.activeTurns || 0),
      activeJobs: Number(busyInfo.activeJobs || 0),
      lastUserActivityAt,
      quotaMap: quotaData,
      now: tickAt
    })
    if (!gate.allowed || !gate.targetModel) {
      return { ok: true, skipped: true, reason: gate.reason, gate }
    }
    const started = startBenchmarkExecution(gate.targetModel.key, gate.baselineModel?.key || null, {
      now: tickAt,
      enforceDailyCap: true,
      respectGateBaseline: true
    })
    if (!started.accepted || !started.promise) return started
    return await started.promise
  }

  function updateConfig(patch = {}) {
    const tx = mutateCatalogTx((latestCatalog) => {
      latestCatalog.config = sanitizeModelRadarConfig({ ...latestCatalog.config, ...(patch || {}) })
      return { nextCatalog: latestCatalog }
    })
    if (!tx.ok) {
      return { ok: false, error: tx.error, config: { ...catalog.config }, snapshot: getSnapshot() }
    }
    return { ok: true, config: { ...catalog.config }, snapshot: getSnapshot() }
  }

  function dismissModel(modelKey) {
    const kCheck = validateArenaModelKey(modelKey)
    if (!kCheck.ok) return { ok: false, error: '非法模型标识', snapshot: getSnapshot() }
    const tx = mutateCatalogTx((latestCatalog) => {
      if (!Object.hasOwn(latestCatalog.models, kCheck.value)) {
        return { abort: true, error: '找不到该模型' }
      }
      const prev = latestCatalog.models[kCheck.value]
      latestCatalog.models[kCheck.value] = {
        ...prev,
        dismissedAt: readClock(),
        status: prev.status === 'new_untested' ? 'skipped' : prev.status
      }
      return { nextCatalog: latestCatalog }
    })
    if (!tx.ok) return { ok: false, error: tx.error, snapshot: getSnapshot() }
    return { ok: true, snapshot: getSnapshot() }
  }

  function requeueModel(modelKey) {
    const kCheck = validateArenaModelKey(modelKey)
    if (!kCheck.ok) return { ok: false, error: '非法模型标识', snapshot: getSnapshot() }
    const tx = mutateCatalogTx((latestCatalog) => {
      if (!Object.hasOwn(latestCatalog.models, kCheck.value)) {
        return { abort: true, error: '找不到该模型' }
      }
      const prev = latestCatalog.models[kCheck.value]
      latestCatalog.models[kCheck.value] = {
        ...prev,
        dismissedAt: null,
        status: 'new_untested',
        benchmark: null,
        lastBenchmarkError: null,
        failedAttempts: 0,
        lastFailedAt: null,
        nextRetryAfter: null,
        failedSuiteSha: null
      }
      return { nextCatalog: latestCatalog }
    })
    if (!tx.ok) return { ok: false, error: tx.error, snapshot: getSnapshot() }
    return { ok: true, snapshot: getSnapshot() }
  }

  function stop() {
    stopped = true
    try {
      serviceAbort.abort(new Error('service_stopped'))
    } catch {
      // ignore
    }
    if (activeAbort) {
      try {
        activeAbort.abort(new Error('service_stopped'))
      } catch {
        // ignore
      }
      activeAbort = null
    }
  }

  return {
    getSnapshot,
    scanModels,
    runBenchmarkNow,
    tickIdleArena,
    notifyUserActivity,
    updateConfig,
    dismissModel,
    requeueModel,
    stop
  }
}

/**
 * Runtime wiring helper for `worker/main.mjs` — keeps `main.mjs` thin (< 600 lines) while
 * isolating catalog/experience/playbook paths when `options.supervisorThreadsPath` is set in tests.
 */
export function createModelRadarServiceForRuntime({
  options = {},
  superAgent,
  getSupervisorChat,
  safeHostCall,
  safePanelPost
} = {}) {
  const testIsolatedDir = options.supervisorThreadsPath ? path.dirname(options.supervisorThreadsPath) : null
  return createModelRadarService({
    superAgent,
    ...(options.modelCatalogPath
      ? { catalogPath: options.modelCatalogPath }
      : testIsolatedDir
        ? { catalogPath: path.join(testIsolatedDir, 'model-catalog.json') }
        : {}),
    ...(options.modelExperiencePath !== undefined
      ? { experiencePath: options.modelExperiencePath }
      : testIsolatedDir
        ? { experiencePath: path.join(testIsolatedDir, 'routing-experience.jsonl') }
        : {}),
    ...(options.modelPlaybookPath !== undefined
      ? { playbookPath: options.modelPlaybookPath }
      : testIsolatedDir
        ? { playbookPath: path.join(testIsolatedDir, 'routing-playbook.json') }
        : {}),
    ...(options.modelQuotaSnapshotPath ? { quotaSnapshotPath: options.modelQuotaSnapshotPath } : {}),
    ...(typeof options.modelRadarWorkerRunner === 'function' ? { workerRunner: options.modelRadarWorkerRunner } : {}),
    ...(typeof options.modelRadarFetchImpl === 'function' ? { fetchImpl: options.modelRadarFetchImpl } : {}),
    ...(Array.isArray(options.modelRadarExtraProbes) ? { extraProbes: options.modelRadarExtraProbes } : {}),
    getSupervisorBusyState: () => {
      const supSnap = typeof getSupervisorChat === 'function' ? getSupervisorChat()?.getSnapshot?.() || {} : {}
      const saSnap = superAgent?.getSnapshot?.() || {}
      const activeTurns = Array.isArray(supSnap.busyThreadIds) ? supSnap.busyThreadIds.length : 0
      const activeJobs =
        typeof supSnap.activeJobsCount === 'number'
          ? supSnap.activeJobsCount
          : Array.isArray(supSnap.activeJobs)
            ? supSnap.activeJobs.filter((j) => j && j.status === 'running').length
            : 0
      const activeMissions = Array.isArray(saSnap.missions)
        ? saSnap.missions.filter((m) => m && m.status === 'running').length
        : 0
      return {
        busy: activeTurns > 0 || activeJobs > 0 || activeMissions > 0,
        activeTurns: activeTurns + activeMissions,
        activeJobs
      }
    },
    onNotify: (title, body) => {
      void safeHostCall?.('notifications.show', { title, body })
    },
    onChange: (snap) => {
      safePanelPost?.('models:update', snap)
    }
  })
}
