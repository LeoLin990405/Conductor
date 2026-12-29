/**
 * worker/orchestrator/plan-compiler.mjs — Planner-Dispatcher Separation & Deterministic Plan Compiler (v13.3.0)
 *
 * Decouples "planning" from "dispatching":
 *   1. Super-Agent Brain emits a minimal `dispatch_planner` action (never authoring multi-wave
 *      implementation briefs blindly without codebase access).
 *   2. An independent codebase-reading Planner Agent (`role: 'architect', mode: 'plan'`) inspects
 *      the repository and outputs a human-readable summary plus a strict ````json:execution-plan````
 *      contract (`ExecutionPlan v1`).
 *   3. This module deterministically extracts, validates (schema, DAG acyclicity, same-wave
 *      `build` `ownedPaths` collision detection, and `scanSkillContent` anti-injection screening),
 *      optionally orchestrates a cross-vendor Plan Review (`Planner vendor != Reviewer vendor`),
 *      and compiles the approved plan directly into `thread.wavePipeline` for zero-Brain-translation
 *      autonomous wave execution via `dispatchAutoWave`.
 *
 * Strictly obeys the 5-domain DAG (`orchestrator -> ['runtime', 'decision', 'knowledge']`) with
 * zero runtime npm dependencies.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { classifyReviewVerdict, classifySwarmPlanGate } from '../decision/index.mjs'
import { scanSkillContent } from '../knowledge/index.mjs'
import { syncGoalLedgerFromPipeline } from './goal-autopilot.mjs'
import { parseReviewIssueCounts } from './peer-review-loop.mjs'
import {
  buildSwarmPlanCardPayload,
  shouldHoldPlanForConfirmation
} from './swarm-plan-gate.mjs'
import {
  MAX_PIPELINE_WAVES,
  attachWavePipelineToThread,
  makeWaveOwnership
} from './wave-pipeline.mjs'

export const EXECUTION_PLAN_VERSION = 1
export const MAX_PLAN_VALIDATION_RETRIES = 2
export const MAX_PLAN_REVIEW_ROUNDS = 2
export const MAX_PLAN_WORKERS_PER_WAVE = 8

const VALID_PLAN_ROLES = new Set(['research', 'architect', 'implement', 'review', 'debug'])
const VALID_PLAN_MODES = new Set(['plan', 'build'])
const VALID_PLAN_EFFORTS = new Set(['low', 'medium', 'high', 'max'])
const VALID_PLAN_WAKEUP_POLICIES = new Set(['each', 'barrier'])
const VALID_PLAN_ADVANCE_MODES = new Set(['auto', 'brain'])

function cleanStr(raw, maxLen = 400) {
  const s = String(raw ?? '').trim()
  return s.length > maxLen ? s.slice(0, maxLen) : s
}

function normalizeRepoRelPath(raw) {
  let p = String(raw ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/\/+/g, '/')
    .replace(/\/$/, '')
  if (!p || p === '.' || p.startsWith('../') || p.includes('/../') || path.isAbsolute(p)) return ''
  return p
}

function pathsOverlap(a, b) {
  if (!a || !b) return false
  if (a === b) return true
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
}

function canonicalJson(val) {
  if (Array.isArray(val)) return `[${val.map((v) => canonicalJson(v)).join(',')}]`
  if (val && typeof val === 'object') {
    const keys = Object.keys(val).sort()
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(val[k])}`).join(',')}}`
  }
  return JSON.stringify(val)
}

export function computeExecutionPlanSha256(normalizedPlan) {
  return crypto.createHash('sha256').update(canonicalJson(normalizedPlan)).digest('hex')
}

export function generateExecutionPlanId() {
  return `plan_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`
}

/**
 * Build a self-contained read-only `architect` worker brief instructing the Planner Agent
 * to inspect the real codebase and emit a strict `ExecutionPlan v1` contract.
 */
export function buildPlannerWorkerBrief({
  planId = '',
  goal = '',
  title = '',
  constraints = [],
  worktreePath = '',
  revisionErrors = [],
  reviewerFeedback = ''
} = {}) {
  const pid = cleanStr(planId || generateExecutionPlanId(), 48)
  const constraintLines = Array.isArray(constraints)
    ? constraints.map((c) => `- ${cleanStr(c, 240)}`).filter((l) => l.length > 2)
    : []
  const lines = [
    `[EXECUTION PLANNER · planId=${pid}]`,
    worktreePath ? `目标仓库：${worktreePath}（严格只读，禁止修改任何仓库文件）` : '严格只读规划，禁止修改任何仓库文件。',
    title ? `任务主题：${cleanStr(title, 120)}` : '',
    `目标需求：${cleanStr(goal, 2400)}`,
    constraintLines.length > 0 ? `附加约束：\n${constraintLines.join('\n')}` : '',
    '',
    '请先实际阅读仓库相关源码、测试与架构约束，不要凭空猜测文件路径或接口。',
    '完成后请输出：',
    '1) 简明中文方案说明（背景、拆波思路、风险与验证策略）；',
    '2) 末尾必须包含一个严格合法的 ````json:execution-plan```` 代码块，供宿主确定性编译并自动逐波派发（不需要主管再手动改写）：',
    '```json:execution-plan',
    '{',
    `  "version": ${EXECUTION_PLAN_VERSION},`,
    `  "planId": "${pid}",`,
    '  "title": "<中文短标题>",',
    '  "goal": "<精炼目标>",',
    '  "waves": [',
    '    {',
    '      "label": "Wave 1: <波次名称>",',
    '      "wakeupPolicy": "barrier",',
    '      "advanceMode": "auto",',
    '      "workers": [',
    '        {',
    '          "id": "w1_a",',
    '          "role": "implement|research|architect|review|debug",',
    '          "mode": "build|plan",',
    '          "label": "<中文短标题>",',
    '          "brief": "<完整可执行说明：含具体文件路径、改动边界、验证命令与验收标准>",',
    '          "ownedPaths": ["relative/path/file.mjs"],',
    '          "dependsOn": [],',
    '          "effort": "medium",',
    `          "outputFile": "${pid}-w1-a.md"`,
    '        }',
    '      ]',
    '    }',
    '  ]',
    '}',
    '```',
    '硬性契约规则：',
    `- waves 数量 1..${MAX_PIPELINE_WAVES}，每波 workers 数量 1..${MAX_PLAN_WORKERS_PER_WAVE}；同波并行 build 切片的 ownedPaths 必须严格互不重叠（禁止同文件或父子目录冲突）；`,
    '- 每个 worker.id 必须全计划唯一；dependsOn 只能引用更早波次的 worker.id（禁止同波或前向/循环依赖）；',
    '- 每个修改波次之后应规划独立跨厂 review 波次（role:"review", mode:"plan"）验收 P0/P1；每个 worker 须提供唯一 outputFile 文件名。'
  ]

  if (Array.isArray(revisionErrors) && revisionErrors.length > 0) {
    lines.push(
      '',
      '【上版计划确定性校验未通过，请逐条修正后重新输出完整 json:execution-plan】',
      ...revisionErrors.slice(0, 12).map((e, i) => `${i + 1}. ${cleanStr(e, 260)}`)
    )
  }
  if (reviewerFeedback && String(reviewerFeedback).trim()) {
    lines.push(
      '',
      '【跨厂商 Plan Reviewer 打回意见，请吸收所有 P0/P1 意见后重新输出完整 json:execution-plan】',
      String(reviewerFeedback).trim().slice(0, 3200)
    )
  }
  return lines.filter((l) => l !== '').join('\n')
}

