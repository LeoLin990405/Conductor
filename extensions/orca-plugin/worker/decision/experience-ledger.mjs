import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  DEFAULT_PIPELINE_LOCAL_BASE_URL,
  DEFAULT_PIPELINE_LOCAL_MODELS
} from './model-pipeline.mjs'

export const DEFAULT_EXPERIENCE_PATH = path.join(os.homedir(), '.conductor', 'routing-experience.jsonl')
export const DEFAULT_PLAYBOOK_PATH = path.join(os.homedir(), '.conductor', 'routing-playbook.json')
export const DEFAULT_DATASET_PATH = path.join(os.homedir(), '.conductor', 'fugu-decision-dataset.jsonl')
export const DEFAULT_LOCAL_QWEN_35B_URL = ''
export const DEFAULT_LOCAL_OLLAMA_URL = `${DEFAULT_PIPELINE_LOCAL_BASE_URL}/api/chat`
export const DEFAULT_LOCAL_OLLAMA_MODEL = DEFAULT_PIPELINE_LOCAL_MODELS[0]

const MAX_EXPERIENCE_ENTRIES = 500
const HALF_LIFE_DAYS = 14
const DAY_MS = 24 * 60 * 60 * 1000
export const AUTO_PROMOTE_MIN_VERIFIED = 3
export const AUTO_PROMOTE_MIN_SUCCESS_PCT = 85

/**
 * Training-free static priors (FuguNano prior table):
 * mild tie-breakers when verifier posterior is still sparse.
 */
export const FUGUNANO_ROLE_PRIORS = Object.freeze({
  research: { grok: 6, claude: 5, 'step-5': 4, 'doubao-21': 3 },
  architect: { claude: 7, codex: 6, 'step-5': 4 },
  implement: { codex: 7, claude: 7, 'step-5': 4, 'glm-53': 3 },
  review: { claude: 7, codex: 7, 'step-5': 5, 'kimi-k31': 3 },
  debug: { codex: 7, claude: 6, dsh: 4 }
})

export const VERIFIER_WEIGHTS = Object.freeze({
  verified_pass: 1.0,
  repaired_pass: 0.55,
  unverified_ok: 0.35,
  fail: 0.0,
  pending: null // FuguNano hard rule: pending is NEVER counted as win or loss
})

/**
 * 3-Tier Evidence Weighting (v12.7.0 Warm-Start FuguNano):
 *   - `real_verified` (1.0): online production tasks verified by `sa-verify` / cross-vendor review
 *   - `warmstart_benchmark` (0.6): local isolated warm-start / arena benchmark suite runs
 *   - `external_prior` (0.25): weak Beta prior mapped from public benchmarks (SWE-bench / LiveCodeBench / BFCL)
 */
export const EVIDENCE_TIER_WEIGHTS = Object.freeze({
  real_verified: 1.0,
  warmstart_benchmark: 0.6,
  external_prior: 0.25
})

export function sanitizeEvidenceTier(raw) {
  const s = String(raw || '').trim().toLowerCase()
  return Object.prototype.hasOwnProperty.call(EVIDENCE_TIER_WEIGHTS, s) ? s : 'real_verified'
}

export function ensureParentDir(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
}

export function writeFileAtomic0600(filePath, content) {
  ensureParentDir(filePath)
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 })
  try {
    fs.chmodSync(tmp, 0o600)
  } catch {
    // ignore on platforms without chmod
  }
  fs.renameSync(tmp, filePath)
}

export function cleanToken(val, maxLen = 64) {
  const s = String(val || '').trim()
  if (!s) return ''
  return s.replace(/[\r\n\t]+/g, ' ').slice(0, maxLen)
}

/**
 * Strip UI display suffixes like `·默认` / `•默认` AND normalize redundant provider
 * prefixes (e.g. `minimax/MiniMax-M4` -> `MiniMax-M4`, `zai/glm-5.3` -> `glm-5.3`)
 * so FuguNano experience stats never split the same model across two keys.
 */
const EXPERIENCE_PROVIDER_PREFIX_RE =
  /^(?:minimax|zai|bigmodel|zhipuai-coding-plan|zhipu|stepfun|doubao|xiaomi|anthropic|openai|xai|moonshot|alibaba|qwen|deepseek|agent-plan)\//i

export function sanitizeExperienceModel(val, maxLen = 96) {
  const cleaned = String(val || '')
    .replace(/[·•\s]*默认$/u, '')
    .trim()
    .replace(EXPERIENCE_PROVIDER_PREFIX_RE, '')
    .trim()
  return cleanToken(cleaned, maxLen)
}

export function makeRuleId() {
  return `rule_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`
}

function makePacketId() {
  return `ep_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`
}

/**
 * Classify whether a worker failure was caused by wrapper/CLI/auth/quota infrastructure
 * rather than model capability, so infra bugs never poison FuguNano win-rate stats.
 */
export function classifyFailureKind(errorText = '', { model = '' } = {}) {
  const err = String(errorText || '')
  const mod = String(model || '').trim().toLowerCase()
  if (mod === 'pytest' || /^--?[a-z]/.test(mod)) return 'infra_error'
  if (
    /unrecognized_model|must be a provider\/model ID|unknown\s+flag|unknown\s+option|cli_arg_error|took\s+"--dangerously-skip-permissions"|auth_error|unauthorized|MISSING_CREDENTIAL|ECONNREFUSED|Prompt turn ended with reason:\s*failed|invalid[_\s-]*api[_\s-]*key|quota[_\s-]*exhausted|rate[_\s-]*limit|HTTP\s*(?:401|403|429)|ENOENT|spawn\s+\S+\s+ENOENT|aborted|cancelled|暂不支持静默后台执行|cyber_policy|安全策略拦截|syntax error near unexpected token/i.test(
      err
    )
  ) {
    return 'infra_error'
  }
  return 'task_failure'
}

