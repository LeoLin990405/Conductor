/**
 * worker/orchestrator/chunk-budget-gate.mjs — Fixed-Size Atomic Chunk Budget Gate (v15.0.0)
 *
 * Pure leaf module (zero sibling orchestrator imports — ONLY node:* built-ins).
 * Implements 3FS Pillar 2: pre-dispatch sizing gate that detects monolithic bundles
 * and generates atomic parallel split suggestions.
 */

import path from 'node:path'

export const MAX_CHUNK_TARGET_FILES = 5
export const DEFAULT_CHUNK_SOFT_BUDGET_SEC = 600 // 10 minutes
export const CHUNK_LIFECYCLE_PHASES = Object.freeze([
  'research',
  'implement',
  'test_full',
  'review',
  'merge'
])

const READONLY_ROLES = new Set(['research', 'review', 'architect'])
const MUTATING_ROLES = new Set(['implement', 'debug', 'worker'])

const FILE_EXT_GROUP =
  'mjs|cjs|js|ts|tsx|jsx|py|go|rs|java|kt|swift|rb|php|c|h|cc|cpp|hpp|json|ya?ml|toml|md|sh|bash|zsh|css|scss|html|sql'

const FILE_PATH_RE = new RegExp(
  `(?<![A-Za-z0-9_./:-])((?:\\.{0,2}\\/)?(?:[A-Za-z0-9_@.-]+\\/)*[A-Za-z0-9_.-]+\\.(?:${FILE_EXT_GROUP}))(?![A-Za-z0-9_.-])`,
  'g'
)
const TARGETED_FILE_ARG_RE = new RegExp(
  `^(?:\\.{0,2}\\/)?(?:[A-Za-z0-9_@.-]+\\/)*[A-Za-z0-9_.-]+\\.(?:${FILE_EXT_GROUP})$|^tests?\\/|^spec\\/`
)
const PYTEST_TARGET_RE = /^(?:\.{0,2}\/)?(?:[A-Za-z0-9_@.-]+\/)*[A-Za-z0-9_.-]+\.py(?:::\S+)?$|^tests?\//
const JS_TEST_TARGET_RE =
  /^(?:\.{0,2}\/)?(?:[A-Za-z0-9_@.-]+\/)*[A-Za-z0-9_.-]+\.(?:mjs|cjs|js|ts|tsx|jsx)$|^tests?\/|^spec\//
const PROSE_STOP_WORD_RE = /^(?:and|then|after|before|next|finally|or|to|with|into|from)$/i

const URL_RE = /\b(?:https?|ftp|file):\/\/\S+/gi
const OUTPUT_FLAG_RE = /(?:^|\s)(?:--output(?:-file)?|--log(?:-file)?|-o)\s+(?:'[^']*'|"[^"]*"|\S+)/g

const RESEARCH_PHASE_RE =
  /(?:\b(?:research|survey|investigate|explore\s+(?:the\s+)?(?:repo|codebase|architecture)|audit\s+(?:the\s+)?(?:repo|codebase|architecture)|root[\s-]*cause\s+analysis|deep\s+dive)\b|全面调研|先调研|先研究|全面梳理|排查根因|架构分析|代码调研)/i
const IMPLEMENT_PHASE_RE =
  /(?:\b(?:implement|refactor|rewrite|edit\s+(?:files?|code)|modify\s+(?:files?|code)|patch|fix\s+(?:the\s+)?(?:bug|issue|defect|error)|write\s+(?:the\s+)?(?:code|module|feature|handler|store)|apply\s+(?:the\s+)?fix)\b|实现|编写代码|修改代码|重构|打补丁|修复\s*(?:bug|问题|缺陷)|新增功能|开发)/i
const REVIEW_PHASE_RE =
  /(?:\b(?:code\s+review|peer\s+review|independent\s+review|review\s+(?:the\s+)?(?:diff|pr|changes|code|patch)|adversarial\s+audit|sign[\s-]*off)\b|代码审查|交叉审查|独立审查|代码评审|验收审查|复核\s*diff)/i
const MERGE_PHASE_RE =
  /(?:\bgit\s+(?:merge|push|rebase\s+origin|cherry-pick)\b|\bgh\s+pr\s+merge\b|\b(?:merge\s+(?:to|into)\s+(?:main|master)|merge\s+and\s+push|push\s+to\s+(?:origin|remote|main))\b|合入主干|合并分支|合并并推送|推送远端|直接\s*(?:merge|push))/i