/**
 * Extract an `ExecutionPlan` JSON object from Planner output text or fallback on-disk JSON file.
 */
export function extractExecutionPlanJson(rawText = '', { fallbackJsonPath = '' } = {}) {
  const txt = String(rawText || '')

  // 1. Explicit ```json:execution-plan ... ``` fenced block (take the last one in case of self-correction)
  const taggedMatches = [...txt.matchAll(/```json:execution-plan\s*([\s\S]*?)```/gi)]
  for (let i = taggedMatches.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(taggedMatches[i][1].trim())
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { ok: true, plan: parsed, source: 'fenced_execution_plan' }
      }
    } catch {
      // continue trying
    }
  }

  // 2. Fallback on-disk JSON file if planner wrote it directly (refuse symlinks, cap 512KB)
  if (fallbackJsonPath) {
    try {
      const st = fs.lstatSync(fallbackJsonPath)
      if (!st.isSymbolicLink() && st.isFile() && st.size > 0 && st.size <= 512 * 1024) {
        const parsed = JSON.parse(fs.readFileSync(fallbackJsonPath, 'utf8'))
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return { ok: true, plan: parsed, source: 'disk_json' }
        }
      }
    } catch {
      // ignore missing/invalid disk fallback
    }
  }

  // 3. Any generic ```json ... ``` block containing `"waves"`
  const genericMatches = [...txt.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)]
  for (let i = genericMatches.length - 1; i >= 0; i -= 1) {
    const body = genericMatches[i][1].trim()
    if (!body.startsWith('{') || !body.includes('"waves"')) continue
    try {
      const parsed = JSON.parse(body)
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.waves)) {
        return { ok: true, plan: parsed, source: 'fenced_json' }
      }
    } catch {
      // continue
    }
  }

  // 4. Whole-text raw JSON fallback
  const trimmed = txt.trim()
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.waves)) {
        return { ok: true, plan: parsed, source: 'raw_json' }
      }
    } catch {
      // fall through
    }
  }

  return {
    ok: false,
    plan: null,
    source: null,
    error: '未在 Planner 输出中找到合法的 ```json:execution-plan``` 计划 JSON 块'
  }
}

/**
 * Deterministic, fail-closed validator for `ExecutionPlan v1`:
 *   - Validates waves/workers schema, role/mode/effort enums, and unique worker IDs
 *   - Enforces strict DAG ordering (every `dependsOn` must point to a strictly earlier wave)
 *   - Detects same-wave `build` worker `ownedPaths` collisions (exact match or parent/child overlap)
 *   - Screens plan title, goal, and every worker brief via `scanSkillContent` (blocks prompt injection)
 */
