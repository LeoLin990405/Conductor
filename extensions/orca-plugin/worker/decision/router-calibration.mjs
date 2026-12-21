/**
 * worker/decision/router-calibration.mjs — Pure Deterministic Router Calibration & Drift Auditor
 *
 * Layer 0 (`decision -> []`, zero runtime dependencies):
 *   - Computes binned Expected Calibration Error (ECE), Brier Score, NLL, Overconfidence Gap,
 *     and per-bin breakdowns globally and per routing arm (`agentId:model@effort` or `agentId`).
 *   - Detects per-arm & global calibration drift (`samples >= minArmSamples && ece > eceDriftThreshold`)
 *     and runs deterministic 1D temperature scaling grid search (`T in [0.5, 3.0]`, step `0.05`)
 *     on logit-scaled confidence `sigmoid(logit(p) / T)` minimizing NLL (Brier tie-breaker).
 *   - Formats concise Chinese Markdown calibration reports for `/probe` and offline EDD eval scorecards.
 */

export const MIN_CALIBRATION_TEMPERATURE = 0.5
export const MAX_CALIBRATION_TEMPERATURE = 3.0
export const DEFAULT_CALIBRATION_TEMPERATURE = 1.0
export const CALIBRATION_TEMPERATURE_STEP = 0.05

const PROB_EPS = 1e-6

function round6(v) {
  const n = Number(v)
  if (!Number.isFinite(n) || Math.abs(n) < 1e-12) return 0
  return Number(n.toFixed(6))
}

function round4(v) {
  const n = Number(v)
  if (!Number.isFinite(n) || Math.abs(n) < 1e-12) return 0
  return Number(n.toFixed(4))
}

function clamp01(v) {
  return Math.max(0, Math.min(1, v))
}

/**
 * Clamp a calibration temperature into `[0.5, 3.0]`, defaulting to `1.0` for non-finite values.
 */
export function clampCalibrationTemperature(raw) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') {
    return DEFAULT_CALIBRATION_TEMPERATURE
  }
  const n = Number(raw)
  if (!Number.isFinite(n)) return DEFAULT_CALIBRATION_TEMPERATURE
  const clamped = Math.max(MIN_CALIBRATION_TEMPERATURE, Math.min(MAX_CALIBRATION_TEMPERATURE, n))
  return Number(clamped.toFixed(4))
}

/**
 * Scale a predicted probability `p in [0, 1]` by temperature `T in [0.5, 3.0]` via
 * `sigmoid(logit(p) / T)`. Returns clamped `p` verbatim when `T === 1.0`.
 */
export function scaleConfidenceByTemperature(confidence, temperature = DEFAULT_CALIBRATION_TEMPERATURE) {
  const p = clamp01(Number(confidence))
  if (!Number.isFinite(p)) return 0.5
  const T = clampCalibrationTemperature(temperature)
  if (T === 1) return p
  const clipped = Math.max(PROB_EPS, Math.min(1 - PROB_EPS, p))
  const logit = Math.log(clipped / (1 - clipped))
  const scaled = logit / T
  return 1 / (1 + Math.exp(-scaled))
}

/**
 * Resolve per-arm calibration temperature from a plain object or Map.
 * Lookup order (most specific first):
 *   1. `agentId:model@effort`
 *   2. `armKey`
 *   3. `agentId@effort`
 *   4. `agentId:model`
 *   5. `agentId`
 *   6. `*`
 */