/**
 * Deterministic, zero-secret structured task feature extractor for Sakana-Fugu /
 * Nemotron 3.5 Decision routing & offline training dataset generation.
 * Never persists raw prompt text, code snippets, or credentials.
 *
 * When `stepPrompt` is provided, step-level taskKind & scopeSize are evaluated from
 * the current step rather than being polluted by a long parent turn prompt.
 */
export function extractTaskFeatures({ prompt = '', stepPrompt = '', effort = '', role = 'implement', repo = '', worktreePath = '' } = {}) {
  const stepTxt = String(stepPrompt || '').trim().toLowerCase()
  const fallbackTxt = String(prompt || '').toLowerCase()
  const txt = stepTxt || fallbackTxt
  const cleanRole = cleanToken(role || 'implement', 24).toLowerCase()
  const cleanEffort = cleanToken(effort || '', 16).toLowerCase()

  const isTrivialChore =
    /(?:搬运|移动文件|移动\s+\S+|清理.*残留|删除残留|删掉残留|重命名|复制文件|列出|查看目录|mv\s+|cp\s+|rm\s+|整理说明|改一下文案)/.test(
      txt
    )

  let taskKind = 'general'
  if (cleanRole === 'research') taskKind = 'research'
  else if (isTrivialChore) taskKind = 'ops'
  else if (cleanRole === 'debug' || /(?:bug|报错|异常|崩溃|修复|fix|crash|trace|error|失败|卡死|停不掉)/.test(txt)) taskKind = 'debug'
  else if (/(?:重构|重写|架构|迁移|拆模块|refactor|rewrite|architecture|migrate)/.test(txt)) taskKind = 'refactor'
  else if (/(?:前端|界面|样式|动画|布局|按钮|面板|css|ui|ux|component|design|logo|icon|react|svelte)/.test(txt)) taskKind = 'ui'
  else if (/(?:测试|单测|回归|断言|验证|pytest|vitest|jest|e2e|test)/.test(txt)) taskKind = 'test'
  else if (/(?:文档|说明|注释|readme|markdown|changelog|总结|整理)/.test(txt)) taskKind = 'docs'
  else if (/(?:部署|docker|ssh|tailscale|nginx|systemd|launchd|cron|homelab|ci|pr|release)/.test(txt)) taskKind = 'ops'
  else if (/(?:api|rpc|数据库|sql|worker|server|backend|接口|路由|协议|gateway|auth|cache)/.test(txt)) taskKind = 'backend'

  let scopeSize = 'medium'
  if (cleanEffort === 'low' || isTrivialChore) {
    scopeSize = 'small'
  } else if (['high', 'xhigh', 'max', 'ultra'].includes(cleanEffort)) {
    scopeSize = 'large'
  } else if (/(?:整仓|全量|全面|重写|重构|架构|所有|全部|多文件|跨模块|pipeline|end-to-end|系统)/.test(txt) || txt.length > 260) {
    scopeSize = 'large'
  } else if (/(?:微调|改一下|小修|加一个|文案|按钮|字段|typo|rename|bump)/.test(txt) && txt.length < 90) {
    scopeSize = 'small'
  }

  const langSource = `${txt} ${fallbackTxt}`
  const langs = new Set()
  if (/(?:\.mjs|\.js|node|javascript|npm|electron|orca-plugin)/.test(langSource)) langs.add('js')
  if (/(?:\.ts|\.tsx|typescript|react|next\.js|vite)/.test(langSource)) langs.add('ts')
  if (/(?:\.py|python|pytest|fastapi|uv\s|django|mlflow)/.test(langSource)) langs.add('py')
  if (/(?:\.go\b|golang|go test)/.test(langSource)) langs.add('go')
  if (/(?:\.rs\b|rust|cargo)/.test(langSource)) langs.add('rust')
  if (/(?:\.css|scss|tailwind|样式)/.test(langSource)) langs.add('css')
  if (worktreePath && fs.existsSync(worktreePath)) {
    try {
      if (fs.existsSync(path.join(worktreePath, 'package.json'))) langs.add('js')
      if (fs.existsSync(path.join(worktreePath, 'tsconfig.json'))) langs.add('ts')
      if (fs.existsSync(path.join(worktreePath, 'pyproject.toml')) || fs.existsSync(path.join(worktreePath, 'requirements.txt'))) langs.add('py')
      if (fs.existsSync(path.join(worktreePath, 'go.mod'))) langs.add('go')
      if (fs.existsSync(path.join(worktreePath, 'Cargo.toml'))) langs.add('rust')
    } catch {
      // ignore fs errors
    }
  }

  const needsCrossFile = scopeSize === 'large' || /(?:前后端|跨文件|多模块|联动|全链路|集成)/.test(txt)
  let riskLevel = 'low'
  if (cleanEffort === 'low' || isTrivialChore) {
    riskLevel = 'low'
  } else if (/(?:删除|清空|重写|迁移|权限|认证|支付|生产|push|force|reset|schema|migration)/.test(txt)) {
    riskLevel = 'high'
  } else if (['implement', 'architect', 'debug'].includes(cleanRole)) {
    riskLevel = scopeSize === 'large' ? 'high' : 'medium'
  }

  return {
    taskKind,
    scopeSize,
    effort: cleanEffort || 'auto',
    languages: Array.from(langs).slice(0, 4),
    needsCrossFile,
    riskLevel,
    repoHint: cleanToken(repo, 64)
  }
}