const FULL_TEST_PROSE_RE =
  /(?:全量测试|全部测试|全套测试|完整测试集|全量回归|\bfull\s+test\s+suite\b|\bentire\s+test\s+suite\b|\brun\s+all\s+tests\b|\ball\s+tests\b|\bnpm\s+(?:run\s+)?test\s+all\b|\bfull\s+regression\b)/i
const RUNNABLE_CHECK_RE =
  /(?:\b(?:e2e|end[\s-]*to[\s-]*end|vertical|tracer[\s-]*bullet|smoke\s+test|integration\s+test|node\s+--test|pytest|vitest|jest|cargo\s+test|go\s+test|npm\s+(?:run\s+)?test|curl)\b|端到端|纵向|冒烟测试|集成测试|可运行验证)/i
const HORIZONTAL_LAYER_PATTERNS = Object.freeze([
  {
    layer: 'database/schema',
    prose:
      /(?:\b(?:all|entire|every|whole|full|complete)\b.{0,24}\b(?:db|database|schemas?|tables?|migrations?|models?)\b|(?:全部|所有|完整|整套).{0,12}(?:数据库|表结构|迁移|模型))/i,
    dir: /(?:^|\/)(?:db|database|schema|schemas|migrations?|models?)(?:\/|$)/i
  },
  {
    layer: 'api/routes',
    prose:
      /(?:\b(?:all|entire|every|whole|full|complete)\b.{0,24}\b(?:rest\s+)?(?:apis?|routes?|endpoints?|controllers?|handlers?)\b|(?:全部|所有|完整|整套).{0,12}(?:接口|路由|控制器))/i,
    dir: /(?:^|\/)(?:api|routes?|endpoints?|controllers?)(?:\/|$)/i
  },
  {
    layer: 'ui/screens',
    prose:
      /(?:\b(?:all|entire|every|whole|full|complete)\b.{0,24}\b(?:ui|screens?|pages?|views?|components?|frontend)\b|(?:全部|所有|完整|整套).{0,12}(?:页面|界面|组件|前端))/i,
    dir: /(?:^|\/)(?:ui|screens?|pages?|views?|components?|frontend)(?:\/|$)/i
  }
])
const TEST_FILE_HINT_RE = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|test_[^/]+\.py$/i

function detectHorizontalLayerSlice({ combinedText, files, phaseSet }) {
  if (!phaseSet.has('implement')) return null
  if (RUNNABLE_CHECK_RE.test(combinedText)) return null
  if (files.some((f) => TEST_FILE_HINT_RE.test(f))) return null

  for (const spec of HORIZONTAL_LAYER_PATTERNS) {
    if (spec.prose.test(combinedText)) return spec.layer
  }
  if (files.length >= 3) {
    for (const spec of HORIZONTAL_LAYER_PATTERNS) {
      if (files.every((f) => spec.dir.test(f))) return spec.layer
    }
  }
  return null
}