export function validateExecutionPlan(
  plan,
  {
    expectedPlanId = '',
    maxWaves = MAX_PIPELINE_WAVES,
    maxWorkersPerWave = MAX_PLAN_WORKERS_PER_WAVE
  } = {}
) {
  const errors = []
  const warnings = []

  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
    return { ok: false, errors: ['execution plan must be a JSON object'], warnings, normalizedPlan: null, planSha256: null }
  }

  if (plan.version !== undefined && Number(plan.version) !== EXECUTION_PLAN_VERSION) {
    errors.push(`unsupported plan version "${plan.version}" (expected ${EXECUTION_PLAN_VERSION})`)
  }

  const rawWaves = Array.isArray(plan.waves) ? plan.waves : null
  if (!rawWaves || rawWaves.length === 0) {
    errors.push('plan.waves must be a non-empty array')
    return { ok: false, errors, warnings, normalizedPlan: null, planSha256: null }
  }
  if (rawWaves.length > maxWaves) {
    errors.push(`plan.waves length (${rawWaves.length}) exceeds maximum of ${maxWaves}`)
  }

  const planId = cleanStr(plan.planId || expectedPlanId || generateExecutionPlanId(), 64)
  const title = cleanStr(plan.title || '执行计划', 120)
  const goal = cleanStr(plan.goal || title, 1200)

  const headerScan = scanSkillContent(`${title}\n${goal}`, { skillName: `plan:${planId}` })
  if (headerScan.verdict === 'BLOCK') {
    errors.push(`security_block: plan header flagged (${headerScan.findings.map((f) => f.ruleId || f.id || f.category).join(', ')})`)
  } else if (headerScan.verdict === 'WARN') {
    warnings.push(`plan header security warning (riskScore=${headerScan.riskScore})`)
  }

  const seenWorkerIds = new Set()
  const workerWaveIndex = new Map()
  const seenOutputFiles = new Set()
  const normalizedWaves = []

  for (let wIdx = 0; wIdx < Math.min(rawWaves.length, maxWaves); wIdx += 1) {
    const rawW = rawWaves[wIdx]
    const wPrefix = `waves[${wIdx}]`
    if (!rawW || typeof rawW !== 'object' || Array.isArray(rawW)) {
      errors.push(`${wPrefix} must be an object`)
      continue
    }
    const rawWorkers = Array.isArray(rawW.workers) ? rawW.workers : null
    if (!rawWorkers || rawWorkers.length === 0) {
      errors.push(`${wPrefix}.workers must be a non-empty array`)
      continue
    }
    if (rawWorkers.length > maxWorkersPerWave) {
      errors.push(`${wPrefix}.workers length (${rawWorkers.length}) exceeds maximum of ${maxWorkersPerWave}`)
    }

    const wakeupPolicyRaw = String(rawW.wakeupPolicy || (rawWorkers.length >= 2 ? 'barrier' : 'each')).trim().toLowerCase()
    const wakeupPolicy = VALID_PLAN_WAKEUP_POLICIES.has(wakeupPolicyRaw) ? wakeupPolicyRaw : 'barrier'
    const advanceModeRaw = String(rawW.advanceMode || 'auto').trim().toLowerCase()
    const advanceMode = VALID_PLAN_ADVANCE_MODES.has(advanceModeRaw) ? advanceModeRaw : 'auto'
    const waveLabel = cleanStr(rawW.label || `Wave ${wIdx + 1}`, 80) || `Wave ${wIdx + 1}`

    const waveBuildOwners = [] // { workerId, label, path }
    const normalizedWorkers = []

    for (let j = 0; j < Math.min(rawWorkers.length, maxWorkersPerWave); j += 1) {
      const rw = rawWorkers[j]
      const prefix = `${wPrefix}.workers[${j}]`
      if (!rw || typeof rw !== 'object' || Array.isArray(rw)) {
        errors.push(`${prefix} must be an object`)
        continue
      }

      const id = cleanStr(rw.id || `w${wIdx + 1}_${j + 1}`, 48)
      if (!/^[a-zA-Z0-9._-]{1,48}$/.test(id)) {
        errors.push(`${prefix}.id "${id}" contains invalid characters`)
      } else if (seenWorkerIds.has(id)) {
        errors.push(`${prefix}.id "${id}" is duplicated across waves`)
      } else {
        seenWorkerIds.add(id)
        workerWaveIndex.set(id, wIdx)
      }

      const role = String(rw.role || 'implement').trim().toLowerCase()
      if (!VALID_PLAN_ROLES.has(role)) {
        errors.push(`${prefix}.role "${rw.role}" is invalid (allowed: ${[...VALID_PLAN_ROLES].join(', ')})`)
      }

      const defaultMode = ['research', 'architect', 'review'].includes(role) ? 'plan' : 'build'
      const mode = String(rw.mode || defaultMode).trim().toLowerCase()
      if (!VALID_PLAN_MODES.has(mode)) {
        errors.push(`${prefix}.mode "${rw.mode}" is invalid (allowed: plan, build)`)
      }

      const effortRaw = String(rw.effort || (role === 'review' || role === 'architect' ? 'high' : 'medium')).trim().toLowerCase()
      const effort = VALID_PLAN_EFFORTS.has(effortRaw) ? effortRaw : 'medium'

      const label = cleanStr(rw.label || rw.title || `${role}-${id}`, 80)
      const brief = String(rw.brief || rw.prompt || '').trim()
      if (!brief || brief.length < 12) {
        errors.push(`${prefix}.brief must be a non-empty actionable instruction (>= 12 chars)`)
      } else {
        const briefScan = scanSkillContent(brief, { skillName: `plan:${planId}:${id}` })
        if (briefScan.verdict === 'BLOCK') {
          errors.push(
            `security_block: ${prefix}.brief flagged (${briefScan.findings.map((f) => f.ruleId || f.id || f.category).join(', ')})`
          )
        } else if (briefScan.verdict === 'WARN') {
          warnings.push(`${prefix}.brief security warning (riskScore=${briefScan.riskScore})`)
        }
      }

      const ownedPaths = []
      if (Array.isArray(rw.ownedPaths)) {
        for (const p of rw.ownedPaths) {
          const norm = normalizeRepoRelPath(p)
          if (norm) ownedPaths.push(norm)
        }
      }
      if (mode === 'build' && ownedPaths.length > 0) {
        for (const op of ownedPaths) {
          for (const prev of waveBuildOwners) {
            if (prev.workerId !== id && pathsOverlap(prev.path, op)) {
              errors.push(
                `${wPrefix} build file-ownership collision between "${prev.workerId}" (${prev.path}) and "${id}" (${op})`
              )
            }
          }
          waveBuildOwners.push({ workerId: id, label, path: op })
        }
      }

      const dependsOn = Array.isArray(rw.dependsOn)
        ? rw.dependsOn.map((d) => cleanStr(d, 48)).filter(Boolean)
        : []

      const rawOut = cleanStr(rw.outputFile || `${planId}-${id}.md`, 96)
      const outBase = path.basename(rawOut).replace(/[^a-zA-Z0-9._-]/g, '_') || `${planId}-${id}.md`
      if (seenOutputFiles.has(outBase.toLowerCase())) {
        warnings.push(`${prefix}.outputFile "${outBase}" duplicated; auto-disambiguated`)
      }
      const uniqueOut = seenOutputFiles.has(outBase.toLowerCase()) ? `${wIdx + 1}-${j + 1}-${outBase}` : outBase
      seenOutputFiles.add(uniqueOut.toLowerCase())

      normalizedWorkers.push({
        id,
        role: VALID_PLAN_ROLES.has(role) ? role : 'implement',
        mode: VALID_PLAN_MODES.has(mode) ? mode : defaultMode,
        effort,
        label,
        brief,
        ownedPaths,
        dependsOn,
        outputFile: uniqueOut,
        agent: cleanStr(rw.agent || 'auto', 48) || 'auto',
        subagents: rw.subagents !== undefined ? rw.subagents : 'auto',
        ...(Array.isArray(rw.excludeVendors) && rw.excludeVendors.length > 0
          ? { excludeVendors: rw.excludeVendors.map((v) => String(v).trim().toLowerCase()).filter(Boolean) }
          : {})
      })
    }

    normalizedWaves.push({
      label: waveLabel,
      wakeupPolicy,
      advanceMode,
      goalHint: cleanStr(rawW.goalHint || '', 300),
      workers: normalizedWorkers
    })
  }

  // Validate strict DAG dependencies (must point to an existing worker in a strictly earlier wave)
  for (let wIdx = 0; wIdx < normalizedWaves.length; wIdx += 1) {
    for (const w of normalizedWaves[wIdx].workers) {
      for (const dep of w.dependsOn) {
        if (!workerWaveIndex.has(dep)) {
          errors.push(`waves[${wIdx}] worker "${w.id}" dependsOn unknown worker "${dep}"`)
        } else if (workerWaveIndex.get(dep) >= wIdx) {
          errors.push(
            `waves[${wIdx}] worker "${w.id}" dependsOn "${dep}" in wave ${workerWaveIndex.get(dep)} (must reference an earlier wave to preserve DAG)`
          )
        }
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, warnings, normalizedPlan: null, planSha256: null }
  }

  const normalizedPlan = {
    version: EXECUTION_PLAN_VERSION,
    planId,
    title,
    goal,
    waves: normalizedWaves
  }
  const planSha256 = computeExecutionPlanSha256(normalizedPlan)
  return { ok: true, errors: [], warnings, normalizedPlan, planSha256 }
}

