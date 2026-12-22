/**
 * worker/orchestrator/warmstart-runner.mjs — 5-Role Warm-Start Suite, External JSONL & Async Job Runner (v12.7.0)
 *
 * Orchestrates read-only Warm-Start engineering benchmarks (`warmstart-v1`, 3-task `--fast` or
 * 5-role `--full`, plus optional imported external JSONL datasets) for one or more models:
 *   - Runs every task in an isolated `/tmp` workspace via read-only `--mode plan --no-failover`
 *   - Verifies strict worker provenance (`verifyWorkerProvenance`) & Node `--permission` sandbox oracle
 *   - Enforces canonical model lifecycle eligibility (`isModelEligibleForWarmstart`) before AND inside catalog transactions
 *   - Persists `entry.warmstart` atomically FIRST without mutating `entry.status`, propagating persistence errors
 *   - Deduplicates Tier 2 (`warmstart_benchmark`, 0.6x) evidence by `(agentId, model, role, suiteId, suiteSha)`
 *   - Stages `candidate` rules ONLY (NEVER overwriting human `trusted` rules — P1 Hard Priority!)
 *   - Provides an async single-flight job controller (`createWarmstartJobController`) with progress & cancellation for RPCs
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  DEFAULT_EXPERIENCE_PATH,
  DEFAULT_MODEL_RADAR_CONFIG,
  DEFAULT_PLAYBOOK_PATH,
  WARMSTART_BENCHMARK_TASKS,
  WARMSTART_SCORING_VERSION,
  WARMSTART_SUITE_VERSION,
  buildWarmstartSeedBundle,
  computeWarmstartSuiteSha,
  evaluateWarmstartTaskOutput,
  extractPatchedModuleCode,
  inferVendorFromModelOrAgent,
  isModelEligibleForWarmstart,
  loadExternalBenchmarkDataset,
  loadRoutingExperience,
  recordDecisionOutcome,
  redactArenaDiagnostic,
  runUnifiedSelfCalibration,
  sanitizeModelRadarConfig,
  scoreArenaTaskResult,
  validateArenaModelKey,
  verifyWorkerProvenance
} from '../decision/index.mjs'
import { applyArenaProposalsToPlaybook } from './model-arena-runner.mjs'
import {
  MODEL_CATALOG_STORE_PATH,
  defaultArenaWorkerRunner,
  loadModelCatalogWithStatus,
  materializeArenaFixtures,
  runIsolatedImplementOracle,
  saveModelCatalog,
  withCatalogTransaction
} from './model-arena-sandbox.mjs'

const MAX_FLEET_WARMSTART_MODELS = 6
const MAX_RETAINED_WARMSTART_JOBS = 12

function parseOptionalStringArg(raw, label) {
  if (raw === undefined) return { ok: true, value: '' }
  if (typeof raw !== 'string') return { ok: false, error: `invalid_${label}:non_string` }
  if (raw.length > 0 && !raw.trim()) return { ok: false, error: `invalid_or_unknown_${label}:blank` }
  return { ok: true, value: raw.trim() }
}

function resolveWarmstartTasks({ mode = 'fast', datasetPath = '' } = {}) {
  const cleanMode = String(mode || 'fast').trim().toLowerCase() === 'full' ? 'full' : 'fast'
  const builtIn =
    cleanMode === 'full'
      ? [...WARMSTART_BENCHMARK_TASKS]
      : WARMSTART_BENCHMARK_TASKS.filter((t) => t.fast === true)

  if (!datasetPath) {
    const suiteSha = computeWarmstartSuiteSha({ mode: cleanMode, externalTasks: [] })
    return { ok: true, mode: cleanMode, tasks: builtIn, externalTasks: [], externalCount: 0, suiteSha, datasetErrors: [] }
  }

  const ds = loadExternalBenchmarkDataset(datasetPath)
  if (!ds.ok) {
    return {
      ok: false,
      mode: cleanMode,
      tasks: [],
      externalTasks: [],
      externalCount: 0,
      suiteSha: '',
      error: ds.error || 'external_dataset_load_failed',
      datasetErrors: ds.errors || []
    }
  }
  const suiteSha = computeWarmstartSuiteSha({ mode: cleanMode, externalTasks: ds.tasks })
  return {
    ok: true,
    mode: cleanMode,
    tasks: [...builtIn, ...ds.tasks],
    externalTasks: ds.tasks,
    externalCount: ds.tasks.length,
    suiteSha,
    datasetErrors: ds.errors || []
  }
}

function buildWarmstartCardMarkdown(bundle, { mode = 'fast', externalCount = 0 } = {}) {
  const roleLines = Object.entries(bundle.roleScores || {}).map(([role, st]) => {
    const icon = st.pass ? '✅' : st.score < 50 ? '⚠️' : '🟡'
    return `| \`${role}\` | ${icon} ${st.score}/100 | ${Math.round((st.passRate || 0) * 100)}% (${st.samples}题) | ${st.latencySec}s |`
  })
  return [
    `### 🔥 Warm-Start 能力卡 · \`${bundle.key}\` (${bundle.suiteVersion}/${bundle.suiteSha || 'n/a'}, mode=${mode}${externalCount ? `, +${externalCount} 外挂题` : ''})`,
    `- **综合得分**：\`${bundle.overallScore}/100\` | 通过 ${bundle.passedCount}/${bundle.totalTasks} | 有效执行 ${bundle.validCount}/${bundle.totalTasks} | 平均耗时 ${bundle.avgLatencySec}s`,
    `- **推荐角色**：${bundle.recommendedRoles.length ? bundle.recommendedRoles.map((r) => `\`${r}\``).join(', ') : '暂无'} | **慎用角色**：${bundle.avoidRoles.length ? bundle.avoidRoles.map((r) => `\`${r}\``).join(', ') : '无'}`,
    '',
    '| 角色 | 分数 | 通过率 | 平均耗时 |',
    '|---|---|---|---|',
    ...roleLines
  ].join('\n')
}

function persistWarmstartLearning(bundle, card, { experiencePath, playbookPath, completedAt } = {}) {
  let seededExperienceCount = 0
  let skippedDuplicateExperienceCount = 0
  let stagedRuleIds = []
  const learningErrors = []

  if (!bundle?.benchmarkValid) {
    return { learningOk: true, learningErrors, seededExperienceCount, skippedDuplicateExperienceCount, stagedRuleIds }
  }

  if (experiencePath) {
    // P2-7: Deduplicate identical Tier 2 warm-start records by `(agentId, model, role, suiteId, suiteSha)`
    // AND inspect `{ ok: false }` from `recordDecisionOutcome` instead of assuming success!
    const existing = loadRoutingExperience({ ledgerPath: experiencePath, limit: 800 })
    const seenKeys = new Set(
      existing
        .filter((e) => e && e.evidenceTier === 'warmstart_benchmark' && e.suiteId && e.suiteSha)
        .map((e) => `${e.agentId}|${e.model || ''}|${e.role}|${e.suiteId}|${e.suiteSha}`)
    )

    for (const rec of bundle.experienceRecords) {
      const dedupeKey = `${rec.agentId}|${rec.model || ''}|${rec.role}|${rec.suiteId}|${rec.suiteSha || ''}`
      if (rec.suiteSha && seenKeys.has(dedupeKey)) {
        skippedDuplicateExperienceCount += 1
        continue
      }
      try {
        const writeRes = recordDecisionOutcome(
          {
            kind: 'warmstart',
            ...rec
          },
          { ledgerPath: experiencePath }
        )
        if (writeRes && writeRes.ok === true) {
          if (rec.suiteSha) seenKeys.add(dedupeKey)
          seededExperienceCount += 1
        } else {
          learningErrors.push(`experience_write_failed:${writeRes?.error || 'unknown'}`)
        }
      } catch (err) {
        learningErrors.push(`experience_write_exception:${redactArenaDiagnostic(err?.message || 'error', 80)}`)
      }
    }
  }

  if (playbookPath) {
    try {
      const applied = applyArenaProposalsToPlaybook(card, {
        playbookPath,
        promotionMode: 'candidate',
        now: completedAt
      })
      stagedRuleIds = applied.stagedRuleIds || []
    } catch (err) {
      learningErrors.push(`playbook_stage_exception:${redactArenaDiagnostic(err?.message || 'error', 80)}`)
    }
  }

  return {
    learningOk: learningErrors.length === 0,
    learningErrors,
    seededExperienceCount,
    skippedDuplicateExperienceCount,
    stagedRuleIds
  }
}

/**
 * Execute the Warm-Start benchmark suite (built-in 3/5-role tasks + optional external JSONL dataset)
 * for a single model entry. When `deferLearningPersist` is true, caller persists catalog first and
 * then commits learning records via `persistWarmstartLearning` only if catalog persistence succeeded.
 */
