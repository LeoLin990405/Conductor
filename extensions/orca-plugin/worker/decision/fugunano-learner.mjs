import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DEFAULT_EXPERIENCE_PATH = path.join(os.homedir(), '.conductor', 'routing-experience.jsonl')
export const DEFAULT_PLAYBOOK_PATH = path.join(os.homedir(), '.conductor', 'routing-playbook.json')
export const DEFAULT_DATASET_PATH = path.join(os.homedir(), '.conductor', 'fugu-decision-dataset.jsonl')
export const DEFAULT_LOCAL_QWEN_35B_URL = 'http://127.0.0.1:8091/v1/chat/completions'
export const DEFAULT_LOCAL_OLLAMA_URL = 'http://127.0.0.1:11434/api/chat'
export const DEFAULT_LOCAL_OLLAMA_MODEL = 'qwen3.5:9b'

const MAX_EXPERIENCE_ENTRIES = 500
const HALF_LIFE_DAYS = 14
const DAY_MS = 24 * 60 * 60 * 1000
const AUTO_PROMOTE_MIN_VERIFIED = 3
const AUTO_PROMOTE_MIN_SUCCESS_PCT = 85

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

function ensureParentDir(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
}

function writeFileAtomic0600(filePath, content) {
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

function cleanToken(val, maxLen = 64) {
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

function makeRuleId() {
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

  const record = {
    schemaVersion: 2,
    id: cleanToken(entry.id, 40) || makePacketId(),
    ts: Number(entry.ts) || Date.now(),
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
        ? {
            engine: cleanToken(entry.decisionScore.engine, 64),
            confidence: Number.isFinite(Number(entry.decisionScore.confidence))
              ? Number(Number(entry.decisionScore.confidence).toFixed(3))
              : null,
            chosenAgentId: cleanToken(entry.decisionScore.chosenAgentId, 48)
          }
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
    b.decayedTotal += decay
    b.decayedValue += decay * (VERIFIER_WEIGHTS[vStatus] ?? 0)
    if (vStatus === 'verified_pass') {
      b.verifiedRuns += 1
      b.okRuns += 1
    } else if (vStatus === 'repaired_pass') {
      b.repairedRuns += 1
      b.okRuns += 1
    } else if (vStatus === 'unverified_ok') {
      b.unverifiedRuns += 1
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

/**
 * FuguNano / AgOS Team Assembly (`generation ≠ review` hard separation + honesty gate).
 * Pairs a write-role Implementer with a strictly cross-vendor Reviewer; if no second vendor
 * is available & non-depleted, reports honestly instead of fabricating one.
 */
export const DEFAULT_PAIR_EXPERIENCE_PATH = path.join(os.homedir(), '.conductor', 'pair-experience.jsonl')
const PAIR_HALF_LIFE_DAYS = 14
const MAX_PAIR_LEDGER_ENTRIES = 600

export function makePairKey(implementAgent, reviewAgent, { implementEffort = 'auto', reviewEffort = 'auto' } = {}) {
  const impl = String(implementAgent || '').trim().toLowerCase()
  const rev = String(reviewAgent || '').trim().toLowerCase()
  if (!impl || !rev) return ''
  const ie = String(implementEffort || 'auto').trim().toLowerCase() || 'auto'
  const re = String(reviewEffort || 'auto').trim().toLowerCase() || 'auto'
  return `${impl}@${ie}__${rev}@${re}`
}

export function loadPairExperience({ pairLedgerPath = DEFAULT_PAIR_EXPERIENCE_PATH, limit = MAX_PAIR_LEDGER_ENTRIES } = {}) {
  try {
    if (!pairLedgerPath || !fs.existsSync(pairLedgerPath)) return []
    const lines = fs.readFileSync(pairLedgerPath, 'utf8').split(/\r?\n/).filter(Boolean)
    const slice = limit > 0 ? lines.slice(-limit) : lines
    const out = []
    for (const ln of slice) {
      try {
        const obj = JSON.parse(ln)
        if (obj && typeof obj === 'object' && obj.implementAgent && obj.reviewAgent) out.push(obj)
      } catch {
        // skip corrupt line
      }
    }
    return out
  } catch {
    return []
  }
}

export function recordPairExperience({
  implementAgent,
  implementVendor = '',
  implementEffort = 'auto',
  reviewAgent,
  reviewVendor = '',
  reviewEffort = 'auto',
  repo = '',
  role = 'implement',
  reviewVerdict = 'unknown',
  foundRealIssues = null,
  reworkRounds = 0,
  finalVerifyPassed = null,
  elapsedMs = 0,
  failoverCount = 0,
  costTier = 'standard',
  pairLedgerPath = DEFAULT_PAIR_EXPERIENCE_PATH,
  now = Date.now()
} = {}) {
  const impl = String(implementAgent || '').trim()
  const rev = String(reviewAgent || '').trim()
  if (!impl || !rev) return { ok: false, error: 'missing_pair_agents' }
  const pairKey = makePairKey(impl, rev, { implementEffort, reviewEffort })
  const verdictNorm = String(reviewVerdict || 'unknown').trim().toLowerCase()
  const inferredFound =
    typeof foundRealIssues === 'boolean'
      ? foundRealIssues
      : verdictNorm === 'changes_requested' || verdictNorm === 'rejected'
  const entry = {
    ts: Number(now) || Date.now(),
    pairKey,
    implementAgent: impl,
    implementVendor: String(implementVendor || '').trim().toLowerCase(),
    implementEffort: String(implementEffort || 'auto').trim().toLowerCase(),
    reviewAgent: rev,
    reviewVendor: String(reviewVendor || '').trim().toLowerCase(),
    reviewEffort: String(reviewEffort || 'auto').trim().toLowerCase(),
    repo: String(repo || '').trim().toLowerCase(),
    role: String(role || 'implement').trim().toLowerCase(),
    reviewVerdict: verdictNorm,
    foundRealIssues: inferredFound,
    reworkRounds: Math.max(0, Number(reworkRounds) || 0),
    finalVerifyPassed: typeof finalVerifyPassed === 'boolean' ? finalVerifyPassed : null,
    elapsedMs: Math.max(0, Math.round(Number(elapsedMs) || 0)),
    failoverCount: Math.max(0, Math.round(Number(failoverCount) || 0)),
    costTier: String(costTier || 'standard').trim().toLowerCase()
  }
  try {
    fs.mkdirSync(path.dirname(pairLedgerPath), { recursive: true, mode: 0o700 })
    fs.appendFileSync(pairLedgerPath, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 })
    return { ok: true, entry, path: pairLedgerPath }
  } catch (err) {
    return { ok: false, error: String(err?.message || err), entry }
  }
}

/**
 * Aggregate time-decayed posterior utility for `(implementAgent, reviewAgent)` pairs,
 * rewarding verified passes, true issue catches without excessive rework, and low failover/latency,
 * while retaining a bounded exploration bonus for undersampled cross-vendor pairs.
 */
export function summarizePairExperience(entries = [], { implementAgent = null, repo = null, now = Date.now() } = {}) {
  const list = Array.isArray(entries) ? entries : []
  const implFilter = implementAgent ? String(implementAgent).trim().toLowerCase() : null
  const repoFilter = repo ? String(repo).trim().toLowerCase() : null
  const buckets = new Map()
  let totalWeight = 0

  for (const e of list) {
    if (!e?.implementAgent || !e?.reviewAgent) continue
    const eImpl = String(e.implementAgent).trim().toLowerCase()
    const eRev = String(e.reviewAgent).trim().toLowerCase()
    if (implFilter && eImpl !== implFilter) continue
    const ageDays = Math.max(0, (now - Number(e.ts || now)) / 86_400_000)
    const decay = Math.pow(0.5, ageDays / PAIR_HALF_LIFE_DAYS)
    const repoBoost = repoFilter && e.repo && e.repo === repoFilter ? 1.35 : 1.0
    const w = decay * repoBoost
    totalWeight += w

    // Per-observation quality reward in [0, 1]
    let reward = 0.58
    if (e.finalVerifyPassed === true) reward = 0.92
    else if (e.finalVerifyPassed === false) reward = 0.15
    else if (e.reviewVerdict === 'approved') reward = 0.84
    else if (e.reviewVerdict === 'changes_requested') reward = e.foundRealIssues ? 0.78 : 0.45
    else if (e.reviewVerdict === 'rejected') reward = e.foundRealIssues ? 0.72 : 0.35
    else if (e.reviewVerdict === 'unknown') reward = 0.48

    const reworkPenalty = Math.min(0.28, Math.max(0, Number(e.reworkRounds || 0)) * 0.08)
    const failoverPenalty = Math.min(0.25, Math.max(0, Number(e.failoverCount || 0)) * 0.12)
    const latencyPenalty = Number(e.elapsedMs || 0) > 900_000 ? 0.06 : 0
    const netReward = Math.max(0.05, Math.min(1.0, reward - reworkPenalty - failoverPenalty - latencyPenalty))

    const key = `${eImpl}__${eRev}`
    const cur = buckets.get(key) || {
      key,
      implementAgent: e.implementAgent,
      reviewAgent: e.reviewAgent,
      samples: 0,
      weightSum: 0,
      rewardSum: 0,
      verifiedPasses: 0,
      verifiedFails: 0,
      catches: 0,
      failovers: 0
    }
    cur.samples += 1
    cur.weightSum += w
    cur.rewardSum += w * netReward
    if (e.finalVerifyPassed === true) cur.verifiedPasses += 1
    if (e.finalVerifyPassed === false) cur.verifiedFails += 1
    if (e.foundRealIssues) cur.catches += 1
    cur.failovers += Math.max(0, Number(e.failoverCount || 0))
    buckets.set(key, cur)
  }

  const out = []
  for (const b of buckets.values()) {
    // Bayesian shrinkage toward 0.60 prior (strength = 1.5 pseudo-counts)
    const posteriorMean = (b.rewardSum + 1.5 * 0.6) / (b.weightSum + 1.5)
    const exploreBonus = Math.min(0.18, 0.22 * Math.sqrt(Math.log(Math.max(2, totalWeight + 2)) / (b.weightSum + 1)))
    const utilityScore = Number((posteriorMean * 10 + exploreBonus * 4).toFixed(3))
    out.push({
      ...b,
      posteriorMean: Number(posteriorMean.toFixed(3)),
      exploreBonus: Number(exploreBonus.toFixed(3)),
      utilityScore
    })
  }
  return out.sort((a, b) => b.utilityScore - a.utilityScore)
}

export function getPairExperienceSnapshot({ pairLedgerPath = DEFAULT_PAIR_EXPERIENCE_PATH, repo = null } = {}) {
  const entries = loadPairExperience({ pairLedgerPath, limit: MAX_PAIR_LEDGER_ENTRIES })
  const topPairs = summarizePairExperience(entries, { repo }).slice(0, 12)
  return {
    sampleCount: entries.length,
    topPairs
  }
}

export function assembleFuguTeam({
  role = 'implement',
  implementerAgent = null,
  roster = [],
  policy = {},
  repo = null,
  recentVendors = [],
  ledgerPath = DEFAULT_EXPERIENCE_PATH,
  playbookPath = DEFAULT_PLAYBOOK_PATH,
  pairLedgerPath = DEFAULT_PAIR_EXPERIENCE_PATH
} = {}) {
  const isWriteRole = ['implement', 'architect', 'debug'].includes(String(role || '').toLowerCase())
  if (!isWriteRole) {
    return { needed: false, crossVendorSatisfied: true, reviewer: null, honestyNote: '' }
  }
  const implVendor = String(implementerAgent?.vendor || '').trim().toLowerCase()
  const usableReviewers = (roster || [])
    .filter((a) => a && a.available && !a.depleted && !a.cloudOnly)
    .filter((a) => !implVendor || String(a.vendor || '').trim().toLowerCase() !== implVendor)

  if (usableReviewers.length === 0) {
    return {
      needed: true,
      crossVendorSatisfied: false,
      reviewer: null,
      honestyNote: '未能做到 generation ≠ review（当前仅有单一可用未触红线厂商，未编造虚拟审阅者）'
    }
  }

  // Prefer pinned review role binding (if cross-vendor) -> pair-experience flywheel -> FuguNano trusted -> quota/diversity-aware reviewer
  const pinnedReviewId = policy?.roleBindings?.review
  let chosen =
    pinnedReviewId && pinnedReviewId !== 'auto'
      ? usableReviewers.find((a) => a.id === pinnedReviewId) || null
      : null
  let pairAuthority = chosen ? 'role-binding' : 'prior-exploration'
  let pairScore = null

  const pairEntries = loadPairExperience({ pairLedgerPath, limit: MAX_PAIR_LEDGER_ENTRIES })
  const pairStats = implementerAgent?.id
    ? summarizePairExperience(pairEntries, { implementAgent: implementerAgent.id, repo })
    : []
  const pairByRev = new Map(pairStats.map((s) => [String(s.reviewAgent || '').toLowerCase(), s]))

  const reviewRec = recommendForRole({
    role: 'review',
    repo,
    roster: usableReviewers,
    ledgerPath,
    playbookPath
  })
  if (!chosen && pairStats.length > 0) {
    // Score every usable cross-vendor reviewer with pair-level posterior utility + exploration bonus
    const recentWin = Array.isArray(recentVendors) ? recentVendors.slice(-6) : []
    const scoreWithPairs = (a) => {
      const pStat = pairByRev.get(String(a.id || '').toLowerCase())
      const prior = FUGUNANO_ROLE_PRIORS.review?.[a.id] || 4
      const quota = a.remainingPct !== null && a.remainingPct !== undefined ? Number(a.remainingPct) : 65
      const hits = recentWin.filter((v) => String(v || '').toLowerCase() === String(a.vendor || '').toLowerCase()).length
      const recBonus = reviewRec?.agentId === a.id ? 2 : 0
      // Unseen cross-vendor pairs get a small cold-start exploration bonus so strong new partners are discovered
      const pairTerm = pStat ? pStat.utilityScore * 1.4 : 8.6
      return pairTerm + prior * 0.4 + quota / 12 + recBonus - hits * 3
    }
    const rankedByPair = [...usableReviewers].sort((a, b) => scoreWithPairs(b) - scoreWithPairs(a))
    chosen = rankedByPair[0] || null
    if (chosen) {
      const st = pairByRev.get(String(chosen.id || '').toLowerCase())
      pairAuthority = st ? 'pair-experience-flywheel' : 'pair-exploration'
      pairScore = st ? st.posteriorMean : null
    }
  }
  if (!chosen && reviewRec?.status === 'trusted' && reviewRec?.agentId) {
    chosen = usableReviewers.find((a) => a.id === reviewRec.agentId) || null
    if (chosen) pairAuthority = 'fugu-trusted'
  }
  if (!chosen) {
    const recentWin = Array.isArray(recentVendors) ? recentVendors.slice(-6) : []
    const scoreRev = (a) => {
      const prior = FUGUNANO_ROLE_PRIORS.review?.[a.id] || 4
      const quota = a.remainingPct !== null && a.remainingPct !== undefined ? Number(a.remainingPct) : 65
      const hits = recentWin.filter((v) => String(v || '').toLowerCase() === String(a.vendor || '').toLowerCase()).length
      const recBonus = reviewRec?.agentId === a.id ? 3 : 0
      return prior + quota / 10 + recBonus - hits * 4
    }
    const ranked = [...usableReviewers].sort((a, b) => scoreRev(b) - scoreRev(a))
    chosen = ranked[0] || null
  }
  if (!chosen) {
    const prefOrder = Array.isArray(policy?.rolePreferences?.review) ? policy.rolePreferences.review : []
    chosen = [...usableReviewers].sort((a, b) => {
      const ra = Number(a.remainingPct ?? 65)
      const rb = Number(b.remainingPct ?? 65)
      const aHealthy = ra > 25 ? 1 : 0
      const bHealthy = rb > 25 ? 1 : 0
      if (aHealthy !== bHealthy) return bHealthy - aHealthy
      const pa = prefOrder.indexOf(a.id)
      const pb = prefOrder.indexOf(b.id)
      const rankA = pa === -1 ? 99 : pa
      const rankB = pb === -1 ? 99 : pb
      if (rankA !== rankB) return rankA - rankB
      return rb - ra
    })[0]
  }

  return {
    needed: true,
    crossVendorSatisfied: Boolean(chosen),
    pairAuthority,
    pairScore,
    reviewer: chosen
      ? {
          agentId: chosen.id,
          label: chosen.label,
          vendor: chosen.vendor,
          remainingPct: chosen.remainingPct ?? null,
          model: reviewRec?.agentId === chosen.id ? reviewRec.model || '' : '',
          effort: reviewRec?.agentId === chosen.id ? reviewRec.effort || 'high' : 'high',
          pairAuthority,
          pairScore,
          reason:
            pairAuthority === 'pair-experience-flywheel' && pairScore !== null
              ? `跨厂配对经验自迭代优选（后验效用 ${Math.round(pairScore * 100)}%）`
              : reviewRec?.agentId === chosen.id
                ? reviewRec.reason
                : '跨厂独立审阅（按经验探索与 CodexBar 余量）'
        }
      : null,
    honestyNote: chosen
      ? `已锁定跨厂审阅：${implementerAgent?.vendor || 'impl'} ≠ ${chosen.vendor}`
      : '未能做到 generation ≠ review'
  }
}

function buildHeuristicCandidates(entries) {
  const roles = ['research', 'architect', 'implement', 'review', 'debug']
  const candidates = []
  const insights = []
  for (const r of roles) {
    const ranked = summarizeComboStats(entries, { role: r })
    const best = ranked.find((x) => x.verifiedRuns > 0 || x.userOverrides > 0 || x.okRuns > 0)
    if (best) {
      const autoTrusted =
        best.verifiedRuns >= AUTO_PROMOTE_MIN_VERIFIED && best.successPct >= AUTO_PROMOTE_MIN_SUCCESS_PCT
      candidates.push({
        id: makeRuleId(),
        scope: 'global',
        repo: '*',
        role: r,
        agentId: best.agentId,
        model: best.model || '',
        effort: best.effort || 'auto',
        context: best.context || 'auto',
        status: autoTrusted ? 'trusted' : 'candidate',
        supersededBy: null,
        source: 'stats',
        reason: best.reason,
        verifiedHits: best.verifiedRuns,
        totalHits: best.runs,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        promotedAt: autoTrusted ? Date.now() : null,
        promotedBy: autoTrusted ? 'auto-verifier' : null
      })
      const comboLabel = [best.agentId, best.model, best.effort].filter(Boolean).join(' / ')
      insights.push(`${r} 角色候选 ${comboLabel}（${best.reason}）`)
    }
  }
  return {
    engine: 'heuristic',
    sampleCount: entries.length,
    insights: insights.slice(0, 5),
    candidates
  }
}

function parseLocalQwenCandidates(rawText, allowedAgentIds, statsByRoleAgent) {
  const txt = String(rawText || '').trim()
  const first = txt.indexOf('{')
  const last = txt.lastIndexOf('}')
  if (first < 0 || last <= first) return null
  try {
    const obj = JSON.parse(txt.slice(first, last + 1))
    if (!obj || typeof obj !== 'object') return null
    const insights = Array.isArray(obj.insights)
      ? obj.insights.map((x) => cleanToken(x, 120)).filter(Boolean).slice(0, 5)
      : []
    const candidates = []
    const recMap = obj.recommendations && typeof obj.recommendations === 'object' ? obj.recommendations : {}
    for (const role of ['research', 'architect', 'implement', 'review', 'debug']) {
      const rec = recMap[role]
      if (!rec || typeof rec !== 'object') continue
      const agentId = cleanToken(rec.agentId, 48)
      if (!agentId || (allowedAgentIds.size > 0 && !allowedAgentIds.has(agentId))) continue
      const stat = statsByRoleAgent.get(`${role}|${agentId}`) || null
      const scope = rec.repo && rec.repo !== '*' ? 'project' : 'global'
      const repo = scope === 'project' ? cleanToken(rec.repo, 64) : '*'
      const verifiedHits = stat?.verifiedRuns || 0
      const totalHits = stat?.runs || 1
      const autoTrusted =
        verifiedHits >= AUTO_PROMOTE_MIN_VERIFIED && (stat?.successPct || 0) >= AUTO_PROMOTE_MIN_SUCCESS_PCT
      candidates.push({
        id: makeRuleId(),
        scope,
        repo,
        role,
        agentId,
        model: cleanToken(rec.model, 96),
        effort: cleanToken(rec.effort || 'auto', 16).toLowerCase() || 'auto',
        context: cleanToken(rec.context || 'auto', 24).toLowerCase() || 'auto',
        // FuguNano hard rule: newly distilled rules start as `candidate` unless auto-verified >= 3x!
        status: autoTrusted ? 'trusted' : 'candidate',
        supersededBy: null,
        source: 'qwen-distill',
        reason: cleanToken(rec.reason || stat?.reason || '本地 Qwen 归纳候选', 96),
        verifiedHits,
        totalHits,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        promotedAt: autoTrusted ? Date.now() : null,
        promotedBy: autoTrusted ? 'auto-verifier' : null
      })
    }
    if (insights.length === 0 && candidates.length === 0) return null
    return { insights, candidates }
  } catch {
    return null
  }
}

function mergeRulesWithPromotionPipeline(existingRules = [], incomingCandidates = []) {
  // Preserve all existing trusted/superseded/rejected rules; replace only stale non-trusted candidates of the same (scope, repo, role, agentId)
  const kept = existingRules.filter((r) => r && r.status !== 'candidate')
  const now = Date.now()

  for (const cand of incomingCandidates) {
    // Skip if already identically trusted or rejected
    const duplicateTrusted = kept.find(
      (r) =>
        r.status === 'trusted' &&
        r.role === cand.role &&
        r.scope === cand.scope &&
        r.repo === cand.repo &&
        r.agentId === cand.agentId &&
        (r.model || '') === (cand.model || '') &&
        (r.effort || 'auto') === (cand.effort || 'auto')
    )
    if (duplicateTrusted) {
      duplicateTrusted.verifiedHits = Math.max(duplicateTrusted.verifiedHits || 0, cand.verifiedHits || 0)
      duplicateTrusted.totalHits = Math.max(duplicateTrusted.totalHits || 0, cand.totalHits || 0)
      duplicateTrusted.updatedAt = now
      continue
    }
    const rejectedSame = kept.find(
      (r) =>
        r.status === 'rejected' &&
        r.role === cand.role &&
        r.agentId === cand.agentId &&
        (r.model || '') === (cand.model || '')
    )
    if (rejectedSame) continue

    // Never silently overwrite a human-promoted trusted rule; keep distilled alternative as candidate for human review
    if (cand.status === 'trusted') {
      const hasHumanTrusted = kept.some(
        (r) =>
          r.status === 'trusted' &&
          r.promotedBy === 'human' &&
          r.role === cand.role &&
          r.scope === cand.scope &&
          r.repo === cand.repo
      )
      if (hasHumanTrusted) {
        cand.status = 'candidate'
        cand.promotedBy = null
        cand.promotedAt = null
      } else {
        for (const r of kept) {
          if (r.status === 'trusted' && r.role === cand.role && r.scope === cand.scope && r.repo === cand.repo) {
            r.status = 'superseded'
            r.supersededBy = cand.id
            r.updatedAt = now
          }
        }
      }
    }
    kept.push(cand)
  }

  if (kept.length <= 40) return kept
  const keepSet = new Set(kept.filter((r) => r.status === 'trusted'))
  const candidates = kept.filter((r) => r.status === 'candidate')
  const archived = kept.filter((r) => r.status !== 'trusted' && r.status !== 'candidate')
  const remForCandidates = Math.max(0, 40 - keepSet.size)
  if (remForCandidates > 0) {
    for (const r of candidates.slice(-remForCandidates)) keepSet.add(r)
  }
  const remForArchived = Math.max(0, 40 - keepSet.size)
  if (remForArchived > 0) {
    for (const r of archived.slice(-remForArchived)) keepSet.add(r)
  }
  return kept.filter((r) => keepSet.has(r))
}

/**
 * Distill Evidence Packets into FuguNano `candidate` rules using local Qwen
 * (primary: Qwen4-35B :8091 -> fallback: Ollama qwen3.5:9b :11434 -> deterministic stats).
 * Preserves existing `trusted` rules — never silently overwrites human-promoted rules!
 */
export async function distillRoutingPlaybookWithLocalQwen({
  ledgerPath = DEFAULT_EXPERIENCE_PATH,
  playbookPath = DEFAULT_PLAYBOOK_PATH,
  qwen35bUrl = DEFAULT_LOCAL_QWEN_35B_URL,
  ollamaUrl = DEFAULT_LOCAL_OLLAMA_URL,
  ollamaModel = DEFAULT_LOCAL_OLLAMA_MODEL,
  timeoutMs = 15_000,
  fetchImpl = globalThis.fetch
} = {}) {
  const entries = loadRoutingExperience({ ledgerPath, limit: 300 })
  const existing = loadRoutingPlaybook({ playbookPath })
  const existingRules = existing?.rules || []
  const heuristic = buildHeuristicCandidates(entries)

  if (entries.length === 0) {
    const saved = saveRoutingPlaybook(
      {
        engine: 'heuristic',
        sampleCount: 0,
        insights: ['尚无 Evidence Packet：完成带验证的派发或在派前确认卡微调后，将进入 FuguNano 候选→晋升管线。'],
        rules: existingRules
      },
      { playbookPath }
    )
    return { ok: true, engine: 'heuristic', sampleCount: 0, playbook: saved }
  }

  const topStats = summarizeComboStats(entries).slice(0, 18)
  const allowedAgentIds = new Set(topStats.map((s) => s.agentId))
  const statsByRoleAgent = new Map()
  for (const s of topStats) {
    const k = `${s.role}|${s.agentId}`
    if (!statsByRoleAgent.has(k)) statsByRoleAgent.set(k, s)
  }

  const prompt = [
    '你是 FuguNano 本地编排复盘引擎。基于以下经过时间衰减的验证器后验统计（Evidence Packets），提炼候选编排规则（candidate）。',
    '要求：',
    '1. 严格只输出一个 JSON 对象：{"insights":["中文洞察1","中文洞察2"],"recommendations":{"implement":{"agentId":"...","model":"...","effort":"...","context":"...","reason":"简短中文依据"}}}。',
    '2. 严禁编造统计中不存在的 agentId；优先看 verifiedRuns（真实过测/过审阅）和 userOverrides，其次看 decayPct。',
    '3. unverifiedRuns 仅代表进程退出码 0，权重低于 verifiedRuns；failovers 高的组合需降权。',
    '4. insights 最多 4 条，每条不超过 45 个汉字。',
    '',
    'Verifier-Aware 历史统计 JSON：',
    JSON.stringify(
      topStats.map((s) => ({
        role: s.role,
        agentId: s.agentId,
        model: s.model,
        effort: s.effort,
        context: s.context,
        runs: s.runs,
        verifiedRuns: s.verifiedRuns,
        unverifiedRuns: s.unverifiedRuns,
        failRuns: s.failRuns,
        userOverrides: s.userOverrides,
        failovers: s.failovers,
        decayPct: s.decayPct,
        avgSec: s.avgSec
      }))
    )
  ].join('\n')

  const callJson = async (url, body) => {
    if (typeof fetchImpl !== 'function') return null
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), timeoutMs)
    timer.unref?.()
    try {
      const resp = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: ac.signal
      })
      if (!resp.ok) return null
      return await resp.json()
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  let distilled = null
  let engine = 'heuristic'

  const res35b = await callJson(qwen35bUrl, {
    model: 'qwen4-35b',
    temperature: 0.2,
    max_tokens: 750,
    chat_template_kwargs: { enable_thinking: false },
    messages: [{ role: 'user', content: prompt }]
  })
  const txt35b = res35b?.choices?.[0]?.message?.content || ''
  if (txt35b) {
    distilled = parseLocalQwenCandidates(txt35b, allowedAgentIds, statsByRoleAgent)
    if (distilled) engine = 'qwen4-35b'
  }

  if (!distilled) {
    const resOl = await callJson(ollamaUrl, {
      model: ollamaModel,
      stream: false,
      think: false,
      options: { temperature: 0.2, num_predict: 750 },
      messages: [{ role: 'user', content: prompt }]
    })
    const txtOl = resOl?.message?.content || ''
    if (txtOl) {
      distilled = parseLocalQwenCandidates(txtOl, allowedAgentIds, statsByRoleAgent)
      if (distilled) engine = `ollama:${ollamaModel}`
    }
  }

  const mergedRules = mergeRulesWithPromotionPipeline(
    existingRules,
    distilled?.candidates?.length > 0 ? distilled.candidates : heuristic.candidates
  )
  const finalPlaybook = saveRoutingPlaybook(
    {
      engine,
      sampleCount: entries.length,
      insights: distilled?.insights?.length > 0 ? distilled.insights : heuristic.insights,
      rules: mergedRules
    },
    { playbookPath }
  )

  return { ok: true, engine, sampleCount: entries.length, playbook: finalPlaybook }
}

export function getRoutingExperienceSnapshot({
  ledgerPath = DEFAULT_EXPERIENCE_PATH,
  playbookPath = DEFAULT_PLAYBOOK_PATH
} = {}) {
  const entries = loadRoutingExperience({ ledgerPath, limit: 300 })
  const playbook = loadRoutingPlaybook({ playbookPath })
  const topCombos = summarizeComboStats(entries).slice(0, 8)
  const verifiedCount = entries.filter((e) => e.verifierStatus === 'verified_pass').length
  const verifiedTrainableCount = entries.filter((e) =>
    ['verified_pass', 'repaired_pass', 'fail'].includes(e.verifierStatus)
  ).length
  const trustedRules = (playbook?.rules || []).filter((r) => r.status === 'trusted')
  const candidateRules = (playbook?.rules || []).filter((r) => r.status === 'candidate')
  const memfwSyncedCount = trustedRules.filter((r) => Boolean(r.memfwId)).length
  const shadowTelemetry = computeShadowTelemetry(entries)
  return {
    sampleCount: entries.length,
    verifiedCount,
    verifiedTrainableCount,
    trustedCount: trustedRules.length,
    candidateCount: candidateRules.length,
    memfwSyncedCount,
    shadowTelemetry,
    playbook,
    topCombos
  }
}