/**
 * Compile a validated `ExecutionPlan v1` into the exact `wave-pipeline.mjs` waves structure
 * ready for `attachWavePipelineToThread` + `dispatchAutoWave`.
 */
export function compileExecutionPlanToWaves(
  normalizedPlan,
  { planSha256 = '', planJsonPath = '', planMdPath = '' } = {}
) {
  if (!normalizedPlan || !Array.isArray(normalizedPlan.waves) || normalizedPlan.waves.length === 0) {
    return null
  }
  const effectiveSha = planSha256 || computeExecutionPlanSha256(normalizedPlan)
  const waves = normalizedPlan.waves.map((w, idx) => ({
    label: w.label || `Wave ${idx + 1}`,
    advanceMode: idx === 0 ? 'auto' : w.advanceMode === 'brain' ? 'brain' : 'auto',
    wakeupPolicy: w.wakeupPolicy === 'each' ? 'each' : 'barrier',
    goalHint: w.goalHint || '',
    workers: (w.workers || []).map((wk) => {
      const ownershipLine =
        Array.isArray(wk.ownedPaths) && wk.ownedPaths.length > 0
          ? `\n\n[Plan File Ownership (planId=${normalizedPlan.planId})]\n仅允许修改/聚焦以下路径范围：${wk.ownedPaths.join(', ')}`
          : ''
      return {
        action: 'dispatch_worker',
        role: wk.role,
        mode: wk.mode,
        effort: wk.effort,
        label: wk.label,
        brief: `${wk.brief}${ownershipLine}`,
        agent: wk.agent || 'auto',
        subagents: wk.subagents ?? 'auto',
        outputFile: wk.outputFile,
        ...(Array.isArray(wk.excludeVendors) && wk.excludeVendors.length > 0
          ? { excludeVendors: wk.excludeVendors }
          : {})
      }
    })
  }))

  return {
    title: normalizedPlan.title || '执行计划',
    waves,
    planMeta: {
      planId: normalizedPlan.planId,
      planSha256: effectiveSha,
      planJsonPath: planJsonPath || null,
      planMdPath: planMdPath || null
    }
  }
}

/**
 * Build a read-only cross-vendor Plan Reviewer prompt (strictly independent from Planner's vendor).
 */
export function buildPlanReviewerBrief({
  planId = '',
  goal = '',
  normalizedPlan = null,
  planJsonPath = '',
  worktreePath = ''
} = {}) {
  const summaryJson = JSON.stringify(normalizedPlan || {}, null, 2).slice(0, 8000)
  return [
    `[CROSS-VENDOR PLAN REVIEW · planId=${planId}]`,
    worktreePath ? `目标仓库：${worktreePath}（严格只读审阅，禁止修改任何仓库文件）` : '严格只读审阅，禁止修改任何仓库文件。',
    `原始需求：${cleanStr(goal, 1200)}`,
    planJsonPath ? `计划 JSON 落盘路径：${planJsonPath}` : '',
    '',
    '请独立核查下方 ExecutionPlan v1 计划是否完整、安全、可执行：',
    '1. 涉及的文件路径与接口是否存在遗漏、错位或破坏性回归风险；',
    '2. 波次划分是否合理，并行 build 切片的边界与验收命令是否清晰；',
    '3. 是否存在过度设计或漏掉关键测试/回归/安全边界。',
    '',
    '```json',
    summaryJson,
    '```',
    '',
    '请输出简明中文审阅报告，并在末尾单独一行给出明确裁决：',
    'VERDICT: APPROVE 或 VERDICT: APPROVE_WITH_NITS 或 VERDICT: CHANGES_REQUESTED（若打回请逐条标注 P0/P1 具体修改要求）。'
  ]
    .filter(Boolean)
    .join('\n')
}

function writeJsonAtomic0600(filePath, data) {
  if (!filePath) return
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
  fs.renameSync(tmp, filePath)
}

/**
 * Attach an active Planner session onto `thread.activePlanSession` immediately when
 * `dispatch_planner` spawns its background `architect` worker, and emit `plan.requested`.
 */