export async function runWarmstartForModel({
  modelEntry,
  mode = 'fast',
  datasetPath = '',
  resolvedTasks = null,
  config = DEFAULT_MODEL_RADAR_CONFIG,
  workerRunner = defaultArenaWorkerRunner,
  signal = null,
  experiencePath = DEFAULT_EXPERIENCE_PATH,
  playbookPath = DEFAULT_PLAYBOOK_PATH,
  deferLearningPersist = false,
  nowFn = () => Date.now()
} = {}) {
  if (!modelEntry || !modelEntry.agentId) {
    return { ok: false, error: 'invalid_model_entry' }
  }
  const resolved = resolvedTasks || resolveWarmstartTasks({ mode, datasetPath })
  if (!resolved.ok) {
    return {
      ok: false,
      modelKey: modelEntry.key || `${modelEntry.agentId}:${modelEntry.modelId || ''}`,
      error: resolved.error,
      datasetErrors: resolved.datasetErrors
    }
  }

  const cfg = sanitizeModelRadarConfig(config)
  const results = []

  for (const spec of resolved.tasks) {
    if (signal?.aborted) {
      return { ok: false, aborted: true, reason: 'aborted_by_user_activity' }
    }
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'conductor-warmstart-'))
    try {
      const meta = spec.evaluator === 'sandbox_implement' ? materializeArenaFixtures(fixtureDir) : null

      let runRes
      try {
        runRes = await workerRunner({
          agentId: modelEntry.agentId,
          modelId: modelEntry.modelId || '',
          vendor: modelEntry.vendor || inferVendorFromModelOrAgent(modelEntry.agentId, modelEntry.modelId || ''),
          role: spec.role,
          mode: 'plan',
          cwd: fixtureDir,
          prompt: spec.prompt,
          timeoutSec: cfg.perTaskTimeoutSec,
          signal
        })
      } catch (err) {
        if (signal?.aborted || err?.name === 'AbortError') {
          return { ok: false, aborted: true, reason: 'aborted_by_user_activity' }
        }
        runRes = {
          ok: false,
          exitCode: 1,
          errorCategory: 'worker_exception',
          error: redactArenaDiagnostic(err?.message || err, 140)
        }
      }

      if (signal?.aborted || runRes?.errorCategory === 'aborted') {
        return { ok: false, aborted: true, reason: 'aborted_by_user_activity' }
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

      const prov = verifyWorkerProvenance(modelEntry, runRes)
      if (!prov.ok) {
        results.push(
          scoreArenaTaskResult(spec.id, {
            ok: false,
            exitCode: 0,
            elapsedMs: runRes?.elapsedMs,
            executionValid: false,
            errorCategory: prov.reason || 'provenance_mismatch',
            error: `provenance mismatch: ${prov.reason}`
          })
        )
        continue
      }

      if (spec.evaluator === 'sandbox_implement') {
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
          return { ok: false, aborted: true, reason: 'aborted_by_user_activity' }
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
      } else {
        const ev = evaluateWarmstartTaskOutput(spec, runRes?.output || '')
        results.push(
          scoreArenaTaskResult(spec.id, {
            ok: true,
            exitCode: 0,
            elapsedMs: runRes?.elapsedMs,
            oraclePass: ev.oraclePass,
            oracleScore: ev.score,
            protocolValid: ev.protocolValid,
            executionValid: true,
            details: ev.details
          })
        )
      }
    } finally {
      fs.rmSync(fixtureDir, { recursive: true, force: true })
    }
  }

  const completedAt = typeof nowFn === 'function' ? Number(nowFn()) : Date.now()
  const bundle = buildWarmstartSeedBundle({
    modelEntry,
    tasks: resolved.tasks,
    results,
    now: completedAt,
    suiteVersion: WARMSTART_SUITE_VERSION,
    scoringVersion: WARMSTART_SCORING_VERSION,
    suiteSha: resolved.suiteSha
  })

  const verdict = !bundle.benchmarkValid
    ? 'invalid_run'
    : bundle.overallScore >= 80
      ? 'recommended'
      : bundle.overallScore >= 60
        ? 'mixed'
        : 'weak'

  const card = {
    modelKey: bundle.key,
    agentId: bundle.agentId,
    vendor: bundle.vendor,
    modelId: bundle.modelId,
    suiteVersion: bundle.suiteVersion,
    scoringVersion: bundle.scoringVersion,
    suiteSha: bundle.suiteSha,
    mode: resolved.mode,
    evaluatedAt: bundle.evaluatedAt,
    benchmarkValid: bundle.benchmarkValid,
    overallScore: bundle.overallScore,
    avgLatencySec: bundle.avgLatencySec,
    validCount: bundle.validCount,
    invalidCount: bundle.invalidCount,
    passedCount: bundle.passedCount,
    totalTasks: bundle.totalTasks,
    roleScores: bundle.roleScores,
    recommendedRoles: bundle.recommendedRoles,
    avoidRoles: bundle.avoidRoles,
    verdict,
    candidateProposals: bundle.candidateProposals,
    markdown: buildWarmstartCardMarkdown(bundle, { mode: resolved.mode, externalCount: resolved.externalCount })
  }

  let learning = { learningOk: true, learningErrors: [], seededExperienceCount: 0, skippedDuplicateExperienceCount: 0, stagedRuleIds: [] }
  if (!deferLearningPersist) {
    learning = persistWarmstartLearning(bundle, card, { experiencePath, playbookPath, completedAt })
  }

  return {
    ok: bundle.benchmarkValid && learning.learningOk,
    ...(learning.learningOk ? {} : { error: learning.learningErrors[0] || 'learning_persist_failed', learningErrors: learning.learningErrors }),
    modelKey: bundle.key,
    mode: resolved.mode,
    suiteVersion: WARMSTART_SUITE_VERSION,
    scoringVersion: WARMSTART_SCORING_VERSION,
    suiteSha: resolved.suiteSha,
    externalDatasetCount: resolved.externalCount,
    taskResults: results,
    card,
    bundle,
    completedAt,
    seededExperienceCount: learning.seededExperienceCount,
    skippedDuplicateExperienceCount: learning.skippedDuplicateExperienceCount,
    stagedRuleIds: learning.stagedRuleIds
  }
}