function normalizeCandidatePath(raw) {
  const cleaned = String(raw || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/').replace(/\/+$/, '')
  if (!cleaned || cleaned.startsWith('http:') || cleaned.startsWith('https:')) return ''
  if (/^v?\d+\.\d+(?:\.\d+)*$/i.test(cleaned)) return ''
  if (/^(?:node|react|next|vue|bun|deno)\.js$/i.test(cleaned)) return ''
  if (cleaned.startsWith('/tmp/') || cleaned.startsWith('tmp/') || cleaned.startsWith('scratch/')) return ''
  return cleaned
}

function dedupePaths(items) {
  const out = []
  const seen = new Set()
  for (const raw of items) {
    const norm = normalizeCandidatePath(raw)
    if (norm && !seen.has(norm)) {
      seen.add(norm)
      out.push(norm)
    }
  }
  return out
}

function extractFilesFromText(text) {
  const scrubbed = String(text || '').replace(URL_RE, ' ').replace(OUTPUT_FLAG_RE, ' ')
  const matches = []
  for (const m of scrubbed.matchAll(FILE_PATH_RE)) matches.push(m[1])
  return dedupePaths(matches)
}

function collectCommandArgs(rawTail) {
  const args = []
  for (const tok of String(rawTail || '').trim().split(/\s+/).filter(Boolean)) {
    if (PROSE_STOP_WORD_RE.test(tok) || /[\u4e00-\u9fff]/.test(tok)) break
    const cleaned = tok.replace(/^[,.:;]+|[,.:;]+$/g, '')
    if (!cleaned) break
    args.push(cleaned)
    if (/[,;。，；]$/.test(tok)) break
  }
  return args
}

function hasFullTestCommandInvocation(text) {
  const clean = String(text || '')
  if (!clean.trim()) return false
  if (FULL_TEST_PROSE_RE.test(clean)) return true

  for (const seg of clean.split(/(?:&&|\|\||[;|\r\n，。；])+/)) {
    const s = seg.replace(/[`'"()]/g, ' ').trim()
    if (!s) continue

    const pytestMatch = s.match(/(?:^|\s|,)(?:python3?\s+-m\s+)?pytest(?:\s+(.*))?$/i)
    if (pytestMatch && !collectCommandArgs(pytestMatch[1]).some((a) => !a.startsWith('-') && PYTEST_TARGET_RE.test(a))) {
      return true
    }

    const pkgMatch = s.match(/(?:^|\s|,)(?:npm|pnpm|yarn)\s+(?:run\s+)?test(?:\s+(.*))?$/i)
    if (
      pkgMatch &&
      !collectCommandArgs(pkgMatch[1]).some(
        (a) => a !== '--' && a !== 'all' && !a.startsWith('-') && TARGETED_FILE_ARG_RE.test(a)
      )
    ) {
      return true
    }

    const nodeMatch = s.match(/(?:^|\s|,)node\s+--test(?:\s+(.*))?$/i)
    if (nodeMatch && !collectCommandArgs(nodeMatch[1]).some((a) => !a.startsWith('-') && JS_TEST_TARGET_RE.test(a))) {
      return true
    }

    if (/(?:^|\s|,)go\s+test\s+\.\/\.\.\.(?:\s|$|,)/i.test(s)) return true
    const bareMatch = s.match(/(?:^|\s|,)(?:cargo\s+test|vitest\s+run|jest)(?:\s+(.*))?$/i)
    if (bareMatch && !collectCommandArgs(bareMatch[1]).some((a) => !a.startsWith('-') && TARGETED_FILE_ARG_RE.test(a))) {
      return true
    }
  }
  return false
}

function detectLifecyclePhases({ role, mode, combinedText }) {
  const isReadOnly = READONLY_ROLES.has(role) || mode === 'plan' || mode === 'read'
  const isMutating = MUTATING_ROLES.has(role) || mode === 'build' || mode === 'edit'
  const phases = new Set()

  if (role === 'research' || RESEARCH_PHASE_RE.test(combinedText)) phases.add('research')
  if (role === 'review' || REVIEW_PHASE_RE.test(combinedText)) phases.add('review')
  if (hasFullTestCommandInvocation(combinedText)) phases.add('test_full')
  if (MERGE_PHASE_RE.test(combinedText)) phases.add('merge')

  if (IMPLEMENT_PHASE_RE.test(combinedText) || (isMutating && !isReadOnly && phases.size === 0)) {
    phases.add('implement')
  } else if (
    isMutating &&
    !isReadOnly &&
    (phases.has('test_full') || phases.has('merge') || phases.has('review')) &&
    (!role || MUTATING_ROLES.has(role))
  ) {
    phases.add('implement')
  }
  return CHUNK_LIFECYCLE_PHASES.filter((p) => phases.has(p))
}

function buildPhaseSplitChunks(phases, label, files) {
  const suffix = String(label || '').trim() ? ` (${String(label).trim().slice(0, 48)})` : ''
  const fileNote = files.length > 0 ? ` [${files.slice(0, MAX_CHUNK_TARGET_FILES).join(', ')}]` : ''
  const templates = {
    research: { role: 'research', mode: 'plan', titleHint: `Read-only discovery & root-cause slice${suffix}` },
    implement: {
      role: 'implement',
      mode: 'build',
      titleHint: `Atomic code edit slice (<= ${MAX_CHUNK_TARGET_FILES} files, targeted tests only)${fileNote}`
    },
    test_full: { role: 'review', mode: 'plan', titleHint: `Dedicated full test suite & regression slice${suffix}` },
    review: { role: 'review', mode: 'plan', titleHint: `Independent peer review & CRAQ tail verify slice${suffix}` },
    merge: { role: 'implement', mode: 'build', titleHint: `Isolated git merge / integration handoff slice${suffix}` }
  }
  return phases.filter((p) => templates[p]).map((phase) => ({ phase, ...templates[phase] }))
}

function buildFileShardChunks(files, { role, mode, label }) {
  const cleanRole = role || 'implement'
  const cleanMode = mode || (READONLY_ROLES.has(cleanRole) ? 'plan' : 'build')
  const baseTitle = String(label || '').trim().slice(0, 36)
  const totalChunks = Math.ceil(files.length / MAX_CHUNK_TARGET_FILES)
  const chunks = []
  for (let i = 0; i < files.length; i += MAX_CHUNK_TARGET_FILES) {
    const slice = files.slice(i, i + MAX_CHUNK_TARGET_FILES)
    const idx = Math.floor(i / MAX_CHUNK_TARGET_FILES) + 1
    chunks.push({
      phase: READONLY_ROLES.has(cleanRole) ? cleanRole : 'implement',
      role: cleanRole,
      mode: cleanMode,
      titleHint: `Shard ${idx}/${totalChunks}${baseTitle ? ` (${baseTitle})` : ''}: ${slice.map((f) => path.basename(f)).join(', ')}`
    })
  }
  return chunks
}

/**
 * Evaluate whether a worker dispatch slice fits within 3FS atomic chunk budgets.
 */
export function evaluateChunkBudget({
  role = '',
  mode = '',
  label = '',
  brief = '',
  command = '',
  targetFiles = [],
  softBudgetSec = DEFAULT_CHUNK_SOFT_BUDGET_SEC
} = {}) {
  const cleanRole = String(role || '').trim().toLowerCase()
  const cleanMode = String(mode || '').trim().toLowerCase()
  const budgetSec =
    Number.isFinite(Number(softBudgetSec)) && Number(softBudgetSec) > 0
      ? Math.floor(Number(softBudgetSec))
      : DEFAULT_CHUNK_SOFT_BUDGET_SEC

  const explicitFiles = Array.isArray(targetFiles) ? dedupePaths(targetFiles) : []
  const combinedText = [label, brief, command].map((s) => String(s || '').trim()).filter(Boolean).join('\n')
  const extractedFiles = dedupePaths([...explicitFiles, ...extractFilesFromText(combinedText)])
  const phases = detectLifecyclePhases({ role: cleanRole, mode: cleanMode, combinedText })
  const phaseSet = new Set(phases)

  const violations = []
  let severity = 'ok'
  const escalate = (lvl) => {
    if (lvl === 'block') severity = 'block'
    else if (lvl === 'warn' && severity === 'ok') severity = 'warn'
  }

  // Rule (a): mutating implement + full test suite + git merge/push in one worker
  if (phaseSet.has('implement') && phaseSet.has('test_full') && phaseSet.has('merge')) {
    violations.push({
      code: 'MONOLITHIC_EDIT_TEST_MERGE',
      message: 'Combines mutating implementation, full test suite execution, and git merge/push in one worker.'
    })
    escalate('block')
  }

  // Rule (b): > MAX_CHUNK_TARGET_FILES explicit target files
  if (explicitFiles.length > MAX_CHUNK_TARGET_FILES) {
    violations.push({
      code: 'TOO_MANY_TARGET_FILES',
      message: `Explicit targetFiles (${explicitFiles.length}) exceeds MAX_CHUNK_TARGET_FILES (${MAX_CHUNK_TARGET_FILES}).`
    })
    escalate('block')
  } else if (explicitFiles.length === 0 && phaseSet.has('implement') && extractedFiles.length > MAX_CHUNK_TARGET_FILES) {
    violations.push({
      code: 'TOO_MANY_EXTRACTED_FILES',
      message: `Mutating brief references ${extractedFiles.length} distinct files (recommended <= ${MAX_CHUNK_TARGET_FILES}).`
    })
    escalate('warn')
  }

  // Rule (c): combining >= 3 distinct lifecycle phases
  if (phases.length >= 3) {
    violations.push({
      code: 'MULTI_PHASE_BUNDLE',
      message: `Combines ${phases.length} distinct lifecycle phases (${phases.join(' + ')}); split into single-phase chunks.`
    })
    escalate('block')
  } else if (phases.length === 2 && phaseSet.has('implement')) {
    const pairRule = phaseSet.has('test_full')
      ? ['COMBINED_MUTATE_AND_FULL_TEST', 'Combines code edits with a full test suite run; isolate full tests into a verify chunk.']
      : phaseSet.has('merge')
        ? ['COMBINED_MUTATE_AND_MERGE', 'Combines code edits with git merge/push; isolate merge after verification.']
        : phaseSet.has('review')
          ? ['COMBINED_MUTATE_AND_REVIEW', 'Combines code edits with peer review; keep review independent for CRAQ tail commit.']
          : null
    if (pairRule) {
      violations.push({ code: pairRule[0], message: pairRule[1] })
      escalate('warn')
    }
  }

  // Rule (d): Matt Pocock vertical tracer-bullet slicing — warn on horizontal layer-only mega-slices
  const horizontalLayer = detectHorizontalLayerSlice({ combinedText, files: extractedFiles, phaseSet })
  if (horizontalLayer) {
    violations.push({
      code: 'horizontal_layer_slice',
      message: `Horizontal layer-only slice (${horizontalLayer}) has no runnable end-to-end check; slice vertically as tracer bullets.`
    })
    escalate('warn')
  }

  // Rule (e): Avoid burning flagship worker turns polling remote CI queues
  if (/(?:看门合并|等(?:待)?.{0,10}CI|\bwatch\s+ci\b|\bgh\s+run\s+watch\b|\bgh\s+pr\s+checks\s+--watch\b)/i.test(combinedText)) {
    violations.push({
      code: 'COMBINED_PR_AND_CI_WAIT',
      message: 'Brief bundles PR/merge with waiting on remote CI; split into push PR (fast), zero-token host CI wait, and sa-pr-merge.'
    })
    escalate('warn')
  }

  let suggestedChunks = []
  if (violations.length > 0) {
    const fileSplitSource = explicitFiles.length > MAX_CHUNK_TARGET_FILES ? explicitFiles : extractedFiles
    const needsPhaseSplit = phases.length >= 3 || (phases.length === 2 && phaseSet.has('implement'))
    const needsFileSplit =
      explicitFiles.length > MAX_CHUNK_TARGET_FILES ||
      (explicitFiles.length === 0 && phaseSet.has('implement') && extractedFiles.length > MAX_CHUNK_TARGET_FILES)

    if (needsPhaseSplit) suggestedChunks = buildPhaseSplitChunks(phases, label, fileSplitSource)
    if (needsFileSplit) {
      const shards = buildFileShardChunks(fileSplitSource, { role: cleanRole || 'implement', mode: cleanMode, label })
      suggestedChunks = needsPhaseSplit
        ? [...suggestedChunks.filter((c) => c.phase !== 'implement'), ...shards]
        : shards
    }
    if (horizontalLayer && suggestedChunks.length === 0) {
      const cleanLabel = String(label || 'feature').trim().slice(0, 32)
      suggestedChunks = [
        {
          phase: 'implement',
          role: cleanRole || 'implement',
          mode: cleanMode || 'build',
          titleHint: `Tracer bullet 1 (${cleanLabel}): thinnest DB+API+UI path with one runnable E2E/integration check`
        },
        {
          phase: 'implement',
          role: cleanRole || 'implement',
          mode: cleanMode || 'build',
          titleHint: `Tracer bullet 2 (${cleanLabel}): expand next vertical user flow + targeted regression test`
        }
      ]
    }
  }

  return {
    ok: severity !== 'block',
    severity,
    violations,
    suggestedChunks,
    extractedFiles,
    softBudgetSec: budgetSec
  }
}

/**
 * Format concise Chinese/English feedback instructing Brain how to split into atomic parallel chunks.
 */
export function formatChunkBudgetRejectionMessage(evalRes) {
  if (!evalRes || evalRes.severity === 'ok' || !Array.isArray(evalRes.violations) || evalRes.violations.length === 0) {
    return ''
  }
  const isBlock = evalRes.severity === 'block' || evalRes.ok === false
  const lines = [
    isBlock
      ? `[Chunk Budget Gate — BLOCKED] 任务切片过大或打包了多个阶段，请拆分为原子并行 Chunk（每片 <= ${MAX_CHUNK_TARGET_FILES} 个目标文件、单阶段、软预算 ${evalRes.softBudgetSec || DEFAULT_CHUNK_SOFT_BUDGET_SEC}s）：`
      : `[Chunk Budget Gate — WARN] 建议拆分为单阶段原子 Chunk（每片 <= ${MAX_CHUNK_TARGET_FILES} 文件，避免长尾拖慢并行波次）：`
  ]
  for (const v of evalRes.violations) lines.push(`- [${v.code}] ${v.message}`)
  if (Array.isArray(evalRes.extractedFiles) && evalRes.extractedFiles.length > 0) {
    const extra = evalRes.extractedFiles.length > 8 ? ` (+${evalRes.extractedFiles.length - 8} more)` : ''
    lines.push(`- Files (${evalRes.extractedFiles.length}): ${evalRes.extractedFiles.slice(0, 8).join(', ')}${extra}`)
  }
  if (Array.isArray(evalRes.suggestedChunks) && evalRes.suggestedChunks.length > 0) {
    lines.push('Suggested atomic split / 建议拆分方案:')
    evalRes.suggestedChunks.forEach((c, i) => {
      lines.push(`  ${i + 1}. [${c.phase}] role=${c.role} mode=${c.mode} — ${c.titleHint}`)
    })
  }
  lines.push('Action: Dispatch disjoint parallel chunks and verify via CRAQ review tail before merge.')
  return lines.join('\n')
}