export function resolveCalibrationTemperature(
  calibrationTemperatures,
  { armKey = '', agentId = '', model = '', effort = '' } = {}
) {
  if (!calibrationTemperatures || typeof calibrationTemperatures !== 'object') {
    return DEFAULT_CALIBRATION_TEMPERATURE
  }

  const isMap = calibrationTemperatures instanceof Map
  if (isMap && calibrationTemperatures.size === 0) return DEFAULT_CALIBRATION_TEMPERATURE
  if (!isMap && Array.isArray(calibrationTemperatures)) return DEFAULT_CALIBRATION_TEMPERATURE

  const a = String(agentId || '').trim()
  const m = String(model || '').trim()
  const e = String(effort || '').trim()
  const ak = String(armKey || '').trim()

  const candidates = []
  if (a && m && e) candidates.push(`${a}:${m}@${e}`)
  if (ak) candidates.push(ak)
  if (a && e) candidates.push(`${a}@${e}`)
  if (a && m) candidates.push(`${a}:${m}`)
  if (a) candidates.push(a)
  candidates.push('*')

  const lookup = (key) => {
    if (!key) return undefined
    if (isMap) {
      if (calibrationTemperatures.has(key)) return calibrationTemperatures.get(key)
      const lower = key.toLowerCase()
      for (const [k, v] of calibrationTemperatures.entries()) {
        if (String(k || '').trim().toLowerCase() === lower) return v
      }
      return undefined
    }
    if (Object.prototype.hasOwnProperty.call(calibrationTemperatures, key)) {
      return calibrationTemperatures[key]
    }
    const lower = key.toLowerCase()
    for (const k of Object.keys(calibrationTemperatures)) {
      if (k.trim().toLowerCase() === lower) return calibrationTemperatures[k]
    }
    return undefined
  }

  for (const key of candidates) {
    const val = lookup(key)
    if (val !== undefined && val !== null && val !== '' && typeof val !== 'boolean' && Number.isFinite(Number(val))) {
      return clampCalibrationTemperature(val)
    }
  }

  return DEFAULT_CALIBRATION_TEMPERATURE
}

function parseConfidence(rec) {
  const raw =
    rec.confidence !== undefined
      ? rec.confidence
      : rec.predictedConfidence !== undefined
        ? rec.predictedConfidence
        : rec.routerConfidence
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return null
  const n = Number(raw)
  if (!Number.isFinite(n)) return null
  return clamp01(n)
}

function parseBinaryFlag(val) {
  if (typeof val === 'boolean') return val ? 1 : 0
  if (val === 1 || val === 0) return val
  return null
}

function parseOutcome(rec) {
  const fromVerified = parseBinaryFlag(rec.verifiedPass)
  if (fromVerified !== null) return fromVerified

  const fromApproved = parseBinaryFlag(rec.approved)
  if (fromApproved !== null) return fromApproved

  if (typeof rec.verifierStatus === 'string') {
    const vs = rec.verifierStatus.trim().toLowerCase()
    if (vs === 'verified_pass' || vs === 'repaired_pass') return 1
    if (vs === 'fail') return 0
    if (vs === 'pending') return null
  }

  const fromOk = parseBinaryFlag(rec.ok)
  if (fromOk !== null) return fromOk

  const fromSuccess = parseBinaryFlag(rec.success)
  if (fromSuccess !== null) return fromSuccess

  if (typeof rec.reviewVerdict === 'string') {
    const rv = rec.reviewVerdict.trim().toLowerCase()
    if (rv === 'approved') return 1
    if (rv === 'rejected' || rv === 'changes_requested') return 0
  }

  return null
}

function buildArmMeta(rec) {
  const agentId = String(rec.agentId || '').trim()
  const model = String(rec.model || rec.modelUsed || '').trim()
  const rawEffort = String(rec.effort || '').trim()
  const effort = rawEffort.toLowerCase() === 'auto' ? '' : rawEffort
  const explicitArmKey = String(rec.armKey || '').trim()

  let armKey = explicitArmKey
  if (!armKey && agentId) {
    if (model && effort) armKey = `${agentId}:${model}@${effort}`
    else if (model) armKey = `${agentId}:${model}`
    else if (effort) armKey = `${agentId}@${effort}`
    else armKey = agentId
  }

  if (!armKey) return null
  return {
    armKey,
    agentId: agentId || armKey.split(/[:@]/)[0] || armKey,
    model,
    effort
  }
}