function buildAdHocModelEntry(canonicalKey, now) {
  const v = validateArenaModelKey(canonicalKey)
  if (!v.ok || !v.value) return null
  const clean = v.value
  const idx = clean.indexOf(':')
  if (idx <= 0 || idx === clean.length - 1) return null
  const agentId = clean.slice(0, idx)
  const modelId = clean.slice(idx + 1)
  if (!/^[a-zA-Z0-9._-]{1,48}$/.test(agentId)) return null
  const vendor = inferVendorFromModelOrAgent(agentId, modelId)
  return {
    key: clean,
    agentId,
    modelId,
    vendor,
    label: `${agentId} · ${modelId}`,
    source: 'warmstart-explicit',
    status: 'new_untested',
    firstSeenAt: now,
    lastSeenAt: now
  }
}

function isLifecycleWritable(entry) {
  if (!entry || typeof entry !== 'object') return false
  if (entry.dismissedAt) return false
  if (['dismissed', 'deprecated', 'benchmarking', 'skipped'].includes(entry.status)) return false
  return true
}

/**
 * Run Warm-Start across either a single requested `--model <agentId:modelId>` or up to 6
 * eligible models in `model-catalog.json`. Persists catalog atomically FIRST (revalidating
 * lifecycle state inside the transaction and NEVER overwriting `entry.status`), then commits
 * deduplicated Tier 2 experience & candidate rules, and returns `runUnifiedSelfCalibration()`.
 */