/**
 * Classify a worker run into an honest verifier-aware status.
 * Hard FuguNano invariant: `pending` is never treated as a win; `changes_requested` / `rejected`
 * counts as `fail` even if the CLI process exited with code 0.
 */
export function classifyVerifierStatus({
  ok = false,
  pending = false,
  failover = false,
  reviewVerdict = null,
  testsPassed = false,
  role = 'implement'
} = {}) {
  if (pending) return 'pending'
  const verdict = String(reviewVerdict || '').trim().toLowerCase()
  if (verdict === 'rejected' || verdict === 'changes_requested') return 'fail'
  if (!ok) return 'fail'
  if (verdict === 'approved' || testsPassed) return failover ? 'repaired_pass' : 'verified_pass'
  if (failover) return 'repaired_pass'
  // Read-only research/review with clean completion has lower risk than unreviewed code writes
  const r = String(role || '').toLowerCase()
  if (r === 'review' && verdict === 'approved') return 'verified_pass'
  return 'unverified_ok'
}

/**
 * Exponential time decay (14-day half-life) + optional staleness penalty when a model ID
 * has drifted away from the currently active model catalog.
 */
export function computeDecayWeight(ts, { now = Date.now(), model = '', liveModelIds = null } = {}) {
  const ageMs = Math.max(0, Number(now) - (Number(ts) || Number(now)))
  const ageDays = ageMs / DAY_MS
  let weight = Math.pow(0.5, ageDays / HALF_LIFE_DAYS)
  if (model && liveModelIds && liveModelIds.size > 0 && !liveModelIds.has(model)) {
    weight *= 0.5
  }
  return Math.max(0.05, Math.min(1, weight))
}

/**
 * Append a structured FuguNano Evidence Packet to `~/.conductor/routing-experience.jsonl` (0600).
 * Never stores user prompts, code snippets, or secrets — only structured combo & verifier telemetry.
 */
export function recordRoutingExperience(entry, { ledgerPath = DEFAULT_EXPERIENCE_PATH } = {}) {
  if (!entry || typeof entry !== 'object') return { ok: false, error: 'invalid entry' }
  const role = cleanToken(entry.role || 'implement', 24).toLowerCase()
  const agentId = cleanToken(entry.agentId, 48)
  if (!agentId || agentId === 'auto' || agentId === 'sa-worker' || agentId === 'shell') {
    return { ok: false, skipped: true }
  }
  const reviewVerdict = cleanToken(entry.reviewVerdict, 24) || null
  const failureKind = !entry.ok
    ? entry.failureKind || classifyFailureKind(entry.errorText || entry.error || '', { model: entry.model })
    : null
  const infraError = Boolean(!entry.ok && failureKind === 'infra_error')
  if (infraError) {
    // Never pollute model capability posteriors with CLI wrapper / auth / quota infra errors
    return { ok: true, skipped: true, reason: 'infra_error', failureKind }
  }
  const verifierStatus =
    entry.verifierStatus && Object.prototype.hasOwnProperty.call(VERIFIER_WEIGHTS, entry.verifierStatus)
      ? entry.verifierStatus
      : classifyVerifierStatus({
          ok: Boolean(entry.ok),
          pending: Boolean(entry.pending),
          failover: Boolean(entry.failover),
          reviewVerdict,
          testsPassed: Boolean(entry.testsPassed),
          role
        })

  const sanitizeFeatures = (f) => {
    if (!f || typeof f !== 'object') return null
    return {
      taskKind: cleanToken(f.taskKind || 'general', 24).toLowerCase(),
      scopeSize: cleanToken(f.scopeSize || 'medium', 16).toLowerCase(),
      languages: Array.isArray(f.languages) ? f.languages.map((l) => cleanToken(l, 16).toLowerCase()).filter(Boolean).slice(0, 4) : [],
      needsCrossFile: Boolean(f.needsCrossFile),
      riskLevel: cleanToken(f.riskLevel || 'medium', 16).toLowerCase()
    }
  }

  const evidenceTier = sanitizeEvidenceTier(entry.evidenceTier || entry.origin)
  const record = {
    schemaVersion: 2,
    id: cleanToken(entry.id, 40) || makePacketId(),
    ts: Number(entry.ts) || Date.now(),
    evidenceTier,
    ...(entry.suiteId ? { suiteId: cleanToken(entry.suiteId, 64) } : {}),
    ...(entry.suiteSha ? { suiteSha: cleanToken(entry.suiteSha, 64) } : {}),
    repo: cleanToken(entry.repo, 64),
    role,
    agentId,
    vendor: cleanToken(entry.vendor, 32),
    model: sanitizeExperienceModel(entry.model, 96),
    mode: cleanToken(entry.mode, 16),
    effort: cleanToken(entry.effort, 16),
    context: cleanToken(entry.context, 24),
    verifierStatus,
    ok: Boolean(entry.ok),
    failover: Boolean(entry.failover),
    rescuedFailover: Boolean(entry.rescuedFailover),
    reviewVerdict,
    hasDiff: Boolean(entry.hasDiff),
    elapsedMs: Math.max(0, Math.round(Number(entry.elapsedMs) || 0)),
    userOverrode: Boolean(entry.userOverrode),
    features: sanitizeFeatures(entry.features),
    baselinePick:
      entry.baselinePick && typeof entry.baselinePick === 'object' && entry.baselinePick.agentId
        ? {
            agentId: cleanToken(entry.baselinePick.agentId, 48),
            model: sanitizeExperienceModel(entry.baselinePick.model, 96)
          }
        : null,
    decisionScore:
      entry.decisionScore && typeof entry.decisionScore === 'object'
        ? (() => {
            const parseConf = (v) => {
              if (v === null || v === undefined || v === '') return null
              const n = Number(v)
              return Number.isFinite(n) && n >= 0 && n <= 1 ? Number(n.toFixed(4)) : null
            }
            const conf = parseConf(entry.decisionScore.confidence)
            const rawConf = parseConf(entry.decisionScore.rawConfidence)
            return {
              engine: cleanToken(entry.decisionScore.engine, 64),
              confidence: conf,
              ...(rawConf !== null ? { rawConfidence: rawConf } : {}),
              chosenAgentId: cleanToken(entry.decisionScore.chosenAgentId, 48)
            }
          })()
        : null,
    shadowPick:
      entry.shadowPick && typeof entry.shadowPick === 'object' && entry.shadowPick.agentId
        ? {
            agentId: cleanToken(entry.shadowPick.agentId, 48),
            model: sanitizeExperienceModel(entry.shadowPick.model, 96),
            source: cleanToken(entry.shadowPick.source, 32),
            confidence: Number.isFinite(Number(entry.shadowPick.confidence))
              ? Number(Number(entry.shadowPick.confidence).toFixed(3))
              : null
          }
        : null
  }
  try {
    ensureParentDir(ledgerPath)
    let lines = []
    if (fs.existsSync(ledgerPath)) {
      lines = fs
        .readFileSync(ledgerPath, 'utf8')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
    }
    lines.push(JSON.stringify(record))
    if (lines.length > MAX_EXPERIENCE_ENTRIES) {
      lines = lines.slice(-MAX_EXPERIENCE_ENTRIES)
    }
    writeFileAtomic0600(ledgerPath, `${lines.join('\n')}\n`)
    return { ok: true, record, total: lines.length }
  } catch (err) {
    return { ok: false, error: String(err?.message || err) }
  }
}