function computeSliceMetrics(items, numBins, temperature = 1) {
  const n = items.length
  const bins = Array.from({ length: numBins }, (_, i) => ({
    binIndex: i,
    lower: round4(i / numBins),
    upper: round4((i + 1) / numBins),
    count: 0,
    sumP: 0,
    sumY: 0
  }))

  if (n === 0) {
    return {
      samples: 0,
      avgConfidence: 0,
      empiricalPassRate: 0,
      overconfidenceGap: 0,
      ece: 0,
      brierScore: 0,
      nll: 0,
      bins: bins.map((b) => ({
        binIndex: b.binIndex,
        lower: b.lower,
        upper: b.upper,
        count: 0,
        avgConfidence: 0,
        empiricalPassRate: 0,
        gap: 0
      }))
    }
  }

  let totalP = 0
  let totalY = 0
  let totalBrier = 0
  let totalNll = 0

  for (const item of items) {
    const p = temperature === 1 ? item.confidence : scaleConfidenceByTemperature(item.confidence, temperature)
    const y = item.outcome
    const idx = Math.min(numBins - 1, Math.max(0, Math.floor(p * numBins)))
    const bin = bins[idx]
    bin.count += 1
    bin.sumP += p
    bin.sumY += y

    totalP += p
    totalY += y
    const diff = p - y
    totalBrier += diff * diff
    const clipped = Math.max(PROB_EPS, Math.min(1 - PROB_EPS, p))
    totalNll += -(y * Math.log(clipped) + (1 - y) * Math.log(1 - clipped))
  }

  let ece = 0
  const formattedBins = bins.map((b) => {
    if (b.count === 0) {
      return {
        binIndex: b.binIndex,
        lower: b.lower,
        upper: b.upper,
        count: 0,
        avgConfidence: 0,
        empiricalPassRate: 0,
        gap: 0
      }
    }
    const avgP = b.sumP / b.count
    const emp = b.sumY / b.count
    const gap = Math.abs(avgP - emp)
    ece += (b.count / n) * gap
    return {
      binIndex: b.binIndex,
      lower: b.lower,
      upper: b.upper,
      count: b.count,
      avgConfidence: round6(avgP),
      empiricalPassRate: round6(emp),
      gap: round6(gap)
    }
  })

  const avgConfidence = totalP / n
  const empiricalPassRate = totalY / n

  return {
    samples: n,
    avgConfidence: round6(avgConfidence),
    empiricalPassRate: round6(empiricalPassRate),
    overconfidenceGap: round6(avgConfidence - empiricalPassRate),
    ece: round6(ece),
    brierScore: round6(totalBrier / n),
    nll: round6(totalNll / n),
    bins: formattedBins
  }
}

/**
 * Deterministic 1D grid search over `T in [0.5, 3.0]` (step `0.05`) minimizing NLL,
 * with Brier score as tie-breaker and proximity to `T = 1.0` as final tie-breaker.
 */
function findOptimalTemperature(items, numBins) {
  const minSteps = Math.round(MIN_CALIBRATION_TEMPERATURE / CALIBRATION_TEMPERATURE_STEP)
  const maxSteps = Math.round(MAX_CALIBRATION_TEMPERATURE / CALIBRATION_TEMPERATURE_STEP)

  let best = null
  for (let step = minSteps; step <= maxSteps; step += 1) {
    const T = Number((step * CALIBRATION_TEMPERATURE_STEP).toFixed(2))
    const metrics = computeSliceMetrics(items, numBins, T)
    if (!best) {
      best = { T, metrics }
      continue
    }
    const nllDiff = metrics.nll - best.metrics.nll
    if (nllDiff < -1e-9) {
      best = { T, metrics }
    } else if (Math.abs(nllDiff) <= 1e-9) {
      const brierDiff = metrics.brierScore - best.metrics.brierScore
      if (brierDiff < -1e-9) {
        best = { T, metrics }
      } else if (Math.abs(brierDiff) <= 1e-9 && Math.abs(T - 1) < Math.abs(best.T - 1)) {
        best = { T, metrics }
      }
    }
  }

  return {
    recommendedTemperature: best ? best.T : DEFAULT_CALIBRATION_TEMPERATURE,
    projectedEce: best ? best.metrics.ece : 0,
    projectedBrier: best ? best.metrics.brierScore : 0,
    projectedNll: best ? best.metrics.nll : 0
  }
}

/**
 * Compute global and per-arm router calibration metrics (ECE, Brier, NLL, overconfidence gap),
 * detect calibration drift, and recommend per-arm & global temperature scaling parameters.
 */