export function attachPlannerSessionOnDispatch({
  thread,
  plannerSpec,
  spawnedJobIds = [],
  scratchDir = '',
  worktreeInfo = null,
  turnId = null,
  recordThreadEvent = null,
  now = Date.now()
} = {}) {
  const jobId = Array.isArray(spawnedJobIds) ? spawnedJobIds[0] || null : null
  if (!thread || !plannerSpec || !jobId) return null
  const planId = plannerSpec.planId || generateExecutionPlanId()
  const planMdPath = scratchDir ? path.join(scratchDir, path.basename(plannerSpec.outputFile || `exec-${planId}.md`)) : ''
  const planJsonPath = scratchDir ? path.join(scratchDir, `exec-${planId}.json`) : ''
  const session = {
    planId,
    title: plannerSpec.title || '执行计划',
    goal: plannerSpec.goal || '',
    constraints: Array.isArray(plannerSpec.constraints) ? plannerSpec.constraints : [],
    planReview: plannerSpec.planReview !== false,
    effort: plannerSpec.effort || 'high',
    agent: plannerSpec.agent || 'auto',
    phase: 'authoring',
    status: 'active',
    activeJobId: jobId,
    plannerVendor: null,
    retryCount: 0,
    reviewRound: 0,
    planMdPath,
    planJsonPath,
    planSha256: null,
    normalizedPlan: null,
    pipelineId: null,
    createdAt: now,
    updatedAt: now
  }
  thread.activePlanSession = session
  recordThreadEvent?.(thread.id, {
    turnId,
    worktreePath: worktreeInfo?.path || null,
    worktreeName: worktreeInfo?.displayName || '',
    type: 'plan.requested',
    payload: {
      planId,
      jobId,
      title: session.title,
      planReview: session.planReview,
      planJsonPath: planJsonPath || null
    }
  })
  return session
}

/**
 * Autonomous state-machine handler invoked by `async-job-plane.mjs` when an active
 * Planner (`authoring`) or cross-vendor Plan Reviewer (`reviewing`) job finishes.
 *
 * Returns `{ handled: boolean, action: string, fallbackMessage?: string }`.
 * When `handled === true`, the host has already spawned the next autonomous step
 * (planner retry, cross-vendor plan review, or compiled Wave 1 auto-dispatch) with
 * ZERO redundant Brain translation turns.
 */