/**
 * When a cross-vendor Reviewer finishes (`approved` / `changes_requested` / `rejected`),
 * back-propagate the verifier outcome onto the most recent matching implement/debug/architect
 * Evidence Packet on the same repo so the implementer's verifier posterior stays accurate.
 */
export function attachReviewOutcomeToLastImplement({
  repo = '',
  reviewVerdict,
  ledgerPath = DEFAULT_EXPERIENCE_PATH,
  maxAgeMs = 60 * 60 * 1000
} = {}) {
  const verdict = cleanToken(reviewVerdict, 24).toLowerCase()
  if (!verdict || !['approved', 'changes_requested', 'rejected'].includes(verdict)) {
    return { ok: false, updated: false }
  }
  try {
    if (!fs.existsSync(ledgerPath)) return { ok: true, updated: false }
    const lines = fs
      .readFileSync(ledgerPath, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
    const now = Date.now()
    const cleanRepo = cleanToken(repo, 64).toLowerCase()
    let updatedRecord = null
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const rec = JSON.parse(lines[i])
        if (!rec || !['implement', 'debug', 'architect'].includes(rec.role)) continue
        if (cleanRepo && String(rec.repo || '').toLowerCase() !== cleanRepo) continue
        if (now - (Number(rec.ts) || 0) > maxAgeMs) break
        rec.reviewVerdict = verdict
        rec.verifierStatus = classifyVerifierStatus({
          ok: Boolean(rec.ok),
          failover: Boolean(rec.failover),
          reviewVerdict: verdict,
          role: rec.role
        })
        lines[i] = JSON.stringify(rec)
        updatedRecord = rec
        break
      } catch {
        // ignore malformed line
      }
    }
    if (updatedRecord) {
      writeFileAtomic0600(ledgerPath, `${lines.join('\n')}\n`)
      return { ok: true, updated: true, record: updatedRecord }
    }
    return { ok: true, updated: false }
  } catch (err) {
    return { ok: false, updated: false, error: String(err?.message || err) }
  }
}