export function computeRouterCalibration(
  records = [],
  { numBins = 10, minArmSamples = 10, eceDriftThreshold = 0.08 } = {}
) {
  const cleanNumBins = Math.max(2, Math.min(100, Math.floor(Number(numBins) || 10)))
  const cleanMinArmSamples = Math.max(1, Math.floor(Number(minArmSamples) || 10))
  const rawThresh = Number(eceDriftThreshold)
  const cleanEceThreshold = Number.isFinite(rawThresh) ? clamp01(rawThresh) : 0.08

  const list = Array.isArray(records) ? records : []
  const validItems = []
  const byArm = new Map()
  let skippedCount = 0

  for (const rec of list) {
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
      skippedCount += 1
      continue
    }
    const confidence = parseConfidence(rec)
    const outcome = parseOutcome(rec)
    const armMeta = buildArmMeta(rec)
    if (confidence === null || outcome === null || !armMeta) {
      skippedCount += 1
      continue
    }

    const item = { ...armMeta, confidence, outcome }
    validItems.push(item)
    if (!byArm.has(armMeta.armKey)) {
      byArm.set(armMeta.armKey, { meta: armMeta, items: [] })
    }
    byArm.get(armMeta.armKey).items.push(item)
  }

  const globalSlice = computeSliceMetrics(validItems, cleanNumBins, 1)
  const arms = {}
  const armList = []
  const driftAlerts = []
  const recommendedTemperatures = {}

  for (const [armKey, group] of byArm.entries()) {
    const slice = computeSliceMetrics(group.items, cleanNumBins, 1)
    const driftAlert = slice.samples >= cleanMinArmSamples && slice.ece > cleanEceThreshold
    const tempResult = driftAlert
      ? findOptimalTemperature(group.items, cleanNumBins)
      : {
          recommendedTemperature: DEFAULT_CALIBRATION_TEMPERATURE,
          projectedEce: slice.ece,
          projectedBrier: slice.brierScore,
          projectedNll: slice.nll
        }

    const armReport = {
      armKey,
      agentId: group.meta.agentId,
      model: group.meta.model,
      effort: group.meta.effort,
      ...slice,
      driftAlert,
      recommendedTemperature: tempResult.recommendedTemperature,
      projectedEce: tempResult.projectedEce,
      projectedBrier: tempResult.projectedBrier
    }

    arms[armKey] = armReport
    armList.push(armReport)

    if (driftAlert) {
      recommendedTemperatures[armKey] = tempResult.recommendedTemperature
      driftAlerts.push({
        armKey,
        agentId: group.meta.agentId,
        model: group.meta.model,
        effort: group.meta.effort,
        samples: armReport.samples,
        avgConfidence: armReport.avgConfidence,
        empiricalPassRate: armReport.empiricalPassRate,
        overconfidenceGap: armReport.overconfidenceGap,
        ece: armReport.ece,
        brierScore: armReport.brierScore,
        recommendedTemperature: armReport.recommendedTemperature,
        projectedEce: armReport.projectedEce,
        projectedBrier: armReport.projectedBrier
      })
    }
  }

  armList.sort((a, b) => b.samples - a.samples || b.ece - a.ece || a.armKey.localeCompare(b.armKey))
  driftAlerts.sort((a, b) => b.ece - a.ece || b.samples - a.samples || a.armKey.localeCompare(b.armKey))

  const globalDrift = globalSlice.samples >= cleanMinArmSamples && globalSlice.ece > cleanEceThreshold
  const globalTemp = globalDrift
    ? findOptimalTemperature(validItems, cleanNumBins)
    : {
        recommendedTemperature: DEFAULT_CALIBRATION_TEMPERATURE,
        projectedEce: globalSlice.ece,
        projectedBrier: globalSlice.brierScore,
        projectedNll: globalSlice.nll
      }

  return {
    sampleCount: validItems.length,
    skippedCount,
    numBins: cleanNumBins,
    minArmSamples: cleanMinArmSamples,
    eceDriftThreshold: cleanEceThreshold,
    ...globalSlice,
    driftAlert: globalDrift || driftAlerts.length > 0,
    recommendedTemperature: globalTemp.recommendedTemperature,
    projectedEce: globalTemp.projectedEce,
    projectedBrier: globalTemp.projectedBrier,
    arms,
    armList,
    driftAlerts,
    recommendedTemperatures
  }
}

function fmtPct(v) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return 'n/a'
  return `${(Number(v) * 100).toFixed(1)}%`
}

function fmtNum(v, digits = 3) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return 'n/a'
  return Number(v).toFixed(digits)
}

function fmtSignedPct(v) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return 'n/a'
  const pct = Number(v) * 100
  const sign = pct > 0 ? '+' : ''
  return `${sign}${pct.toFixed(1)}%`
}

/**
 * Format a calibration result as concise Chinese Markdown for `/probe` and offline EDD eval reports.
 */