export async function runWarmstartFleet({
  mode = 'fast',
  datasetPath = '',
  modelKey = '',
  force = false,
  maxModels = MAX_FLEET_WARMSTART_MODELS,
  catalogPath = MODEL_CATALOG_STORE_PATH,
  experiencePath = DEFAULT_EXPERIENCE_PATH,
  playbookPath = DEFAULT_PLAYBOOK_PATH,
  config = DEFAULT_MODEL_RADAR_CONFIG,
  workerRunner = defaultArenaWorkerRunner,
  signal = null,
  onProgress = null,
  nowFn = () => Date.now()
} = {}) {
  const cleanMode = String(mode || 'fast').trim().toLowerCase() === 'full' ? 'full' : 'fast'
  const now = typeof nowFn === 'function' ? Number(nowFn()) : Date.now()

  const parsedDataset = parseOptionalStringArg(datasetPath, 'dataset_path')
  if (!parsedDataset.ok) {
    return { ok: false, error: parsedDataset.error }
  }
  const parsedModelKey = parseOptionalStringArg(modelKey, 'model_key')
  if (!parsedModelKey.ok) {
    return { ok: false, error: parsedModelKey.error }
  }

  // Resolve and fingerprint tasks upfront (covers mode + scoringVersion + prompts + complete rubrics)
  const resolved = resolveWarmstartTasks({ mode: cleanMode, datasetPath: parsedDataset.value })
  if (!resolved.ok) {
    return {
      ok: false,
      error: resolved.error || 'external_dataset_invalid',
      datasetErrors: resolved.datasetErrors || []
    }
  }

  const loaded = loadModelCatalogWithStatus(catalogPath)
  if (!loaded.ok) {
    return { ok: false, error: loaded.error || 'catalog_corrupt', catalogPath }
  }

  const allModels = Object.values(loaded.catalog.models || {})
  const rawModelKey = parsedModelKey.value
  let targets = []
  if (rawModelKey) {
    const validatedKey = validateArenaModelKey(rawModelKey)
    const canonicalModelKey = validatedKey.ok ? validatedKey.value : ''
    const exact = (canonicalModelKey && loaded.catalog.models?.[canonicalModelKey]) || loaded.catalog.models?.[rawModelKey]
    if (exact) {
      if (!isLifecycleWritable(exact)) {
        return {
          ok: false,
          error: `model_lifecycle_ineligible:${exact.dismissedAt ? 'dismissed' : exact.status}`,
          modelKey: exact.key || canonicalModelKey || rawModelKey
        }
      }
      targets = [exact]
    } else {
      const adhoc = canonicalModelKey ? buildAdHocModelEntry(canonicalModelKey, now) : null
      if (!adhoc) {
        return { ok: false, error: `invalid_or_unknown_model_key:${rawModelKey}` }
      }
      targets = [adhoc]
    }
  } else {
    const cap = Math.max(1, Math.min(MAX_FLEET_WARMSTART_MODELS, Number(maxModels) || MAX_FLEET_WARMSTART_MODELS))
    targets = allModels
      .filter((m) => isModelEligibleForWarmstart(m, { expectedFingerprint: resolved.suiteSha, force }))
      .slice(0, cap)
  }

  if (targets.length === 0) {
    const entries = experiencePath ? loadRoutingExperience({ ledgerPath: experiencePath }) : []
    const calibration = runUnifiedSelfCalibration({ entries })
    return {
      ok: true,
      mode: cleanMode,
      suiteVersion: WARMSTART_SUITE_VERSION,
      scoringVersion: WARMSTART_SCORING_VERSION,
      suiteSha: resolved.suiteSha,
      modelsRun: 0,
      succeededModels: 0,
      results: [],
      calibration,
      message: '当前目录下没有待热启动的模型（可传入 --force、切换 --full 或 --model <agentId:modelId> 指定模型）。',
      markdown: calibration.markdown
    }
  }

  const runResults = []
  for (let idx = 0; idx < targets.length; idx += 1) {
    const entry = targets[idx]
    if (signal?.aborted) break
    if (typeof onProgress === 'function') {
      try {
        onProgress({ completedModels: idx, totalModels: targets.length, currentModelKey: entry.key })
      } catch {
        // ignore progress callback error
      }
    }

    const res = await runWarmstartForModel({
      modelEntry: entry,
      mode: cleanMode,
      datasetPath,
      resolvedTasks: resolved,
      config,
      workerRunner,
      signal,
      experiencePath,
      playbookPath,
      deferLearningPersist: Boolean(catalogPath),
      nowFn
    })

    if (res.aborted) {
      runResults.push(res)
      break
    }

    // P2-7 + P1-3: Persist catalog FIRST inside locked transaction (revalidating lifecycle & preserving `status`),
    // and ONLY seed FuguNano experience & candidate playbook rules if catalog persistence succeeded!
    if (res.ok && res.card?.benchmarkValid) {
      let persistOk = true
      let persistError = null

      if (catalogPath) {
        try {
          const txRes = withCatalogTransaction(catalogPath, ({ verifyTxOwner }) => {
            const fresh = loadModelCatalogWithStatus(catalogPath)
            if (!fresh.ok) return { ok: false, error: fresh.error || 'catalog_corrupt' }
            const cat = fresh.catalog
            const existing = cat.models[entry.key]
            if (existing && !isLifecycleWritable(existing)) {
              return {
                ok: false,
                error: `lifecycle_changed:${existing.dismissedAt ? 'dismissed' : existing.status}`
              }
            }
            const prev = existing || entry
            // Preserve canonical `prev.status` (e.g. `new_untested` / `benchmarked`) so Arena lifecycle stays intact!
            cat.models[entry.key] = {
              ...prev,
              lastSeenAt: res.card.evaluatedAt || now,
              warmstart: {
                suiteVersion: res.suiteVersion,
                scoringVersion: res.scoringVersion,
                suiteSha: res.suiteSha,
                mode: res.mode,
                datasetCount: res.externalDatasetCount || 0,
                benchmarkValid: true,
                completedAt: res.card.evaluatedAt || now,
                results: res.taskResults,
                card: res.card
              }
            }
            if (!verifyTxOwner()) return { ok: false, error: 'tx_ownership_lost' }
            saveModelCatalog(cat, catalogPath)
            return { ok: true }
          })
          if (!txRes?.ok) {
            persistOk = false
            persistError = txRes?.error || 'catalog_transaction_failed'
          }
        } catch (err) {
          persistOk = false
          persistError = redactArenaDiagnostic(err?.message || 'catalog_persist_exception', 120)
        }
      }

      res.persistOk = persistOk
      res.persistError = persistError

      if (persistOk) {
        if (catalogPath) {
          const learning = persistWarmstartLearning(res.bundle, res.card, {
            experiencePath,
            playbookPath,
            completedAt: res.completedAt || now
          })
          res.seededExperienceCount = learning.seededExperienceCount
          res.skippedDuplicateExperienceCount = learning.skippedDuplicateExperienceCount
          res.stagedRuleIds = learning.stagedRuleIds
          res.learningOk = learning.learningOk
          if (!learning.learningOk) {
            res.ok = false
            res.learningErrors = learning.learningErrors
            res.error = learning.learningErrors[0] || 'learning_persist_failed'
          }
        }
      } else {
        res.ok = false
        res.error = persistError
      }
    }

    // Drop internal `bundle` from public response payload
    const { bundle: _omitBundle, ...publicRes } = res
    runResults.push(publicRes)
  }

  if (typeof onProgress === 'function') {
    try {
      onProgress({ completedModels: runResults.length, totalModels: targets.length, currentModelKey: null })
    } catch {
      // ignore
    }
  }

  const entries = experiencePath ? loadRoutingExperience({ ledgerPath: experiencePath }) : []
  const calibration = runUnifiedSelfCalibration({ entries })
  const succeededModels = runResults.filter((r) => r.ok).length
  const failedPersist = runResults.find((r) => r.persistOk === false)
  const failedLearning = runResults.find((r) => r.learningOk === false)
  const aborted = Boolean(signal?.aborted || runResults.some((r) => r.aborted))
  const overallOk = !aborted && !failedPersist && !failedLearning && succeededModels > 0 && succeededModels === runResults.length
  const markdownParts = runResults.map((r) => r.card?.markdown || `- \`${r.modelKey}\`: ${r.error || 'failed'}`)
  markdownParts.push('', calibration.markdown)

  return {
    ok: overallOk,
    aborted,
    mode: cleanMode,
    suiteVersion: WARMSTART_SUITE_VERSION,
    scoringVersion: WARMSTART_SCORING_VERSION,
    suiteSha: resolved.suiteSha,
    datasetPath: datasetPath || null,
    modelsRun: runResults.length,
    succeededModels,
    ...(failedPersist
      ? { error: failedPersist.persistError || 'catalog_persist_failed' }
      : failedLearning
        ? { error: failedLearning.error || 'learning_persist_failed' }
        : {}),
    results: runResults,
    calibration,
    markdown: markdownParts.join('\n')
  }
}