export function pruneInfraPollutedExperience({ ledgerPath = DEFAULT_EXPERIENCE_PATH } = {}) {
  try {
    if (!fs.existsSync(ledgerPath)) return { ok: true, removed: 0, normalized: 0, kept: 0 }
    const rawLines = fs
      .readFileSync(ledgerPath, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
    const keptLines = []
    let removed = 0
    let normalized = 0
    for (const line of rawLines) {
      try {
        const obj = JSON.parse(line)
        const isPolluted =
          Boolean(obj?.infraError) ||
          (!obj?.ok && classifyFailureKind(obj?.error || '', { model: obj?.model }) === 'infra_error')
        if (isPolluted) {
          removed += 1
          continue
        }
        let dirty = false
        if (typeof obj?.model === 'string') {
          const cleanM = sanitizeExperienceModel(obj.model, 96)
          if (cleanM !== obj.model) {
            obj.model = cleanM
            dirty = true
          }
        }
        if (dirty) {
          normalized += 1
          keptLines.push(JSON.stringify(obj))
        } else {
          keptLines.push(line)
        }
      } catch {
        removed += 1
      }
    }
    if (removed > 0 || normalized > 0) {
      writeFileAtomic0600(ledgerPath, keptLines.length > 0 ? `${keptLines.join('\n')}\n` : '')
    }
    return { ok: true, removed, normalized, kept: keptLines.length }
  } catch (err) {
    return { ok: false, removed: 0, normalized: 0, kept: 0, error: String(err?.message || err) }
  }
}

export function loadRoutingExperience({ ledgerPath = DEFAULT_EXPERIENCE_PATH, limit = 300 } = {}) {
  try {
    if (!fs.existsSync(ledgerPath)) return []
    const lines = fs
      .readFileSync(ledgerPath, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
    const out = []
    for (const line of lines.slice(-Math.max(1, Number(limit) || 300))) {
      try {
        const obj = JSON.parse(line)
        if (obj && typeof obj === 'object' && obj.agentId && obj.role) {
          if (typeof obj.model === 'string') {
            obj.model = sanitizeExperienceModel(obj.model, 96)
          }
          // Backfill verifierStatus for pre-v5.3.0 ledger records
          if (!obj.verifierStatus) {
            obj.verifierStatus = classifyVerifierStatus({
              ok: Boolean(obj.ok),
              failover: Boolean(obj.failover),
              reviewVerdict: obj.reviewVerdict || null,
              role: obj.role
            })
          }
          out.push(obj)
        }
      } catch {
        // ignore malformed line
      }
    }
    return out
  } catch {
    return []
  }
}

function normalizePlaybookShape(raw) {
  if (!raw || typeof raw !== 'object') return null
  const rules = Array.isArray(raw.rules) ? raw.rules.filter((r) => r && r.id && r.role && r.agentId) : []
  // Backward-compat migration: lift legacy `recommendations` map into candidate rules if `rules` absent
  if (rules.length === 0 && raw.recommendations && typeof raw.recommendations === 'object') {
    for (const [role, rec] of Object.entries(raw.recommendations)) {
      if (!rec?.agentId) continue
      rules.push({
        id: makeRuleId(),
        scope: 'global',
        repo: '*',
        role,
        agentId: cleanToken(rec.agentId, 48),
        model: cleanToken(rec.model, 96),
        effort: cleanToken(rec.effort || 'auto', 16).toLowerCase() || 'auto',
        context: cleanToken(rec.context || 'auto', 24).toLowerCase() || 'auto',
        status: 'candidate',
        supersededBy: null,
        source: raw.engine && raw.engine !== 'heuristic' ? 'qwen-distill' : 'stats',
        reason: cleanToken(rec.reason || '历史经验迁移', 96),
        verifiedHits: Number(rec.verifiedHits || 0),
        totalHits: Number(rec.totalHits || 1),
        createdAt: Number(raw.updatedAt) || Date.now(),
        updatedAt: Number(raw.updatedAt) || Date.now(),
        promotedAt: null,
        promotedBy: null
      })
    }
  }
  const recommendations = {}
  for (const role of ['research', 'architect', 'implement', 'review', 'debug']) {
    const trusted = rules.find((r) => r.role === role && r.status === 'trusted')
    const cand = !trusted ? rules.find((r) => r.role === role && r.status === 'candidate') : null
    const pick = trusted || cand
    if (pick) {
      recommendations[role] = {
        ruleId: pick.id,
        status: pick.status,
        scope: pick.scope,
        repo: pick.repo,
        agentId: pick.agentId,
        model: pick.model || '',
        effort: pick.effort || 'auto',
        context: pick.context || 'auto',
        verifiedHits: pick.verifiedHits || 0,
        reason: pick.reason || ''
      }
    }
  }
  return {
    updatedAt: Number(raw.updatedAt) || Date.now(),
    engine: raw.engine || 'heuristic',
    sampleCount: Number(raw.sampleCount || 0),
    insights: Array.isArray(raw.insights) ? raw.insights.slice(0, 6) : [],
    rules,
    recommendations
  }
}

export function loadRoutingPlaybook({ playbookPath = DEFAULT_PLAYBOOK_PATH } = {}) {
  try {
    if (!fs.existsSync(playbookPath)) return null
    const parsed = JSON.parse(fs.readFileSync(playbookPath, 'utf8'))
    return normalizePlaybookShape(parsed)
  } catch {
    return null
  }
}

export function saveRoutingPlaybook(playbook, { playbookPath = DEFAULT_PLAYBOOK_PATH } = {}) {
  const normalized = normalizePlaybookShape({
    ...playbook,
    updatedAt: Date.now()
  })
  writeFileAtomic0600(playbookPath, `${JSON.stringify(normalized, null, 2)}\n`)
  return normalized
}

/**
 * Promote a candidate rule to `trusted`, automatically marking any conflicting
 * prior trusted rule in the same `(scope, repo, role)` as `superseded` (FuguNano conflict resolution).
 */
export function promoteRoutingRule(ruleId, { playbookPath = DEFAULT_PLAYBOOK_PATH, promotedBy = 'human' } = {}) {
  const pb = loadRoutingPlaybook({ playbookPath })
  if (!pb) return { ok: false, error: '尚无编排规则可晋升' }
  const target = pb.rules.find((r) => r.id === ruleId)
  if (!target) return { ok: false, error: `找不到规则 ${ruleId}` }
  const now = Date.now()
  const supersededIds = []
  const supersededRules = []
  for (const r of pb.rules) {
    if (
      r.id !== target.id &&
      r.status === 'trusted' &&
      r.role === target.role &&
      r.scope === target.scope &&
      String(r.repo || '*').toLowerCase() === String(target.repo || '*').toLowerCase()
    ) {
      r.status = 'superseded'
      r.supersededBy = target.id
      r.updatedAt = now
      supersededIds.push(r.id)
      supersededRules.push({ id: r.id, memfwId: r.memfwId || null })
    }
  }
  target.status = 'trusted'
  target.supersededBy = null
  target.promotedAt = now
  target.promotedBy = promotedBy
  target.updatedAt = now
  const saved = saveRoutingPlaybook(pb, { playbookPath })
  return { ok: true, rule: target, supersededIds, supersededRules, playbook: saved }
}

export function rejectRoutingRule(ruleId, { playbookPath = DEFAULT_PLAYBOOK_PATH } = {}) {
  const pb = loadRoutingPlaybook({ playbookPath })
  if (!pb) return { ok: false, error: '尚无编排规则' }
  const target = pb.rules.find((r) => r.id === ruleId)
  if (!target) return { ok: false, error: `找不到规则 ${ruleId}` }
  target.status = 'rejected'
  target.updatedAt = Date.now()
  const saved = saveRoutingPlaybook(pb, { playbookPath })
  return { ok: true, rule: target, playbook: saved }
}

/**
 * Record idempotent `memfw` sync lineage (`memfwId` + `memfwSyncedAt`) on a promoted Trusted rule.
 */
export function markRuleMemfwSynced(ruleId, memfwId, { playbookPath = DEFAULT_PLAYBOOK_PATH } = {}) {
  const pb = loadRoutingPlaybook({ playbookPath })
  if (!pb) return { ok: false, error: '尚无编排规则' }
  const target = pb.rules.find((r) => r.id === ruleId)
  if (!target) return { ok: false, error: `找不到规则 ${ruleId}` }
  target.memfwId = cleanToken(memfwId, 64) || 'synced'
  target.memfwSyncedAt = Date.now()
  target.updatedAt = Date.now()
  const saved = saveRoutingPlaybook(pb, { playbookPath })
  return { ok: true, rule: target, playbook: saved }
}

/**
 * Honest Shadow-Mode Telemetry: compares actual executed agent vs `shadowPick`
 * ONLY on packets with concrete verifier outcomes (`verified_pass`, `repaired_pass`, `fail`).
 * Never fabricates win-rates when disagreement count is 0.
 */
export function computeShadowTelemetry(entries = []) {
  let totalWithShadow = 0
  let verifiedWithShadow = 0
  let agreeCount = 0
  let disagreeCount = 0
  let agreeVerifiedPass = 0
  let disagreeExecutedPass = 0
  let disagreeExecutedFail = 0

  for (const e of entries || []) {
    if (!e || !e.shadowPick?.agentId) continue
    totalWithShadow += 1
    const v = e.verifierStatus
    if (v !== 'verified_pass' && v !== 'repaired_pass' && v !== 'fail') continue
    verifiedWithShadow += 1
    const agreed = String(e.agentId || '').toLowerCase() === String(e.shadowPick.agentId || '').toLowerCase()
    const passed = v === 'verified_pass' || v === 'repaired_pass'
    if (agreed) {
      agreeCount += 1
      if (passed) agreeVerifiedPass += 1
    } else {
      disagreeCount += 1
      if (passed) disagreeExecutedPass += 1
      else disagreeExecutedFail += 1
    }
  }

  return {
    totalWithShadow,
    verifiedWithShadow,
    agreeCount,
    disagreeCount,
    agreePassPct: agreeCount > 0 ? Math.round((agreeVerifiedPass / agreeCount) * 100) : null,
    disagreeExecutedFailPct: disagreeCount > 0 ? Math.round((disagreeExecutedFail / disagreeCount) * 100) : null,
    disagreeExecutedPass,
    disagreeExecutedFail
  }
}

/**
 * Export strictly verified Evidence Packets (`verified_pass`, `repaired_pass`, `fail`)
 * into a Sakana-Fugu / NVIDIA NeMo AutoModel Decision JSONL training dataset (0600).
 * Hard FuguNano invariant: NEVER exports `pending` or `unverified_ok` rows as training labels.
 */
export function exportDecisionTrainingDataset({
  ledgerPath = DEFAULT_EXPERIENCE_PATH,
  outPath = DEFAULT_DATASET_PATH
} = {}) {
  const entries = loadRoutingExperience({ ledgerPath, limit: MAX_EXPERIENCE_ENTRIES })
  let skippedPending = 0
  let skippedUnverified = 0
  const rows = []

  for (const e of entries) {
    const v = e.verifierStatus
    if (v === 'pending') {
      skippedPending += 1
      continue
    }
    if (v !== 'verified_pass' && v !== 'repaired_pass' && v !== 'fail') {
      skippedUnverified += 1
      continue
    }
    const reward = v === 'verified_pass' ? 1.0 : v === 'repaired_pass' ? 0.55 : 0.0
    rows.push({
      id: e.id || makePacketId(),
      ts: e.ts,
      repo: e.repo || '',
      role: e.role,
      features: e.features || { taskKind: 'general', scopeSize: 'medium', languages: [], needsCrossFile: false, riskLevel: 'medium' },
      chosen: {
        agentId: e.agentId,
        vendor: e.vendor || '',
        model: e.model || '',
        mode: e.mode || '',
        effort: e.effort || '',
        context: e.context || 'auto'
      },
      decisionScore: e.decisionScore || null,
      shadowPick: e.shadowPick || null,
      label: v,
      reward,
      elapsedMs: e.elapsedMs || 0,
      userOverrode: Boolean(e.userOverrode)
    })
  }

  writeFileAtomic0600(outPath, rows.length > 0 ? `${rows.map((r) => JSON.stringify(r)).join('\n')}\n` : '')
  return {
    ok: true,
    path: outPath,
    totalPackets: entries.length,
    exportedVerified: rows.length,
    skippedPending,
    skippedUnverified
  }
}

/**
 * Verifier-aware, time-decayed combo scorer (FuguNano Prior + Posterior).
 * Strictly ignores `pending` rows (`pending ≠ 胜`).
 */
export function summarizeComboStats(
  entries = [],
  { role = null, repo = null, taskKind = null, now = Date.now(), liveModelIds = null } = {}
) {
  const cleanRole = role ? String(role).trim().toLowerCase() : null
  const cleanRepo = repo ? String(repo).trim().toLowerCase() : null
  const cleanTaskKind = taskKind ? String(taskKind).trim().toLowerCase() : null
  const buckets = new Map()

  for (const e of entries || []) {
    if (!e || !e.agentId || !e.role) continue
    if (e.infraError || (!e.ok && classifyFailureKind(e.error || '', { model: e.model }) === 'infra_error')) continue
    if (cleanRole && e.role !== cleanRole) continue
    const vStatus =
      e.verifierStatus ||
      classifyVerifierStatus({
        ok: Boolean(e.ok),
        failover: Boolean(e.failover),
        reviewVerdict: e.reviewVerdict || null,
        role: e.role
      })
    // FuguNano invariant: pending outcomes never feed posterior!
    if (vStatus === 'pending') continue

    const decay = computeDecayWeight(e.ts, { now, model: e.model || '', liveModelIds })
    const tier = sanitizeEvidenceTier(e.evidenceTier || e.origin)
    const tierWeight = EVIDENCE_TIER_WEIGHTS[tier] ?? 1.0
    const effectiveWeight = decay * tierWeight
    const key = [e.role, e.agentId, e.model || '', e.effort || '', e.context || ''].join('|')
    let b = buckets.get(key)
    if (!b) {
      b = {
        role: e.role,
        agentId: e.agentId,
        vendor: e.vendor || '',
        model: e.model || '',
        effort: e.effort || '',
        context: e.context || '',
        runs: 0,
        realRuns: 0,
        realOkRuns: 0,
        realVerifiedRuns: 0,
        warmstartRuns: 0,
        externalPriorRuns: 0,
        okRuns: 0,
        verifiedRuns: 0,
        repairedRuns: 0,
        unverifiedRuns: 0,
        failRuns: 0,
        failovers: 0,
        reviewTotal: 0,
        reviewApproved: 0,
        userOverrides: 0,
        repoMatches: 0,
        taskKindMatches: 0,
        decayedTotal: 0,
        decayedValue: 0,
        totalElapsedMs: 0,
        lastTs: 0
      }
      buckets.set(key, b)
    }
    b.runs += 1
    if (tier === 'real_verified') b.realRuns += 1
    else if (tier === 'warmstart_benchmark') b.warmstartRuns += 1
    else if (tier === 'external_prior') b.externalPriorRuns += 1
    b.decayedTotal += effectiveWeight
    b.decayedValue += effectiveWeight * (VERIFIER_WEIGHTS[vStatus] ?? 0)
    if (vStatus === 'verified_pass') {
      b.verifiedRuns += 1
      if (tier === 'real_verified') {
        b.realVerifiedRuns += 1
        b.realOkRuns += 1
      }
      b.okRuns += 1
    } else if (vStatus === 'repaired_pass') {
      b.repairedRuns += 1
      if (tier === 'real_verified') b.realOkRuns += 1
      b.okRuns += 1
    } else if (vStatus === 'unverified_ok') {
      b.unverifiedRuns += 1
      if (tier === 'real_verified') b.realOkRuns += 1
      b.okRuns += 1
    } else {
      b.failRuns += 1
    }
    if (e.failover) b.failovers += 1
    if (e.reviewVerdict) {
      b.reviewTotal += 1
      if (e.reviewVerdict === 'approved') b.reviewApproved += 1
    }
    if (e.userOverrode) b.userOverrides += 1
    if (cleanRepo && String(e.repo || '').toLowerCase() === cleanRepo) b.repoMatches += 1
    if (cleanTaskKind && String(e.features?.taskKind || '').toLowerCase() === cleanTaskKind) b.taskKindMatches += 1
    b.totalElapsedMs += Math.max(0, Number(e.elapsedMs) || 0)
    b.lastTs = Math.max(b.lastTs, Number(e.ts) || 0)
  }

  const ranked = Array.from(buckets.values()).map((b) => {
    const prior = FUGUNANO_ROLE_PRIORS[b.role]?.[b.agentId] || 0
    // Beta-smoothed verifier posterior: (decayedValue + 0.5) / (decayedTotal + 1.5)
    const posterior = (b.decayedValue + 0.5) / (b.decayedTotal + 1.5)
    const verifiedBonus = Math.min(18, b.verifiedRuns * 6)
    const overrideBonus = Math.min(15, b.userOverrides * 6)
    const repoBonus = b.repoMatches > 0 ? 9 : 0
    const taskKindBonus = b.taskKindMatches > 0 ? 6 : 0
    const failoverPenalty = (b.failovers / Math.max(1, b.runs)) * 12
    const avgSec = Math.round(b.totalElapsedMs / Math.max(1, b.runs) / 1000)
    const speedBonus = avgSec > 0 && avgSec <= 60 ? 3 : avgSec > 300 ? -3 : 0
    const score = Math.round(
      posterior * 65 + prior + verifiedBonus + overrideBonus + repoBonus + taskKindBonus + speedBonus - failoverPenalty
    )
    const successPct = Math.round((b.okRuns / Math.max(1, b.runs)) * 100)
    const realSuccessPct = b.realRuns > 0 ? Math.round((b.realOkRuns / b.realRuns) * 100) : 0
    const decayPct = Math.round((b.decayedTotal / Math.max(1, b.runs)) * 100)
    const parts = []
    if (b.verifiedRuns > 0) parts.push(`验证通过 ${b.verifiedRuns}/${b.runs}`)
    else parts.push(`未验证退出0 ${b.okRuns}/${b.runs}`)
    if (b.userOverrides > 0) parts.push(`人工选用 ${b.userOverrides} 次`)
    if (avgSec > 0) parts.push(`均耗 ${avgSec}s`)
    parts.push(`衰减权重 ${decayPct}%`)
    return {
      ...b,
      posterior: Number(posterior.toFixed(3)),
      decayPct,
      successPct,
      realSuccessPct,
      avgSec,
      score,
      reason: parts.join(' · ')
    }
  })

  ranked.sort((a, b) => b.score - a.score || b.verifiedRuns - a.verifiedRuns || b.lastTs - a.lastTs)
  return ranked
}

/**
 * FuguNano Scoped Retrieval:
 *   1) Active `trusted` Project+Role rule
 *   2) Active `trusted` Global+Role rule
 *   3) Decayed Verifier-Aware Posterior (Project+Role -> Global+Role) [unless `trustedOnly: true`]
 *   4) Active `candidate` Qwen rule [unless `trustedOnly: true`]
 * Always respects live CodexBar availability (never recommends a depleted/unavailable agent).
 */
export function recommendForRole({
  role,
  repo = null,
  roster = [],
  ledger = null,
  playbook = null,
  trustedOnly = false,
  now = Date.now(),
  ledgerPath = DEFAULT_EXPERIENCE_PATH,
  playbookPath = DEFAULT_PLAYBOOK_PATH
} = {}) {
  const cleanRole = String(role || 'implement').trim().toLowerCase()
  const cleanRepo = repo ? String(repo).trim().toLowerCase() : ''
  const entries = Array.isArray(ledger) ? ledger : loadRoutingExperience({ ledgerPath })
  const pb = playbook && typeof playbook === 'object' ? playbook : loadRoutingPlaybook({ playbookPath })

  const usableById = new Map()
  for (const a of roster || []) {
    if (a?.id && a.available && !a.depleted) {
      usableById.set(a.id, a)
    }
  }
  const isUsable = (agentId) => (usableById.size === 0 ? Boolean(agentId) : usableById.has(agentId))
  const rules = Array.isArray(pb?.rules) ? pb.rules : []

  // 1. Project-scoped Trusted rule
  if (cleanRepo) {
    const projTrusted = rules.find(
      (r) =>
        r.status === 'trusted' &&
        r.role === cleanRole &&
        r.scope === 'project' &&
        String(r.repo || '').toLowerCase() === cleanRepo &&
        isUsable(r.agentId)
    )
    if (projTrusted) {
      return {
        role: cleanRole,
        ruleId: projTrusted.id,
        status: 'trusted',
        scope: 'project',
        scopeLabel: `项目级 Trusted (${projTrusted.repo})`,
        agentId: projTrusted.agentId,
        model: projTrusted.model || '',
        effort: projTrusted.effort || 'auto',
        context: projTrusted.context || 'auto',
        verifiedHits: projTrusted.verifiedHits || 0,
        source: 'trusted-project',
        reason: projTrusted.reason || '项目级已晋升规则'
      }
    }
  }

  // 2. Global-scoped Trusted rule
  const globalTrusted = rules.find(
    (r) => r.status === 'trusted' && r.role === cleanRole && r.scope !== 'project' && isUsable(r.agentId)
  )
  if (globalTrusted) {
    return {
      role: cleanRole,
      ruleId: globalTrusted.id,
      status: 'trusted',
      scope: 'global',
      scopeLabel: '全局 Trusted',
      agentId: globalTrusted.agentId,
      model: globalTrusted.model || '',
      effort: globalTrusted.effort || 'auto',
      context: globalTrusted.context || 'auto',
      verifiedHits: globalTrusted.verifiedHits || 0,
      source: 'trusted-global',
      reason: globalTrusted.reason || '全局已晋升规则'
    }
  }

  if (trustedOnly) return null

  // 3. Scoped Verifier-Aware Posterior (Project -> Global)
  const scopedEntries = cleanRepo
    ? entries.filter((e) => String(e.repo || '').toLowerCase() === cleanRepo)
    : []
  if (scopedEntries.length > 0) {
    const projRanked = summarizeComboStats(scopedEntries, { role: cleanRole, repo: cleanRepo, now })
    const topProj = projRanked.find((r) => isUsable(r.agentId) && (r.verifiedRuns > 0 || r.userOverrides > 0))
    if (topProj) {
      return {
        role: cleanRole,
        ruleId: null,
        status: 'candidate',
        scope: 'project',
        scopeLabel: `项目后验 (${repo})`,
        agentId: topProj.agentId,
        model: topProj.model || '',
        effort: topProj.effort || 'auto',
        context: topProj.context || 'auto',
        verifiedHits: topProj.verifiedRuns,
        decayPct: topProj.decayPct,
        source: 'posterior-project',
        reason: topProj.reason
      }
    }
  }

  const globalRanked = summarizeComboStats(entries, { role: cleanRole, repo: cleanRepo, now })
  const topGlobal = globalRanked.find(
    (r) => isUsable(r.agentId) && (r.verifiedRuns > 0 || r.userOverrides > 0 || r.okRuns > 0)
  )
  if (topGlobal) {
    return {
      role: cleanRole,
      ruleId: null,
      status: 'candidate',
      scope: 'global',
      scopeLabel: '全局后验',
      agentId: topGlobal.agentId,
      model: topGlobal.model || '',
      effort: topGlobal.effort || 'auto',
      context: topGlobal.context || 'auto',
      verifiedHits: topGlobal.verifiedRuns,
      decayPct: topGlobal.decayPct,
      source: 'posterior-global',
      reason: topGlobal.reason
    }
  }

  // 4. Candidate rule from Qwen distillation
  const cand = rules.find((r) => r.status === 'candidate' && r.role === cleanRole && isUsable(r.agentId))
  if (cand) {
    return {
      role: cleanRole,
      ruleId: cand.id,
      status: 'candidate',
      scope: cand.scope || 'global',
      scopeLabel: 'Qwen 候选规则（待晋升）',
      agentId: cand.agentId,
      model: cand.model || '',
      effort: cand.effort || 'auto',
      context: cand.context || 'auto',
      verifiedHits: cand.verifiedHits || 0,
      source: 'qwen-candidate',
      reason: cand.reason || '本地 Qwen 候选建议'
    }
  }
  return null
}

