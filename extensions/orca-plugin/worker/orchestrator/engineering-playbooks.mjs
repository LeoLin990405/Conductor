/**
 * worker/orchestrator/engineering-playbooks.mjs — 4-Skill Role-Bound Playbooks (v16.0.0)
 *
 * Pure standalone module (zero sibling imports — ONLY node:* built-ins if needed).
 * Single source of truth for compact (<= 120 tokens/role) engineering discipline directives:
 *   - Matt Pocock: vertical tracer-bullet slicing, /diagnose, /grill
 *   - Ponytail: 7-step YAGNI decision ladder (lite | full | ultra; never lazy on validation/security/data-loss)
 *   - Superpowers: TDD iron law (auto-skip for pure docs/config/style), 4-phase debugging, verification-before-completion
 *   - ECC: config-tampering & secret-literal guardrails
 */

export const PONYTAIL_LEVELS = Object.freeze(['lite', 'full', 'ultra'])

const LEVEL_SET = new Set(PONYTAIL_LEVELS)

const READONLY_ROLES = new Set(['research', 'review'])
const CODE_EXT_RE = /\.(?:mjs|cjs|js|ts|tsx|jsx|py|go|rs|java|kt|swift|rb|php|c|h|cc|cpp|hpp|sh|bash|zsh|sql)$/i
const DOC_CONFIG_STYLE_EXT_RE =
  /\.(?:md|mdx|txt|rst|css|scss|sass|less|json|jsonc|ya?ml|toml|ini|cfg|conf|svg|png|jpe?g|webp|gif|ico|lock)$/i
const DOC_CONFIG_STYLE_NAME_RE =
  /(?:^|\/)(?:README|CHANGELOG|LICENSE|CONTRIBUTING|TODO|NOTES|Makefile|\.gitignore|\.env\.example|\.editorconfig)$/i