/**
 * Single-flight async Warm-Start Job Controller for RPC callers (P2-10).
 * Prevents panel RPC timeouts, deduplicates concurrent runs, tracks live progress, and supports cancellation.
 */
export function createWarmstartJobController({
  fleetRunner = runWarmstartFleet,
  nowFn = () => Date.now()
} = {}) {
  let activeJob = null
  const jobs = new Map()

  function trimJobs() {
    if (jobs.size <= MAX_RETAINED_WARMSTART_JOBS) return
    const keys = Array.from(jobs.keys())
    for (const k of keys) {
      if (jobs.size <= MAX_RETAINED_WARMSTART_JOBS) break
      if (activeJob && activeJob.jobId === k) continue
      jobs.delete(k)
    }
  }

  function snapshotJob(rec) {
    if (!rec) return null
    return {
      jobId: rec.jobId,
      status: rec.status,
      mode: rec.mode,
      modelKey: rec.modelKey || '',
      datasetPath: rec.datasetPath || '',
      startedAt: rec.startedAt,
      finishedAt: rec.finishedAt,
      progress: { ...rec.progress },
      error: rec.error || null,
      result: rec.result || null
    }
  }

  function getStatus(jobId = '') {
    if (jobId) {
      const rec = jobs.get(String(jobId))
      if (!rec) return { ok: false, error: 'job_not_found', jobId }
      return { ok: true, job: snapshotJob(rec), activeJobId: activeJob?.jobId || null }
    }
    return {
      ok: true,
      activeJobId: activeJob?.jobId || null,
      job: activeJob ? snapshotJob(activeJob) : null,
      recentJobs: Array.from(jobs.values()).slice(-5).map(snapshotJob)
    }
  }

  function cancel(jobId = '') {
    const target = jobId ? jobs.get(String(jobId)) : activeJob
    if (!target || target.status !== 'running') {
      return { ok: false, error: 'no_running_job', jobId: jobId || null }
    }
    target.controller.abort()
    target.status = 'cancelling'
    return { ok: true, cancelled: true, jobId: target.jobId, status: target.status }
  }

  async function start(opts = {}) {
    // P2-10: Keep single-flight invariant intact across BOTH `running` and `cancelling` until the active job settles!
    if (activeJob && (activeJob.status === 'running' || activeJob.status === 'cancelling')) {
      return {
        ok: true,
        accepted: false,
        alreadyRunning: true,
        jobId: activeJob.jobId,
        status: activeJob.status,
        progress: { ...activeJob.progress }
      }
    }

    const parsedModelKey = parseOptionalStringArg(opts.modelKey, 'model_key')
    if (!parsedModelKey.ok) {
      return { ok: false, error: parsedModelKey.error }
    }
    const parsedDataset = parseOptionalStringArg(opts.datasetPath, 'dataset_path')
    if (!parsedDataset.ok) {
      return { ok: false, error: parsedDataset.error }
    }
    const jobId = `ws_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`
    const controller = new AbortController()
    const rec = {
      jobId,
      status: 'running',
      mode: opts.mode === 'full' ? 'full' : 'fast',
      modelKey: parsedModelKey.value,
      datasetPath: parsedDataset.value,
      startedAt: nowFn(),
      finishedAt: null,
      progress: { completedModels: 0, totalModels: 0, currentModelKey: null },
      controller,
      error: null,
      result: null
    }
    activeJob = rec
    jobs.set(jobId, rec)
    trimJobs()

    const execPromise = Promise.resolve()
      .then(() =>
        fleetRunner({
          ...opts,
          mode: rec.mode,
          modelKey: rec.modelKey,
          datasetPath: rec.datasetPath,
          signal: controller.signal,
          onProgress: (p) => {
            rec.progress = {
              completedModels: Number(p?.completedModels || 0),
              totalModels: Number(p?.totalModels || 0),
              currentModelKey: p?.currentModelKey || null
            }
          }
        })
      )
      .then((res) => {
        rec.result = res
        rec.finishedAt = nowFn()
        if (controller.signal.aborted || res?.aborted) {
          rec.status = 'cancelled'
          rec.error = 'cancelled'
        } else if (res?.ok) {
          rec.status = 'completed'
        } else {
          rec.status = 'failed'
          rec.error = res?.error || 'warmstart_failed'
        }
        if (activeJob?.jobId === jobId) activeJob = null
        return res
      })
      .catch((err) => {
        rec.finishedAt = nowFn()
        rec.status = controller.signal.aborted ? 'cancelled' : 'failed'
        rec.error = redactArenaDiagnostic(err?.message || 'warmstart_exception', 120)
        if (activeJob?.jobId === jobId) activeJob = null
        return { ok: false, error: rec.error }
      })

    if (opts.background !== false) {
      return {
        ok: true,
        accepted: true,
        alreadyRunning: false,
        jobId,
        status: 'running',
        progress: { ...rec.progress }
      }
    }

    const finalRes = await execPromise
    return {
      ...finalRes,
      jobId,
      status: rec.status
    }
  }

  return { start, getStatus, cancel }
}