export function formatCalibrationReportMarkdown(calibration = null) {
  if (!calibration || typeof calibration !== 'object' || Number(calibration.sampleCount || 0) === 0) {
    return [
      '## 路由置信度校准报告（Router Calibration）',
      '',
      '- 暂无有效路由校准样本（需包含 `confidence`、路由臂及实际通过结果）。'
    ].join('\n')
  }

  const minSamples = Number(calibration.minArmSamples || 10)
  const driftCount = Array.isArray(calibration.driftAlerts) ? calibration.driftAlerts.length : 0
  const statusBadge = calibration.driftAlert ? `⚠️ 检测到校准漂移（${driftCount} 个臂告警）` : '✅ 校准正常'

  const lines = [
    '## 路由置信度校准报告（Router Calibration）',
    '',
    `- **总体状态**: ${statusBadge} | **有效样本**: ${calibration.sampleCount}（跳过异常 ${calibration.skippedCount || 0}）`,
    `- **全局指标**: 平均置信度 ${fmtPct(calibration.avgConfidence)} | 实测通过率 ${fmtPct(calibration.empiricalPassRate)} | 过自信偏差 ${fmtSignedPct(calibration.overconfidenceGap)} | ECE \`${fmtNum(calibration.ece, 4)}\` | Brier \`${fmtNum(calibration.brierScore, 4)}\` | 全局建议温度 \`T=${fmtNum(calibration.recommendedTemperature, 2)}\``
  ]

  const rows = Array.isArray(calibration.armList)
    ? calibration.armList
    : calibration.arms && typeof calibration.arms === 'object'
      ? Object.values(calibration.arms)
      : []

  if (rows.length > 0) {
    lines.push('')
    lines.push('| 臂 | 样本数 | 平均置信度 | 实测通过率 | ECE | Brier | 建议温度 | 状态 |')
    lines.push('|---|---:|---:|---:|---:|---:|---:|---|')
    for (const arm of rows) {
      const armStatus =
        arm.samples < minSamples
          ? '样本不足'
          : arm.driftAlert
            ? `⚠️ 漂移告警（预期 ECE ${fmtNum(arm.projectedEce, 3)}）`
            : '✅ 正常'
      lines.push(
        `| \`${arm.armKey}\` | ${arm.samples} | ${fmtPct(arm.avgConfidence)} | ${fmtPct(arm.empiricalPassRate)} | ${fmtNum(arm.ece, 4)} | ${fmtNum(arm.brierScore, 4)} | ${fmtNum(arm.recommendedTemperature, 2)} | ${armStatus} |`
      )
    }
  }

  return lines.join('\n')
}

/**
 * Build a structured, user-confirmable `routing-policy.json` patch proposal for
 * `calibrationTemperatures` when one or more routing arms exhibit calibration drift.
 */
export function buildCalibrationPolicyProposal(records = [], opts = {}) {
  const calibration = computeRouterCalibration(records, opts)
  const driftAlerts = Array.isArray(calibration.driftAlerts) ? calibration.driftAlerts : []

  if (driftAlerts.length === 0) {
    return {
      hasProposal: false,
      reason: 'no_calibration_drift',
      calibration
    }
  }

  const calibrationTemperatures = {}
  for (const alert of driftAlerts) {
    if (!alert?.armKey) continue
    calibrationTemperatures[alert.armKey] = clampCalibrationTemperature(alert.recommendedTemperature)
  }

  const driftCount = driftAlerts.length
  const patch = { calibrationTemperatures }

  const lines = [
    '### 路由校准温度补丁建议（需人工确认）',
    '',
    `- 检测到 **${driftCount}** 个路由臂存在校准漂移（ECE > \`${fmtNum(calibration.eceDriftThreshold, 2)}\`，最小样本数 \`${calibration.minArmSamples}\`），建议更新 \`routing-policy.json\` 的 \`calibrationTemperatures\`（需用户确认后写入）：`,
    '',
    '| 臂 | 样本数 | 当前 ECE | 过自信偏差 | 建议温度 | 预期 ECE | 预期 Brier |',
    '|---|---:|---:|---:|---:|---:|---:|'
  ]
  for (const alert of driftAlerts) {
    lines.push(
      `| \`${alert.armKey}\` | ${alert.samples} | ${fmtNum(alert.ece, 4)} | ${fmtSignedPct(alert.overconfidenceGap)} | ${fmtNum(calibrationTemperatures[alert.armKey], 2)} | ${fmtNum(alert.projectedEce, 4)} | ${fmtNum(alert.projectedBrier, 4)} |`
    )
  }
  lines.push('', '```json', JSON.stringify(patch, null, 2), '```')

  return {
    hasProposal: true,
    requiresUserConfirm: true,
    target: 'routing-policy.json',
    patch,
    driftCount,
    summaryMarkdown: lines.join('\n'),
    calibration
  }
}