const FILE_TOKEN_RE =
  /(?:^|[\s"'`(])((?:\.{0,2}\/)?(?:[A-Za-z0-9_@.-]+\/)*[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8})(?=$|[\s"'`),:;。，；])/g
const DOC_STYLE_CONFIG_PROSE_RE =
  /(?:\b(?:docs?|documentation|readme|changelog|markdown|css|styles?|styling|copy|wording|typo|config(?:uration)?|comments?)\b|文档|文案|错别字|样式|注释|配置)/i
const CODE_LOGIC_PROSE_RE =
  /(?:\b(?:fix|bug|implement|refactor|handler|parser|store|function|class|api|route|schema|migration|query|auth|hook|script|logic|algorithm|unit\s+test|regression)\b|修复|实现|重构|函数|接口|逻辑|算法|单测|回归)/i

const PONYTAIL_LADDER = Object.freeze({
  lite: 'Ponytail(lite): reuse existing helpers; avoid unrequested abstractions. Never cut validation/security/data-loss.',
  full: 'Ponytail(full) 7-step: need it? -> already exists? -> stdlib? -> minimal edit? -> no speculative wrapper -> verify edge cases -> stop. Never cut validation/security/data-loss.',
  ultra: 'Ponytail(ultra) 7-step: delete/inline before adding; smallest diff that works; zero new helpers unless reused 2+ times. Never cut validation/security/data-loss.'
})

const AMBIGUOUS_MULTI_FEATURE_EN_RE =
  /\b(?:build|create|design|redesign|rewrite|architect|make)\b.{0,80}\b(?:full|complete|entire|whole|new|saas|platform|dashboard|system|app|portal|marketplace)\b/i
const AMBIGUOUS_MULTI_FEATURE_ZH_RE =
  /(?:从零|重新设计|搭建|做一个|设计一个|重构整个).{0,40}(?:完整|整套|平台|系统|后台|工作台|SaaS|应用|架构|产品)/i
const VAGUE_IMPROVE_RE =
  /\b(?:make\s+it\s+better|improve\s+(?:the\s+)?(?:whole|entire)\s+app|overhaul\s+everything)\b/i
const SCOPED_FILE_OR_LINE_RE =
  /(?:\.(?:mjs|cjs|js|ts|tsx|jsx|py|go|rs|md|css|json|ya?ml|toml)\b|line\s+\d+|第\s*\d+\s*行|node\s+--test|pytest|npm\s+run\s+test|typo|rename\s+\w+\s+to\s+\w+)/i

/**
 * Normalize a ponytail strictness level into `'lite' | 'full' | 'ultra'`.
 */
export function sanitizePonytailLevel(raw, fallback = 'full') {
  const safeFallback = LEVEL_SET.has(String(fallback || '').toLowerCase())
    ? String(fallback).toLowerCase()
    : 'full'
  const norm = String(raw || '').trim().toLowerCase()
  return LEVEL_SET.has(norm) ? norm : safeFallback
}

/**
 * Determine whether a task slice modifies executable code/logic (requiring TDD iron law)
 * or is pure docs/config/style (where TDD auto-skips cleanly).
 */
export function isCodeLogicSlice({
  role = '',
  mode = '',
  label = '',
  brief = '',
  targetFiles = []
} = {}) {
  const cleanRole = String(role || '').trim().toLowerCase()
  const cleanMode = String(mode || '').trim().toLowerCase()
  if (cleanMode === 'plan' || cleanMode === 'read' || READONLY_ROLES.has(cleanRole) || cleanRole === 'architect' || cleanRole === 'planner') {
    return false
  }

  const files = Array.isArray(targetFiles)
    ? targetFiles.map((f) => String(f || '').trim()).filter(Boolean)
    : []
  if (files.length > 0) {
    if (files.some((f) => CODE_EXT_RE.test(f))) return true
    if (files.every((f) => DOC_CONFIG_STYLE_EXT_RE.test(f) || DOC_CONFIG_STYLE_NAME_RE.test(f))) {
      return false
    }
  }

  const text = `${String(label || '').trim()}\n${String(brief || '').trim()}`.trim()
  const mentioned = []
  FILE_TOKEN_RE.lastIndex = 0
  let m
  while ((m = FILE_TOKEN_RE.exec(text)) !== null) {
    const tok = m[1]
    if (!/^v?\d+\.\d+$/i.test(tok)) mentioned.push(tok)
  }
  if (mentioned.length > 0) {
    if (mentioned.some((f) => CODE_EXT_RE.test(f))) return true
    if (mentioned.every((f) => DOC_CONFIG_STYLE_EXT_RE.test(f) || DOC_CONFIG_STYLE_NAME_RE.test(f))) {
      return false
    }
  }

  if (text && DOC_STYLE_CONFIG_PROSE_RE.test(text) && !CODE_LOGIC_PROSE_RE.test(text)) {
    return false
  }
  return true
}

/**
 * Build a compact (<= 120 tokens) role-bound engineering playbook block.
 */
export function buildRolePlaybookBlock({
  role = '',
  mode = '',
  brief = '',
  label = '',
  targetFiles = [],
  ponytailLevel = 'full',
  tddStrictForCode = true
} = {}) {
  const cleanRole = String(role || '').trim().toLowerCase()
  const level = sanitizePonytailLevel(ponytailLevel, 'full')

  if (cleanRole === 'architect' || cleanRole === 'planner') {
    return [
      '[Playbook: architect]',
      'Matt Pocock vertical tracer-bullet slicing: cut end-to-end runnable slices (no horizontal DB-only/API-only/UI-only mega-slices).',
      PONYTAIL_LADDER[level]
    ].join('\n')
  }

  if (cleanRole === 'implement' || cleanRole === 'worker') {
    const isCode = isCodeLogicSlice({ role: cleanRole, mode, label, brief, targetFiles })
    const tddLine =
      tddStrictForCode && isCode
        ? 'TDD(Superpowers): Red->Green->Refactor; write failing test first, minimal fix, verify green.'
        : 'TDD: auto-skipped for pure docs/config/style slice (still check syntax/format).'
    return ['[Playbook: implement]', tddLine, PONYTAIL_LADDER[level]].join('\n')
  }

  if (cleanRole === 'debug') {
    return [
      '[Playbook: debug]',
      'Superpowers 4-phase + /diagnose: 1) reproduce -> 2) root-cause trace -> 3) single hypothesis -> 4) regression test.',
      'Ponytail: fix the root cause with minimal diff; never mask errors or skip validation.'
    ].join('\n')
  }

  if (cleanRole === 'review') {
    return [
      '[Playbook: review]',
      'Superpowers verification-before-completion: verify command output & edge cases before sign-off.',
      'Ponytail minimalism audit: flag dead code/speculative wrappers. ECC: reject weakened lint/type configs or added secrets.'
    ].join('\n')
  }

  return ''
}

/**
 * Heuristic check for genuinely ambiguous multi-feature goals that benefit from `/grill`.
 * Returns `false` for concrete, scoped single-task commands.
 */
export function shouldAutoGrillGoal(text = '', opts = {}) {
  if (opts && typeof opts.semanticNeedsGrill === 'boolean') return opts.semanticNeedsGrill
  const clean = String(text || '').trim()
  if (clean.length < 24) return false
  if (SCOPED_FILE_OR_LINE_RE.test(clean)) return false
  if (VAGUE_IMPROVE_RE.test(clean)) return true

  const listItems = clean
    .split(/(?:,|、|\band\b|以及|和|包含|with)/i)
    .map((s) => s.trim())
    .filter(Boolean).length

  if ((AMBIGUOUS_MULTI_FEATURE_EN_RE.test(clean) || AMBIGUOUS_MULTI_FEATURE_ZH_RE.test(clean)) && listItems >= 2) {
    return true
  }
  return clean.length >= 60 && listItems >= 4
}

/**
 * Build a structured Matt Pocock `/grill` + Superpowers brainstorming interview prompt
 * with 2-4 crisp questions, recommended defaults, and acceptance oracle candidates.
 */
export function buildGrillInterviewPrompt({ goalText = '', contextSummary = '' } = {}) {
  const goal = String(goalText || '').trim().slice(0, 400) || '(未指定目标)'
  const ctx = String(contextSummary || '').trim().slice(0, 320)
  const lines = [
    '[Matt Pocock /grill + Superpowers Brainstorm]',
    `Goal: ${goal}`
  ]
  if (ctx) lines.push(`Context: ${ctx}`)
  lines.push(
    'Before dispatching build workers, clarify these 4 boundaries (reply with edits or "全部按默认"):',
    '1. First vertical tracer-bullet slice: which single end-to-end flow ships first? (Default: narrowest happy path with one automated check)',
    '2. Scope boundary & non-goals: what must stay untouched or deferred to a follow-up? (Default: zero new runtime deps, no schema migration unless required)',
    '3. Security, validation & failure mode: how should bad inputs, auth errors, or partial failures behave? (Default: fail-closed with explicit error, preserve existing data)',
    '4. Acceptance oracle candidates: which deterministic checks prove completion? (Default: targeted unit/integration test + lint/typecheck + diff secret/config check)'
  )
  return lines.join('\n')
}