export async function handlePlannerJobCompletion({
  liveThread,
  job,
  res,
  outputText = '',
  worktreeInfo,
  brain,
  hostId,
  scratchDir,
  dispatchAutoWaveFn,
  hasActiveReadOnlyUserConstraintFn,
  hasMutatingWorkerSpecFn,
  activeAborts,
  setThreads,
  getThreads,
  recordThreadEvent,
  persistAndNotify,
  confirmPolicy = 'smart',
  skipConfirmGate = false,
  policy = null,
  decisionFetchImpl = undefined,
  now = Date.now()
} = {}) {
  const session = liveThread?.activePlanSession
  const allowConfirmBypass = skipConfirmGate && session?.status === 'awaiting_plan_confirm'
  if (!session || (session.status !== 'active' && !allowConfirmBypass) || !job?.id || (!allowConfirmBypass && session.activeJobId !== job.id)) {
    return { handled: false, action: 'not_planner_job' }
  }

  const launchSingleWorkerStep = async ({ label, workerSpec, introText }) => {
    if (typeof dispatchAutoWaveFn !== 'function') return { ok: false, error: 'auto_wave_runner_unavailable' }
    const autoMsg = {
      id: `m_a_${now.toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
      role: 'assistant',
      status: 'thinking',
      engine: 'freehand',
      isAsyncWakeup: true,
      wakeupJobId: job.id,
      wakeupJobTitle: label,
      wakeupJobStatus: 'done',
      wakeupWorkerLabel: label,
      worktreePath: worktreeInfo?.path || null,
      worktreeName: worktreeInfo?.displayName || '',
      intro: introText,
      content: '',
      delegations: [],
      meter: null,
      diffStat: '',
      error: null,
      createdAt: now,
      finishedAt: null
    }
    liveThread.messages.push(autoMsg)
    liveThread.updatedAt = now
    if (typeof setThreads === 'function' && typeof getThreads === 'function') {
      setThreads([liveThread, ...getThreads().filter((t) => t.id !== liveThread.id)])
    }
    const ac = new AbortController()
    activeAborts?.set?.(liveThread.id, ac)
    persistAndNotify?.()
    try {
      const autoRes = await dispatchAutoWaveFn({
        thread: liveThread,
        wave: { index: 0, label, wakeupPolicy: 'each', workers: [workerSpec] },
        settledWave: null,
        pipelineOwnership: null,
        assistantMsg: autoMsg,
        worktreeInfo,
        brain,
        hostId,
        signal: ac.signal
      })
      const spawnedId = Array.isArray(autoRes?.spawnedJobIds) ? autoRes.spawnedJobIds[0] || null : null
      if (autoRes?.ok && autoRes?.dispatched && spawnedId) {
        session.activeJobId = spawnedId
        session.updatedAt = Date.now()
        persistAndNotify?.()
        return { ok: true, jobId: spawnedId }
      }
      liveThread.messages = liveThread.messages.filter((m) => m.id !== autoMsg.id)
      return { ok: false, error: autoRes?.error || 'dispatch_failed' }
    } catch (err) {
      liveThread.messages = liveThread.messages.filter((m) => m.id !== autoMsg.id)
      return { ok: false, error: String(err?.message || err) }
    } finally {
      if (activeAborts?.get?.(liveThread.id) === ac) activeAborts.delete(liveThread.id)
    }
  }

  const compileAndLaunchWave1 = async (normalizedPlan, planSha256) => {
    const preCheckWorkers = normalizedPlan?.waves?.[0]?.workers || []
    if (
      typeof hasMutatingWorkerSpecFn === 'function' &&
      typeof hasActiveReadOnlyUserConstraintFn === 'function' &&
      hasMutatingWorkerSpecFn(preCheckWorkers) &&
      hasActiveReadOnlyUserConstraintFn(liveThread)
    ) {
      session.status = 'awaiting_readonly_release'
      session.planSha256 = planSha256
      recordThreadEvent?.(liveThread.id, {
        turnId: job.turnId || null,
        worktreePath: worktreeInfo?.path || null,
        worktreeName: worktreeInfo?.displayName || '',
        type: 'plan.compile_degraded_readonly',
        payload: { planId: session.planId, planSha256, waveCount: normalizedPlan.waves.length }
      })
      return { handled: false, action: 'degraded_readonly_constraint' }
    }

    if (!skipConfirmGate && !job?.planConfirmedByUser) {
      const effectivePolicy = session.confirmPolicy || confirmPolicy || 'smart'
      let gate = shouldHoldPlanForConfirmation(normalizedPlan, { policy: effectivePolicy })
      let gateSource = 'deterministic'
      // Hard security/production redlines (`highRiskPaths`) always stay deterministic fail-safe holds.
      // For non-redline plans in `smart` mode, delegate the friction-vs-safety call to local SystemOne when active.
      if (effectivePolicy === 'smart' && (!gate.highRiskPaths || gate.highRiskPaths.length === 0)) {
        const sem = await classifySwarmPlanGate({
          policy: policy || {},
          plan: normalizedPlan,
          fallbackHold: gate.hold,
          ...(decisionFetchImpl ? { fetchImpl: decisionFetchImpl } : {})
        })
        if (sem.source === 'systemone') {
          gateSource = 'systemone'
          gate = {
            hold: sem.decision === 'hold_for_confirm',
            reason: sem.decision === 'hold_for_confirm' ? 'systemone:hold_for_confirm' : 'systemone:auto_execute',
            highRiskPaths: []
          }
        }
      }
      if (gate.hold) {
        session.status = 'awaiting_plan_confirm'
        session.phase = 'awaiting_confirm'
        session.planSha256 = planSha256
        session.normalizedPlan = normalizedPlan
        session.updatedAt = now
        const card = buildSwarmPlanCardPayload({
          session,
          normalizedPlan,
          planSha256,
          holdReason: gate.reason,
          now
        })
        card.gateSource = gateSource
        liveThread.pendingSwarmPlan = card
        const confirmMsg = {
          id: `m_p_${now.toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
          role: 'assistant',
          status: 'done',
          engine: 'freehand',
          isAsyncWakeup: true,
          wakeupJobId: job?.id || null,
          wakeupJobTitle: `蜂群计划待确认 · ${card.title}`,
          wakeupJobStatus: 'done',
          wakeupWorkerLabel: '计划总控卡',
          worktreePath: worktreeInfo?.path || null,
          worktreeName: worktreeInfo?.displayName || '',
          swarmPlanId: card.planId,
          content: `执行计划已通过校验${session.planReview ? '与跨厂审阅' : ''}（${card.waves.length} 波次 · ${card.totalWorkers} 张切片卡）。请确认后开始并发执行：`,
          delegations: [],
          meter: null,
          diffStat: '',
          error: null,
          createdAt: now,
          finishedAt: now
        }
        if (Array.isArray(liveThread.messages)) liveThread.messages.push(confirmMsg)
        liveThread.updatedAt = now
        recordThreadEvent?.(liveThread.id, {
          turnId: job?.turnId || null,
          worktreePath: worktreeInfo?.path || null,
          worktreeName: worktreeInfo?.displayName || '',
          type: 'plan.awaiting_confirm',
          payload: {
            planId: card.planId,
            planSha256,
            reason: gate.reason,
            waveCount: card.waves.length,
            totalWorkers: card.totalWorkers
          }
        })
        persistAndNotify?.()
        return { handled: true, action: 'plan_awaiting_confirm', planId: card.planId, planSha256 }
      }
    }

    const compiled = compileExecutionPlanToWaves(normalizedPlan, {
      planSha256,
      planJsonPath: session.planJsonPath,
      planMdPath: session.planMdPath
    })
    if (!compiled || compiled.waves.length === 0) {
      session.status = 'failed'
      session.error = 'compile_empty_waves'
      return { handled: false, action: 'compile_failed' }
    }

    const wave0 = compiled.waves[0]
    if (
      typeof hasMutatingWorkerSpecFn === 'function' &&
      typeof hasActiveReadOnlyUserConstraintFn === 'function' &&
      hasMutatingWorkerSpecFn(wave0.workers || []) &&
      hasActiveReadOnlyUserConstraintFn(liveThread)
    ) {
      session.status = 'awaiting_readonly_release'
      session.planSha256 = planSha256
      recordThreadEvent?.(liveThread.id, {
        turnId: job.turnId || null,
        worktreePath: worktreeInfo?.path || null,
        worktreeName: worktreeInfo?.displayName || '',
        type: 'plan.compile_degraded_readonly',
        payload: { planId: session.planId, planSha256, waveCount: compiled.waves.length }
      })
      return { handled: false, action: 'degraded_readonly_constraint' }
    }

    const pipe = attachWavePipelineToThread(liveThread, {
      title: compiled.title,
      waves: compiled.waves,
      turnId: job.turnId || null,
      now
    })
    if (pipe) {
      pipe.planMeta = compiled.planMeta
    }
    if (liveThread.pendingSwarmPlan && liveThread.pendingSwarmPlan.planId === session.planId) {
      liveThread.pendingSwarmPlan.status = 'executing'
      liveThread.pendingSwarmPlan.pipelineId = pipe?.pipelineId || null
      liveThread.pendingSwarmPlan.updatedAt = now
    }
    session.status = 'compiled'
    session.planSha256 = planSha256
    session.pipelineId = pipe?.pipelineId || null
    session.finishedAt = now
    session.updatedAt = now
    syncGoalLedgerFromPipeline(
      liveThread,
      { ...normalizedPlan, waves: pipe?.waves || compiled.waves },
      { scratchDir: session.planJsonPath ? path.dirname(session.planJsonPath) : '', now }
    )

    recordThreadEvent?.(liveThread.id, {
      turnId: job.turnId || null,
      worktreePath: worktreeInfo?.path || null,
      worktreeName: worktreeInfo?.displayName || '',
      type: 'plan.compiled',
      payload: {
        planId: session.planId,
        planSha256,
        pipelineId: pipe?.pipelineId || null,
        waveCount: compiled.waves.length,
        totalWorkers: compiled.waves.reduce((s, w) => s + (w.workers?.length || 0), 0),
        planJsonPath: session.planJsonPath || null
      }
    })

    if (typeof dispatchAutoWaveFn !== 'function' || !pipe?.waves?.[0]) {
      return { handled: false, action: 'auto_wave_runner_unavailable' }
    }

    const wave0Obj = pipe.waves[0]
    const ownership = makeWaveOwnership(pipe.pipelineId, 0, wave0Obj.dispatchAttemptId)
    const autoMsg = {
      id: `m_a_${now.toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
      role: 'assistant',
      status: 'thinking',
      engine: 'freehand',
      isAsyncWakeup: true,
      wakeupJobId: job.id,
      wakeupJobTitle: `执行计划 Wave 1 · ${wave0Obj.label}`,
      wakeupJobStatus: 'done',
      wakeupWorkerLabel: wave0Obj.label,
      worktreePath: worktreeInfo?.path || null,
      worktreeName: worktreeInfo?.displayName || '',
      intro: `执行计划已通过校验${session.planReview ? '与跨厂审阅' : ''}（${compiled.waves.length} 波次），正在确定性派发 Wave 1（${wave0Obj.label}）…`,
      content: '',
      delegations: [],
      meter: null,
      diffStat: '',
      error: null,
      createdAt: now,
      finishedAt: null
    }
    liveThread.messages.push(autoMsg)
    liveThread.updatedAt = now
    if (typeof setThreads === 'function' && typeof getThreads === 'function') {
      setThreads([liveThread, ...getThreads().filter((t) => t.id !== liveThread.id)])
    }
    const ac = new AbortController()
    activeAborts?.set?.(liveThread.id, ac)
    persistAndNotify?.()
    try {
      const autoRes = await dispatchAutoWaveFn({
        thread: liveThread,
        wave: wave0Obj,
        settledWave: null,
        pipelineOwnership: ownership,
        assistantMsg: autoMsg,
        worktreeInfo,
        brain,
        hostId,
        signal: ac.signal
      })
      if (autoRes?.awaitingApproval) {
        return { handled: true, action: 'wave1_awaiting_approval' }
      }
      if (autoRes?.ok && autoRes?.dispatched) {
        return { handled: true, action: 'wave1_auto_dispatched', pipelineId: pipe.pipelineId }
      }
      liveThread.messages = liveThread.messages.filter((m) => m.id !== autoMsg.id)
      return { handled: false, action: 'wave1_dispatch_failed' }
    } catch {
      liveThread.messages = liveThread.messages.filter((m) => m.id !== autoMsg.id)
      return { handled: false, action: 'wave1_dispatch_failed' }
    } finally {
      if (activeAborts?.get?.(liveThread.id) === ac) activeAborts.delete(liveThread.id)
    }
  }

  // ── Phase 1: Planner Authoring completed ───────────────────────────────────
  if (session.phase === 'authoring') {
    if (!res?.ok) {
      session.status = 'failed'
      session.error = String(res?.error || `exit_${res?.exitCode ?? -1}`)
      return { handled: false, action: 'planner_worker_failed' }
    }
    const plannerVendor = String(job.vendor || res?.vendor || '').trim().toLowerCase()
    if (plannerVendor) session.plannerVendor = plannerVendor

    const extracted = extractExecutionPlanJson(outputText, { fallbackJsonPath: session.planJsonPath })
    const validated = extracted.ok
      ? validateExecutionPlan(extracted.plan, { expectedPlanId: session.planId })
      : { ok: false, errors: [extracted.error || 'plan JSON missing'], warnings: [], normalizedPlan: null, planSha256: null }

    if (!validated.ok) {
      recordThreadEvent?.(liveThread.id, {
        turnId: job.turnId || null,
        worktreePath: worktreeInfo?.path || null,
        worktreeName: worktreeInfo?.displayName || '',
        type: 'plan.rejected',
        payload: {
          planId: session.planId,
          retryCount: session.retryCount || 0,
          errors: validated.errors.slice(0, 8)
        }
      })
      if ((session.retryCount || 0) < MAX_PLAN_VALIDATION_RETRIES) {
        session.retryCount = (session.retryCount || 0) + 1
        const retryBrief = buildPlannerWorkerBrief({
          planId: session.planId,
          goal: session.goal,
          title: session.title,
          constraints: session.constraints,
          worktreePath: worktreeInfo?.path || '',
          revisionErrors: validated.errors
        })
        const retryOutFile = `${session.planId}-r${session.retryCount}.md`
        const launched = await launchSingleWorkerStep({
          label: `修正执行计划 (第 ${session.retryCount} 次)`,
          introText: `计划确定性校验发现 ${validated.errors.length} 项问题，正在自动退回 Planner 修正…`,
          workerSpec: {
            action: 'dispatch_worker',
            role: 'architect',
            mode: 'plan',
            effort: session.effort || 'high',
            label: `修正执行计划 (R${session.retryCount})`,
            brief: retryBrief,
            agent: session.agent || 'auto',
            outputFile: retryOutFile
          }
        })
        if (launched.ok) return { handled: true, action: 'planner_validation_retry_dispatched' }
      }
      session.status = 'failed'
      session.error = validated.errors.join('; ')
      return { handled: false, action: 'plan_validation_exhausted' }
    }

    // Persist canonical validated ExecutionPlan JSON (`0600`)
    if (!session.planJsonPath && scratchDir) {
      session.planJsonPath = path.join(scratchDir, `exec-${session.planId}.json`)
    }
    try {
      if (session.planJsonPath) writeJsonAtomic0600(session.planJsonPath, validated.normalizedPlan)
    } catch {
      // non-fatal; plan is kept on session
    }
    session.normalizedPlan = validated.normalizedPlan
    session.planSha256 = validated.planSha256

    recordThreadEvent?.(liveThread.id, {
      turnId: job.turnId || null,
      worktreePath: worktreeInfo?.path || null,
      worktreeName: worktreeInfo?.displayName || '',
      type: 'plan.validated',
      payload: {
        planId: session.planId,
        planSha256: validated.planSha256,
        waveCount: validated.normalizedPlan.waves.length,
        workerCount: validated.normalizedPlan.waves.reduce((s, w) => s + w.workers.length, 0),
        planJsonPath: session.planJsonPath || null,
        warnings: validated.warnings.slice(0, 4)
      }
    })

    if (session.planReview !== false) {
      session.phase = 'reviewing'
      const reviewBrief = buildPlanReviewerBrief({
        planId: session.planId,
        goal: session.goal,
        normalizedPlan: validated.normalizedPlan,
        planJsonPath: session.planJsonPath || '',
        worktreePath: worktreeInfo?.path || ''
      })
      const excludeVendors = session.plannerVendor ? [session.plannerVendor] : []
      const launched = await launchSingleWorkerStep({
        label: `跨厂审阅执行计划 (${session.title || session.planId})`,
        introText: `执行计划已通过确定性校验（${validated.normalizedPlan.waves.length} 波次），正在拉起独立跨厂商 Plan Reviewer 复核…`,
        workerSpec: {
          action: 'dispatch_worker',
          role: 'review',
          mode: 'plan',
          effort: 'high',
          label: `跨厂审阅执行计划`,
          brief: reviewBrief,
          agent: 'auto',
          excludeVendors,
          outputFile: `${session.planId}-review-r${(session.reviewRound || 0) + 1}.md`
        }
      })
      if (launched.ok) {
        recordThreadEvent?.(liveThread.id, {
          turnId: job.turnId || null,
          worktreePath: worktreeInfo?.path || null,
          worktreeName: worktreeInfo?.displayName || '',
          type: 'plan.review_dispatched',
          payload: {
            planId: session.planId,
            planSha256: validated.planSha256,
            reviewJobId: launched.jobId,
            excludedPlannerVendor: session.plannerVendor || null
          }
        })
        return { handled: true, action: 'plan_review_dispatched' }
      }
      // If review launch failed cleanly, fall back to compiling & running Wave 1 directly
    }

    return await compileAndLaunchWave1(validated.normalizedPlan, validated.planSha256)
  }

  // ── Phase 2.5: User confirmed execution of a held Swarm Plan ───────────────
  if (allowConfirmBypass && session.phase === 'awaiting_confirm' && session.normalizedPlan) {
    return await compileAndLaunchWave1(session.normalizedPlan, session.planSha256)
  }

  // ── Phase 2: Cross-Vendor Plan Review completed ────────────────────────────
  if (session.phase === 'reviewing') {
    const parsedRev = parseReviewIssueCounts(outputText)
    let verdict = parsedRev.verdict
    let verdictSource = 'deterministic'
    const hasExplicitHeader = /\bVERDICT\s*[:：]\s*(APPROVE_WITH_NITS|APPROVE|REQUEST_CHANGES|CHANGES_REQUESTED|REJECT)\b/i.test(String(outputText || ''))
    if (res?.ok && !hasExplicitHeader && String(outputText || '').trim()) {
      const semRev = await classifyReviewVerdict({
        policy: policy || {},
        reviewText: outputText,
        fallbackVerdict: verdict,
        ...(decisionFetchImpl ? { fetchImpl: decisionFetchImpl } : {})
      })
      if (semRev.source === 'systemone') {
        verdict = semRev.verdict
        verdictSource = 'systemone'
      }
    }
    const approved =
      res?.ok &&
      (verdict === 'APPROVE' || verdict === 'APPROVE_WITH_NITS') &&
      parsedRev.p0Count === 0 &&
      parsedRev.p1Count === 0

    if (approved && session.normalizedPlan) {
      recordThreadEvent?.(liveThread.id, {
        turnId: job.turnId || null,
        worktreePath: worktreeInfo?.path || null,
        worktreeName: worktreeInfo?.displayName || '',
        type: 'plan.review_approved',
        payload: {
          planId: session.planId,
          planSha256: session.planSha256,
          verdict,
          verdictSource,
          reviewerAgent: job.agentId || null
        }
      })
      return await compileAndLaunchWave1(session.normalizedPlan, session.planSha256)
    }

    recordThreadEvent?.(liveThread.id, {
      turnId: job.turnId || null,
      worktreePath: worktreeInfo?.path || null,
      worktreeName: worktreeInfo?.displayName || '',
      type: 'plan.review_rejected',
      payload: {
        planId: session.planId,
        reviewRound: (session.reviewRound || 0) + 1,
        verdict,
        verdictSource,
        p0Count: parsedRev.p0Count,
        p1Count: parsedRev.p1Count
      }
    })

    if ((session.reviewRound || 0) < MAX_PLAN_REVIEW_ROUNDS) {
      session.reviewRound = (session.reviewRound || 0) + 1
      session.phase = 'authoring'
      const reviseBrief = buildPlannerWorkerBrief({
        planId: session.planId,
        goal: session.goal,
        title: session.title,
        constraints: session.constraints,
        worktreePath: worktreeInfo?.path || '',
        reviewerFeedback: outputText
      })
      const launched = await launchSingleWorkerStep({
        label: `按跨厂意见修订计划 (第 ${session.reviewRound} 轮)`,
        introText: `跨厂 Plan Review 检出 ${parsedRev.p0Count} P0 / ${parsedRev.p1Count} P1 意见，正在自动交回 Planner 修订计划…`,
        workerSpec: {
          action: 'dispatch_worker',
          role: 'architect',
          mode: 'plan',
          effort: session.effort || 'high',
          label: `修订执行计划 (Review R${session.reviewRound})`,
          brief: reviseBrief,
          agent: session.agent || 'auto',
          outputFile: `${session.planId}-rev-${session.reviewRound}.md`
        }
      })
      if (launched.ok) return { handled: true, action: 'plan_revision_dispatched' }
    }

    session.status = 'halted'
    session.error = `plan review did not converge after ${MAX_PLAN_REVIEW_ROUNDS} rounds`
    return { handled: false, action: 'plan_review_halted' }
  }

  return { handled: false, action: 'unknown_plan_phase' }
}
